import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createTokenVerifier } from '../src/auth.js';
import { createSentinelRelay } from '../src/cutover.js';
import { createRemoteSignIn } from '../src/cutover-accounts.js';
import { createCartJournal } from '../src/db/cart-syncs.js';
import { centralWriteStatus, setCentralWriteLock } from '../src/db/central-write-guard.js';
import { migrate, openDatabase } from '../src/db/database.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { ensureEnvironmentStoreAccount, ensureLocalOwner, loadPiStoreBindings } from '../src/db/people.js';
import { saveSession } from '../src/db/sessions.js';
import { createVault, newMasterKey } from '../src/db/vault.js';
import { startHttpServer } from '../src/http.js';
import { createPeerClient, startPeer } from '../src/peer.js';
import { createPiStoreBindings, storeAdapterLimit } from '../src/pi-store-bindings.js';
import { createPiStoreRouter } from '../src/pi-store-routing.js';
import { startSentinelPeer } from '../src/sentinel.js';
import { readCookieJar } from '../src/shufersal-session.js';
import { bindingOf, STORE_ROUTING_VERSION } from '../src/store-routing-contract.js';
import { BUILD, FULL_VERSION } from '../src/version.js';
import { credentials } from './fixtures/peer-tls.js';
import { personalAccountStand, personas } from './fixtures/personal-account-stand.js';
import { cartExecutor, fixtureAdapter, products, rami, seedCart, shuf, snapshot } from './fixtures/store-routing-adapter.js';

const host = '127.0.0.1';
const A = 'stage2-rami-A';
const B = 'stage2-rami-B';
const view = 'rami_levy_view_cart';
const add = 'add_basket_to_cart';
const select = 'select_store_account';
const list = 'list_store_accounts';
const parsed = response => JSON.parse(response.content[0].text);
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
const expires = days => new Date(Date.now() + 86400_000 * days).toISOString();
const session = id => ({ bearerToken: `fixture-bearer-${id}`, ecomToken: `fixture-ecom-${id}`, userAgent: 'Fixture/1.0', store: `fixture-${id}` });
const schemas = args => ({ jsonrpc: '2.0', id: 1, ...args });

function grant(db, id, who, role) {
  db.prepare('INSERT INTO store_access (store_account_id, user_id, role, created_at) VALUES (?,?,?,?)').run(id, who, role, 'fixture');
}

function journal(file, key) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT status, store_account_id, user_id, actor_user_id, result FROM cart_syncs WHERE idempotency_key = ?').all(key)
      .map(row => ({ ...row, response: JSON.parse(row.result).response, result: undefined }));
  } finally { db.close(); }
}

function expectError(response, code, storeAccountId) {
  assert.equal(response.isError, true, JSON.stringify(response));
  const error = parsed(response).error;
  assert.equal(error.code, code);
  assert.equal(error.storeAccountId, storeAccountId);
  return error.code;
}

async function browserLogin(stand, who) {
  const first = await stand.fetcher(`${stand.origin}/account/login`);
  assert.equal(first.status, 303);
  const loginCookie = first.headers.getSetCookie().find(value => value.startsWith('__Host-grocery_login=')).split(';', 1)[0];
  const authorize = new URL(first.headers.get('location'));
  authorize.searchParams.set('fixture_user', who);
  const redirect = await stand.fetcher(authorize);
  assert.equal(redirect.status, 303);
  const signedIn = await stand.fetcher(redirect.headers.get('location'), { headers: { cookie: loginCookie } });
  assert.equal(signedIn.status, 303);
  return stand.db.prepare('SELECT user_id FROM identities WHERE issuer=? AND subject=?').get(stand.issuer, personas[who][0]).user_id;
}

test('one Pi peer routes two Rami accounts through Sentinel and restores both test carts after a lost reply', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grocery-stage2-peer-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const stand = await personalAccountStand();
  let runtime;
  t.after(async () => { await runtime?.stop(); await stand.close(); });
  const { db: central, owner, member, piFile } = stand;
  const user = await browserLogin(stand, 'first');
  const other = await browserLogin(stand, 'second');
  assert.equal(central.prepare('SELECT count(*) n FROM store_access WHERE user_id IN (?, ?)').get(user, other).n, 0);
  assert.equal(stand.pi.prepare('SELECT count(*) n FROM users WHERE id IN (?, ?)').get(user, other).n, 0);
  const centralEnv = { ...stand.env, GROCERY_STORE_ACCOUNT_ROUTING: '1' };
  const vault = createVault(stand.env);
  const old = Object.fromEntries(loadPiStoreBindings(stand.pi, [rami, shuf]).accounts.map(account => [account.store, account.id]));
  saveSession(stand.pi, vault, old[rami], session('old'), { expiresAt: expires(-2) });
  saveSession(stand.pi, vault, old[shuf], { cookies: [{ name: 'fixture', value: 'expired' }] }, { expiresAt: expires(-2) });
  const legacyCart = path.join(path.dirname(piFile), 'legacy-cart.db');
  seedCart(legacyCart, 'SKU-OWNER', 7);
  const paths = new Map();
  const events = [];
  const keys = { same: 'stage2-both', loss: 'stage2-loss' };
  const tls = await credentials(root);
  let cutReply = false;
  let legacyAdapterDown = false;
  let registryDown = false;
  let observedCompleted;

  async function start() {
    const piDb = await openDatabase(piFile);
    assert.deepEqual(centralWriteStatus(piDb), { locked: true });
    const stores = [rami, shuf].map(id => {
      const adapter = fixtureAdapter({ GROCERY_STORES: id, RAMI_LEVY_DB_PATH: legacyCart, SHUFERSAL_PASSWORD: 'fixture-legacy-only' }, events);
      adapter.storeAccountId = old[id];
      const listTools = adapter.listTools;
      adapter.listTools = async () => {
        if (legacyAdapterDown && id === rami) throw new Error('The expired legacy session did not start the adapter');
        return listTools();
      };
      return adapter;
    });
    const bindings = createPiStoreBindings({ db: piDb, file: piFile, stores, vault, cartJournal: createCartJournal(piDb, piFile),
      env: { RAMI_LEVY_DB_PATH: legacyCart, RAMI_LEVY_BEARER_TOKEN: 'unexpected-test-fallback', SHUFERSAL_PASSWORD: 'fixture-legacy-only' },
      delivery: async () => ({ fee: 35, source: 'configured' }), makeDelivery: () => async () => ({ fee: 25, source: 'configured' }),
      makeStores: env => {
        assert.equal(env.SHUFERSAL_PASSWORD, undefined);
        assert.notEqual(env.RAMI_LEVY_DB_PATH, legacyCart);
        const id = [...paths.keys()].find(id => path.dirname(env.RAMI_LEVY_DB_PATH) === paths.get(id).folder);
        assert.equal(env.RAMI_LEVY_BEARER_TOKEN, session(id).bearerToken);
        assert.equal(env.RAMI_LEVY_STORE, session(id).store);
        assert.equal(env.HOME, paths.get(id).folder);
        return [fixtureAdapter(env, events, { priceDelta: id === B ? 1.25 : 0 })];
      },
    });
    for (const id of [A, B]) {
      const account = bindings.paths(id);
      paths.set(id, { ...account, cart: path.join(account.folder, 'cart.db') });
    }
    const dispatch = createPiStoreRouter({ bindings, cartExecutor });
    const piPeer = await startPeer({ ...tls.pi, host, port: 0, peer: host, peerFingerprint: tls.sentinel.fingerprint }, async request => {
      const value = await dispatch(request);
      if (cutReply && request.params?.arguments?.idempotency_key === keys.loss) {
        cutReply = false;
        const [row] = journal(paths.get(A).accountDb, keys.loss);
        assert.equal(row.status, 'completed');
        assert.equal(snapshot(paths.get(A).cart).cart[products.Y.productId], 1);
        observedCompleted = row.response;
        piPeer.closeAllConnections();
      }
      return value;
    });
    const sendPi = createPeerClient({ ...tls.sentinel, peer: host, remotePort: piPeer.address().port, peerFingerprint: tls.pi.fingerprint, timeoutMs: 3000 });
    const requestPi = async (request, options) => {
      if (registryDown && request.op === 'account_bindings') throw Object.assign(new Error('Fixture registry unavailable'), { code: 'PEER_UNAVAILABLE' });
      return sendPi(request, options);
    };
    const sentinel = await startSentinelPeer({ file: centralEnv.GROCERY_DATABASE_FILE, requestPi, env: centralEnv,
      peer: { ...tls.sentinel, host, port: 0, peer: host, peerFingerprint: tls.pi.fingerprint } });
    const requestSentinel = createPeerClient({ ...tls.pi, peer: host, remotePort: sentinel.address().port, peerFingerprint: tls.sentinel.fingerprint });
    const verify = createTokenVerifier({ issuer: stand.issuer, audience: 'grocery-mcp-fixture', fetchJson: async (url, headers) => {
      const response = await stand.fetcher(url, { headers });
      assert.equal(response.status, 200);
      return response.json();
    } });
    const auth = createRemoteSignIn({ request: requestSentinel, issuer: stand.issuer, ownerId: owner.id, verify });
    const edge = await startHttpServer({ host, port: 0, auth: { config: { publicUrl: stand.origin }, authenticate: auth },
      makeServer: principal => createSentinelRelay(principal, requestSentinel) });
    return { piPeer, requestPi, requestSentinel, auth, edge, async stop() {
      await close(edge);
      await close(sentinel);
      if (piPeer.listening) await close(piPeer);
      await Promise.all([bindings.close(), ...stores.map(s => s.close())]);
      piDb.close();
    } };
  }

  runtime = await start();
  const peer = (op, params = {}) => runtime.requestPi({ op, routingVersion: STORE_ROUTING_VERSION, ...params });
  const request = (who, payload) => fetch(`http://${host}:${runtime.edge.address().port}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + stand.mcpToken(who) },
    body: JSON.stringify(schemas(payload)),
  });
  const rpc = async (who, method, params = {}) => {
    const reply = await request(who, { method, params });
    assert.equal(reply.status, 200, await reply.clone().text());
    const body = await reply.json();
    assert.equal(body.error, undefined, JSON.stringify(body));
    return body.result;
  };
  const call = (who, name, args = {}) => rpc(who, 'tools/call', { name, arguments: args });
  const choice = (who, id) => call(who, select, { store: rami, store_account_id: id });
  const basket = (id, product = products.X, key = keys.same, quantity = 1) => ({ store: rami, store_account_id: id,
    idempotency_key: key, items: [{ ...product, quantity }] });
  const observe = id => snapshot(paths.get(id).cart);
  const verifyView = async (who, id, expected) => assert.deepEqual(parsed(await call(who, view, { store_account_id: id })), expected);
  const initial = { A: { cart: { 'SKU-A': 2 }, writes: 0 }, B: { cart: { 'SKU-B': 3 }, writes: 0 }, legacy: snapshot(legacyCart) };
  const proof = { version: FULL_VERSION, commit: BUILD.commit, baseline: initial, codes: {} };

  const initialized = await rpc('first', 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stage2', version: '1.0.0' } });
  assert.equal(initialized.serverInfo.version, FULL_VERSION);
  assert.equal(parsed(await call('first', 'server_info')).commit, BUILD.commit);
  assert.deepEqual(parsed(await call('first', list)), { accounts: [], selections: [] });
  assert.equal((await request('unknown', { method: 'tools/call', params: { name: list } })).status, 403);
  assert.equal((await peer('account_bindings')).legacy.length, 2);

  const bindings = new Map([[A, bindingOf({ store: rami, id: A, ownerId: user })], [B, bindingOf({ store: rami, id: B, ownerId: other })]]);
  for (const [id, binding] of bindings) {
    central.prepare('INSERT INTO store_accounts (id,store,owner_user_id,status,created_at,updated_at) VALUES (?,?,?,\'connected\',\'fixture\',\'fixture\')')
      .run(id, rami, binding.ownerId);
    grant(central, id, user, id === A ? 'owner' : 'shopper');
    const registered = await peer('bind_account', { binding });
    assert.deepEqual(registered, { routingVersion: STORE_ROUTING_VERSION, binding, state: 'reconnect' });
    assert.deepEqual(await peer('bind_account', { binding }), registered);
    const account = await openDatabase(paths.get(id).accountDb);
    saveSession(account, vault, id, session(id), { expiresAt: expires(2) });
    account.close();
    seedCart(paths.get(id).cart, `SKU-${id.at(-1)}`, id === A ? 2 : 3);
  }
  grant(central, B, other, 'viewer');
  assert.notEqual(paths.get(A).folder, paths.get(B).folder);
  assert.deepEqual(parsed(await call('second', list)).accounts.map(row => row.storeAccountId), [B]);
  const beforePlain = events.length;
  assert.equal((await rpc('first', 'tools/list')).tools.some(tool => tool.name === view), false);
  expectError(await call('first', view), 'ACCOUNT_NOT_SELECTED', undefined);
  proof.codes.foreign = expectError(await choice('second', A), 'FORBIDDEN', A);
  expectError(await call('second', view, { store_account_id: A }), 'FORBIDDEN', A);
  expectError(await call('second', add, basket(A)), 'FORBIDDEN', A);
  assert.equal(events.length, beforePlain);

  assert.deepEqual(parsed(await choice('first', A)), { store: rami, storeAccountId: A, state: 'ready',
    selection: 'explicit', loginSaved: null, liveCheck: 'unchecked', access: 'unknown', nextAction: 'check_status' });
  await verifyView('first', A, initial.A);
  assert.deepEqual(parsed(await choice('first', B)), { store: rami, storeAccountId: B, state: 'ready',
    selection: 'explicit', loginSaved: null, liveCheck: 'unchecked', access: 'unknown', nextAction: 'check_status' });
  await verifyView('first', B, initial.B);
  assert.equal(parsed(await choice('first', A)).state, 'ready');
  const tools = (await rpc('first', 'tools/list')).tools;
  for (const name of [add, 'rami_levy_add_item', 'rami_levy_remove_item']) {
    assert.ok(tools.find(tool => tool.name === name).inputSchema.required.includes('store_account_id'));
  }
  const beforeReject = events.length;
  proof.codes.missingId = expectError(await call('first', add, basket(undefined)), 'ACCOUNT_ID_REQUIRED', A);
  expectError(await call('first', view, { store_account_id: B }), 'ACCOUNT_SELECTION_CHANGED', B);
  assert.equal(events.length, beforeReject);
  const firstWrite = await call('first', add, basket(A));
  assert.equal(parsed(firstWrite).verification, 'unverified');
  assert.equal(parsed(firstWrite).results[0].price, products.X.price);
  assert.deepEqual(await call('first', add, basket(A)), firstWrite);
  assert.deepEqual(observe(A), { cart: { ...initial.A.cart, [products.X.productId]: 1 }, writes: 1 });
  assert.deepEqual(observe(B), initial.B);
  assert.equal(parsed(await choice('first', B)).state, 'ready');
  const secondWrite = await call('first', add, basket(B));
  assert.equal(parsed(secondWrite).verification, 'unverified');
  assert.equal(parsed(secondWrite).results[0].price, products.X.price + 1.25);
  assert.deepEqual(await call('first', add, basket(B)), secondWrite);
  proof.codes.keyConflict = expectError(await call('first', add, basket(B, products.X, keys.same, 2)), 'IDEMPOTENCY_KEY_CONFLICT', undefined);
  proof.afterSharedKey = { A: observe(A), B: observe(B) };
  assert.deepEqual(proof.afterSharedKey.B, { cart: { ...initial.B.cart, [products.X.productId]: 1 }, writes: 1 });
  for (const [id, answer] of [[A, firstWrite], [B, secondWrite]]) {
    const rows = journal(paths.get(id).accountDb, keys.same);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor_user_id, user);
    assert.equal(rows[0].user_id, id === A ? user : null);
    assert.equal(rows[0].store_account_id, id);
    assert.equal(rows[0].status, 'completed');
    assert.deepEqual(rows[0].response, answer);
  }

  assert.equal(parsed(await choice('second', B)).state, 'ready');
  assert.equal((await rpc('second', 'tools/list')).tools.some(tool => tool.name === add), false);
  expectError(await call('second', add, basket(B)), 'FORBIDDEN', B);
  const client = new Client({ name: 'persistent-fixture', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  const relay = createSentinelRelay(await runtime.auth(stand.mcpToken('first')), runtime.requestSentinel);
  await relay.connect(right);
  await client.connect(left);
  try {
    assert.deepEqual(parsed(await client.callTool({ name: view })).cart, observe(B).cart);
    central.prepare('DELETE FROM store_access WHERE user_id = ? AND store_account_id = ?').run(user, B);
    const before = events.length;
    proof.codes.revoked = expectError(await client.callTool({ name: view }), 'FORBIDDEN', B);
    expectError(await client.callTool({ name: add, arguments: basket(B) }), 'FORBIDDEN', B);
    assert.equal(events.length, before);
    assert.deepEqual(parsed(await client.callTool({ name: list })).selections, [{ store: rami, storeAccountId: B }]);
  } finally {
    await client.close();
    await relay.close();
    grant(central, B, user, 'shopper');
  }

  const expected = bindings.get(A);
  const principal = { userId: user, role: 'shopper' };
  const readA = { principal, accountId: A, bindings: [{ ...expected, explicit: true, write: true }], params: { name: view } };
  const untouched = events.length;
  await assert.rejects(peer('call', { ...readA, routingVersion: 0 }), { code: 'ACCOUNT_PROTOCOL_MISMATCH', storeAccountId: A });
  await assert.rejects(peer('call', { ...readA, bindings: [{ ...readA.bindings[0], revision: 'outdated' }] }), { code: 'ACCOUNT_BINDING_MISMATCH', storeAccountId: A });
  await assert.rejects(peer('bind_account', { binding: bindingOf({ ...expected, ownerId: other }) }), { code: 'ACCOUNT_BINDING_MISMATCH', storeAccountId: A });
  await assert.rejects(peer('call', { ...readA, expectedAccountId: B, params: { name: add, arguments: { store: rami } } }), { code: 'ACCOUNT_SELECTION_CHANGED', storeAccountId: B });
  await assert.rejects(peer('call', { ...readA, params: { name: add, arguments: { store: rami } } }), { code: 'ACCOUNT_ID_REQUIRED', storeAccountId: A });
  assert.equal(events.length, untouched);

  const aDb = await openDatabase(paths.get(A).accountDb);
  grant(central, old[shuf], user, 'viewer');
  assert.equal(parsed(await choice('first', A)).state, 'ready');
  const activeSearch = parsed(await call('first', 'search_all_stores', { query: products.X.name }));
  assert.equal(activeSearch.stores[rami].ok, true);
  assert.ok(activeSearch.results.some(item => item.store === rami));
  const priceArgs = { store: rami, productId: products.X.productId };
  const prices = async who => parsed(await call(who, 'price_history', priceArgs)).products;
  const priceSearch = who => call(who, 'search_all_stores', { stores: [rami], query: products.X.productId });
  await priceSearch('first');
  await priceSearch('second');
  assert.equal((await prices('first'))[0].current.price, products.X.price);
  assert.equal((await prices('second'))[0].current.price, products.X.price + 1.25);
  assert.deepEqual(await prices('owner'), [], 'selected catalog prices stay out of shared history');
  await priceSearch('owner');
  assert.equal((await prices('owner'))[0].current.price, products.X.price);
  assert.equal(parsed(await priceSearch('first')).stores[rami].cached, true);
  registryDown = true;
  const mixedStatus = parsed(await call('first', 'account_status'));
  assert.equal(mixedStatus.stores[rami].storeAccountId, A);
  assert.equal(mixedStatus.stores[rami].code, 'ACCOUNT_EXPIRING');
  assert.equal(mixedStatus.stores[shuf].code, 'ACCOUNT_STATUS_UNAVAILABLE');
  assert.equal(mixedStatus.stores[shuf].storeAccountId, undefined);
  assert.equal(mixedStatus.stores[shuf].action.url, undefined);
  proof.mixedRegistryStatus = { explicit: mixedStatus.stores[rami].code, implicit: mixedStatus.stores[shuf].code, guessedAccountId: false };
  registryDown = false;
  try {
    saveSession(aDb, vault, A, session(A), { expiresAt: expires(-2) });
    proof.codes.expired = expectError(await choice('first', A), 'ACCOUNT_RECONNECT_REQUIRED', A);
    expectError(await call('first', view), 'ACCOUNT_RECONNECT_REQUIRED', A);
    expectError(await call('first', 'search_all_stores', { stores: [rami], query: products.X.name }), 'ACCOUNT_RECONNECT_REQUIRED', A);
    const beforePartial = events.length;
    const search = parsed(await call('first', 'search_all_stores', { query: products.Y.name }));
    const compare = parsed(await call('first', 'compare_basket', { items: [{ query: products.X.name }] }));
    for (const result of [search, compare]) {
      assert.equal(result.stores[shuf].ok, true);
      assert.equal(result.stores[rami].ok, false);
      assert.equal(result.stores[rami].code, 'ACCOUNT_RECONNECT_REQUIRED');
      assert.equal(result.stores[rami].storeAccountId, A);
      assert.equal(result.accountStatuses[rami].storeAccountId, A);
      assert.equal(result.accountStatuses[rami].code, 'ACCOUNT_RECONNECT_REQUIRED');
      assert.equal(result.accountStatuses[rami].reason, 'expired');
      assert.ok(result.accountWarnings.some(warning => warning.includes('Rami Levy')));
    }
    assert.ok(events.slice(beforePartial).some(([id, event]) => id === old[shuf] && event === 'search'));
    assert.equal(events.slice(beforePartial).some(([id]) => id === A || id === B), false);
    assert.equal(compare.items[0].offers[rami], null);
    assert.equal(compare.items[0].offers[shuf].productId, 'P_990000001');
    const cached = parsed(await call('first', 'search_all_stores', { query: products.X.name }));
    assert.ok(cached.results.length);
    assert.ok(cached.results.every(item => item.store === shuf));
    proof.partialCatalog = { healthy: shuf, unavailable: A, code: cached.stores[rami].code };
    await verifyView('second', B, observe(B));
    saveSession(aDb, vault, A, session(A), { expiresAt: expires(2) });
  } finally { aDb.close(); }
  assert.equal(parsed(await choice('first', A)).state, 'ready');
  assert.equal((await prices('first'))[0].current.price, products.X.price, 'history survives login renewal');
  assert.equal(parsed(await priceSearch('first')).stores[rami].cached, undefined, 'a renewed session gets a fresh catalog');
  cutReply = true;
  const lost = basket(A, products.Y, keys.loss);
  proof.codes.droppedResponse = expectError(await call('first', add, lost), 'CART_SYNC_UNCONFIRMED', A);
  assert.equal(parsed(observedCompleted).verification, 'unverified');
  proof.afterDrop = { A: observe(A), B: observe(B), journal: 'completed' };
  assert.deepEqual(proof.afterDrop.B, proof.afterSharedKey.B);
  assert.equal(proof.afterDrop.A.writes, 2);
  assert.equal(parsed(await choice('first', B)).state, 'ready');
  const beforeReplay = events.length;
  proof.codes.switched = expectError(await call('first', add, lost), 'ACCOUNT_SELECTION_CHANGED', A);
  expectError(await call('first', add, { ...lost, store_account_id: undefined }), 'ACCOUNT_ID_REQUIRED', B);
  assert.equal(events.length, beforeReplay);
  assert.equal(parsed(await choice('first', A)).state, 'ready');
  assert.deepEqual(await call('first', add, lost), observedCompleted);
  assert.deepEqual(observe(A), proof.afterDrop.A);
  await close(runtime.piPeer);
  proof.codes.offline = expectError(await call('first', view), 'ACCOUNT_UNAVAILABLE', A);
  assert.ok((await rpc('first', 'tools/list')).tools.some(tool => tool.name === list));
  assert.deepEqual(parsed(await call('first', 'list_preferences')).preferences, []);
  assert.ok(parsed(await call('owner', 'price_history', { store: rami, productId: products.X.productId })).products.length);
  await runtime.stop();
  runtime = undefined;
  const restarted = spawnSync(process.execPath, [fileURLToPath(new URL('./fixtures/store-routing-restart.js', import.meta.url))], {
    input: JSON.stringify({ centralFile: centralEnv.GROCERY_DATABASE_FILE, piFile, vault: { GROCERY_MASTER_KEY: stand.env.GROCERY_MASTER_KEY },
      A, B, user, other, lost }), encoding: 'utf8', timeout: 12_000,
  });
  assert.equal(restarted.status, 0, restarted.stderr ?? restarted.error?.message);
  assert.deepEqual(JSON.parse(restarted.stdout), { replay: observedCompleted, A: proof.afterDrop.A, B: proof.afterDrop.B });
  proof.freshProcessReplay = true;
  legacyAdapterDown = true;
  runtime = await start();
  assert.deepEqual(parsed(await call('first', list)).selections, [{ store: rami, storeAccountId: A }]);
  assert.deepEqual(parsed(await call('second', list)).selections, [{ store: rami, storeAccountId: B }]);
  await verifyView('first', A, proof.afterDrop.A);
  await verifyView('second', B, proof.afterDrop.B);
  assert.deepEqual(await call('first', add, lost), observedCompleted);
  assert.deepEqual(observe(A), proof.afterDrop.A);
  assert.equal(journal(paths.get(A).accountDb, keys.loss).length, 1);

  const legacyPublicCatalog = parsed(await call('owner', 'search_all_stores', { stores: [rami], query: products.Y.name }));
  assert.equal(legacyPublicCatalog.results[0].productId, products.Y.productId);
  expectError(await call('owner', view), 'ACCOUNT_UNAVAILABLE', old[rami]);
  legacyAdapterDown = false;
  assert.equal(parsed(await call('owner', view)).writes, 0);
  assert.deepEqual(parsed(await call('owner', 'shufersal_view_cart')).cart, { 'SHUF-FIXTURE': 4 });
  assert.equal(parsed(await call('member', 'shufersal_list_orders')).orders.length, 1);
  const compared = parsed(await call('owner', 'compare_basket', { items: [{ query: products.X.name }] }));
  assert.equal(compared.stores[rami].ok, true);
  assert.equal(compared.stores[shuf].ok, true);
  assert.ok(events.some(([id, event]) => id === old[shuf] && event === 'legacy-password-fallback'));
  assert.ok(events.some(([id, event]) => id === old[rami] && event === 'search'));
  assert.ok(events.every(([id, event]) => event !== 'legacy-password-fallback' || id === old[shuf]));
  const statuses = parsed(await call('owner', 'account_status'));
  assert.equal(statuses.stores[shuf].loggedIn, true);
  assert.equal(statuses.stores[rami].loggedIn, true);
  assert.ok((await rpc('owner', 'tools/list')).tools.every(tool => tool.name !== 'shufersal_login_with_password'));
  assert.ok(parsed(await call('owner', 'server_info')).stores[rami].tools > 0);
  assert.throws(() => stand.pi.prepare('UPDATE users SET email = null WHERE id = ?').run(owner.id), /GROCERY_CENTRAL_WRITES_LOCKED/);
  assert.equal(central.prepare('SELECT role FROM store_access WHERE user_id = ? AND store_account_id = ?').get(member.userId, old[shuf]).role, 'shopper');

  for (const [id, productsToRemove, baseline] of [[A, [products.X, products.Y], initial.A], [B, [products.X], initial.B]]) {
    assert.equal(parsed(await choice('first', id)).state, 'ready');
    for (const product of productsToRemove) {
      assert.equal(parsed(await call('first', 'rami_levy_remove_item', { store_account_id: id, productId: product.productId })).verification, 'unverified');
    }
    await verifyView('first', id, { cart: baseline.cart, writes: id === A ? 4 : 2 });
    assert.deepEqual(observe(id).cart, baseline.cart);
  }
  assert.deepEqual(snapshot(legacyCart), initial.legacy);
  proof.afterRestore = { A: observe(A), B: observe(B), legacy: snapshot(legacyCart) };
  t.diagnostic(JSON.stringify(proof));
});

test('a private Shufersal binding never borrows legacy files or credentials and only idle adapters are evicted', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grocery-stage2-pool-'));
  const file = path.join(dir, 'grocery.db');
  const db = await openDatabase(file);
  let time = Date.now();
  const vault = createVault({ GROCERY_MASTER_KEY: newMasterKey() });
  const runs = [];
  const registry = createPiStoreBindings({ db, file, stores: [], vault, limit: 1, now: () => time,
    env: { SHUFERSAL_USERNAME: 'legacy', SHUFERSAL_PASSWORD: 'legacy', SHUFERSAL_COOKIE_FILE: path.join(dir, 'owner-cookies.json') },
    makeStores: env => {
      const store = fixtureAdapter(env, runs);
      assert.equal(env.SHUFERSAL_USERNAME, undefined);
      assert.equal(env.SHUFERSAL_PASSWORD, undefined);
      return [store];
    },
  });
  t.after(async () => { await registry.close(); db.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const one = bindingOf({ id: 'fixture-shuf', ownerId: 'fixture-owner-a', store: shuf });
  const two = bindingOf({ id: 'fixture-rami', ownerId: 'fixture-owner-b', store: rami });
  const missing = bindingOf({ ...one, id: 'unknown-account' });
  await assert.rejects(registry.use(missing, () => assert.fail()), { code: 'ACCOUNT_UNAVAILABLE' });
  const jar = { cookies: [{ name: 'test', value: 'fixture-only', expires: Math.floor(time / 1000) + 60 }] };
  const invalid = { cookies: [{ name: 'test', value: 'fixture-only', expires: Math.floor(time / 1000) - 60 }] };
  for (const [binding, data] of [[one, invalid], [two, session(two.id)]]) {
    await registry.bind(binding);
    const account = await openDatabase(registry.paths(binding.id).accountDb);
    saveSession(account, vault, binding.id, data);
    account.close();
  }
  assert.equal((await registry.bind(one)).state, 'reconnect');
  await assert.rejects(registry.use(one, () => assert.fail()), { code: 'ACCOUNT_RECONNECT_REQUIRED' });
  const account = await openDatabase(registry.paths(one.id).accountDb);
  saveSession(account, vault, one.id, jar);
  account.close();
  assert.equal((await registry.bind(one)).state, 'ready');
  await registry.use(one, async ({ store }) => {
    const { SHUFERSAL_COOKIE_FILE: file } = store.env;
    assert.equal(path.dirname(file), registry.paths(one.id).folder);
    assert.deepEqual(readCookieJar(file), jar);
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    await assert.rejects(registry.use(two, () => assert.fail()), { code: 'ACCOUNT_UNAVAILABLE' });
  });
  await registry.use(two, ({ store }) => assert.equal(store.storeAccountId, two.id));
  assert.ok(runs.some(([id, event]) => id === one.id && event === 'close'));
  await registry.use(one, ({ store }) => assert.equal(store.storeAccountId, one.id));
  time += 120_000;
  await assert.rejects(registry.use(one, () => assert.fail()), { code: 'ACCOUNT_RECONNECT_REQUIRED' });
});

test('migration 4 keeps v3 protection and the existing cart journal intact', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grocery-stage2-v3-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'grocery.db');
  const v3 = new DatabaseSync(file);
  v3.exec('PRAGMA foreign_keys = ON');
  migrate(v3, MIGRATIONS.slice(0, 3));
  const owner = ensureLocalOwner(v3, {});
  const { id } = ensureEnvironmentStoreAccount(v3, rami, owner.id);
  v3.prepare(`INSERT INTO cart_syncs (id,store_account_id,user_id,at,operation,idempotency_key,result,status)
    VALUES ('v3-row',?,?,'fixture','rami_levy_add_item','v3-key','{}','completed')`).run(id, owner.id);
  assert.deepEqual(setCentralWriteLock(v3, true), { locked: true, changed: true });
  v3.close();

  const upgraded = await openDatabase(file);
  t.after(() => upgraded.close());
  assert.deepEqual(centralWriteStatus(upgraded), { locked: true });
  const addSelection = upgraded.prepare('INSERT INTO store_account_selections VALUES (?, ?, ?)');
  assert.throws(() => addSelection.run(owner.id, rami, id), /GROCERY_CENTRAL_WRITES_LOCKED/);
  assert.equal(upgraded.prepare("SELECT user_id FROM cart_syncs WHERE id='v3-row'").get().user_id, owner.id);
  assert.equal(upgraded.prepare("SELECT actor_user_id FROM cart_syncs WHERE id='v3-row'").get().actor_user_id, null);
  const vault = createVault({ GROCERY_MASTER_KEY: newMasterKey() });
  saveSession(upgraded, vault, id, session('migration'), { expiresAt: expires(1) });
  assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
  setCentralWriteLock(upgraded, false);
  addSelection.run(owner.id, rami, id);
  setCentralWriteLock(upgraded, true);
  assert.throws(() => upgraded.exec("UPDATE store_account_selections SET store_account_id='other'"), /GROCERY_CENTRAL_WRITES_LOCKED/);
  assert.throws(() => upgraded.exec('DELETE FROM store_account_selections'), /GROCERY_CENTRAL_WRITES_LOCKED/);
  assert.equal(upgraded.prepare('SELECT store_account_id FROM store_account_selections').get().store_account_id, id);
  upgraded.exec('DROP TRIGGER grocery_store_selection_guard_delete');
  assert.throws(() => centralWriteStatus(upgraded), /store selection write guard is incomplete/);
  assert.equal(storeAdapterLimit({}), 2);
  assert.equal(storeAdapterLimit({ GROCERY_ACCOUNT_ADAPTER_LIMIT: '1' }), 1);
  assert.throws(() => storeAdapterLimit({ GROCERY_ACCOUNT_ADAPTER_LIMIT: '5' }), /between 1 and 4/);
});
