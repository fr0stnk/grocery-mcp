import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGroceryServer } from '../src/app.js';
import { CART_PATH, createCartClient, isCartToolResult, validateCartRpc } from '../src/cart-rpc.js';
import { createCartJournal } from '../src/db/cart-syncs.js';
import { openDatabase } from '../src/db/database.js';
import { ensureEnvironmentStoreAccount, ensureLocalOwner } from '../src/db/people.js';
import { startHttpServer } from '../src/http.js';
import { createPiOperations, startPiGateway } from '../src/pi-gateway.js';
import { startSentinel } from '../src/sentinel.js';

const host = '127.0.0.1';
const tool = 'add_basket_to_cart';
const item = { productId: '42', name: 'חלב', quantity: 1, price: 6 };
const addition = { store: 'rami-levy', idempotency_key: 'cart-test', items: [item] };
const preview = { store: addition.store, items: addition.items, dry_run: true };
const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const url = (server, suffix) => 'http://' + host + ':' + server.address().port + suffix;
const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const body = result => JSON.parse(result.content[0].text);

function close(server) {
  return new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}

async function rpc(server, method, params = {}) {
  const response = await fetch(url(server, '/mcp'), {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).result;
}

const call = (server, name, args = {}) => rpc(server, 'tools/call', { name, arguments: args });

test('cart RPC verifies the write scope, payload and retry semantics', async () => {
  assert.doesNotThrow(() => validateCartRpc(addition));
  assert.doesNotThrow(() => validateCartRpc(preview));
  for (const args of [
    null, { ...addition, store: 'shufersal' }, { ...addition, user_id: 'other' },
    { ...addition, dry_run: 'true' }, { ...addition, idempotency_key: ' ' },
    { ...preview, dry_run: false }, { ...addition, items: [{ ...item, qty: 1 }] },
    { ...addition, items: [{ ...item, name: 2 }] }, { ...addition, items: [{ ...item, quantity: '1' }] },
    { ...addition, items: [{ ...item, price: -1 }] }, { ...addition, items: [{ ...item, productId: '1'.repeat(65) }] },
  ]) assert.throws(() => validateCartRpc(args), { code: 'INVALID_ARGUMENT' });
  assert.equal(isCartToolResult({ content: [{ type: 'text', text: '{' }] }), false);
  assert.equal(isCartToolResult(text({ unrelated: true })), false);
  assert.equal(isCartToolResult({ content: [{ type: 'image', data: '' }] }), false);
  assert.equal(isCartToolResult({ isError: true, ...text({ error: { code: 'CART_SYNC_UNKNOWN' } }) }), true);
  let wireCalls = 0;
  const check = async (args, reply, code) => {
    const client = createCartClient('http://example.test/cart/v1', { fetcher: async () => { wireCalls++; return reply; } });
    await assert.rejects(client(args), { code });
  };
  await check(addition, new Response('', { status: 403 }), 'CART_GATEWAY_UNAVAILABLE');
  await check(addition, new Response('', { status: 429 }), 'CART_GATEWAY_BUSY');
  await check(preview, new Response('', { status: 502 }), 'CART_GATEWAY_UNAVAILABLE');
  await check(addition, Response.json(text({ unrelated: true })), 'CART_SYNC_UNCONFIRMED');
  await check({ ...addition, items: [{ ...item, name: 'x'.repeat(65_536) }] }, null, 'INVALID_ARGUMENT');
  assert.equal(wireCalls, 4);
});

test('Sentinel retries an interrupted Pi reply through the existing cart journal', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grocery-cart-rpc-'));
  const file = path.join(dir, 'pi.db');
  const db = await openDatabase(file);
  const owner = ensureLocalOwner(db, {});
  const account = ensureEnvironmentStoreAccount(db, 'rami-levy', owner.id);
  const servers = [];
  t.after(async () => {
    for (const server of servers.reverse()) await close(server);
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  let quantity = 0;
  let sends = 0;
  const store = {
    id: 'rami-levy', label: 'Rami Levy', storeAccountId: account.id, cacheKey: account.id, tools: [],
    search: { maxLimit: 20, run: async () => [{ ...item, store: 'rami-levy', inStock: true }] },
  };
  const cartExecutor = async (_store, operation, { items }, observe) => {
    assert.equal(operation, 'rami_levy_add_items');
    const result = await observe({ [item.productId]: items[0].qty }, async () => {
      sends++;
      quantity += items[0].qty;
      return { ok: true, serverTotal: quantity * item.price, acceptedIds: [item.productId] };
    });
    return text(result);
  };
  const pi = await startHttpServer({ host, port: 0, makeServer: () => createGroceryServer([store], {
    cartExecutor, cartJournal: createCartJournal(db, file), userId: owner.id,
  }) });
  servers.push(pi);
  const operations = createPiOperations({ GROCERY_PI_MCP_PORT: String(pi.address().port), GROCERY_SENTINEL_RAMI_CART: '1' });
  assert.equal((await operations.health()).ramiCart, true);
  const gateway = await startPiGateway({ host, port: 0, peer: host, operations });
  servers.push(gateway);
  const deny = await startPiGateway({ host, port: 0, peer: '127.0.0.2', operations });
  servers.push(deny);
  const post = (server, args) => fetch(url(server, CART_PATH), { method: 'POST', headers, body: JSON.stringify(args) });
  assert.equal((await post(deny, addition)).status, 403);
  assert.equal((await post(gateway, { ...preview, dry_run: false })).status, 400);
  assert.equal(sends, 0);

  let droppedResult;
  let requests = 0;
  const proxy = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const input = JSON.parse(Buffer.concat(chunks));
    const forwarded = await post(gateway, input);
    const result = await forwarded.text();
    if (++requests === 2) {
      droppedResult = JSON.parse(result);
      req.socket.destroy();
      return;
    }
    res.writeHead(forwarded.status, headers).end(result);
  });
  await new Promise(resolve => proxy.listen(0, host, resolve));
  servers.push(proxy);
  const sentinel = await startSentinel({
    port: 0, file: path.join(dir, 'sentinel.db'), remoteCart: createCartClient(url(proxy, CART_PATH)),
    catalog: { connected: true, health: async () => ({ reachable: true }), request: async () => {} },
  });
  servers.push(sentinel);

  const tools = (await rpc(sentinel, 'tools/list')).tools;
  assert.deepEqual(tools.filter(t => t.annotations.readOnlyHint === false).map(t => t.name), [tool]);
  assert.deepEqual(tools.find(t => t.name === tool).inputSchema.properties.store.enum, ['rami-levy']);
  assert.equal(body(await call(sentinel, 'server_info')).readOnly, false);
  assert.equal((await (await fetch(url(sentinel, '/health'))).json()).ramiCart, true);
  assert.equal((await call(sentinel, 'save_preference', {})).isError, true);
  assert.equal(body(await call(sentinel, tool, preview)).results[0].status, 'would-add');
  assert.equal(db.prepare('SELECT count(*) AS count FROM cart_syncs').get().count, 0);
  assert.equal(body(await call(sentinel, tool, addition)).error.code, 'CART_SYNC_UNCONFIRMED');
  assert.equal(quantity, 1);
  assert.equal(body(droppedResult).serverTotal, null);
  assert.equal(body(droppedResult).totals.writeReportedCartSubtotal, 6);
  assert.equal(body(droppedResult).verification, 'unverified');
  assert.deepEqual(await call(sentinel, tool, addition), droppedResult);
  assert.equal(body(await call(sentinel, tool, { ...addition, items: [{ ...item, quantity: 2 }] })).error.code, 'IDEMPOTENCY_KEY_CONFLICT');
  assert.equal(quantity, 1);
  assert.equal(sends, 1);
  assert.deepEqual(db.prepare('SELECT status, server_total FROM cart_syncs').all().map(r => ({ ...r })), [
    { status: 'completed', server_total: null },
  ]);
});
