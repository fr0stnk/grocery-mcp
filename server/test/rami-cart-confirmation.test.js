import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createGroceryToolHandlers } from '../src/app.js';
import { SearchCache } from '../src/cache.js';
import { createCartJournal } from '../src/db/cart-syncs.js';
import { openDatabase } from '../src/db/database.js';
import { ensureEnvironmentStoreAccount, ensureLocalOwner } from '../src/db/people.js';
import { withMcpRequestId } from '../src/mcp-request-log.js';
import { addBasketToCart } from '../src/order.js';
import { executeRamiCart } from '../src/rami-cart.js';

const basket = 'add_basket_to_cart';
const fixtureItems = [
  ['13', 1, 3.9, 'kg'], ['4', 0.5, 3.9, 'kg'], ['349597', 0.5, 34.5, 'kg'],
  ['425668', 1, 9, 'unit'], ['415895', 1, 8.9, 'unit'], ['417430', 1, 12.7, 'unit'], ['388214', 1, 8.3, 'unit'],
];
const inputs = fixtureItems.map(([productId, quantity]) => ({ productId, quantity, name: 'synthetic-cart-product' }));
const products = fixtureItems.map(([productId, , price, priceBasis]) => ({
  productId, price, priceBasis, store: 'rami-levy', name: 'synthetic-cart-product', inStock: true,
}));
const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'grocery-rami-confirmation-'));
  const file = path.join(dir, 'grocery.db');
  const db = await openDatabase(file);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  const owner = ensureLocalOwner(db, {});
  const account = ensureEnvironmentStoreAccount(db, 'rami-levy', owner.id);
  const context = { storeAccountId: account.id, accountRef: 'private-account-marker', branch: '412', fulfillmentRef: 'private-delivery-marker' };
  const initial = new Map();
  const remote = new Map(initial);
  const unavailable = new Map();
  let local = [];
  let writes = 0;
  let reads = 0;
  let payload;
  const state = {
    remote, unavailable, initial, separateRead: true, totals: null,
    apply: () => true,
    readContext: () => context,
  };
  class CartStore {
    snapshot() { return local.map(x => ({ ...x })); }
    replaceAll(rows) { local = rows.map(x => ({ ...x })); }
    setLastServerTotal() {}
    close() {}
  }
  class RamiLevyClient {
    cartReadContext(accountId) {
      assert.equal(accountId, context.storeAccountId);
      return context;
    }
    async readCartSnapshot() {
      reads++;
      if (state.readFails) throw new Error('private failure marker');
      return { context: state.readContext(reads), complete: true,
        items: [...remote].map(([productId, quantity]) => ({ productId, quantity, inStock: !unavailable.has(productId) }))
          .concat([...unavailable.keys()].filter(id => !remote.has(id)).map(productId => ({ productId, quantity: 0, inStock: false }))),
        ...(writes ? state.totals : null) };
    }
    async syncCart(items, readContext) {
      assert.deepEqual(readContext, state.separateRead ? context : undefined);
      writes++;
      payload = items;
      remote.clear();
      for (const [id, qty] of Object.entries(items)) if (state.apply(id)) remote.set(id, Number(qty));
      if (state.loseReply) throw new Error('synthetic lost reply with private payload');
      return { ok: true, acceptedIds: Object.keys(items), serverTotal: 62 };
    }
  }
  const modules = async () => ({
    CartStore,
    RamiLevyClient: state.separateRead ? RamiLevyClient : class {
      syncCart = new RamiLevyClient().syncCart;
    },
    ramiLevyToolHandlers: (cart, client) => {
      async function mutate(operation) {
        const before = cart.snapshot();
        operation();
        try {
          const items = Object.fromEntries(cart.snapshot().map(item => [item.productId, item.qty.toFixed(2)]));
          const { ok, serverTotal } = await client.syncCart(items);
          return text({ ok, serverTotal });
        } catch (error) {
          cart.replaceAll(before);
          throw error;
        }
      }
      const add = (items) => mutate(() => {
        const pending = new Map(cart.snapshot().map(item => [item.productId, item]));
        for (const item of items) pending.set(item.productId, { ...item, qty: (pending.get(item.productId)?.qty ?? 0) + item.qty });
        cart.replaceAll([...pending.values()]);
      });
      return {
        addItem: args => add([args]),
        addItems: ({ items }) => add(items),
        removeItem: ({ productId }) => mutate(() => cart.replaceAll(cart.snapshot().filter(item => item.productId !== productId))),
        clearCart: () => mutate(() => cart.replaceAll([])),
      };
    },
  });
  const store = {
    id: 'rami-levy', label: 'fixture', storeAccountId: account.id, cacheKey: randomUUID(), cwd: dir, args: ['mock'],
    tools: ['add_item', 'remove_item', 'clear_cart'].map(name => ({ name: 'rami_levy_' + name })),
    exposedName: name => name,
    env: { RAMI_LEVY_BEARER_TOKEN: 'private-token-marker', RAMI_LEVY_ECOM_TOKEN: 'synthetic-ecom',
      RAMI_LEVY_USER_AGENT: 'synthetic-agent' },
    search: { maxLimit: 20, run: async () => products },
  };
  const handler = (database = db) => createGroceryToolHandlers([store], {
    cartJournal: createCartJournal(database, file), userId: owner.id,
    cartExecutor: (store, operation, args, observe) => executeRamiCart(store, operation, args, observe, modules),
  });
  const call = async (name, args = {}, handlers = handler()) => JSON.parse((await handlers.call({ name, arguments: args })).content[0].text);
  return { ...state, state, db, call, handler, file, store, local: () => local, payload: () => payload, writes: () => writes, reads: () => reads };
}

const add = (idempotency_key, items = inputs) => ({ store: 'rami-levy', idempotency_key, items });
const brief = response => ({ verification: response.verification, complete: response.complete, added: response.added,
  rejected: response.rejected, unverified: response.unverified, totals: response.totals,
  results: response.results.map(({ productId, quantity, status, code, safeToRetry }) => ({ productId, quantity, status, code, safeToRetry })) });

test('a separate complete checkout read verifies all seven rows, including short IDs and half a kilogram', async t => {
  const f = await fixture(t);
  f.state.totals = { productSubtotal: 62, deliveryFee: 35.9, checkoutTotal: 97.9 };
  const result = await f.call(basket, add('verified'));
  assert.deepEqual([result.verification, result.complete, result.added, result.accepted, result.serverTotal], ['verified', true, 7, 7, 62]);
  assert.deepEqual([f.payload()['4'], f.payload()['13'], f.payload()['349597']], ['0.50', '1.00', '0.50']);
  assert.equal(result.totals.verifiedCheckoutTotal, 97.9);
  assert.equal(f.writes(), 1);
  const cleared = await f.call('rami_levy_clear_cart');
  assert.equal(cleared.verification, 'verified');
  assert.deepEqual(f.remote, f.initial);
});

test('incident fixture separates three verified, two OOS and two missing rows and retries only absent quantities', async t => {
  const f = await fixture(t);
  f.state.apply = id => ['349597', '415895', '388214'].includes(id);
  f.unavailable.set('425668', 0);
  f.unavailable.set('417430', 0);
  f.state.totals = { productSubtotal: 34.45, deliveryFee: 35.9, checkoutTotal: 70.35 };
  const first = await f.call(basket, add('mixed'));
  assert.deepEqual([first.verification, first.added, first.rejected, first.complete, first.serverTotal], ['partial', 3, 4, false, 34.45]);
  assert.deepEqual(first.results.map(line => [line.productId, line.status, line.code, line.safeToRetry]), [
    ['13', 'rejected', 'CART_NOT_APPLIED', true], ['4', 'rejected', 'CART_NOT_APPLIED', true],
    ['349597', 'added', undefined, false], ['425668', 'rejected', 'OUT_OF_STOCK', true],
    ['415895', 'added', undefined, false], ['417430', 'rejected', 'OUT_OF_STOCK', true], ['388214', 'added', undefined, false],
  ]);
  assert.deepEqual([first.totals.writeReportedCartSubtotal, first.totals.verifiedDeliveryFee, first.totals.verifiedCheckoutTotal, first.totals.mismatch],
    [62, 35.9, 70.35, true]);
  assert.deepEqual(f.local().map(line => line.productId).sort(), [...f.remote.keys()].sort());
  const second = await openDatabase(f.file);
  t.after(() => second.close());
  assert.deepEqual(await f.call(basket, add('mixed'), f.handler(second)), first);
  assert.equal(f.writes(), 1);
  const previouslyApplied = new Map(f.remote);
  f.state.apply = id => id === '13' || previouslyApplied.has(id);
  const retry = await f.call(basket, add('retry-absent-13', [inputs[0]]));
  assert.equal(retry.results[0].status, 'added');
  assert.deepEqual(f.remote, new Map([['13', 1], ...previouslyApplied]));
  assert.equal(f.writes(), 2);
  const afterRetry = [...f.remote];
  f.state.totals = null;
  await f.call('rami_levy_clear_cart');
  assert.deepEqual(f.remote, f.initial);
  if (process.env.GROCERY_TEST_CART_EVIDENCE) {
    await writeFile(process.env.GROCERY_TEST_CART_EVIDENCE, JSON.stringify({ initial: [...f.initial], response: brief(first),
      afterFirst: [...previouslyApplied], afterRetry, restored: [...f.remote], writesWithRestoration: f.writes() }, null, 2) + '\n');
  }
});

test('a persisted OOS quantity blocks retry and the next POST, preserving the full storefront state', async t => {
  const f = await fixture(t);
  f.state.apply = id => !['4', '13'].includes(id);
  f.unavailable.set('425668', 1);
  f.unavailable.set('417430', 1);
  const result = await f.call(basket, add('retained'));
  assert.equal(result.added, 3);
  assert.equal(result.results.find(line => line.productId === '425668').cartQuantity, 1);
  assert.ok(result.results.every(line => !line.safeToRetry));
  const stored = new Map(f.remote);
  const attemptedRetry = await f.call(basket, add('unsafe-retry', [inputs[0]]));
  assert.equal(attemptedRetry.error.code, 'CART_BASELINE_MISMATCH');
  assert.deepEqual(f.remote, stored);
  assert.equal(f.writes(), 1);
});

test('independent read from the wrong context cannot authorize a write, verify results or align the local cart', async t => {
  const f = await fixture(t);
  for (const [key, value] of [['accountRef', 'wrong-account'], ['branch', 'wrong-branch'], ['fulfillmentRef', 'wrong-delivery']]) {
    f.state.readContext = () => ({ storeAccountId: f.store.storeAccountId, accountRef: 'private-account-marker', branch: '412',
      fulfillmentRef: 'private-delivery-marker', [key]: value });
    assert.equal((await f.call(basket, add('wrong-' + key, [inputs[0]]))).error.code, 'CART_CONTEXT_MISMATCH');
  }
  assert.equal(f.writes(), 0);
  const nextRead = f.reads() + 1;
  f.state.readContext = read => ({ storeAccountId: f.store.storeAccountId, accountRef: 'private-account-marker', branch: '412',
    fulfillmentRef: read === nextRead ? 'private-delivery-marker' : 'wrong-delivery' });
  assert.equal((await f.call(basket, add('wrong-after', [inputs[0]]))).verification, 'unverified');
  assert.deepEqual(f.local().map(row => row.productId), ['13']);
});

test('known remote-only products prevent additions, removals and clear before the retailer POST', async t => {
  const f = await fixture(t);
  const direct = await f.call('rami_levy_add_item', { productId: '13', name: 'synthetic', price: 3.9, qty: 1 });
  assert.equal(direct.results[0].status, 'added');
  f.remote.set('765', 2);
  const before = new Map(f.remote);
  const remove = await f.call('rami_levy_remove_item', { productId: '13' });
  const clear = await f.call('rami_levy_clear_cart');
  const addition = await f.call(basket, add('foreign-baseline', [inputs[2]]));
  assert.ok([remove, clear, addition].every(result => result.error.code === 'CART_BASELINE_MISMATCH'));
  assert.deepEqual(f.remote, before);
  assert.equal(f.writes(), 1);
});

test('independent rows may be verified while conflicting totals keep the write incomplete', async t => {
  const f = await fixture(t);
  f.state.totals = { productSubtotal: 62, deliveryFee: 35.90, checkoutTotal: 99 };
  const result = await f.call(basket, add('total-mismatch', [inputs[2]]));
  assert.equal(result.results[0].status, 'added');
  assert.deepEqual([result.complete, result.verification, result.verificationCode], [false, 'partial', 'CART_TOTAL_MISMATCH']);
  assert.equal(result.totals.verifiedCheckoutTotal, 99);
  f.state.readFails = true;
  const unavailable = await f.call(basket, add('remote-read-error', [inputs[0]]));
  assert.equal(unavailable.verification, 'unverified');
  assert.equal(unavailable.results[0].safeToRetry, false);
  assert.equal(f.writes(), 2);
});

test('write acknowledgments alone stay unverified, old keys replay safely, and lost replies never resend', async t => {
  const f = await fixture(t);
  f.state.separateRead = false;
  const args = add('ack-only', [inputs[1], inputs[2]]);
  const result = await f.call(basket, args);
  assert.deepEqual([result.verification, result.added, result.complete, result.serverTotal, result.totals.writeReportedCartSubtotal],
    ['unverified', 0, false, null, 62]);
  assert.ok(result.results.every(line => line.writeReportedAccepted && !line.safeToRetry));
  const row = f.db.prepare('SELECT result FROM cart_syncs WHERE idempotency_key = ?').get('ack-only');
  const legacy = JSON.parse(row.result);
  legacy.response = text({ store: 'rami-levy', requested: 2, added: 2, accepted: 2, rejected: 0, complete: true, serverTotal: 62,
    results: result.results.map(({ productId, quantity, price }) => ({ productId, quantity, price, status: 'added' })) });
  delete legacy.evidence;
  f.db.prepare('UPDATE cart_syncs SET result = ? WHERE idempotency_key = ?').run(JSON.stringify(legacy), 'ack-only');
  const replay = await f.call(basket, args);
  assert.deepEqual(brief(replay), brief(result));
  assert.deepEqual(JSON.parse(f.db.prepare('SELECT result FROM cart_syncs WHERE idempotency_key = ?').get('ack-only').result), legacy);
  assert.equal(f.writes(), 1);
  f.state.loseReply = true;
  const lost = add('lost', [inputs[0]]);
  const failure = await f.call(basket, lost);
  assert.equal(failure.error.code, 'CART_SYNC_UNKNOWN');
  assert.deepEqual(await f.call(basket, lost), failure);
  assert.equal(f.writes(), 2);
  assert.equal(f.remote.get('13'), 1);
  assert.ok(failure.results.every(line => !line.safeToRetry));
});

test('stale catalog offers and quantities unsupported by the adapter stay out of the payload', async t => {
  const f = await fixture(t);
  let clock = Date.now();
  const cache = new SearchCache({ now: () => clock, ttlMs: 10 });
  const store = { ...f.store, search: { maxLimit: 20, run: async () => { throw new Error('offline'); } } };
  await cache.get('rami-levy|' + store.cacheKey + '|old', () => [products[0]]);
  clock += 30;
  const result = await addBasketToCart([store], add('stale', [{ ...inputs[0], name: 'old' }]), { cache });
  assert.equal(result.results[0].code, 'STORE_UNAVAILABLE');
  assert.equal(result.results[0].catalogStock, 'stale');
  assert.equal(result.results[0].catalogAgeMs, 30);
  const invalid = await f.call(basket, add('precision', [{ ...inputs[1], quantity: 0.005 }]));
  assert.equal(invalid.results[0].code, 'INVALID_QUANTITY');
  assert.equal(f.writes(), 0);
});

test('cart diagnostics reuse the journal operation ID and never include private fields', async t => {
  const f = await fixture(t);
  const traceId = randomUUID();
  const replayId = randomUUID();
  const lines = [];
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, 'write', (chunk, ...args) => {
    if (String(chunk).startsWith('{"event":"rami_cart_sync"')) { lines.push(String(chunk)); return true; }
    return write(chunk, ...args);
  });
  const args = add('private-key-marker', [inputs[1]]);
  await withMcpRequestId(traceId, () => f.call(basket, args));
  await withMcpRequestId(replayId, () => f.call(basket, args));
  const [first, retry] = lines.map(JSON.parse);
  assert.equal(lines.length, 2);
  assert.equal(first.request_id, traceId);
  assert.equal(retry.request_id, replayId);
  assert.equal(first.operation_id, retry.operation_id);
  assert.equal(first.operation_id, f.db.prepare('SELECT id FROM cart_syncs').get().id);
  assert.deepEqual([first.replay, retry.replay, first.write_outcome, first.write_http_status], [false, true, 'acknowledged', null]);
  assert.deepEqual(first.counts, { added: 1, removed: 0, rejected: 0, unverified: 0, preview: 0 });
  assert.deepEqual(retry.counts, first.counts);
  assert.equal(first.outcome, 'verified');
  assert.doesNotMatch(lines.join(''), /private-|synthetic-cart-product|productId|quantity|"lines"|"totals"|subtotal/i);
  const original = process.env.GROCERY_MCP_REQUEST_LOG;
  process.env.GROCERY_MCP_REQUEST_LOG = '0';
  try { await withMcpRequestId(randomUUID(), () => f.call(basket, args)); } finally {
    if (original === undefined) delete process.env.GROCERY_MCP_REQUEST_LOG;
    else process.env.GROCERY_MCP_REQUEST_LOG = original;
  }
  assert.equal(lines.length, 2);
});
