import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LOOKUP_VERSION } from '../src/catalog-lookup.js';
import { createPiPeerDispatcher, createSentinelPeerDispatcher, createSentinelRelay } from '../src/cutover.js';
import { createCartJournal } from '../src/db/cart-syncs.js';
import { openDatabase } from '../src/db/database.js';
import { ensureEnvironmentStoreAccount, ensureLocalOwner } from '../src/db/people.js';
import { PriceHistory } from '../src/history.js';
import { startHttpServer } from '../src/http.js';
import { currentMcpRequestId, withMcpRequestId } from '../src/mcp-request-log.js';
import { createPeerClient, readPeerConfig, startPeer } from '../src/peer.js';
import { startSentinelPeer } from '../src/sentinel.js';
import { credentials } from './fixtures/peer-tls.js';

const host = '127.0.0.1';
const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const body = result => JSON.parse(result.content[0].text);
const c = (id, role) => ({ userId: id, role });
const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const rami = 'rami-levy';
const shuf = 'shufersal';
const add = 'add_basket_to_cart';

function close(server) {
  return new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}

async function folder(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grocery-cutover-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('mTLS peers verify CA, both service pins and peer address', async t => {
  const dir = await folder(t);
  const { pi, sentinel, other } = await credentials(dir);
  assert.equal(readPeerConfig({}, 'pi'), null);
  for (const [name, value] of Object.entries({ 'ca.pem': pi.ca, 'cert.pem': pi.cert, 'key.pem': pi.key, 'peer.sha256': sentinel.fingerprint })) {
    await fs.writeFile(path.join(dir, name), value);
  }
  const env = { GROCERY_PEER_TLS_DIR: dir, GROCERY_PI_ADDRESS: '100.64.0.1', GROCERY_SENTINEL_ADDRESS: '100.64.0.2', GROCERY_PI_PEER_PORT: '19011', GROCERY_SENTINEL_PEER_PORT: '19012' };
  assert.deepEqual([readPeerConfig(env, 'pi').port, readPeerConfig(env, 'sentinel').remotePort], [19011, 19011]);
  assert.throws(() => readPeerConfig({ ...env, GROCERY_PI_ADDRESS: env.GROCERY_SENTINEL_ADDRESS }, 'pi'), /differ/);
  let requests = 0;
  const delayed = Promise.withResolvers();
  const server = await startPeer({ host, port: 0, peer: host, ...pi, peerFingerprint: sentinel.fingerprint }, value => {
    requests++;
    return value.op === 'delayed' ? delayed.promise : value;
  });
  t.after(() => close(server));
  const route = { peer: host, remotePort: server.address().port, peerFingerprint: pi.fingerprint };
  const send = createPeerClient({ ...sentinel, ...route });
  assert.deepEqual(await send({ op: 'fixture' }), { op: 'fixture' });
  await assert.rejects(createPeerClient({ ...other, ...route })({}), { code: 'FORBIDDEN' });
  await assert.rejects(createPeerClient({ ...sentinel, ...route, peerFingerprint: other.fingerprint })({}), { code: 'PEER_UNAVAILABLE' });
  await assert.rejects(createPeerClient({ ...route, ca: pi.ca })({}), { code: 'PEER_UNAVAILABLE' });
  const wrongHost = await startPeer({ host, port: 0, peer: '127.0.0.2', ...pi, peerFingerprint: sentinel.fingerprint }, () => assert.fail());
  t.after(() => close(wrongHost));
  await assert.rejects(createPeerClient({ ...sentinel, ...route, remotePort: wrongHost.address().port })({}), { code: 'FORBIDDEN' });
  assert.equal(requests, 1);
  const health = await new Promise((resolve, reject) => {
    https.get({ host, port: route.remotePort, path: '/health', ca: sentinel.ca, cert: sentinel.cert, key: sentinel.key }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(health, 200);
  try {
    await assert.rejects(send({ op: 'delayed' }, { timeoutMs: 100 }), { code: 'PEER_UNAVAILABLE' });
  } finally { delayed.resolve({ ok: true }); }
  assert.deepEqual(await send({ op: 'fixture' }), { op: 'fixture' });
  await fs.writeFile(path.join(dir, 'peer.sha256'), 'bad');
  assert.throws(() => readPeerConfig(env, 'sentinel'), /fingerprint/);
});

async function seed(file) {
  const db = await openDatabase(file);
  const owner = ensureLocalOwner(db, {});
  const scopes = {};
  for (const store of [rami, shuf]) {
    const account = ensureEnvironmentStoreAccount(db, store, owner.id);
    scopes[store] = account.id;
  }
  return { db, owner, scopes };
}

function member(db, id, role, ids) {
  db.prepare('INSERT INTO users (id,idp_sub,email,created_at) VALUES (?,?,?,?)').run(id, id, id + '@example.test', 'fixture');
  for (const account of ids) db.prepare('INSERT INTO store_access VALUES (?,?,?,?)').run(account, id, role, 'fixture');
}

test('signed-in MCP relay routes central preferences and the legacy store catalog with the caller and account', async t => {
  const dir = await folder(t);
  const file = path.join(dir, 'pi.db');
  const fileSentinel = path.join(dir, 'sentinel.db');
  const { db, owner, scopes } = await seed(file);
  t.after(() => db.close());
  const { backup } = await import('node:sqlite');
  await backup(db, fileSentinel);
  const central = await openDatabase(fileSentinel);

  t.after(() => central.close());
  const { pi, sentinel } = await credentials(dir);
  const members = new Map([['shopper@example.test', 'shopper'], ['viewer@example.test', 'viewer'], ['limited@example.test', 'shopper']]);
  for (const place of [db, central]) {
    member(place, 'shopper', 'shopper', Object.values(scopes));
    member(place, 'viewer', 'viewer', Object.values(scopes));
    member(place, 'limited', 'shopper', [scopes[rami]]);
  }
  let sends = 0;
  const cartRequestIds = [];
  const item = { productId: '42', name: 'חלב', price: 6 };
  const stores = [rami, shuf].map(store => {
    const prefix = store === rami ? 'rami_levy_' : 'shufersal_';
    return {
      id: store, label: store, storeAccountId: scopes[store], cacheKey: scopes[store], client: true,
      tools: [
        { name: 'list_orders', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
        { name: 'get_order', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
        { name: 'add_to_cart', inputSchema: { type: 'object' } },
        { name: 'login_with_password', inputSchema: { type: 'object' } },
      ],
      exposedName: name => name.startsWith(prefix) ? name : prefix + name,
      search: { maxLimit: 20, run: async () => [{ ...item, store, inStock: true, priceBasis: 'unit' }] },
      callTool: async (name) => text(name === 'get_order'
        ? { order: { code: 'fixture' }, items: [{ name: item.name, code: '42', quantity: 1 }] }
        : { ok: true, store, name }),
    };
  });
  const piDispatch = createPiPeerDispatcher({
    db, stores, members, cartJournal: createCartJournal(db, file), delivery: async () => null,
    cartExecutor: async (_store, _operation, _args, observe) => {
      cartRequestIds.push(currentMcpRequestId());
      const reply = await observe({ '42': 1 }, async () => {
        sends++;
        return { ok: true, acceptedIds: ['42'], serverTotal: 6 };
      });
      return text(reply);
    },
  });
  const piPeer = await startPeer({ ...pi, host, port: 0, peer: host, peerFingerprint: sentinel.fingerprint },
    request => withMcpRequestId(request?.requestId, () => piDispatch(request)));
  t.after(() => close(piPeer));
  const requestPi = createPeerClient({ ...sentinel, peer: host, remotePort: piPeer.address().port, peerFingerprint: pi.fingerprint });
  const ingressLog = [];
  const peerLog = [];
  const sentinelPeer = await startSentinelPeer({
    file: fileSentinel, requestPi, peer: { ...sentinel, host, port: 0, peer: host, peerFingerprint: pi.fingerprint },
    requestLog: { write: line => peerLog.push(line) },
  });
  t.after(() => close(sentinelPeer));
  const requestSentinel = createPeerClient({ ...pi, peer: host, remotePort: sentinelPeer.address().port, peerFingerprint: sentinel.fingerprint });
  const edge = await startHttpServer({
    host, port: 0,
    auth: { config: { publicUrl: 'https://fixture.test' }, authenticate: async token => token === 'owner' ? c(owner.id, 'owner') : c(token, token === 'viewer' ? 'viewer' : 'shopper') },
    makeServer: (who, requestId) => createSentinelRelay(who, requestSentinel, requestId),
    requestLog: { enabled: true, write: line => ingressLog.push(line) },
  });
  t.after(() => close(edge));

  const rpc = async (who, method, params = {}) => {
    const response = await fetch('http://' + host + ':' + edge.address().port + '/mcp', {
      method: 'POST', headers: { ...headers, authorization: 'Bearer ' + who },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    assert.equal(response.status, 200);
    const result = (await response.json()).result;
    const edgeRow = JSON.parse(ingressLog.at(-1));
    const peerRow = JSON.parse(peerLog.at(-1));
    assert.equal(edgeRow.request_id, response.headers.get('x-grocery-request-id'));
    assert.equal(peerRow.request_id, edgeRow.request_id);
    assert.equal(peerRow.rpc, method);
    assert.equal(peerRow.ingress, 'sentinel-peer');
    assert.equal(edgeRow.ingress, 'public');
    assert.ok(Number.isFinite(peerRow.dispatch_ms) && peerRow.dispatch_ms <= peerRow.elapsed_ms);
    return result;
  };
  const call = (who, name, args = {}) => rpc(who, 'tools/call', { name, arguments: args });
  const list = async who => (await rpc(who, 'tools/list')).tools;
  const lookup = { op: 'lookup', principal: c('limited', 'shopper'), scope: [{ id: scopes[rami], store: rami, write: false }],
    store: rami, query: '42' };
  const oldReply = await requestPi(lookup);
  assert.equal(oldReply[0].price, 6);
  const versioned = await requestPi({ ...lookup, lookupVersion: LOOKUP_VERSION });
  assert.deepEqual(versioned.value, oldReply);
  assert.equal(versioned.cached, true);
  assert.equal(versioned.stale, false);
  const fromCache = body(await call('limited', 'search_all_stores', { query: '42', stores: [rami] }));
  assert.equal(fromCache.stores[rami].fetchedAt, versioned.fetchedAt);
  assert.equal(fromCache.stores[rami].cached, true);
  assert.deepEqual(body(await call('limited', 'price_history', { store: rami, productId: '42' })).products, []);
  assert.ok((await list('owner')).some(t => t.name === 'shufersal_add_to_cart'));
  const shopperTools = await list('shopper');
  assert.ok(shopperTools.some(t => t.name === 'save_preference'));
  assert.ok(shopperTools.some(t => t.name === 'compare_basket' && t.inputSchema.properties.source));
  assert.ok(shopperTools.some(t => t.name === add && t.inputSchema.properties.store.enum.length === 2));
  assert.ok(shopperTools.every(t => !t.name.includes('login_with_password')));
  assert.ok((await list('viewer')).every(t => t.annotations?.readOnlyHint === true));
  assert.ok((await list('limited')).every(t => !t.name.startsWith('shufersal_')));
  assert.equal(body(await call('limited', 'shufersal_list_orders')).error.code, 'FORBIDDEN');
  assert.equal(body(await call('limited', 'search_all_stores', { query: 'חלב', stores: [shuf] })).error.code, 'FORBIDDEN');
  assert.equal(body(await call('shopper', 'shufersal_list_orders')).store, shuf);
  const audit = central.prepare('SELECT user_id, store_account_id, outcome FROM audit_log WHERE tool = ? ORDER BY rowid DESC').get('shufersal_list_orders');
  assert.deepEqual({ ...audit }, { user_id: 'shopper', store_account_id: scopes[shuf], outcome: 'ok' });
  assert.ok(body(await call('shopper', 'compare_basket', { source: { store: shuf } })).items.length);
  assert.ok(!(await call('shopper', 'save_preference', { name: 'milk', query: 'חלב' })).isError);
  assert.equal(body(await call('owner', 'list_preferences')).preferences.length, 0);
  assert.equal(body(await call('shopper', 'list_preferences', { userId: owner.id })).preferences.length, 1);
  assert.ok((await call('viewer', 'save_preference', { name: 'milk' })).isError);
  assert.ok(!(await call('shopper', 'remove_preference', { name: 'milk' })).isError);
  const args = { store: rami, items: [item], idempotency_key: 'relay-key' };
  const added = await call('shopper', add, args);
  assert.equal(body(added).verification, 'unverified');
  const latest = () => central.prepare('SELECT outcome, details FROM audit_log WHERE tool = ? ORDER BY rowid DESC').get(add);
  assert.equal(latest().outcome, 'unverified');
  assert.equal(JSON.parse(latest().details).delivery, 'ok');
  for (const log of [ingressLog, peerLog]) {
    assert.equal(JSON.parse(log.at(-1)).outcome, 'ok');
    assert.equal(JSON.parse(log.at(-1)).cart_outcome, 'unverified');
  }
  assert.deepEqual(cartRequestIds, [JSON.parse(ingressLog.at(-1)).request_id]);
  assert.deepEqual(await call('shopper', add, args), added);
  assert.equal(sends, 1);
  assert.equal(db.prepare('SELECT user_id FROM cart_syncs').get().user_id, 'shopper');
  assert.equal(body(await call('shopper', add, { ...args, idempotency_key: undefined })).verification, 'unverified');
  assert.equal(sends, 2);
  db.prepare("UPDATE store_access SET role='viewer' WHERE user_id='shopper' AND store_account_id=?").run(scopes[rami]);
  assert.equal(body(await call('shopper', add, args)).error.code, 'FORBIDDEN');
  assert.equal(latest().outcome, 'rejected');
  assert.equal(JSON.parse(peerLog.at(-1)).cart_outcome, 'rejected');
  assert.equal(JSON.parse(ingressLog.at(-1)).cart_outcome, 'rejected');
  central.prepare("UPDATE users SET disabled_at='now' WHERE id='shopper'").run();
  assert.equal(body(await call('shopper', 'list_preferences')).error.code, 'FORBIDDEN');
  await assert.rejects(requestSentinel({ op: 'list', principal: c('shopper', 'owner') }), { code: 'FORBIDDEN' });
  await assert.rejects(requestSentinel({ op: 'unsupported', principal: c(owner.id, 'owner') }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(requestPi({ op: 'call', principal: c('limited', 'shopper'), scope: [{ id: scopes[shuf], store: shuf, write: true }], params: { name: 'shufersal_list_orders' } }), { code: 'FORBIDDEN' });
  await assert.rejects(requestPi({ op: 'lookup', principal: c('limited', 'shopper'), scope: [{ id: scopes[rami], store: rami, write: true }], store: rami, query: '' }), { code: 'INVALID_ARGUMENT' });
  const degraded = createSentinelPeerDispatcher({ db: central, history: new PriceHistory(undefined, { db: central }), requestPi: async () => {
    const error = new Error();
    error.code = 'PEER_UNAVAILABLE';
    throw error;
  } });
  const degradedTools = (await degraded({ op: 'list', principal: c('limited', 'shopper') })).tools;
  await assert.rejects(degraded({ op: 'call', principal: c('limited', 'shopper'), params: { name: add, arguments: args } }),
    { code: 'PEER_UNAVAILABLE' });
  assert.equal(latest().outcome, 'rejected');
  assert.equal(JSON.parse(latest().details).delivery, 'rpc_error');
  assert.ok(degradedTools.some(t => t.name === 'price_history'));
  assert.ok(degradedTools.every(t => !t.name.startsWith('rami_')));
  assert.equal(body(await degraded({ op: 'call', principal: c('limited', 'shopper'), params: { name: 'server_info' } })).stores[rami].connected, false);
  assert.ok(peerLog.some(line => JSON.parse(line).outcome === 'rpc_error'));
  assert.equal(ingressLog.length, peerLog.length);
  for (const line of [...ingressLog, ...peerLog]) {
    assert.doesNotMatch(line, /relay-key|shopper|viewer|Bearer|fixture\.test/);
  }
});
