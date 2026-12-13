#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AccountMonitor } from './accounts.js';
import { createTokenVerifier, oauthConfig } from './auth.js';
import { createGroceryServer } from './app.js';
import { createStores } from './config.js';
import { createPiPeerDispatcher, createSentinelRelay } from './cutover.js';
import { createRemoteAccountHealth, createRemoteProfileStore, createRemoteSignIn } from './cutover-accounts.js';
import { createDelivery } from './delivery.js';
import { PreferenceStore } from './preferences.js';
import { bootstrap } from './db/bootstrap.js';
import { centralWriteStatus, hasCentralWriteGuard } from './db/central-write-guard.js';
import { databaseFile, openDatabase } from './db/database.js';
import { createCartJournal } from './db/cart-syncs.js';
import { knownIdentity, parseMembers, signIn } from './db/identities.js';
import { loadPiStoreBindings, recordAudit } from './db/people.js';
import { DbPreferenceStore } from './db/preferences.js';
import { createVault } from './db/vault.js';
import { loadSession, refreshSession } from './db/sessions.js';
import { jarExpiry, readCookieJar, writeCookieJar } from './shufersal-session.js';
import { StoreError } from './normalize.js';
import { tokenExpiry } from './accounts.js';
import { createPeerClient, readPeerConfig, startPeer } from './peer.js';
import { createPiShufersal } from './pi-shufersal.js';
import { createPiStoreBindings } from './pi-store-bindings.js';
import { createPiStoreRouter } from './pi-store-routing.js';
import { personalShufersalEnabled } from './shufersal-login-contract.js';
import { startAccountServer } from './web/account.js';
import { httpsUrl } from './web/browser-oidc.js';
import { startPiShufersalLogin } from './web/pi-shufersal-login.js';
import { PriceHistory, startTracker } from './history.js';
import { recordSearchesWith, searchStore } from './search.js';
import { parseListen, startHttpServer } from './http.js';
import { createLoggedStdio } from './mcp-stdio-log.js';
import { withMcpRequestId } from './mcp-request-log.js';
import { withTimeout } from './stores.js';
import { BUILD, FULL_VERSION } from './version.js';

const STARTUP_TIMEOUT_MS = 40_000;
/** How a saved store session becomes that adapter's environment. */
const SESSION_ENV = {
  'rami-levy': (s) => ({
    RAMI_LEVY_BEARER_TOKEN: s.bearerToken,
    RAMI_LEVY_ECOM_TOKEN: s.ecomToken,
    RAMI_LEVY_USER_AGENT: s.userAgent,
    ...(s.cookie ? { RAMI_LEVY_COOKIE: s.cookie } : {}),
  }),
};
const log = (message) => process.stderr.write(`[grocery] ${message}\n`);

const readOnly = /^(1|true|yes)$/i.test(process.env.GROCERY_READ_ONLY ?? '');
const httpListen = process.env.GROCERY_HTTP ? parseListen(process.env.GROCERY_HTTP) : null;
const stores = createStores();
// The Shufersal adapter's host-only login tool, used by the account page; never forwarded to clients.
const STORE_ENV = { shufersal: { SHUFERSAL_PASSWORD_TOOL: '1' } };
for (const s of stores) Object.assign(s.env, STORE_ENV[s.id] ?? {});
const monitor = new AccountMonitor();
const delivery = createDelivery(process.env);
// Fails at startup when sign-in is half configured, rather than serving the public listener without it.
const oauth = oauthConfig(process.env);
const peer = readPeerConfig(process.env, 'pi');
const routeSentinel = process.env.GROCERY_SENTINEL_BACKEND === '1';
if (routeSentinel && (!peer || !oauth || !httpListen)) throw new Error('The Sentinel backend requires the signed-in HTTP entry point and a private peer');
const accountRouting = process.env.GROCERY_STORE_ACCOUNT_ROUTING === '1';
if (accountRouting && !routeSentinel) throw new Error('Store account routing requires the Sentinel backend on Pi');
const enablePersonalShufersal = personalShufersalEnabled(process.env);
const loginPort = Number(process.env.GROCERY_SHUFERSAL_LOGIN_PORT ?? '18998');
const loginOrigin = enablePersonalShufersal ? httpsUrl(process.env.GROCERY_PERSONAL_ACCOUNT_ORIGIN, 'GROCERY_PERSONAL_ACCOUNT_ORIGIN') : null;
if (enablePersonalShufersal && (!accountRouting || readOnly || loginOrigin.pathname !== '/' || !Number.isInteger(loginPort) || loginPort < 1024 || loginPort > 65535)) {
  throw new Error('Personal Shufersal needs Pi store routing, a writable server, an HTTPS origin and a private login port');
}
const preserveLegacyOwner = process.env.GROCERY_SENTINEL_LEGACY_OWNER === '1';
if (preserveLegacyOwner && (!routeSentinel || httpListen.host !== '127.0.0.1')) {
  throw new Error('The legacy owner relay requires the Sentinel backend and IPv4 loopback');
}
const requestSentinel = routeSentinel ? createPeerClient(peer) : null;
const requestSentinelAccount = routeSentinel ? createPeerClient({ ...peer, timeoutMs: 8000 }) : null;
const historyOff = routeSentinel || /^(0|false|no|off)$/i.test(process.env.GROCERY_PRICE_HISTORY ?? '');
const members = oauth || peer ? parseMembers(process.env.GROCERY_OAUTH_USERS) : null;

// The database holds people, store accounts, preferences, prices and the audit
// log. If it cannot be opened, the server still runs on the older files.
let preferences = new PreferenceStore();
let history = historyOff ? null : new PriceHistory();
let audit = () => {};
let auditFor = () => audit;
let people = null;
let cartJournal = null;
let storeBindings = null;
let personalShufersal = null;
let guardedSource = false;
try {
  const file = databaseFile();
  const db = await openDatabase(file);
  guardedSource = hasCentralWriteGuard(db);
  if (routeSentinel ? !centralWriteStatus(db).locked : guardedSource) {
    throw new Error('The Pi central write guard and Sentinel backend must be enabled together');
  }
  const storeIds = stores.map(s => s.id);
  const { owner, accounts } = routeSentinel
    ? loadPiStoreBindings(db, storeIds)
    : bootstrap(db, { storeIds, dataDir: path.dirname(file), log });
  const accountOf = new Map(accounts.map((a) => [a.store, a.id]));
  for (const store of stores) store.storeAccountId = accountOf.get(store.id);
  cartJournal = createCartJournal(db, file);
  if (!routeSentinel) {
    preferences = new DbPreferenceStore(db, owner.id);
    history = historyOff ? null : new PriceHistory(undefined, { db });
    auditFor = (userId) => ({ tool, store, outcome, durationMs, details }) =>
      recordAudit(db, { userId, storeAccountId: accountOf.get(store) ?? null, tool, outcome, durationMs, details });
    audit = auditFor(owner.id);
  }
  people = { db, ownerId: owner.id };
  const vault = createVault();
  if (accountRouting) {
    if (!vault.available) throw new Error('Store account routing on Pi requires a master key');
    storeBindings = createPiStoreBindings({ db, file, stores, vault, cartJournal, delivery, monitor, temporaryShufersalSessions: enablePersonalShufersal });
    if (enablePersonalShufersal) personalShufersal = createPiShufersal({ bindings: storeBindings, vault, requestSentinel: requestSentinelAccount });
  }
  log(`database ${file}: ${accounts.length} store accounts${vault.available ? `, master key v${vault.keyVersion}` : ', no master key yet (GROCERY_MASTER_KEY)'}`);

  // A store login saved on the account page replaces the one from .env for that
  // store's adapter. Adapters read their environment when they start, so a
  // change closes the adapter and the next call starts it with the new login.
  // Shufersal's session is the adapter's cookie file. The vault restores it only
  // when it is missing (a fresh volume): the adapter renews cookies in the file,
  // so the file is never overwritten by an older copy; it is copied back instead.
  const cookieFile = process.env.SHUFERSAL_COOKIE_FILE;
  const applySession = (storeId, { disconnected = false } = {}) => {
    const store = stores.find((s) => s.id === storeId);
    const account = accounts.find((a) => a.store === storeId);
    if (!store || !account || !vault.available) return false;
    const session = loadSession(db, vault, account.id);
    if (storeId === 'shufersal' && cookieFile) {
      if (session && !readCookieJar(cookieFile)) writeCookieJar(cookieFile, session);
      if (!session && disconnected) fs.rmSync(cookieFile, { force: true });
      return Boolean(session);
    }
    if (!SESSION_ENV[storeId]) return false;
    store.env = { ...process.env, ...(STORE_ENV[storeId] ?? {}), ...(session ? SESSION_ENV[storeId](session) : {}) };
    if (storeId === 'rami-levy') monitor.ramiTokenExpiry = tokenExpiry(store.env.RAMI_LEVY_ECOM_TOKEN);
    return Boolean(session);
  };

  // Logs Shufersal in with a password typed on the account page; only the cookie jar is returned.
  const connectShufersal = async (username, password) => {
    const store = stores.find((s) => s.id === 'shufersal');
    if (!store || !cookieFile) throw new StoreError('Shufersal is not configured on this server', 'STORE_UNAVAILABLE');
    const result = await store.callTool('login_with_password', { username, password }, 90_000);
    const text = (result.content ?? []).map((c) => c.text ?? '').join('\n');
    if (result.isError) throw new StoreError(`Shufersal did not accept the login: ${text.slice(0, 200)}`, 'LOGIN_REJECTED');
    const jar = readCookieJar(cookieFile);
    if (!jar) throw new StoreError('Shufersal logged in but no session was saved; try again', 'STORE_ERROR');
    return { session: jar, expiresAt: jarExpiry(jar) };
  };

  // Copy cookies the adapter renewed back into the vault, so a lost volume can be restored.
  const shufersalAccount = accounts.find((a) => a.store === 'shufersal');
  if (shufersalAccount && cookieFile && httpListen) {
    let synced = 0;
    const timer = setInterval(() => {
      try {
        const mtime = fs.statSync(cookieFile).mtimeMs;
        const jar = mtime > synced && readCookieJar(cookieFile);
        if (jar && loadSession(db, vault, shufersalAccount.id)) refreshSession(db, vault, shufersalAccount.id, jar);
        synced = mtime;
      } catch {
        // No cookie file yet; nothing to copy.
      }
    }, 10 * 60_000);
    timer.unref();
  }
  for (const s of stores) if (applySession(s.id)) log(`${s.id}: using the login saved on the account page`);

  if (process.env.GROCERY_ACCOUNT_HTTP && httpListen) {
    // Logins are managed on the account page, so the adapter's own description of its login tool would mislead.
    const shufersalStore = stores.find((s) => s.id === 'shufersal');
    if (shufersalStore) {
      shufersalStore.descriptions = {
        login:
          'Re-checks the Shufersal session that the owner connected on the server\'s account page. It cannot log in with a password or open a browser. ' +
          'If Shufersal is not signed in or the login was rejected, ask the owner to connect Shufersal again on the account page (/account).',
      };
    }
    const { host, port } = parseListen(process.env.GROCERY_ACCOUNT_HTTP);
    await startAccountServer({
      host, port, db, vault, ownerId: owner.id, log,
      profiles: requestSentinelAccount ? createRemoteProfileStore(requestSentinelAccount, owner.id) : undefined,
      extraHosts: (process.env.GROCERY_ACCOUNT_HOSTS ?? '').split(','),
      connectShufersal,
      csrfSecret: process.env.GROCERY_MASTER_KEY ? crypto.createHmac('sha256', process.env.GROCERY_MASTER_KEY).update('grocery account page csrf v1').digest() : null,
      onSessionChange: (storeId) => {
        applySession(storeId, { disconnected: true });
        const store = stores.find((s) => s.id === storeId);
        if (store) {
          store.cacheKey = crypto.randomUUID();
          void store.close();
        }
        log(`${storeId}: login changed on the account page; the adapter restarts on its next call`);
      },
    });
  }
} catch (error) {
  if (routeSentinel || guardedSource) throw error;
  log(`database unavailable, using the preferences and price files: ${error.message}`);
}
if (history) recordSearchesWith((items, observation) => history.record(items, observation));

// Start the adapters before serving, so their tools and instructions are
// known. A store that fails here is retried on its next use.
await withTimeout(
  Promise.allSettled(stores.map((s) => s.listTools().catch((e) => log(e.message)))),
  STARTUP_TIMEOUT_MS,
  'store startup timed out',
).catch((e) => log(e.message));

let shuttingDown = false;
let stdioTransport;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  await Promise.allSettled([...stores.map((s) => s.close()), storeBindings?.close(), stdioTransport?.close()]);
  process.exit(code);
}
process.on('SIGINT', () => void shutdown(130));
process.on('SIGTERM', () => void shutdown(143));

if (peer) {
  if (!people || !cartJournal) throw new Error('The private Pi peer needs the cart journal database');
  const dispatch = storeBindings ? createPiStoreRouter({ bindings: storeBindings, history, readOnly }) :
    createPiPeerDispatcher({ db: people.db, stores, members, cartJournal, delivery, monitor, history, readOnly });
  await startPeer(peer, request => withMcpRequestId(request?.requestId,
    () => (personalShufersal?.operations.get(request?.op) ?? dispatch)(request)));
  if (personalShufersal) await startPiShufersalLogin({ origin: loginOrigin, port: loginPort, submit: personalShufersal.submit });
}
if (httpListen) {
  const makeLoopbackServer = preserveLegacyOwner
    ? (_principal, requestId) => createSentinelRelay({ userId: people.ownerId, role: 'owner', readOnly }, requestSentinel, requestId)
    : () => createGroceryServer(stores, {
    readOnly, log, preferences, monitor, history, audit, delivery, cartJournal, userId: people?.ownerId,
    });
  await startHttpServer({
    ...httpListen, makeServer: makeLoopbackServer, log,
    unavailable: routeSentinel && !preserveLegacyOwner ? 'This MCP ingress requires a trusted user binding for Sentinel.' : null,
  });
  if (oauth && !people) log('sign-in is configured but the database is unavailable, so the public listener is not started');
  else if (oauth) {
    const verify = createTokenVerifier({ issuer: oauth.issuer, audience: oauth.audience });
    const { db, ownerId } = people;
    await startHttpServer({
      ...parseListen(oauth.listen),
      extraHosts: [oauth.publicHost],
      health: requestSentinelAccount ? createRemoteAccountHealth(requestSentinelAccount, ownerId, oauth.issuer) : null,
      auth: {
        config: oauth,
        authenticate: requestSentinelAccount
          ? createRemoteSignIn({ request: requestSentinelAccount, ownerId, issuer: oauth.issuer, verify })
          : async (token) => {
            const claims = await verify(token);
            const email = knownIdentity(db, oauth.issuer, claims.sub) ? null : await verify.email(token, claims);
            return signIn(db, { issuer: oauth.issuer, subject: claims.sub, email }, { ownerId, ownerEmail: process.env.GROCERY_OWNER_EMAIL, members });
          },
      },
      makeServer: (who, requestId) => requestSentinel ? createSentinelRelay(readOnly ? { ...who, readOnly: true } : who, requestSentinel, requestId) : createGroceryServer(stores, {
        readOnly: readOnly || who.role === 'viewer',
        log,
        preferences: new DbPreferenceStore(db, who.userId),
        monitor,
        history,
        audit: auditFor(who.userId),
        delivery,
        cartJournal,
        userId: who.userId,
      }),
      log: (m) => log(`public: ${m}`),
    });
  }
  // Only the long-running server tracks prices; one-shot stdio runs just record what they search.
  if (history) startTracker({ preferences, stores, search: (store, q) => searchStore(store, q), log });
} else {
  const server = createGroceryServer(stores, { readOnly, log, preferences, monitor, history, audit, delivery, cartJournal, userId: people?.ownerId });
  server.onclose = () => void shutdown(0);
  // The SDK's stdio transport does not close on end of input, and the child
  // adapters' pipes would keep this process alive after the client leaves.
  process.stdin.on('end', () => void shutdown(0));
  stdioTransport = createLoggedStdio('stdio');
  await server.connect(stdioTransport);
}

const summary = stores.map((s) => `${s.id}=${s.tools ? `${s.tools.length} tools` : 'unavailable'}`).join(', ');
log(`ready ${FULL_VERSION}${BUILD.buildDate ? ` built ${BUILD.buildDate}` : ''}${readOnly ? ' (read-only)' : ''}: ${summary}`);
