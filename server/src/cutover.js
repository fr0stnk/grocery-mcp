import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { AccountMonitor, ACCOUNT_TOOL } from './accounts.js';
import { buildInstructions, createGroceryServer, forwardedTools } from './app.js';
import { BASKET_TOOL } from './basket.js';
import { catalogLookup, LOOKUP_VERSION, lookupScope, peerCacheKey, remoteSearch } from './catalog-lookup.js';
import { MAX_QUERY } from './catalog-rpc.js';
import { STORE_DEFS } from './config.js';
import { cartErrorResult } from './db/cart-syncs.js';
import { REGISTERED_ROLE, ROLES } from './db/identities.js';
import { LOCAL_OWNER_SUB, recordAudit, storeAccountsFor } from './db/people.js';
import { DbPreferenceStore } from './db/preferences.js';
import { PRICE_HISTORY_TOOL } from './history.js';
import { StoreError } from './normalize.js';
import { ADD_BASKET_TOOL } from './order.js';
import { cartJson } from './rami-cart.js';
import { createSentinelStoreRouter } from './sentinel-store-routing.js';
import { FULL_VERSION } from './version.js';

const localNames = new Set(['server_info', PRICE_HISTORY_TOOL.name, 'list_preferences', 'save_preference', 'remove_preference']);
const catalogNames = new Set(['search_all_stores', BASKET_TOOL.name]);
const denied = () => new StoreError('Access denied for this user or store account.', 'FORBIDDEN');
const invalid = () => new StoreError('Invalid peer request.', 'INVALID_ARGUMENT');
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const isReadOnly = principal => principal.role === 'viewer' || principal.readOnly === true;

function actor(db, principal) {
  if (!plain(principal) || typeof principal.userId !== 'string' || !ROLES.includes(principal.role)) throw denied();
  const user = db.prepare('SELECT idp_sub, disabled_at, email, public_registration FROM users WHERE id = ?').get(principal.userId);
  if (!user || user.disabled_at || (user.idp_sub === LOCAL_OWNER_SUB) !== (principal.role === 'owner') ||
      Boolean(user.public_registration) !== (principal.role === REGISTERED_ROLE)) throw denied();
  return user;
}

function scopeFor(db, principal) {
  return storeAccountsFor(db, principal.userId).filter(a => a.status !== 'disconnected').map(({ id, store, role }) => ({
    id, store, write: role !== 'viewer' && !isReadOnly(principal),
  }));
}

async function invoke(server, params) {
  const client = new Client({ name: 'grocery-internal', version: FULL_VERSION });
  const [left, right] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(right);
    await client.connect(left);
    return params ? await client.callTool(params, undefined, { timeout: 122_000 }) : await client.listTools();
  } finally {
    await client.close();
    await server.close();
  }
}

function requestParams(request) {
  if (!plain(request.params) || typeof request.params.name !== 'string' || !plain(request.params.arguments ?? {})) throw invalid();
  return { name: request.params.name, arguments: request.params.arguments ?? {} };
}

export function createPiPeerDispatcher({ db, stores, members, cartJournal, cartExecutor, delivery, monitor, history, readOnly = false }) {
  return async request => {
    if (!plain(request) || !Array.isArray(request.scope)) throw invalid();
    const { principal } = request;
    const user = actor(db, principal);
    if (principal.role !== 'owner' && members?.get(user.email?.toLowerCase().trim()) !== principal.role) throw denied();
    const ownScope = scopeFor(db, principal);
    const grants = new Map();
    for (const s of stores) {
      const a = ownScope.find(a => a.store === s.id && a.id === s.storeAccountId);
      const projected = request.scope.find(p => p?.id === a?.id && p?.store === s.id);
      if (a && projected) grants.set(s.id, { ...a, write: !readOnly && a.write && projected.write === true, lookupScope: lookupScope(s) });
    }
    const allowed = stores.filter(s => grants.has(s.id));
    const tools = [];
    for (const s of allowed) {
      tools.push(...[...forwardedTools([s], { readOnly: !grants.get(s.id).write }).values()].map(route => route.listed));
    }
    const writable = [...grants.values()].filter(a => a.write).map(a => a.store);
    if (writable.length) tools.push({
      ...ADD_BASKET_TOOL,
      inputSchema: { ...ADD_BASKET_TOOL.inputSchema, properties: {
      ...ADD_BASKET_TOOL.inputSchema.properties, store: { type: 'string', enum: ADD_BASKET_TOOL.inputSchema.properties.store.enum.filter(store => writable.includes(store)) },
      } },
    });
    tools.push(ACCOUNT_TOOL);

    if (request.op === 'list') return { tools, scope: [...grants.values()] };
    if (request.op === 'lookup' || request.op === 'delivery') {
      const s = allowed.find(s => s.id === request.store);
      if (!s) throw denied();
      if (request.op === 'delivery') return delivery(s.id);
      if (typeof request.query !== 'string' || !request.query.trim() || request.query.length > MAX_QUERY) throw invalid();
      return catalogLookup(s, request);
    }
    if (request.op !== 'call') throw invalid();
    const params = requestParams(request);
    if (!tools.some(tool => tool.name === params.name)) throw denied();
    if (params.name === ADD_BASKET_TOOL.name && !writable.includes(params.arguments.store)) throw denied();

    const scopedMonitor = new AccountMonitor({ env: { GROCERY_ACCOUNT_HTTP: monitor?.accountPage } });
    if (grants.has('rami-levy')) scopedMonitor.ramiTokenExpiry = monitor?.ramiTokenExpiry;
    return invoke(createGroceryServer(allowed, {
      readOnly: readOnly || isReadOnly(principal), userId: principal.userId, cartJournal, cartExecutor,
      delivery, monitor: scopedMonitor, history,
    }), params);
  };
}

function accountPort(dispatch, principal, scope) {
  return (op, args = {}) => dispatch({ op, principal, scope, ...args });
}

function rejectStores(params, scope) {
  const args = params.arguments;
  const wanted = [...(Array.isArray(args.stores) ? args.stores : []), ...(args.source?.store ? [args.source.store] : [])];
  if (wanted.some(id => !scope.some(a => a.store === id))) throw denied();
}

function catalogStores(scope, send, connected, verifySearch) {
  return scope.map(({ id, store, lookupScope }) => ({
    id: store, label: STORE_DEFS[store].label, cacheKey: peerCacheKey({ id, store, lookupScope }), client: connected, tools: [],
    verifySearch,
    search: remoteSearch(query => send('lookup', { store, query, lookupVersion: LOOKUP_VERSION, lookupScope })),
    callTool: (name, args) => {
      const prefix = STORE_DEFS[store].toolPrefix;
      return send('call', { params: { name: name.startsWith(prefix) ? name : prefix + name, arguments: args } });
    },
  }));
}

export function createSentinelPeerDispatcher({ db, history, requestPi, accountRouting = false, accountOrigin, personalShufersal, now }) {
  const routed = accountRouting ? createSentinelStoreRouter({ db, history, requestPi, accountOrigin, personalShufersal, now }) : null;
  return async request => {
    if (!plain(request)) throw invalid();
    const { principal } = request;
    actor(db, principal);
    if (request.op !== 'call' && request.op !== 'list') throw invalid();
    const params = request.op === 'call' ? requestParams(request) : null;
    if (routed) return routed(principal, params);
    if (principal.role === REGISTERED_ROLE) throw denied();
    const localScope = scopeFor(db, principal);
    const send = accountPort(requestPi, principal, localScope);
    const here = params && localNames.has(params.name);
    let descriptor = { tools: [], scope: localScope };
    let online = false;
    if (!here || params.name === 'server_info') {
      try {
        descriptor = await send('list');
        online = true;
      } catch (error) {
        if (error.code !== 'PEER_UNAVAILABLE' || (params && params.name !== 'server_info')) throw error;
      }
    }
    const { tools, scope } = descriptor;
    // A grant may have changed while a descriptor or a catalog result was in flight.
    const verifyScope = () => {
      actor(db, principal);
      const grants = scopeFor(db, principal);
      if (scope.some(entry => !grants.some(a => a.id === entry.id && a.store === entry.store && (!entry.write || a.write)))) throw denied();
    };
    verifyScope();
    const scopedSend = accountPort(requestPi, principal, scope);

    if (params && !here && !catalogNames.has(params.name)) {
      if (!tools.some(tool => tool.name === params.name)) throw denied();
      const started = Date.now();
      const account = scope.find(a => params.name.startsWith(STORE_DEFS[a.store].toolPrefix)) ??
        scope.find(a => a.store === params.arguments.store);
      let outcome = 'unconfirmed';
      try {
        const result = await scopedSend('call', { params });
        outcome = result.isError || result.content?.some(part => part.type === 'text' && /"ok"\s*:\s*false/.test(part.text)) ? 'error' : 'ok';
        if (account?.store === 'rami-levy') {
          try {
            const cart = cartJson(result);
            if (['verified', 'partial', 'unverified'].includes(cart.verification)) outcome = cart.verification;
            if (cart.error?.code === 'CART_SYNC_UNKNOWN') outcome = 'unconfirmed';
          } catch { /* Forwarded tools can return plain text. */ }
        }
        return result;
      } finally {
        try {
          recordAudit(db, { userId: principal.userId, storeAccountId: account?.id, tool: params.name, outcome, durationMs: Date.now() - started });
        } catch {
          // An audit failure must not turn a confirmed cart write into an apparent failure.
        }
      }
    }
    if (params) rejectStores(params, scope);
    const allowedStores = new Set(scope.map(a => a.store));
    const limitedHistory = {
      now: history.now,
      rows: async query => {
        if (query.store && !allowedStores.has(query.store)) throw denied();
        return (await history.rows(query)).filter(row => allowedStores.has(row.store));
      },
    };
    const server = createGroceryServer(catalogStores(scope, scopedSend, online, verifyScope), {
      readOnly: isReadOnly(principal),
      userId: principal.userId,
      preferences: new DbPreferenceStore(db, principal.userId),
      history: limitedHistory,
      delivery: store => scopedSend('delivery', { store }),
      audit: ({ store, ...entry }) => recordAudit(db, {
        ...entry, userId: principal.userId, storeAccountId: scope.find(a => a.store === store)?.id ?? null,
      }),
    });
    const local = await invoke(server, params);
    verifyScope();
    if (params) return local;
    return { tools: [...local.tools.filter(t => localNames.has(t.name) || (online && catalogNames.has(t.name))), ...tools] };
  };
}

/** Use this only after Pi's existing entry point has authenticated the caller. */
export function createSentinelRelay(principal, requestSentinel, requestId) {
  const identity = { userId: principal.userId, role: principal.role, ...(principal.readOnly === true ? { readOnly: true } : {}) };
  const context = { principal: identity, ...(requestId && { requestId }) };
  const server = new Server({ name: 'grocery-mcp', version: FULL_VERSION }, {
    capabilities: { tools: {} }, instructions: buildInstructions([], { readOnly: isReadOnly(identity) }),
  });
  server.setRequestHandler(ListToolsRequestSchema, () => requestSentinel({ op: 'list', ...context }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      return await requestSentinel({ op: 'call', ...context, params });
    } catch (error) {
      return cartErrorResult(error);
    }
  });
  return server;
}
