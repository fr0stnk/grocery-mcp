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
import { credentials } from './peer-tls.js';

const host = '127.0.0.1';
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
const username = id => `synthetic-stage3-username-${id}`;
const password = id => `synthetic-stage3-password-${id}`;
export const wrong = id => password(id) + '-declined';

export async function shufersalRetailer() {
  const accounts = Object.fromEntries(['A', 'B', 'legacy', 'C'].map((id, i) => [id, {
    cart: { ['P_' + (100 + i)]: i + 2 }, logins: 0, reads: 0, writes: 0, candidateReads: 0, mode: 'ok',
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
    rotate: (id, hold = null) => { accounts[id].rotation = { hold }; },
    close: () => close(server), markers: ['synthetic-stage3-username-', 'synthetic-stage3-password-', 'synthetic-stage3-cookie-'] };
}

export async function shufersalStage({ env, origin, pi, piFile, folder }) {
  env.GROCERY_STORE_ACCOUNT_ROUTING = '1';
  env.GROCERY_PERSONAL_SHUFERSAL = '1';
  const vault = createVault(env);
  const tls = await credentials(folder);
  const fixture = await shufersalRetailer();
  const legacy = loadPiStoreBindings(pi, [SHUFERSAL]).accounts[0];
  const legacyFile = path.join(path.dirname(piFile), 'legacy-shufersal.json');
  const storeEnv = { GROCERY_STORES: SHUFERSAL, GROCERY_SHUFERSAL_ENTRY: fileURLToPath(new URL('./shufersal-login-adapter.js', import.meta.url)),
    GROCERY_SHUFERSAL_ORIGIN: fixture.origin, SHUFERSAL_COOKIE_FILE: legacyFile,
    SHUFERSAL_USERNAME: fixture.username('legacy'), SHUFERSAL_PASSWORD: fixture.password('legacy') };
  let runtime;
  let offline = false;
  let nextRegistry;
  const peerTraffic = [];
  const requestPi = async request => {
    if (offline) throw routeError('ACCOUNT_UNAVAILABLE');
    peerTraffic.push(JSON.stringify(request));
    if (nextRegistry && request.op === 'account_bindings') {
      const gate = nextRegistry;
      nextRegistry = null;
      gate.started.resolve();
      await gate.released.promise;
    }
    const response = await runtime.send(request);
    peerTraffic.push(JSON.stringify(response));
    return response;
  };
  const sentinel = await startSentinelPeer({ file: env.GROCERY_DATABASE_FILE, env, requestPi,
    peer: { ...tls.sentinel, host, port: 0, peer: host, peerFingerprint: tls.pi.fingerprint } });
  const requestSentinel = createPeerClient({ ...tls.pi, peer: host, remotePort: sentinel.address().port, peerFingerprint: tls.sentinel.fingerprint, timeoutMs: 4000 });

  async function start() {
    const db = await openDatabase(piFile);
    if (!centralWriteStatus(db).locked) throw new Error('Test Pi must have a central guard');
    const stores = createStores(storeEnv);
    stores[0].storeAccountId = legacy.id;
    const bindings = createPiStoreBindings({ db, file: piFile, stores, vault, env: storeEnv, temporaryShufersalSessions: true });
    const candidate = createShufersalCandidate({ env: storeEnv, loginTimeoutMs: 1200, readTimeoutMs: 9000 });
    const staged = createPiShufersal({ bindings, vault, candidate, requestSentinel: async request => {
      peerTraffic.push(JSON.stringify(request));
      return requestSentinel(request);
    } });
    const dispatch = createPiStoreRouter({ bindings, delivery: async () => null });
    const piPeer = await startPeer({ ...tls.pi, host, port: 0, peer: host, peerFingerprint: tls.sentinel.fingerprint },
      request => (staged.operations.get(request?.op) ?? dispatch)(request));
    const credentials = await startPiShufersalLogin({ port: 0, origin: new URL(origin), submit: staged.submit });
    return { bindings, credentials, send: createPeerClient({ ...tls.sentinel, peer: host, remotePort: piPeer.address().port,
      peerFingerprint: tls.pi.fingerprint, timeoutMs: 4000 }),
    async close() {
      await Promise.all([close(credentials), close(piPeer)]);
      await Promise.all([bindings.close(), ...stores.map(store => store.close())]);
      db.close();
    } };
  }
  runtime = await start();
  return { legacy, legacyFile, vault, fixture, peerTraffic, requestPi, requestSentinel,
    credentialPort: () => runtime.credentials.address().port,
    paths: id => runtime.bindings.paths(id),
    offline(value) { offline = value; },
    pauseNextRegistry(gate) { nextRegistry = gate; },
    async restart() { await runtime.close(); runtime = await start(); },
    async close() {
      await runtime.close();
      await close(sentinel);
      await fixture.close();
      await fs.rm(legacyFile, { force: true });
    } };
}
