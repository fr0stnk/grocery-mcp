import { ACCOUNT_TOOL } from './accounts.js';
import { createGroceryToolHandlers, serverInfo } from './app.js';
import { BASKET_TOOL } from './basket.js';
import { auditCall } from './tool-outcomes.js';
import { RAMI_CART_WRITES } from './cart-args.js';
import { LOOKUP_VERSION, peerCacheKey, remoteSearch } from './catalog-lookup.js';
import { STORE_DEFS } from './config.js';
import { REGISTERED_ROLE } from './db/identities.js';
import { recordAudit, storeAccountsFor } from './db/people.js';
import { DbPreferenceStore } from './db/preferences.js';
import { createStoreSelections } from './db/store-access.js';
import { PRICE_HISTORY_TOOL } from './history.js';
import { cartChangeTools, isCartChange, runCartChange } from './cart-changes.js';
import { APPROVED_CART_OPERATION } from './cart-change-checks.js';
import { StoreError } from './normalize.js';
import { ADD_BASKET_TOOL } from './order.js';
import { cartJson } from './rami-cart.js';
import { SEARCH_TOOL } from './search.js';
import { ACCOUNT_STATUS_PEER_TIMEOUT_MS, accountStatusView, accountWarnings, firstConnectionStatus, readAccountStatus, SCOPED_ACCOUNT_TOOL, unselectedStatus } from './store-account-status.js';
import { bindingOf, checkBinding, checkExpectedAccount, isRecord, requireRoutingVersion, routeError, routedOwnerOnly, routedRead,
  STORE_ROUTING_VERSION, validAccountId, validStoreId } from './store-routing-contract.js';

const readOnly = p => p.role === 'viewer' || p.readOnly === true;
const usesLegacy = p => p.role !== REGISTERED_ROLE;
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
const selectAccountTool = { name: SELECT, description: 'Save a store selection before checking readiness. Even if the check fails, use account_status to confirm access and the next step.',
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

export function createSentinelStoreRouter({ db, history, requestPi, accountOrigin = null, personalShufersal = false, now = Date.now, cartChanges }) {
  const selections = createStoreSelections(db);
  const active = db.prepare('SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL');

  function rights(principal) {
    if (!active.get(principal.userId)) throw routeError('FORBIDDEN');
    return storeAccountsFor(db, principal.userId);
  }

  function missingConnection(principal, store) {
    if (personalShufersal && !rights(principal).some(row => row.store === store) &&
        !selections.list(principal.userId).some(row => row.store === store)) return firstConnectionStatus(store, readOnly(principal) ? null : accountOrigin);
    return null;
  }

  function current(principal, store, legacy = [], expected, allowDisconnected = false) {
    const grants = rights(principal);
    const projected = grants.find(a => a.id === expected && a.store === store);
    if (expected !== undefined && !projected) throw routeError(validAccountId(expected) ? 'FORBIDDEN' : 'INVALID_ARGUMENT', expected);
    const selected = selections.list(principal.userId).find(a => a.store === store);
    const previous = usesLegacy(principal) ? legacy.find(a => a.store === store) : undefined;
    const account = grants.find(a => a.id === (selected ?? previous)?.id && a.store === store);
    if (!account) {
      if (selected) throw routeError('FORBIDDEN', selected.id);
      return null;
    }
    const binding = bindingOf(account);
    if (!selected && binding.revision !== previous.revision) throw routeError('ACCOUNT_BINDING_MISMATCH', account.id);
    const disconnected = (!selected || account.personalShufersal) && account.status === 'disconnected';
    if (disconnected && !allowDisconnected) throw routeError('ACCOUNT_RECONNECT_REQUIRED', account.id);
    const owner = account.role === 'owner' && binding.ownerId === principal.userId;
    return { ...binding, explicit: Boolean(selected), write: !readOnly(principal) && account.role !== 'viewer',
      owner, manage: !readOnly(principal) && owner,
      personalShufersal: Boolean(account.personalShufersal), disconnected };
  }

  async function send(op, fields, id, { unavailable = 'ACCOUNT_UNAVAILABLE', timeoutMs } = {}) {
    try {
      return await requestPi({ ...fields, op, routingVersion: STORE_ROUTING_VERSION }, { timeoutMs });
    } catch (error) {
      if (error.code === 'PEER_UNAVAILABLE') throw routeError(unavailable, id);
      if (error.code === 'ACCOUNT_PROTOCOL_MISMATCH') throw routeError(error.code, id);
      throw error;
    }
  }

  async function legacyBindings(id, timeoutMs) {
    let registry;
    try { registry = await send('account_bindings', {}, id, { timeoutMs }); } catch (error) {
      if (error.code === 'INVALID_ARGUMENT') throw routeError('ACCOUNT_PROTOCOL_MISMATCH', id);
      throw error;
    }
    requireRoutingVersion(registry?.routingVersion, id);
    if (!Array.isArray(registry.legacy)) throw routeError('ACCOUNT_PROTOCOL_MISMATCH', id);
    return registry.legacy.map(checkBinding);
  }

  function verifyCurrent(principal, account, legacy, write = false, allowDisconnected = false) {
    const fresh = current(principal, account.store, legacy, account.id, allowDisconnected);
    if (!fresh || fresh.id !== account.id || fresh.explicit !== account.explicit) throw routeError('ACCOUNT_SELECTION_CHANGED', account.id);
    if (fresh.revision !== account.revision) throw routeError('ACCOUNT_BINDING_MISMATCH', account.id);
    if (write && !fresh.write) throw routeError('FORBIDDEN', account.id);
    return fresh;
  }

  function failureStatus(principal, store, error) {
    const id = error.storeAccountId;
    if (!id) throw error;
    const grants = rights(principal).filter(row => row.store === store);
    const grant = grants.find(row => row.id === id);
    const explicit = selections.list(principal.userId).some(row => row.id === id && row.store === store);
    const condition = !grant ? 'revoked' : error.code === 'ACCOUNT_RECONNECT_REQUIRED' ? 'missing' : 'unavailable';
    return accountStatusView({ ...grant, id, store, explicit }, { condition }, {
      canSelect: !readOnly(principal) && grants.length > 0,
      owner: !readOnly(principal) && grant?.role === 'owner' && grant.ownerId === principal.userId,
      origin: error.code === 'ACCOUNT_SELECTION_CHANGED' ? null : accountOrigin, now: now(),
    });
  }

  async function scopedStatus(principal, account, legacy, live, needsReconnect = false) {
    try {
      const fresh = verifyCurrent(principal, account, legacy, false, true);
      const snapshot = fresh.disconnected ? { condition: 'missing' } : await readAccountStatus(requestPi, fresh, principal, live);
      const confirmed = verifyCurrent(principal, fresh, legacy, false, true);
      if (confirmed.disconnected || (needsReconnect && snapshot.condition === 'unchecked')) snapshot.condition = 'missing';
      return accountStatusView(confirmed, snapshot, {
        owner: confirmed.manage, origin: accountOrigin, now: now(),
      });
    } catch (error) {
      if (live && error.code === 'ACCOUNT_SELECTION_CHANGED') throw error;
      return failureStatus(principal, account.store, error);
    }
  }

  async function accountStatus(principal, args) {
    if (!isRecord(args) || Object.keys(args).some(key => key !== 'store_account_id' && key !== 'store')) throw routeError('INVALID_ARGUMENT');
    const { store: requested, store_account_id: id } = args;
    if (requested !== undefined && !validStoreId(requested)) throw routeError('INVALID_ARGUMENT');
    const grants = rights(principal);
    let checked = requested ? [requested] : storeIds;
    if (id !== undefined) {
      if (!validAccountId(id)) throw routeError('INVALID_ARGUMENT');
      const granted = grants.find(row => row.id === id);
      const selected = selections.list(principal.userId).find(row => row.id === id);
      if (!granted && !selected) throw routeError('FORBIDDEN');
      const store = (granted ?? selected).store;
      if (requested && requested !== store) throw routeError('INVALID_ARGUMENT');
      checked = [store];
    }
    const explicit = selections.list(principal.userId);
    const needsLegacy = usesLegacy(principal) && checked.some(store => !explicit.some(row => row.store === store) && grants.some(row => row.store === store));
    let legacy = [];
    let registryUnavailable = false;
    if (needsLegacy) {
      try { legacy = await legacyBindings(id, ACCOUNT_STATUS_PEER_TIMEOUT_MS); } catch (error) {
        // Without the Pi registry, implicit accounts cannot be identified safely.
        if (id !== undefined) throw error;
        registryUnavailable = true;
      }
    }
    const stores = Object.fromEntries((await Promise.all(checked.map(async store => {
      try {
        const account = current(principal, store, legacy, undefined, true);
        if (!account && id !== undefined) throw routeError('ACCOUNT_NOT_SELECTED', id);
        if (!account && registryUnavailable && rights(principal).some(row => row.store === store)) {
          return [store, accountStatusView({ store }, { condition: 'unavailable' })];
        }
        if (!account) {
          const granted = rights(principal).some(row => row.store === store);
          return [store, granted ? unselectedStatus(store, !readOnly(principal)) :
            missingConnection(principal, store) ?? firstConnectionStatus(store, null)];
        }
        checkExpectedAccount(account, id);
        return [store, await scopedStatus(principal, account, legacy, true)];
      } catch (error) {
        if (error.code !== 'FORBIDDEN' || !error.storeAccountId) throw error;
        if (id !== undefined && error.storeAccountId !== id) throw routeError('ACCOUNT_SELECTION_CHANGED', id);
        return [store, failureStatus(principal, store, error)];
      }
    }))).filter(Boolean));
    return result({ stores, warnings: accountWarnings(stores), checkedAt: new Date(now()).toISOString() });
  }

  async function describe(principal, bindings) {
    if (!bindings.length) return [];
    const id = bindings.length === 1 ? bindings[0].id : undefined;
    const descriptor = await send('list', { principal, bindings, ...(cartChanges && { cartChangeVersion: 1 }) }, id);
    requireRoutingVersion(descriptor?.routingVersion, id);
    if (!Array.isArray(descriptor.accounts) || descriptor.accounts.length !== bindings.length) throw routeError('ACCOUNT_PROTOCOL_MISMATCH', id);
    const entries = bindings.map(account => {
      const row = descriptor.accounts.find(entry => entry?.binding?.id === account.id);
      if (!row || checkBinding(row.binding).revision !== account.revision) throw routeError('ACCOUNT_BINDING_MISMATCH', account.id);
      return { account, tools: row.tools ?? [], error: row.error, catalog: row.catalog === true, lookupScope: row.lookupScope };
    });
    if (cartChanges) for (const entry of entries) {
      const source = descriptor.accounts.find(row => row.binding.id === entry.account.id);
      entry.generation = source.cartGeneration;
      entry.lookupScope = source.lookupScope;
    }
    return entries;
  }

  async function select(principal, args) {
    const { store, store_account_id: id } = args;
    if (!validStoreId(store) || !validAccountId(id)) throw routeError('INVALID_ARGUMENT', id);
    if (readOnly(principal)) throw routeError('FORBIDDEN', id);
    selections.choose(principal.userId, id, store);
    const account = current(principal, store);
    if (usesLegacy(principal)) await legacyBindings(id);
    const ready = await send('bind_account', { binding: verifyCurrent(principal, account, []) }, id);
    requireRoutingVersion(ready?.routingVersion, id);
    if (checkBinding(ready.binding).revision !== account.revision) throw routeError('ACCOUNT_BINDING_MISMATCH', id);
    if (ready.state !== 'ready') throw routeError('ACCOUNT_RECONNECT_REQUIRED', id);
    const [entry] = await describe(principal, [verifyCurrent(principal, account, [])]);
    if (entry.error) throw routeError(entry.error, id);
    verifyCurrent(principal, account, []);
    return result({ store, storeAccountId: id, state: 'ready', selection: 'explicit', loginSaved: null,
      liveCheck: 'unchecked', access: 'unknown', nextAction: 'check_status' });
  }

  async function forward(principal, account, legacy, params, expected, write) {
    const fresh = verifyCurrent(principal, account, legacy, write);
    if (routedOwnerOnly(params.name) && !fresh.manage) throw routeError('FORBIDDEN', fresh.id);
    const cart = params.name === ADD_BASKET_TOOL.name || RAMI_CART_WRITES.has(params.name);
    return send('call', { principal, bindings: [fresh], accountId: fresh.id, expectedAccountId: expected, params },
      fresh.id, { unavailable: write && cart ? 'CART_SYNC_UNCONFIRMED' : 'ACCOUNT_UNAVAILABLE' });
  }

  function direct(principal, params, store) {
    let accountId, dispatched = false;
    return auditCall(params, entry => recordAudit(db, {
      ...entry, userId: principal.userId, storeAccountId: accountId,
    }), async () => {
      if (!validStoreId(store)) throw routeError('INVALID_ARGUMENT');
      const { store_account_id: expected, ...args } = params.arguments;
      const write = !routedRead(store, params.name);
      const check = account => {
        if (routedOwnerOnly(params.name) && !account.manage) throw routeError('FORBIDDEN', account.id);
        checkExpectedAccount(account, expected, write && account.explicit);
        if (write && !account.write) throw routeError('FORBIDDEN', account.id);
      };
      const saved = current(principal, store, [], expected);
      if (saved) check(saved);
      const legacy = usesLegacy(principal) ? await legacyBindings(saved?.id ?? expected) : [];
      const account = saved ? verifyCurrent(principal, saved, legacy, write) : current(principal, store, legacy, expected);
      if (!account) throw routeError('ACCOUNT_NOT_SELECTED', expected);
      accountId = account.id;
      check(account);
      dispatched = true;
      return forward(principal, account, legacy, { ...params, arguments: args }, expected, write);
    }, () => !dispatched);
  }

  function local(principal, accounts, legacy, { allowed = new Set(accounts.map(a => a.store)), failures = new Map() } = {}) {
    const delivery = store => {
      if (failures.has(store)) return null;
      const account = accounts.find(a => a.store === store);
      return send('delivery', { principal, bindings: [verifyCurrent(principal, account, legacy)], store, accountId: account.id }, account.id);
    };
    const stores = accounts.map(account => {
      const { id, store, lookupScope } = account;
      const def = STORE_DEFS[store];
      return { id: store, label: def.label, cacheKey: peerCacheKey(account), historyScope: account.explicit ? account.revision : undefined, client: true, tools: [],
        verifySearch: () => verifyCurrent(principal, account, legacy),
        search: remoteSearch(query => send('lookup', { principal, bindings: [verifyCurrent(principal, account, legacy)],
          store, accountId: id, query, lookupVersion: LOOKUP_VERSION, lookupScope }, id), id),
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
        const scopes = new Map([...allowed].map(store => [store, accounts.find(a => a.explicit && a.store === store)?.revision]));
        const rows = await history.rows(query, scopes);
        for (const account of accounts) verifyCurrent(principal, account, legacy);
        return rows.filter(row => allowed.has(row.store));
      } },
    });
  }

  function cartAccess(principal, id, trackDispatch) {
    const selected = selections.list(principal.userId).find(choice => choice.id === id);
    if (!selected) throw routeError('FORBIDDEN');
    const account = current(principal, selected.store, [], id);
    if (!account?.explicit) throw routeError('FORBIDDEN');
    const verify = (write = false) => {
      const fresh = verifyCurrent(principal, account, [], write);
      if (!active.get(fresh.ownerId)) throw routeError('FORBIDDEN');
      const grant = rights(principal).find(row => row.id === id);
      if (!['environment', 'connected', 'expiring'].includes(grant?.status)) throw routeError('ACCOUNT_RECONNECT_REQUIRED');
      return fresh;
    };
    verify();
    let generation;
    return {
      account, verify,
      async describe() {
        const [entry] = await describe(principal, [verify()]);
        generation = entry.generation;
        return { ...entry, account: verify() };
      },
      compare: (items, lookupScope) => local(principal, [{ ...verify(), lookupScope }], []).call({
        name: BASKET_TOOL.name, arguments: { stores: [account.store], items },
      }),
      async call(name, args) {
        const write = name === ADD_BASKET_TOOL.name;
        if (!generation || (write ? args.dry_run !== true : !routedRead(account.store, name))) throw routeError('FORBIDDEN');
        const response = await forward(principal, account, [], { name, arguments: args, cartGeneration: generation }, id, write);
        verify(write);
        return response;
      },
      async apply({ baseline, expected, items, subtotalAgorot }, expires) {
        const fresh = verify(true);
        if (!generation || fresh.store !== 'shufersal') throw routeError('FORBIDDEN');
        // An older router must reject the operation before it can dispatch a write.
        // The final access check or journal update can fail even after a successful write.
        trackDispatch(true);
        let response;
        try {
          response = await send(APPROVED_CART_OPERATION, {
            principal, bindings: [fresh], accountId: id, expectedAccountId: id,
            params: { name: ADD_BASKET_TOOL.name, cartGeneration: generation,
              arguments: { store: 'shufersal', dry_run: false, items },
              approval: { baseline, expected, expires, subtotalAgorot } },
          }, id, { unavailable: 'CART_SYNC_UNCONFIRMED' });
        } catch (error) {
          if (error?.code === 'CART_CHANGE_NOT_SENT') trackDispatch(false);
          throw error;
        }
        if (response?.outcome === 'not_sent') trackDispatch(false);
        verify(true);
        return response;
      },
    };
  }

  return async (principal, params) => {
    const name = params?.name;
    const args = params?.arguments;
    if (cartChanges && isCartChange(name)) {
      const started = Date.now();
      let outcome = 'rejected';
      let delivery = 'rpc_error';
      const access = (actor, id) => cartAccess(actor, id, possibleWrite => {
        outcome = possibleWrite ? 'unknown' : 'rejected';
      });
      try {
        const answer = await runCartChange({ name, args, principal, journal: cartChanges, access, now });
        if (answer.isError) {
          delivery = 'tool_error';
          return answer;
        }
        const reply = result(answer);
        outcome = answer.state;
        delivery = 'ok';
        return reply;
      } catch (error) {
        if (['FORBIDDEN', 'INVALID_ARGUMENT', 'ACCOUNT_SELECTION_CHANGED', 'ACCOUNT_BINDING_MISMATCH', 'ACCOUNT_RECONNECT_REQUIRED'].includes(error.code)) {
          throw routeError(error.code);
        }
        throw routeError('ACCOUNT_UNAVAILABLE');
      } finally {
        try { recordAudit(db, { userId: principal.userId, tool: name, outcome, durationMs: Date.now() - started,
          details: JSON.stringify({ delivery }) }); }
        catch { /* The persisted outcome remains authoritative. */ }
      }
    }
    if (name === LIST) {
      const selected = selections.list(principal.userId);
      return result({ accounts: rights(principal).map(({ id, store, label, role }) => ({ storeAccountId: id, store, label, role,
        selected: selected.some(a => a.id === id && a.store === store) })),
      selections: selected.map(({ id, store }) => ({ store, storeAccountId: id })) });
    }
    if (name === SELECT) return select(principal, args);
    if (name === ACCOUNT_TOOL.name) return accountStatus(principal, args);
    if (preferenceNames.includes(name)) return local(principal, [], []).call(params);
    const store = name === ADD_BASKET_TOOL.name ? args.store : storeIds.find(id => name?.startsWith(STORE_DEFS[id].toolPrefix));
    if (store || name === ADD_BASKET_TOOL.name) return direct(principal, params, store);
    if (name && ![...localNames, ...catalogNames].includes(name)) throw routeError('FORBIDDEN');

    const wanted = [...(Array.isArray(args?.stores) ? args.stores : []), ...[args?.source?.store, args?.store].filter(Boolean)];
    const checked = wanted.length ? [...new Set(wanted)] : storeIds;
    if (!checked.every(validStoreId)) throw routeError('INVALID_ARGUMENT');
    if (name === PRICE_HISTORY_TOOL.name && !args.preference) {
      const selected = checked.map(id => current(principal, id)).filter(Boolean);
      const allowed = new Set((usesLegacy(principal) ? rights(principal).filter(a => checked.includes(a.store) && a.status !== 'disconnected') : selected).map(a => a.store));
      return local(principal, selected, [], { allowed }).call(params);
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
    if (usesLegacy(principal) && (!catalogRequest || !personalShufersal || rights(principal).some(row => checked.includes(row.store) &&
        !saved.some(a => a.store === row.store) && !failures.has(row.store)))) {
      try { legacy = await legacyBindings(saved.length === 1 ? saved[0].id : undefined); } catch (error) {
        if (name && name !== INFO && name !== PRICE_HISTORY_TOOL.name) throw error;
      }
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
    const missing = new Map();
    if (catalogRequest) for (const store of checked) {
      if (args.source?.store === store || failures.has(store) || scope.some(account => account.store === store)) continue;
      const status = missingConnection(principal, store);
      if (status) missing.set(store, status);
    }
    if (wanted.some(id => !failures.has(id) && !missing.has(id) && !scope.some(account => account.store === id))) throw routeError('FORBIDDEN');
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
      const listed = await local(principal, ready.map(entry => entry.account), legacy).list();
      const writes = ready.filter(({ account, tools }) => account.write && tools.some(t => t.name === ADD_BASKET_TOOL.name)).map(row => row.account);
      return { tools: [...listed.tools.filter(t => localNames.includes(t.name) || (ready.length && catalogNames.includes(t.name))),
        SCOPED_ACCOUNT_TOOL, listAccountsTool, ...(readOnly(principal) ? [] : [selectAccountTool]),
        ...ready.flatMap(({ account, tools }) => tools.filter(t => t.name !== ADD_BASKET_TOOL.name && (!routedOwnerOnly(t.name) || account.manage) &&
          (account.write || (t.annotations?.readOnlyHint === true && routedRead(account.store, t.name)))).map(t => scopedTool(t, { explicit: account.explicit, write: !routedRead(account.store, t.name) }))),
        ...(writes.length ? [basketWriteTool(writes)] : []),
        ...(cartChanges ? cartChangeTools(ready) : []),
      ] };
    }
    const ready = descriptor.flatMap(({ account, error, catalog, lookupScope }) => {
      try {
        if (error && !(catalog && catalogRequest)) throw routeError(error, account.id);
        return [{ ...verifyCurrent(principal, account, legacy), lookupScope }];
      } catch (error) {
        keepFailure(account.store, error);
        return [];
      }
    });
    if (!ready.length && failures.size === 1 && !missing.size) throw failures.values().next().value;
    for (const [store, status] of missing) failures.set(store, new StoreError(status.message, status.code));
    const answer = await local(principal, ready, legacy, { failures }).call(params);
    if (!catalogRequest || answer.isError) return answer;
    const statuses = await Promise.all([
      ...ready.map(async account => [account.store, await scopedStatus(principal, account, legacy, false)]),
      ...Array.from(failures, async ([store, error]) => {
        if (missing.has(store)) return [store, missingConnection(principal, store) ?? accountStatusView({ store }, { condition: 'unavailable' })];
        const account = scope.find(row => row.id === error.storeAccountId && row.store === store);
        const status = account && error.code === 'ACCOUNT_RECONNECT_REQUIRED' ? await scopedStatus(principal, account, legacy, false, true) :
          failureStatus(principal, store, error);
        return [store, status];
      }),
    ]);
    const accountStatuses = Object.fromEntries(statuses);
    for (const account of ready) verifyCurrent(principal, account, legacy);
    const body = cartJson(answer);
    for (const store of missing.keys()) body.stores[store].code = accountStatuses[store].code;
    delete body.accountWarnings;
    const warnings = accountWarnings(accountStatuses);
    return result({ ...body, accountStatuses, ...(warnings.length && { accountWarnings: warnings }) });
  };
}
