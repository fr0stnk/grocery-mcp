import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStores } from '../../src/config.js';
import { centralWriteStatus } from '../../src/db/central-write-guard.js';
import { openDatabase } from '../../src/db/database.js';
import { loadPiStoreBindings } from '../../src/db/people.js';
import { createVault } from '../../src/db/vault.js';
import { createPeerClient, startPeer } from '../../src/peer.js';
import { createPiStoreBindings } from '../../src/pi-store-bindings.js';
import { createPiStoreRouter } from '../../src/pi-store-routing.js';
import { createPiShufersal, createShufersalCandidate } from '../../src/pi-shufersal.js';
import { startSentinelPeer } from '../../src/sentinel.js';
import { SHUFERSAL } from '../../src/shufersal-login-contract.js';
import { routeError } from '../../src/store-routing-contract.js';
import { startPiShufersalLogin } from '../../src/web/pi-shufersal-login.js';
import { fixtureAdapter, seedCart } from './store-routing-adapter.js';
import { credentials } from './peer-tls.js';

const host = '127.0.0.1';
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
const username = id => `synthetic-stage3-username-${id}`;
const password = id => `synthetic-stage3-password-${id}`;
export const wrong = id => password(id) + '-declined';

export async function shufersalRetailer() {
  const accounts = Object.fromEntries(['A', 'B', 'legacy', 'C'].map((id, i) => [id, {
    cart: { ['P_' + (100 + i)]: i + 2 }, logins: 0, reads: 0, writes: 0, candidateReads: 0, probes: 0, mode: 'ok',
  }]));
  const cookies = new Map();
  let sequence = 0;
  const makeJar = (id, { mode = 'ok', hold, seconds = 7200 + sequence * 3600 } = {}) => {
    const value = `synthetic-stage3-cookie-${id}-${++sequence}`;
    cookies.set(value, { id, mode, hold });
    return { cookies: [{ name: 'fixture-sid', value, domain: host, path: '/', expires: Math.floor(Date.now() / 1000) + seconds, secure: false }] };
  };
  const snapshots = id => {
    const { cart, logins, reads, writes, candidateReads } = accounts[id];
    return { cart: { ...cart }, logins, reads, writes, candidateReads };
  };
  const server = http.createServer(async (req, res) => {
    const json = (status, content, headers) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(content));
    if (req.url === '/login') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      const id = Object.keys(accounts).find(id => username(id) === form.get('username'));
      if (!id) return json(403, {});
      const account = accounts[id];
      account.logins++;
      if (account.mode === 'timeout') return;
      if (account.mode === 'reject' || form.get('password') !== password(id)) return json(403, {});
      const { mode, hold } = account;
      account.hold = null;
      return json(200, makeJar(id, { mode, hold }));
    }
    if (req.url === '/online/he/checkout/address/list') {
      const value = req.headers.cookie?.match(/(?:^|; )fixture-sid=([^;]+)/)?.[1];
      const account = accounts[cookies.get(value)?.id];
      if (!account) return json(401, {});
      account.probes++;
      if (account.statusMode === 'reject') return json(401, { diagnostic: value });
      if (account.statusMode === 'redirect') return res.writeHead(302, { location: '/online/he/login/' }).end();
      if (account.statusMode === 'foreign_redirect') return res.writeHead(302, { location: 'https://example.invalid/login' }).end();
      if (account.statusMode === 'challenge') return json(403, {}, { 'cf-mitigated': 'challenge' });
      if (account.statusMode === 'empty') return json(200, []);
      if (account.statusMode === 'timeout') return;
      if (account.statusMode === 'reset') return req.socket.destroy();
      return json(200, [{ address: 'synthetic-stage5-address', diagnostic: value }]);
    }
    if (req.url.startsWith('/online/he/search/results?')) {
      return json(200, { results: [{ code: 'P_9000001', name: 'חלב 3%', price: { value: 7 }, stock: { stockLevelStatus: 'inStock' } }] });
    }
    if (req.url === '/read') {
      const found = cookies.get(req.headers['x-fixture-cookie']);
      if (!found) return json(403, {});
      const account = accounts[found.id];
      account.reads++;
      if (req.headers['x-fixture-candidate'] === 'yes') account.candidateReads++;
      else if (account.rotation) {
        const { hold } = account.rotation;
        account.rotation = null;
        if (hold) {
          hold.started.resolve();
          await hold.released.promise;
        }
        cookies.delete(req.headers['x-fixture-cookie']);
        return json(200, account.cart, { 'x-fixture-rotation': JSON.stringify(makeJar(found.id)) });
      }
      if (found.hold) {
        found.hold.started.resolve();
        await found.hold.released.promise;
      }
      return found.mode === 'bad_read' ? json(403, {}) : json(200, account.cart);
    }
    if (req.url === '/cart' && req.method === 'POST') {
      const found = cookies.get(req.headers['x-fixture-cookie']);
      if (!found || found.mode !== 'ok') return json(403, {});
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { operation, code, quantity } = JSON.parse(Buffer.concat(chunks));
      if (!/^P_\d+$/.test(code) || !['add', 'remove'].includes(operation) ||
        (operation === 'add' && (!Number.isInteger(quantity) || quantity <= 0))) return json(400, {});
      const account = accounts[found.id];
      if (operation === 'add') account.cart[code] = (account.cart[code] ?? 0) + quantity;
      else delete account.cart[code];
      account.writes++;
      return json(200, account.cart);
    }
    return json(404, {});
  });
  await new Promise(resolve => server.listen(0, host, resolve));
  return { origin: `http://${host}:${server.address().port}`, makeJar, snapshots, username, password,
    setup: (id, mode, hold = null) => Object.assign(accounts[id], { mode, hold }),
    statusMode: (id, statusMode) => { accounts[id].statusMode = statusMode; },
    probes: id => accounts[id].probes,
    rotate: (id, hold = null) => { accounts[id].rotation = { hold }; },
    close: () => close(server), markers: ['synthetic-stage3-username-', 'synthetic-stage3-password-', 'synthetic-stage3-cookie-'] };
}

export async function shufersalStage({ env, origin, pi, piFile, folder }, { statusNow = Date.now, statusTimeoutMs, withRami = false, peerTimeoutMs = 4000 } = {}) {
  env.GROCERY_STORE_ACCOUNT_ROUTING = '1';
  env.GROCERY_PERSONAL_SHUFERSAL = '1';
  const vault = createVault(env);
  const tls = await credentials(folder);
  const fixture = await shufersalRetailer();
  const legacy = loadPiStoreBindings(pi, [SHUFERSAL]).accounts[0];
  const rami = withRami ? loadPiStoreBindings(pi, ['rami-levy']).accounts[0] : null;
  const legacyFile = path.join(path.dirname(piFile), 'legacy-shufersal.json');
  const storeEnv = { GROCERY_STORES: SHUFERSAL, GROCERY_SHUFERSAL_ENTRY: fileURLToPath(new URL('./shufersal-login-adapter.js', import.meta.url)),
    GROCERY_SHUFERSAL_ORIGIN: fixture.origin, SHUFERSAL_COOKIE_FILE: legacyFile,
    SHUFERSAL_USERNAME: fixture.username('legacy'), SHUFERSAL_PASSWORD: fixture.password('legacy') };
  let runtime;
  let offline = false;
  let nextRegistry;
  const peerTraffic = [];
  const requestPi = async (request, options) => {
    if (offline) throw routeError('ACCOUNT_UNAVAILABLE');
    peerTraffic.push(JSON.stringify(request));
    if (nextRegistry && request.op === 'account_bindings') {
      const gate = nextRegistry;
      nextRegistry = null;
      gate.started.resolve();
      await gate.released.promise;
    }
    const response = await runtime.send(request, options);
    peerTraffic.push(JSON.stringify(response));
    return response;
  };
  const sentinel = await startSentinelPeer({ file: env.GROCERY_DATABASE_FILE, env, requestPi, now: statusNow,
    peer: { ...tls.sentinel, host, port: 0, peer: host, peerFingerprint: tls.pi.fingerprint } });
  const requestSentinel = createPeerClient({ ...tls.pi, peer: host, remotePort: sentinel.address().port, peerFingerprint: tls.sentinel.fingerprint, timeoutMs: peerTimeoutMs });

  async function start() {
    const db = await openDatabase(piFile);
    if (!centralWriteStatus(db).locked) throw new Error('Test Pi must have a central guard');
    const stores = createStores(storeEnv);
    stores[0].storeAccountId = legacy.id;
    if (rami) {
      const cart = path.join(path.dirname(piFile), 'fixture-rami-cart.db');
      seedCart(cart, 'fixture-rami', 2);
      const adapter = fixtureAdapter({ GROCERY_STORES: 'rami-levy', RAMI_LEVY_DB_PATH: cart }, []);
      adapter.storeAccountId = rami.id;
      stores.push(adapter);
    }
    const bindings = createPiStoreBindings({ db, file: piFile, stores, vault, env: storeEnv, delivery: async () => null,
      temporaryShufersalSessions: true, now: statusNow, statusTimeoutMs });
    const candidate = createShufersalCandidate({ env: storeEnv, loginTimeoutMs: 1200, readTimeoutMs: 9000 });
    const staged = createPiShufersal({ bindings, vault, candidate, requestSentinel: async request => {
      peerTraffic.push(JSON.stringify(request));
      return requestSentinel(request);
    } });
    const dispatch = createPiStoreRouter({ bindings });
    const openPeer = port => startPeer({ ...tls.pi, host, port, peer: host, peerFingerprint: tls.sentinel.fingerprint },
      request => (staged.operations.get(request?.op) ?? dispatch)(request));
    let piPeer = await openPeer(0);
    const peerPort = piPeer.address().port;
    const credentials = await startPiShufersalLogin({ port: 0, origin: new URL(origin), submit: staged.submit });
    const setPeerOnline = async value => {
      if (value && !piPeer.listening) piPeer = await openPeer(peerPort);
      else if (!value && piPeer.listening) await close(piPeer);
    };
    return { bindings, credentials, setPeerOnline, send: createPeerClient({ ...tls.sentinel, peer: host, remotePort: peerPort,
      peerFingerprint: tls.pi.fingerprint, timeoutMs: peerTimeoutMs }),
    async close() {
      await Promise.all([close(credentials), setPeerOnline(false)]);
      await Promise.all([bindings.close(), ...stores.map(store => store.close())]);
      db.close();
    } };
  }
  runtime = await start();
  return { legacy, legacyFile, rami, vault, fixture, peerTraffic, requestPi, requestSentinel,
    credentialPort: () => runtime.credentials.address().port,
    paths: id => runtime.bindings.paths(id),
    offline(value) { offline = value; },
    setPeerOnline: value => runtime.setPeerOnline(value),
    pauseNextRegistry(gate) { nextRegistry = gate; },
    async restart() { await runtime.close(); runtime = await start(); },
    async close() {
      await runtime.close();
      await close(sentinel);
      await fixture.close();
      await fs.rm(legacyFile, { force: true });
    } };
}
