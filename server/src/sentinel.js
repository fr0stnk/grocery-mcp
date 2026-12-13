import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AccountMonitor } from './accounts.js';
import { createGroceryServer } from './app.js';
import { remoteSearch } from './catalog-lookup.js';
import { CATALOG_PATH, CATALOG_STORES, createCatalogClient, listenPort, tailnetAddress } from './catalog-rpc.js';
import { CART_PATH, createCartClient } from './cart-rpc.js';
import { STORE_DEFS } from './config.js';
import { createSentinelPeerDispatcher } from './cutover.js';
import { configuredAccountOrigin } from './store-account-status.js';
import { createSentinelAccountOperations } from './cutover-accounts.js';
import { bootstrap } from './db/bootstrap.js';
import { openCartChanges } from './db/cart-changes.js';
import { hasCentralWriteGuard } from './db/central-write-guard.js';
import { databaseFile, openDatabase } from './db/database.js';
import { DbPreferenceStore } from './db/preferences.js';
import { PriceHistory } from './history.js';
import { startHttpServer } from './http.js';
import { currentMcpRequestId, logSentinelDispatch, mcpRequestLogEnabled } from './mcp-request-log.js';
import { createPeerClient, readPeerConfig, startPeer } from './peer.js';
import { createShufersalPermitVerifier } from './sentinel-shufersal.js';
import { LOGIN_OPERATIONS, personalShufersalEnabled } from './shufersal-login-contract.js';
import { recordSearchesWith } from './search.js';

export async function startSentinel({ port, file, catalog, remoteCart = null, requestLog }) {
  const db = await openDatabase(file);
  try {
    const { owner } = bootstrap(db, { env: {}, storeIds: [], dataDir: path.dirname(file) });
    const preferences = new DbPreferenceStore(db, owner.id);
    const history = new PriceHistory(undefined, { db });
    const stores = CATALOG_STORES.map(id => ({
      id, label: STORE_DEFS[id].label, tools: [], cacheKey: 'gateway:' + randomUUID(),
      get client() { return catalog.connected; },
      search: remoteSearch(query => catalog.request({ kind: 'lookup', store: id, query })),
    }));
    const monitor = new AccountMonitor({ env: {} });
    monitor.status = async () => {
      try {
        return await catalog.request({ kind: 'accounts' });
      } catch {
        return {
          stores: Object.fromEntries(stores.map(({ id }) => [id, { state: 'unknown', loggedIn: null }])),
          warnings: ['Pi account status unavailable'],
        };
      }
    };
    const server = await startHttpServer({
      host: '127.0.0.1', port, ingress: 'private', requestLog,
      makeServer: () => createGroceryServer(stores, {
        readOnly: true, catalogOnly: true, monitor, preferences, history, remoteCart,
        delivery: store => catalog.request({ kind: 'delivery', store }),
      }),
      health: async () => {
        let sqlite;
        try {
          const { version } = db.prepare('SELECT max(version) AS version FROM schema_migrations').get();
          sqlite = { ok: true, journalMode: db.prepare('PRAGMA journal_mode').get().journal_mode, migration: version };
        } catch {
          sqlite = { ok: false };
        }
        return { ok: sqlite.ok, mcp: true, sqlite, pi: await catalog.health(), ...(remoteCart ? { ramiCart: true } : {}) };
      },
    });
    recordSearchesWith((items, observation) => history.record(items, observation));
    server.on('close', () => {
      recordSearchesWith(null);
      db.close();
    });
    return server;
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function startSentinelPeer({ file, peer, requestPi = createPeerClient(peer), env = {}, now = Date.now, requestLog }) {
  const db = await openDatabase(file);
  const history = new PriceHistory(undefined, { db });
  let cartChanges;
  try {
    if (hasCentralWriteGuard(db)) throw new Error('The Sentinel cutover database is protected against central writes');
    const accounts = createSentinelAccountOperations(db, env);
    const accountRouting = env.GROCERY_STORE_ACCOUNT_ROUTING === '1';
    if (env.GROCERY_CART_CHANGES_V1 === '1') {
      if (!accountRouting) throw new Error('Versioned cart changes require store account routing');
      cartChanges = openCartChanges(file);
    }
    const personalShufersal = personalShufersalEnabled(env);
    if (personalShufersal && !accountRouting) throw new Error('Personal Shufersal requires Sentinel store routing');
    const authorizeLogin = personalShufersal ? createShufersalPermitVerifier(db) : null;
    const accountOrigin = accountRouting ? configuredAccountOrigin(env.GROCERY_PERSONAL_ACCOUNT_ORIGIN) : null;
    const correlatedPi = request => {
      const requestId = currentMcpRequestId();
      return requestPi(requestId && request.op === 'call' ? { ...request, requestId } : request);
    };
    const dispatchTools = createSentinelPeerDispatcher({ db, history, requestPi: correlatedPi, accountRouting, accountOrigin, personalShufersal, now, cartChanges });
    const traceOptions = { enabled: mcpRequestLogEnabled(env), ...requestLog };
    const server = await startPeer(peer, request => {
      if (authorizeLogin && request?.op === LOGIN_OPERATIONS.authorize) return authorizeLogin(request);
      const account = accounts.get(request?.op);
      return account ? account(request) : logSentinelDispatch(request, dispatchTools, traceOptions);
    });
    recordSearchesWith((items, observation) => history.record(items, observation));
    server.on('close', () => {
      recordSearchesWith(null);
      cartChanges?.close();
      db.close();
    });
    return server;
  } catch (error) {
    cartChanges?.close();
    db.close();
    throw error;
  }
}

export async function runSentinel(env) {
  const peer = readPeerConfig(env, 'sentinel');
  if (peer) return startSentinelPeer({ file: databaseFile(env), peer, env });
  if (env.GROCERY_CART_CHANGES_V1 === '1') throw new Error('Versioned cart changes require store account routing');
  if (env.GROCERY_STORE_ACCOUNT_ROUTING === '1' || personalShufersalEnabled(env)) throw new Error('Store account routing requires the private Sentinel peer');
  const host = tailnetAddress(env.GROCERY_PI_ADDRESS);
  const gatewayPort = listenPort(env.GROCERY_GATEWAY_PORT);
  const port = listenPort(env.GROCERY_SENTINEL_PORT);
  const gateway = 'http://' + host + ':' + gatewayPort;
  const catalog = createCatalogClient(gateway + CATALOG_PATH);
  const remoteCart = env.GROCERY_SENTINEL_RAMI_CART === '1' ? createCartClient(gateway + CART_PATH) : null;
  await startSentinel({ port, file: databaseFile(env), catalog, remoteCart, requestLog: { enabled: mcpRequestLogEnabled(env) } });
  void catalog.health();
  console.log('[grocery] Sentinel MCP ready' + (remoteCart ? ' with Rami Levy cart additions through Pi' : ' in read-only mode'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runSentinel(process.env);
