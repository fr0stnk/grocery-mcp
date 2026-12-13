import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { catalogLookup, LOOKUP_HEADER, LOOKUP_VERSION } from './catalog-lookup.js';
import { CATALOG_PATH, CATALOG_STORES, MAX_BODY, listenPort, tailnetAddress, validBatch } from './catalog-rpc.js';
import { createLimiter, SearchCache } from './cache.js';
import { CART_PATH, MAX_CART_BODY, isCartToolResult, validateCartRpc } from './cart-rpc.js';
import { createStores } from './config.js';
import { createDelivery } from './delivery.js';
import { BUILD } from './version.js';

const READ_TOOLS = new Set(['shufersal_search_products', 'rami_levy_search_products', 'account_status']);
const BODY_TYPE = 'application/json';

function send(res, status, body) {
  res.writeHead(status, { 'content-type': BODY_TYPE, 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) {
      req.resume();
      return { status: 413 };
    }
    chunks.push(chunk);
  }
  try {
    return { value: JSON.parse(Buffer.concat(chunks)) };
  } catch {
    return { status: 400 };
  }
}

function accountSummary(body) {
  const warnings = [];
  const stores = Object.fromEntries(CATALOG_STORES.map(store => {
    const entry = body.stores?.[store];
    const state = ['ok', 'rejected'].includes(entry?.state) ? entry.state : 'unknown';
    if (state !== 'ok') warnings.push(store + (state === 'unknown' ? ' login status unavailable' : ' login requires attention on Pi'));
    return [store, { state, loggedIn: state === 'unknown' ? null : state === 'ok' }];
  }));
  return { stores, warnings };
}

export function createPiOperations(env, { fetcher = fetch, makeStores = createStores, makeDelivery = createDelivery } = {}) {
  const loopback = 'http://127.0.0.1:' + listenPort(env.GROCERY_PI_MCP_PORT ?? '8791');
  const cartEnabled = env.GROCERY_SENTINEL_RAMI_CART === '1';
  async function callPi(name, args, timeout) {
    const res = await fetcher(loopback + '/mcp', {
      method: 'POST',
      headers: { 'content-type': BODY_TYPE, accept: 'application/json, text/event-stream' },
      signal: AbortSignal.timeout(timeout),
      redirect: 'error',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    if (!res.ok) throw new Error('Pi MCP call failed');
    const { result } = await res.json();
    return result;
  }
  async function localTool(name, args = {}) {
    if (!READ_TOOLS.has(name)) throw new Error('Unsupported local tool');
    const result = await callPi(name, args, 25_000);
    if (!result || result.isError) throw new Error('Pi MCP read failed');
    return result;
  }

  const stores = new Map(makeStores({ ...env, GROCERY_STORES: CATALOG_STORES.join(',') }, { warn: () => {} }).map(store => {
    store.callTool = (name, args) => localTool(store.exposedName(name), args);
    return [store.id, store];
  }));
  const cache = new SearchCache({ ttlMs: 0, emptyTtlMs: 0, staleMs: 0, maxEntries: 0 });
  const delivery = makeDelivery(env);
  async function health() {
    let upstream = false;
    try {
      const res = await fetcher(loopback + '/health', { signal: AbortSignal.timeout(1_000), redirect: 'error' });
      upstream = res.ok && (await res.json()).ok === true;
    } catch {
      // The gateway is still listening while the regular Pi MCP restarts.
    }
    return { version: BUILD.version, commit: BUILD.commit, upstream, ...(cartEnabled ? { ramiCart: true } : {}) };
  }
  return {
    health,
    accounts: async () => accountSummary(JSON.parse((await localTool('account_status')).content[0].text)),
    delivery: ({ store }) => delivery(store),
    lookup: ({ store, query }, lookupVersion) => catalogLookup(stores.get(store), { query, lookupVersion }, { cache, timeoutMs: 26_000 }),
    ...(cartEnabled ? { addCart: async (args) => {
      const result = await callPi('add_basket_to_cart', args, 115_000);
      if (!isCartToolResult(result)) throw new Error('Pi MCP cart reply was invalid');
      return result;
    } } : {}),
  };
}

export function startPiGateway({ host, port, peer, operations, batchTimeout = 32_000 }) {
  const limit = createLimiter(8);
  let active = 0;
  let cartActive = 0;
  async function handleCart(req, res) {
    if (cartActive >= 4) return send(res, 429, { error: 'CART_GATEWAY_BUSY' });
    ++cartActive;
    try {
      const { value, status } = await readJson(req, MAX_CART_BODY);
      if (status) return send(res, status, { error: 'INVALID_CART_REQUEST' });
      try {
        validateCartRpc(value);
      } catch {
        return send(res, 400, { error: 'INVALID_CART_REQUEST' });
      }
      // Keep waiting for Pi even when Sentinel disconnects so the journal can finish.
      send(res, 200, await operations.addCart(value));
    } catch {
      if (!res.headersSent) send(res, 502, { error: 'CART_SYNC_UNCONFIRMED' });
    } finally {
      --cartActive;
    }
  }
  const server = http.createServer({ requestTimeout: 5_000, headersTimeout: 5_000, connectionsCheckingInterval: 1_000 }, async (req, res) => {
    if (req.socket.remoteAddress !== peer || req.headers.host !== host + ':' + server.address().port) return send(res, 403, { error: 'PEER_DENIED' });
    const cart = req.url === CART_PATH && operations.addCart;
    if ((!cart && req.url !== CATALOG_PATH) || req.method !== 'POST') return send(res, 404, { error: 'CATALOG_ONLY' });
    if (req.headers['content-type'] !== BODY_TYPE) return send(res, 415, { error: 'JSON_REQUIRED' });
    if (cart) return handleCart(req, res);
    if (active >= 4) return send(res, 503, { error: 'GATEWAY_BUSY' });
    ++active;
    let timer;
    try {
      const { value: ops, status } = await readJson(req, MAX_BODY);
      if (status || !validBatch(ops)) return send(res, status ?? 400, { error: 'INVALID_BATCH' });
      let expired = false;
      timer = setTimeout(() => {
        expired = true;
        send(res, 504, { error: 'BATCH_TIMED_OUT' });
      }, batchTimeout);
      const results = await Promise.all(ops.map(op => limit(async () => {
        if (!expired) {
          try {
            const lookupVersion = req.headers[LOOKUP_HEADER] === String(LOOKUP_VERSION) ? LOOKUP_VERSION : undefined;
            return { ok: true, value: await operations[op.kind](op, lookupVersion) };
          } catch {
            // Adapter replies and exceptions may contain credentials or account data.
          }
        }
        return { ok: false, error: 'STORE_UNAVAILABLE' };
      })));
      if (!expired) send(res, 200, results);
    } catch {
      if (!res.headersSent) send(res, 400, { error: 'INVALID_BATCH' });
    } finally {
      clearTimeout(timer);
      --active;
    }
  });
  server.maxConnections = 32;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

export async function runPiGateway(env) {
  const host = tailnetAddress(env.GROCERY_PI_ADDRESS);
  const peer = tailnetAddress(env.GROCERY_SENTINEL_ADDRESS);
  const port = listenPort(env.GROCERY_GATEWAY_PORT);
  if (host === peer) throw new Error('Pi and Sentinel addresses must differ');
  await startPiGateway({ host, port, peer, operations: createPiOperations(env) });
  console.log('[grocery] Pi catalog gateway ready', BUILD.commit);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runPiGateway(process.env);
