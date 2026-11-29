import { ACCOUNT_TOOL } from './accounts.js';
import { createGroceryToolHandlers, serverInfo } from './app.js';
import { BASKET_TOOL } from './basket.js';
import { RAMI_CART_WRITES } from './cart-args.js';
import { STORE_DEFS } from './config.js';
import { transaction } from './db/database.js';
import { recordAudit, storeAccountsFor } from './db/people.js';
import { DbPreferenceStore } from './db/preferences.js';
import { PRICE_HISTORY_TOOL } from './history.js';
import { ADD_BASKET_TOOL } from './order.js';
import { cartJson } from './rami-cart.js';
import { SEARCH_TOOL } from './search.js';
import { bindingOf, checkBinding, checkExpectedAccount, requireRoutingVersion, routeError, routedRead,
  STORE_ROUTING_VERSION, validAccountId, validStoreId } from './store-routing-contract.js';

const readOnly = p => p.role === 'viewer' || p.readOnly === true;
const result = value => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
const LIST = 'list_store_accounts';
const SELECT = 'select_store_account';
const INFO = 'server_info';
const catalogNames = [SEARCH_TOOL.name, BASKET_TOOL.name];
const preferenceNames = ['list_preferences', 'save_preference', 'remove_preference'];
const localNames = [INFO, PRICE_HISTORY_TOOL.name, ...preferenceNames];
const storeIds = Object.keys(STORE_DEFS);
const accountIdSchema = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9:_-]*$',
  description: 'The selected account for this store. Required for writes after an explicit selection. Use the original account ID when retrying.' };
const listAccountsTool = { name: LIST, description: 'List the store accounts you can use and any saved selections.',
  annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {}, additionalProperties: false } };
const selectAccountTool = { name: SELECT, description: 'Select a store account for future store requests.',
  annotations: { readOnlyHint: false }, inputSchema: { type: 'object', required: ['store', 'store_account_id'], additionalProperties: false,
    properties: { store: { type: 'string', enum: storeIds }, store_account_id: accountIdSchema } } };

function scopedTool(tool, { explicit, write }) {
  const schema = tool.inputSchema;
  const required = explicit && write ? [...(schema.required ?? []), 'store_account_id'] : schema.required;
  return { ...tool, inputSchema: { ...schema, ...(required && { required }),
    properties: { ...schema.properties, store_account_id: accountIdSchema } } };
}

function basketWriteTool(accounts) {
  const schema = ADD_BASKET_TOOL.inputSchema;
  const stores = accounts.map(a => a.store);
  const explicit = accounts.filter(a => a.explicit).map(a => a.store);
  return { ...ADD_BASKET_TOOL, inputSchema: { ...schema,
    properties: { ...schema.properties, store: { type: 'string', enum: stores }, store_account_id: accountIdSchema },
    ...(explicit.length === stores.length ? { required: [...schema.required, 'store_account_id'] } :
      explicit.length ? { allOf: [{ if: { properties: { store: { enum: explicit } } }, then: { required: ['store_account_id'] } }] } : {}),
  } };
}

export function createSentinelStoreRouter({ db, history, requestPi }) {
  const selections = db.prepare('SELECT store, store_account_id AS id FROM store_account_selections WHERE user_id = ? ORDER BY store');
  const setSelection = db.prepare(`INSERT INTO store_account_selections (user_id, store, store_account_id)
    VALUES (?, ?, ?) ON CONFLICT (user_id, store) DO UPDATE SET store_account_id = excluded.store_account_id`);
  const active = db.prepare('SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL');

  function rights(principal) {
    if (!active.get(principal.userId)) throw routeError('FORBIDDEN');
    return storeAccountsFor(db, principal.userId);
  }

  function current(principal, store, legacy = [], expected) {
    const grants = rights(principal);
    const projected = grants.find(a => a.id === expected && a.store === store);
    if (expected !== undefined && !projected) throw routeError(validAccountId(expected) ? 'FORBIDDEN' : 'INVALID_ARGUMENT', expected);
    const selected = selections.all(principal.userId).find(a => a.store === store);
    const previous = legacy.find(a => a.store === store);
    const account = grants.find(a => a.id === (selected ?? previous)?.id && a.store === store);
    if (!account) {
      if (selected) throw routeError('FORBIDDEN', selected.id);
      return null;
    }
    const binding = bindingOf(account);
    if (!selected && binding.revision !== previous.revision) throw routeError('ACCOUNT_BINDING_MISMATCH', account.id);
    if ((!selected || account.personalShufersal) && account.status === 'disconnected') throw routeError('ACCOUNT_RECONNECT_REQUIRED', account.id);
    return { ...binding, explicit: Boolean(selected), write: !readOnly(principal) && account.role !== 'viewer' };
  }

  async function send(op, fields, id, unavailable = 'ACCOUNT_UNAVAILABLE') {
    try {
      return await requestPi({ ...fields, op, routingVersion: STORE_ROUTING_VERSION });
    } catch (error) {
      if (error.code === 'PEER_UNAVAILABLE') throw routeError(unavailable, id);
      if (error.code === 'ACCOUNT_PROTOCOL_MISMATCH') throw routeError(error.code, id);
      throw error;
    }
  }

  async function legacyBindings(id) {
    let registry;
    try { registry = await send('account_bindings', {}, id); } catch (error) {
      if (error.code === 'INVALID_ARGUMENT') throw routeError('ACCOUNT_PROTOCOL_MISMATCH', id);
      throw error;
    }
    requireRoutingVersion(registry?.routingVersion, id);
    if (!Array.isArray(registry.legacy)) throw routeError('ACCOUNT_PROTOCOL_MISMATCH', id);
    return registry.legacy.map(checkBinding);
  }

  function verifyCurrent(principal, account, legacy, write = false) {
    const fresh = current(principal, account.store, legacy, account.id);
    if (!fresh || fresh.id !== account.id || fresh.explicit !== account.explicit) throw routeError('ACCOUNT_SELECTION_CHANGED', account.id);
    if (fresh.revision !== account.revision) throw routeError('ACCOUNT_BINDING_MISMATCH', account.id);
    if (write && !fresh.write) throw routeError('FORBIDDEN', account.id);
    return fresh;
  }

  async function describe(principal, bindings) {
    if (!bindings.length) return [];
    const id = bindings.length === 1 ? bindings[0].id : undefined;
    const descriptor = await send('list', { principal, bindings }, id);
    requireRoutingVersion(descriptor?.routingVersion, id);
    if (!Array.isArray(descriptor.accounts) || descriptor.accounts.length !== bindings.length) throw routeError('ACCOUNT_PROTOCOL_MISMATCH', id);
    return bindings.map(account => {
      const row = descriptor.accounts.find(entry => entry?.binding?.id === account.id);
      if (!row || checkBinding(row.binding).revision !== account.revision) throw routeError('ACCOUNT_BINDING_MISMATCH', account.id);
      return { account, tools: row.tools ?? [], error: row.error, catalog: row.catalog === true };
    });
  }

  async function select(principal, args) {
    const { store, store_account_id: id } = args;
    if (!validStoreId(store) || !validAccountId(id)) throw routeError('INVALID_ARGUMENT', id);
    if (readOnly(principal)) throw routeError('FORBIDDEN', id);
    transaction(db, () => {
      if (!rights(principal).some(a => a.id === id && a.store === store)) throw routeError('FORBIDDEN', id);
      setSelection.run(principal.userId, store, id);
    });
    const account = current(principal, store);
    await legacyBindings(id);
    const ready = await send('bind_account', { binding: verifyCurrent(principal, account, []) }, id);
    requireRoutingVersion(ready?.routingVersion, id);
    if (checkBinding(ready.binding).revision !== account.revision) throw routeError('ACCOUNT_BINDING_MISMATCH', id);
    if (ready.state !== 'ready') throw routeError('ACCOUNT_RECONNECT_REQUIRED', id);
    const [entry] = await describe(principal, [verifyCurrent(principal, account, [])]);
    if (entry.error) throw routeError(entry.error, id);
    verifyCurrent(principal, account, []);
    return result({ store, storeAccountId: id, state: 'ready' });
  }

  async function forward(principal, account, legacy, params, expected, write) {
    const fresh = verifyCurrent(principal, account, legacy, write);
    const started = Date.now();
    let outcome = 'unconfirmed';
    try {
      const cart = params.name === ADD_BASKET_TOOL.name || RAMI_CART_WRITES.has(params.name);
      const answer = await send('call', { principal, bindings: [fresh], accountId: fresh.id, expectedAccountId: expected, params },
        fresh.id, write && cart ? 'CART_SYNC_UNCONFIRMED' : 'ACCOUNT_UNAVAILABLE');
      outcome = answer.isError || answer.content?.some(part => part.type === 'text' && /"ok"\s*:\s*false/.test(part.text)) ? 'error' : 'ok';
      return answer;
    } catch (error) {
      outcome = error.code ?? 'unconfirmed';
      throw error;
    } finally {
      try { recordAudit(db, { userId: principal.userId, storeAccountId: fresh.id, tool: params.name, outcome, durationMs: Date.now() - started }); }
      catch { /* Preserve the outcome already confirmed by Pi. */ }
    }
  }

  async function direct(principal, params, store) {
    const { store_account_id: expected, ...args } = params.arguments;
    const write = !routedRead(store, params.name);
    const check = account => {
      checkExpectedAccount(account, expected, write && account.explicit);
      if (write && !account.write) throw routeError('FORBIDDEN', account.id);
    };
    const saved = current(principal, store, [], expected);
    if (saved) check(saved);
    const legacy = await legacyBindings(saved?.id ?? expected);
    const account = saved ? verifyCurrent(principal, saved, legacy, write) : current(principal, store, legacy, expected);
    if (!account) throw routeError('ACCOUNT_NOT_SELECTED', expected);
    check(account);
    return forward(principal, account, legacy, { ...params, arguments: args }, expected, write);
  }

  function local(principal, accounts, legacy, { allowed = new Set(accounts.map(a => a.store)), failures = new Map() } = {}) {
    const delivery = store => {
      if (failures.has(store)) return null;
      const account = accounts.find(a => a.store === store);
      return send('delivery', { principal, bindings: [verifyCurrent(principal, account, legacy)], store, accountId: account.id }, account.id);
    };
    const stores = accounts.map(account => {
      const { id, store } = account;
      const def = STORE_DEFS[store];
      return { id: store, label: def.label, cacheKey: 'peer:' + id, client: true, tools: [],
        search: { maxLimit: 20, run: ({ query }) => send('lookup', { principal, bindings: [verifyCurrent(principal, account, legacy)], store, accountId: id, query }, id) },
        callTool: (name, args) => {
          const publicName = name.startsWith(def.toolPrefix) ? name : def.toolPrefix + name;
          if (!routedRead(store, publicName)) throw routeError('FORBIDDEN', id);
          return forward(principal, account, legacy, { name: publicName, arguments: args }, undefined, false);
        },
      };
    });
    for (const [id, searchProblem] of failures) stores.push({ id, label: STORE_DEFS[id].label, searchProblem });
    stores.sort((a, b) => storeIds.indexOf(a.id) - storeIds.indexOf(b.id));
    return createGroceryToolHandlers(stores, { readOnly: readOnly(principal), preferences: new DbPreferenceStore(db, principal.userId),
      userId: principal.userId, delivery, history: { now: history.now, rows: async query => {
        if (query.store && !allowed.has(query.store)) throw routeError('FORBIDDEN');
        return (await history.rows(query)).filter(row => allowed.has(row.store));
      } },
    });
  }

  return async (principal, params) => {
    const name = params?.name;
    const args = params?.arguments;
    if (name === LIST) {
      const selected = selections.all(principal.userId);
      return result({ accounts: rights(principal).map(({ id, store, label, role }) => ({ storeAccountId: id, store, label, role,
        selected: selected.some(a => a.id === id && a.store === store) })),
      selections: selected.map(({ id, store }) => ({ store, storeAccountId: id })) });
    }
    if (name === SELECT) return select(principal, args);
    if (preferenceNames.includes(name)) return local(principal, [], []).call(params);
    const store = name === ADD_BASKET_TOOL.name ? args.store : storeIds.find(id => name?.startsWith(STORE_DEFS[id].toolPrefix));
    if (name === ADD_BASKET_TOOL.name && !validStoreId(store)) throw routeError('INVALID_ARGUMENT');
    if (store) return direct(principal, params, store);
    if (name && ![...localNames, ...catalogNames, ACCOUNT_TOOL.name].includes(name)) throw routeError('FORBIDDEN');

    const wanted = [...(Array.isArray(args?.stores) ? args.stores : []), ...[args?.source?.store, args?.store].filter(Boolean)];
    const checked = wanted.length ? [...new Set(wanted)] : storeIds;
    if (!checked.every(validStoreId)) throw routeError('INVALID_ARGUMENT');
    if (name === PRICE_HISTORY_TOOL.name && !args.preference) {
      for (const id of checked) current(principal, id);
      const allowed = new Set(rights(principal).filter(a => a.status !== 'disconnected').map(a => a.store));
      return local(principal, [], [], { allowed }).call(params);
    }
    const catalogRequest = catalogNames.includes(name);
    const failures = new Map();
    const keepFailure = (store, error) => {
      if (!name || name === INFO) return;
      if (!catalogRequest || checked.length < 2 || store === args.source?.store || !error.storeAccountId) throw error;
      failures.set(store, error);
    };
    const saved = checked.map(id => {
      try { return current(principal, id); } catch (error) {
        keepFailure(id, error);
        return null;
      }
    }).filter(Boolean);
    let legacy = [];
    try { legacy = await legacyBindings(saved.length === 1 ? saved[0].id : undefined); } catch (error) {
      if (name && name !== INFO && name !== PRICE_HISTORY_TOOL.name) throw error;
    }
    const scope = checked.flatMap(id => {
      try {
        const prior = saved.find(a => a.store === id);
        const a = prior ? verifyCurrent(principal, prior, legacy) : current(principal, id, legacy);
        return a ? [a] : [];
      } catch (error) {
        keepFailure(id, error);
        return [];
      }
    });
    if (wanted.some(id => !failures.has(id) && !scope.some(account => account.store === id))) throw routeError('FORBIDDEN');
    if (name === PRICE_HISTORY_TOOL.name) return local(principal, scope, legacy).call(params);
    let descriptor = [];
    try { descriptor = await describe(principal, scope); } catch (error) {
      if (name && name !== INFO) throw error;
    }
    if (name === INFO) {
      const stores = descriptor.map(({ account, tools, error }) => ({ id: account.store, client: !error, tools }));
      return result(serverInfo(stores, { readOnly: readOnly(principal) }));
    }
    if (!name) {
      const ready = descriptor.filter(entry => !entry.error || entry.catalog).flatMap(entry => {
        try { return [{ ...entry, account: verifyCurrent(principal, entry.account, legacy) }]; } catch { return []; }
      });
      const listed = await local(principal, [], []).list();
      const writes = ready.filter(({ account, tools }) => account.write && tools.some(t => t.name === ADD_BASKET_TOOL.name)).map(row => row.account);
      return { tools: [...listed.tools.filter(t => localNames.includes(t.name) || (ready.length && catalogNames.includes(t.name)) ||
          (t.name === ACCOUNT_TOOL.name && ready.some(entry => !entry.error))),
        listAccountsTool, ...(readOnly(principal) ? [] : [selectAccountTool]),
        ...ready.flatMap(({ account, tools }) => tools.filter(t => t.name !== ADD_BASKET_TOOL.name &&
          (account.write || t.annotations?.readOnlyHint === true)).map(t => scopedTool(t, { explicit: account.explicit, write: !routedRead(account.store, t.name) }))),
        ...(writes.length ? [basketWriteTool(writes)] : []),
      ] };
    }
    const ready = descriptor.flatMap(({ account, error, catalog }) => {
      try {
        if (error && !(catalog && catalogRequest)) throw routeError(error, account.id);
        return [verifyCurrent(principal, account, legacy)];
      } catch (error) {
        keepFailure(account.store, error);
        return [];
      }
    });
    if (!ready.length && failures.size === 1) throw failures.values().next().value;
    if (name === ACCOUNT_TOOL.name) {
      const answers = await Promise.all(ready.map(async account => cartJson(await forward(principal, account, legacy, params, undefined, false))));
      return result({ stores: Object.assign({}, ...answers.map(a => a.stores)), warnings: answers.flatMap(a => a.warnings), checkedAt: new Date().toISOString() });
    }
    return local(principal, ready, legacy, { failures }).call(params);
  };
}
