import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LOOKUP_HEADER, LOOKUP_VERSION } from '../src/catalog-lookup.js';
import { CATALOG_PATH, createCatalogClient, listenPort, tailnetAddress, validBatch } from '../src/catalog-rpc.js';
import { openDatabase } from '../src/db/database.js';
import { createPiOperations, startPiGateway } from '../src/pi-gateway.js';
import { restore, snapshot } from '../src/sentinel-backup.js';
import { startSentinel } from '../src/sentinel.js';

const HOST = '127.0.0.1';
const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const known = { kind: 'lookup', store: 'shufersal', query: 'חלב' };
const health = [{ kind: 'health' }];

async function temporary(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grocery-sentinel-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function httpUrl(server, suffix = '') {
  return 'http://' + HOST + ':' + server.address().port + suffix;
}

function close(server) {
  return new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}

test('catalog wire validation accepts only known read operations and exact argument keys', () => {
  assert.equal(tailnetAddress('100.127.0.254'), '100.127.0.254');
  for (const value of ['100.128.0.1', '100.63.0.1', '101.64.0.1', '100.64.0.256', undefined]) assert.throws(() => tailnetAddress(value));
  assert.equal(listenPort('18992'), 18992);
  for (const value of ['443', '3.14', '65536', 'invalid']) assert.throws(() => listenPort(value));
  assert.equal(validBatch([{ kind: 'delivery', store: 'rami-levy' }, known, ...health, { kind: 'accounts' }]), true);
  for (const ops of [null, {}, [], Array(17).fill(known), [null], [[]], [{ kind: 'health', store: 'shufersal' }], [{ ...known, store: 'other' }], [{ ...known, query: '  ' }], [{ ...known, query: 78 }], [{ ...known, query: 'x'.repeat(257) }], [{ ...known, limit: 1 }], [{ kind: 'cart_write', store: 'rami-levy' }]]) {
    assert.equal(validBatch(ops), false);
  }
});

test('Pi proxy restricts fallback tools and publishes sanitized account health', async () => {
  const calls = [];
  const local = createPiOperations({ GROCERY_SHUFERSAL_SEARCH: 'adapter', GROCERY_RAMI_LEVY_SEARCH: 'adapter' }, {
    fetcher: async (url, { body }) => {
      calls.push(url);
      if (url.endsWith('/health')) return Response.json({ ok: true });
      const { params } = JSON.parse(body);
      if (params.name === 'shufersal_search_products') {
        assert.deepEqual(params.arguments, { query: 'חלב', limit: 20 });
        return Response.json({ result: { content: [{ type: 'text', text: JSON.stringify([{ code: 'P_1', name: 'חלב', price: 7, inStock: true }]) }] } });
      }
      assert.equal(params.name, 'account_status');
      return Response.json({ result: { content: [{ text: JSON.stringify({
        stores: { shufersal: { state: 'ok', detail: 'private@example.test' }, 'rami-levy': { state: 'rejected', token: { private: true } } },
        warnings: ['private warning'],
      }) }] } });
    },
  });
  assert.equal((await local.lookup(known))[0].productId, 'P_1');
  const hit = await local.lookup(known, LOOKUP_VERSION);
  assert.equal(hit.value[0].productId, 'P_1');
  assert.equal(hit.cached, false);
  assert.equal(hit.stale, false);
  assert.ok(Number.isFinite(Date.parse(hit.fetchedAt)));
  assert.deepEqual(await local.accounts(), {
    stores: { shufersal: { state: 'ok', loggedIn: true }, 'rami-levy': { state: 'rejected', loggedIn: false } },
    warnings: ['rami-levy login requires attention on Pi'],
  });
  assert.equal((await local.delivery({ store: 'rami-levy' })).minimumOrder, 50);
  assert.equal((await local.health()).upstream, true);
  assert.ok(calls.every(url => url.startsWith('http://127.0.0.1:8791/')));
  const down = createPiOperations({}, { fetcher: async () => { throw new Error('private error'); } });
  assert.equal((await down.health()).upstream, false);
  await assert.rejects(down.accounts());
});

test('gateway validates the real peer, bounds requests and isolates failed store operations', async t => {
  let calls = 0;
  const operations = {
    health: () => ({ upstream: true }),
    lookup: async ({ query }, version) => {
      ++calls;
      if (query === 'fixture') return version === LOOKUP_VERSION ? { value: [], cached: false } : [];
      if (query === 'slow') return new Promise(resolve => setTimeout(resolve, 200));
      throw new Error('sensitive upstream error');
    },
  };
  const gateway = await startPiGateway({ host: HOST, port: 0, peer: HOST, operations, batchTimeout: 100 });
  t.after(() => close(gateway));
  const url = httpUrl(gateway, CATALOG_PATH);
  const post = (body, opts) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body), ...opts });
  assert.equal((await fetch(url)).status, 404);
  assert.equal((await fetch(httpUrl(gateway, '/cart/v1'), { method: 'POST', headers, body: '{}' })).status, 404);
  assert.equal((await post(health, { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await post([{ ...known, path: '/mcp' }])).status, 400);
  assert.equal((await post(null, { body: '{bad' })).status, 400);
  assert.equal((await post(known, { body: '"' + 'x'.repeat(17_000) + '"' })).status, 413);
  assert.deepEqual(await (await post([known, ...health])).json(), [
    { ok: false, error: 'STORE_UNAVAILABLE' }, { ok: true, value: { upstream: true } },
  ]);
  assert.equal((await post([{ ...known, query: 'slow' }])).status, 504);
  assert.equal(calls, 2);
  const lookup = { ...known, query: 'fixture' };
  assert.deepEqual(await (await post([lookup])).json(), [{ ok: true, value: [] }]);
  assert.deepEqual(await createCatalogClient(url).request(lookup), { value: [], cached: false });

  const denied = await startPiGateway({ host: HOST, port: 0, peer: '127.0.0.2', operations });
  t.after(() => close(denied));
  const res = await fetch(httpUrl(denied, CATALOG_PATH), {
    method: 'POST', headers: { ...headers, 'x-forwarded-for': '127.0.0.2' }, body: JSON.stringify([known]),
  });
  assert.equal(res.status, 403);
  assert.equal(calls, 4);
});

test('Sentinel exposes six read tools, keeps local prices offline and reconnects', async t => {
  const file = path.join(await temporary(t), 'grocery.db');
  let reachable = true;
  const batches = [];
  const catalog = createCatalogClient('http://unused.test', { fetcher: async (_url, { body, headers }) => {
    assert.equal(headers[LOOKUP_HEADER], String(LOOKUP_VERSION));
    const ops = JSON.parse(body);
    batches.push(ops);
    if (!reachable) throw new Error('network down');
    return Response.json(ops.map(({ kind, store, query }) => ({ ok: true, value: {
      health: { upstream: true, version: 'test', commit: 'sha' },
      accounts: { stores: { shufersal: { state: 'ok' } }, warnings: [] },
      delivery: { fee: 35.9, source: 'site', minimumOrder: null },
      lookup: query === 'legacy' ? [{ store, productId: 'legacy', name: query, price: 17 }] :
        { value: [{ store, productId: 'fixture', name: query, price: 7, priceBasis: 'unit', barcode: '7290004131074' }],
          fetchedAt: new Date().toISOString(), cached: false, stale: false },
    }[kind] })));
  } });
  const mcp = await startSentinel({ port: 0, file, catalog });
  t.after(() => close(mcp));
  const url = httpUrl(mcp);
  async function rpc(method, params) {
    const res = await fetch(url + '/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return (await res.json()).result;
  }
  const call = (name, args = {}) => rpc('tools/call', { name, arguments: args });
  const data = async (...args) => JSON.parse((await call(...args)).content[0].text);

  const firstHealth = await (await fetch(url + '/health')).json();
  assert.equal(firstHealth.sqlite.journalMode, 'wal');
  assert.equal(firstHealth.pi.reachable, true);
  assert.equal((await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } })).serverInfo.name, 'grocery-mcp');
  const { tools } = await rpc('tools/list');
  assert.deepEqual(tools.map(t => t.name).sort(), [
    'account_status', 'compare_basket', 'list_preferences', 'price_history', 'search_all_stores', 'server_info',
  ]);
  assert.equal((await data('server_info')).commit, firstHealth.commit);
  assert.equal((await call('add_basket_to_cart', {})).isError, true);
  assert.equal((await call('save_preference', {})).isError, true);
  assert.equal('source' in tools.find(tool => tool.name === 'compare_basket').inputSchema.properties, false);
  assert.equal((await call('compare_basket', { source: { store: 'shufersal' } })).isError, true);
  assert.equal((await data('account_status')).stores.shufersal.state, 'ok');
  assert.equal((await data('search_all_stores', { query: 'חלב' })).results.length, 2);
  assert.ok(batches.some(ops => ops.filter(op => op.kind === 'lookup').length === 2));
  const historyArgs = { store: 'shufersal', productId: 'fixture' };
  const before = await data('price_history', historyArgs);
  assert.match(JSON.stringify(before), /7290004131074/);
  const legacy = await data('search_all_stores', { query: 'legacy', stores: ['shufersal'] });
  assert.equal(legacy.results.length, 1);
  assert.equal(legacy.stores.shufersal.stale, true);
  assert.equal(legacy.stores.shufersal.fetchedAt, null);
  assert.deepEqual((await data('price_history', { ...historyArgs, productId: 'legacy' })).products, []);

  reachable = false;
  const down = await (await fetch(url + '/health')).json();
  assert.equal(down.ok, true);
  assert.equal(down.pi.reachable, false);
  assert.deepEqual(await data('price_history', historyArgs), before);
  assert.equal((await data('account_status')).stores.shufersal.state, 'unknown');
  const basket = { items: [{ query: 'לחם', quantity: 1 }] };
  const unavailable = await data('compare_basket', basket);
  assert.equal(unavailable.stores.shufersal.ok, false);
  assert.equal(unavailable.stores['rami-levy'].ok, false);

  reachable = true;
  assert.equal((await data('compare_basket', basket)).stores.shufersal.ok, true);
  assert.equal((await data('server_info')).stores.shufersal.connected, true);
});

test('online snapshot includes committed WAL rows, authenticates ciphertext and refuses replacement', async t => {
  const dir = await temporary(t);
  const source = path.join(dir, 'source.db');
  const keyFile = path.join(dir, 'key');
  const destination = path.join(dir, 'restored.db');
  await fs.writeFile(keyFile, randomBytes(32).toString('hex'));
  const db = await openDatabase(source);
  t.after(() => db.close());
  db.exec("INSERT INTO prices (store, product_id, day, name, price, seen_at) VALUES ('shufersal', 'test', '2026-01-01', 'fixture', 7, '2026-01-01')");
  assert.ok((await fs.stat(source + '-wal')).size > 0);
  const result = await snapshot({ source, directory: dir, keyFile });
  assert.equal(result.prices, 1);
  assert.ok(result.migrations.length);
  const archive = path.join(dir, result.name);
  const original = await fs.readFile(archive);
  assert.equal(original.includes(Buffer.from('SQLite format 3')), false);
  assert.deepEqual(await restore({ archive, destination, keyFile }), { migrations: result.migrations, prices: 1 });
  await assert.rejects(restore({ archive, destination, keyFile }), { code: 'EEXIST' });
  const other = path.join(dir, 'other.db');
  original[31] ^= 1;
  await fs.writeFile(archive, original);
  await assert.rejects(restore({ archive, destination: other, keyFile }), /SHA-256/);
  await fs.writeFile(archive + '.sha256', createHash('sha256').update(original).digest('hex'));
  await assert.rejects(restore({ archive, destination: other, keyFile }), /authenticate/);
  await assert.rejects(fs.stat(other), { code: 'ENOENT' });
});
