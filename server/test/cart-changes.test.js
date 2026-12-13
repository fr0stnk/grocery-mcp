import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { cartGeneration, withCartGeneration } from '../src/cart-change-scope.js';
import { createSentinelPeerDispatcher } from '../src/cutover.js';
import { openCartChanges } from '../src/db/cart-changes.js';
import { openDatabase } from '../src/db/database.js';
import { ensureEnvironmentStoreAccount, ensureLocalOwner } from '../src/db/people.js';
import { createStoreSelections } from '../src/db/store-access.js';
import { PriceHistory } from '../src/history.js';
import { createPiStoreRouter } from '../src/pi-store-routing.js';
import { searchCache } from '../src/search.js';
import { StoreClient } from '../src/stores.js';

const sku = 'P_7290004131074';
const shuf = 'shufersal';
const rami = 'rami-levy';
const names = ['plan_basket', 'preview_cart_change', 'apply_cart_change', 'get_cart_change'];
const respond = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const read = result => JSON.parse(result.content[0].text);
const base = { productId: sku, quantity: 2 };
const privateText = 'private store information';

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grocery-versioned-'));
  const file = path.join(root, 'grocery.db');
  const db = await openDatabase(file);
  const history = new PriceHistory(undefined, { db });
  const owner = { userId: ensureLocalOwner(db, {}).id, role: 'owner' };
  const shopper = { userId: 'shopper', role: 'shopper' };
  const accounts = {};
  const selections = createStoreSelections(db);
  const clock = { time: Date.now() + 60000 };
  const state = { cart: [], writes: 0, price: '6.50 ₪', code: sku, actual: 2, events: [] };
  db.prepare("INSERT INTO users(id,idp_sub,created_at) VALUES('shopper','test:shopper','now')").run();

  const stores = {};
  for (const id of [shuf, rami]) {
    accounts[id] = ensureEnvironmentStoreAccount(db, id, owner.userId).id;
    db.prepare("INSERT INTO store_access(user_id,store_account_id,role,created_at) VALUES('shopper',?,'shopper','now')").run(accounts[id]);
    for (const p of [owner, shopper]) selections.choose(p.userId, accounts[id], id);
    stores[id] = {
      id, storeAccountId: accounts[id], label: id, cacheKey: accounts[id], client: true,
      exposedName: name => id === shuf ? 'shufersal_' + name : name,
      tools: ['view_cart', 'search_products', 'add_to_cart', 'set_quantity'].map(name => ({
        name, annotations: { readOnlyHint: ['search_products', 'view_cart'].includes(name) }, inputSchema: { type: 'object' },
      })),
      search: { maxLimit: 20, run: async () => [{
        productId: id === shuf ? sku : '123', store: id, barcode: '7290004131074', name: 'חלב', price: 6.5, priceBasis: 'unit',
        inStock: true, sellingMethod: 'BY_UNIT', ...state.offer,
      }] },
      async callTool(name, args) {
        state.events.push(name);
        if (id !== shuf) throw new Error('Unexpected Rami Levy write');
        if (name === 'search_products') return respond([{ code: state.code, price: state.price, name: 'חלב', inStock: true,
          brand: null, unit: null, sellingMethod: state.method ?? 'BY_UNIT' }]);
        if (name === 'view_cart') {
          state.onView?.();
          return respond({ products: state.cart, productCount: state.count ?? state.cart.length, savings: 0, deliveryWindow: null });
        }
        state.writes++;
        await state.pause?.();
        if (state.lost) throw new Error(privateText);
        assert.equal(name, 'add_to_cart');
        assert.deepEqual(args.items, [{ code: sku, quantity: 2 }]);
        if (state.rejected) return respond({ dryRun: false, counts: { complete: false, added: 0, needsAttention: 1 },
          lines: [{ line: 1, input: sku, code: sku, status: 'out-of-stock' }] });
        state.cart.push({ code: sku, quantity: state.actual, name: privateText, sellingMethod: 'BY_UNIT', lineTotal: 6.5 * state.actual });
        if (state.incomplete) state.count = 0;
        return respond({ summary: privateText, dryRun: false, counts: { requestedLines: 1, complete: true, added: 1 },
          lines: [{ line: 1, input: sku, code: sku, status: 'added', quantity: 2, cartQuantity: 2 }] });
      },
    };
  }
  const execute = createPiStoreRouter({ bindings: {
    legacy: [], use: (binding, fn) => fn({ store: stores[binding.store], delivery: () => null }),
  } });
  const requestPi = async request => {
    if (state.down) throw new Error(privateText);
    state.beforeRequest?.(request);
    const reply = await execute(request);
    state.onRequest?.(request, reply);
    return reply;
  };
  const journals = new Set();
  function connection(enabled = true) {
    const cartChanges = enabled ? openCartChanges(file) : undefined;
    if (cartChanges) journals.add(cartChanges);
    const dispatch = createSentinelPeerDispatcher({ db, history, requestPi, accountRouting: true, cartChanges, now: () => clock.time });
    const call = async (name, args, principal = owner) => read(await dispatch({ op: 'call', principal, params: { name,
      arguments: { version: 1, store_account_id: accounts[shuf], ...args } } }));
    const list = async (principal = owner) => (await dispatch({ op: 'list', principal })).tools.map(tool => tool.name).filter(n => names.includes(n));
    const prepare = async (principal = owner) => {
      const plan = await call(names[0], { store: shuf, items: [base] }, principal);
      const preview = await call(names[1], { plan_id: plan.plan_id }, principal);
      const args = { preview_id: preview.preview_id, confirm: true, idempotency_key: 'private-retry-key' };
      return { plan, preview, args };
    };
    return { call, list, prepare, close: () => { cartChanges?.close(); journals.delete(cartChanges); } };
  }
  t.after(() => {
    for (const handle of journals) handle.close();
    searchCache.clear();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { ...connection(), connection, accounts, db, file, state, clock, owner, shopper, stores };
}

function assertApplyAudit(f, outcome, delivery) {
  const row = f.db.prepare("SELECT outcome, details FROM audit_log WHERE tool='apply_cart_change' ORDER BY rowid DESC LIMIT 1").get();
  assert.equal(row.outcome, outcome);
  assert.deepEqual(JSON.parse(row.details), { delivery });
}

test('an adapter reconnect while awaiting the client prevents dispatch across connections', async () => {
  const store = new StoreClient({ id: shuf, cacheKey: 'fixture' });
  let writes = 0;
  store.client = { callTool: async () => { writes++; } };
  const generation = cartGeneration(store);
  const same = () => withCartGeneration(store, generation, () => store.callTool('add_to_cart', {}));
  await same();
  assert.equal(writes, 1);
  store.connect = async () => {
    store.client = { callTool: async () => { writes++; } };
    return store.client;
  };
  await assert.rejects(same(), { code: 'ACCOUNT_BINDING_MISMATCH' });
  assert.equal(writes, 1);
});

test('explicit opt-in through the routed handler checks the pinned wire shapes and persists a verified change', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.connection(false).list(), []);
  await assert.rejects(f.connection(false).call('plan_basket', { store: shuf, items: [base] }), { code: 'FORBIDDEN' });
  assert.deepEqual(await f.list(), names);
  const { plan, preview, args } = await f.prepare();
  assert.equal(plan.subtotalAgorot, 1300, JSON.stringify(plan));
  assert.equal(preview.canApply, true, JSON.stringify(preview));
  assert.deepEqual(preview.items, [{ ...base, unitPriceAgorot: 650, before: 0, target: 2 }]);
  assert.equal(f.state.writes, 0);
  const done = await f.call('apply_cart_change', args);
  assert.equal(done.state, 'verified', JSON.stringify(done));
  assert.equal(done.complete, true);
  assert.deepEqual(done.lines, [{ index: 0, before: 0, target: 2, observed: 2 }]);
  const events = [...f.state.events];
  f.close();
  f.clock.time += 3600000;
  const resumed = f.connection();
  assert.deepEqual(await resumed.call('apply_cart_change', args), done);
  assert.deepEqual(await resumed.call('get_cart_change', { preview_id: preview.preview_id }), done);
  assert.deepEqual(f.state.events, events);
  assert.equal(f.state.writes, 1);
  const audit = JSON.stringify(f.db.prepare('SELECT * FROM audit_log').all());
  for (const text of [privateText, sku, args.idempotency_key, preview.preview_id, plan.plan_id]) assert.ok(!audit.includes(text));
  assert.equal(fs.statSync(f.file + '.cart-changes-v1').mode & 0o777, 0o700);
  assert.equal(fs.statSync(f.file + '.cart-changes-v1/changes.db').mode & 0o777, 0o600);
});

test('unknown versions, unapproved edits, duplicate codes, guessed references and key conflicts fail closed', async t => {
  const f = await fixture(t);
  const { args, plan } = await f.prepare();
  for (const fields of [{ version: 2 }, { version: '1' }, { confirm: false }, { confirm: 'true' }, { quantity: 5 },
    { items: [base] }, { principal: f.owner }, { preview_id: 'invalid' }, { idempotency_key: '' }]) {
    await assert.rejects(f.call(names[2], { ...args, ...fields }), { code: 'INVALID_ARGUMENT' });
  }
  for (const items of [[base, base], [{ ...base, quantity: 0.5 }], [{ ...base, price: 1 }], [{ ...base, productId: 'unknown' }]]) {
    await assert.rejects(f.call(names[0], { store: shuf, items }), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(f.call(names[1], { plan_id: plan.plan_id }, f.shopper), { code: 'FORBIDDEN' });
  await assert.rejects(f.call(names[2], args, f.shopper), { code: 'FORBIDDEN' });
  await assert.rejects(f.call(names[3], { preview_id: args.preview_id }, f.shopper), { code: 'FORBIDDEN' });
  const second = await f.prepare();
  assert.equal(f.state.writes, 0);
  assert.equal((await f.call(names[2], args)).state, 'verified');
  assertApplyAudit(f, 'verified', 'ok');
  assert.equal((await f.call(names[2], second.args)).error.code, 'IDEMPOTENCY_KEY_CONFLICT');
  assertApplyAudit(f, 'rejected', 'tool_error');
  assert.equal((await f.call(names[2], { ...args, idempotency_key: 'new' })).error.code, 'IDEMPOTENCY_KEY_CONFLICT');
  assert.equal(f.state.writes, 1);
});

test('price increases, replacements, estimated products, cart drift, missing access and expiry stop before sending', async t => {
  const f = await fixture(t);
  const reset = { price: '6.50 ₪', code: sku, method: 'BY_UNIT', cart: [], count: undefined, down: false };
  for (const change of [{ price: '8.00 ₪' }, { price: '2 for 6.50 ₪' }, { code: 'P_123' }, { method: 'BY_WEIGHT' },
    { count: 1 }, { cart: [{ code: 'P_123', quantity: 1, sellingMethod: 'BY_UNIT', lineTotal: 10 }] }, { down: true }]) {
    const { args } = await f.prepare();
    Object.assign(f.state, change);
    const outcome = await f.call(names[2], { ...args, idempotency_key: args.preview_id });
    assert.equal(outcome.state, 'not_sent', JSON.stringify(change));
    assert.ok(outcome.reason);
    assert.doesNotMatch(JSON.stringify(outcome), /private store information/);
    Object.assign(f.state, reset);
  }
  const { args } = await f.prepare();
  f.clock.time += 300000;
  assert.equal((await f.call(names[2], args)).reason, 'PLAN_EXPIRED');
  assert.equal(f.state.writes, 0);
});

test('read-only roles and Rami Levy retain plans without a v1 write capability', async t => {
  const f = await fixture(t);
  const viewer = { ...f.shopper, role: 'viewer' };
  assert.deepEqual(await f.list(viewer), [names[0], names[1], names[3]]);
  const { plan, preview, args } = await f.prepare(viewer);
  assert.equal(plan.subtotalAgorot, 1300);
  assert.equal(preview.canApply, false);
  assert.equal(preview.reason, 'READ_ONLY');
  await assert.rejects(f.call(names[2], args, viewer), { code: 'FORBIDDEN' });
  const account = { store_account_id: f.accounts[rami] };
  const proposal = await f.call(names[0], { ...account, store: rami, items: [{ productId: '123', quantity: 2, query: '7290004131074' }] });
  assert.equal(proposal.subtotalAgorot, 1300);
  assert.equal(proposal.reason, 'NO_INDEPENDENT_CART_READ');
  const manual = await f.call(names[1], { ...account, plan_id: proposal.plan_id });
  assert.equal(manual.nextAction, 'check_in_store');
  await assert.rejects(f.call(names[2], { ...args, ...account, preview_id: manual.preview_id }), { code: 'FORBIDDEN' });
  assert.equal((await f.call(names[3], { ...account, preview_id: manual.preview_id })).state, 'not_sent');
  assert.deepEqual(f.state.events, []);
});

test('rights and the explicit selection are rechecked at the last awaited read, on replay and on status', async t => {
  const f = await fixture(t);
  const { args } = await f.prepare(f.shopper);
  const status = { preview_id: args.preview_id };
  f.state.onView = () => {
    f.db.prepare("DELETE FROM store_access WHERE user_id='shopper' AND store_account_id=?").run(f.accounts[shuf]);
  };
  await assert.rejects(f.call(names[2], args, f.shopper), { code: 'FORBIDDEN' });
  assertApplyAudit(f, 'rejected', 'rpc_error');
  await assert.rejects(f.call(names[3], status, f.shopper), { code: 'FORBIDDEN' });
  await assert.rejects(f.call(names[2], args, f.shopper), { code: 'FORBIDDEN' });
  f.state.onView = null;
  const own = await f.prepare();
  f.state.onRequest = request => {
    if (request.params?.name === 'shufersal_view_cart') {
      f.db.prepare('DELETE FROM store_account_selections WHERE user_id=? AND store=?').run(f.owner.userId, shuf);
    }
  };
  await assert.rejects(f.call(names[2], own.args), { code: 'ACCOUNT_SELECTION_CHANGED' });
  assert.equal(f.state.writes, 0);
});

test('revoking access after the write hides the result but audits uncertainty and prevents resending', async t => {
  const f = await fixture(t);
  const { args } = await f.prepare(f.shopper);
  f.state.onRequest = request => {
    if (request.params?.arguments?.dry_run === false) {
      f.db.prepare("DELETE FROM store_access WHERE user_id='shopper' AND store_account_id=?").run(f.accounts[shuf]);
    }
  };
  await assert.rejects(f.call(names[2], args, f.shopper), { code: 'FORBIDDEN' });
  assertApplyAudit(f, 'unknown', 'rpc_error');
  assert.equal(f.state.writes, 1);
  await assert.rejects(f.call(names[2], args, f.shopper), { code: 'FORBIDDEN' });
  assertApplyAudit(f, 'rejected', 'rpc_error');
  f.db.prepare("INSERT INTO store_access(user_id,store_account_id,role,created_at) VALUES('shopper',?,'shopper','now')").run(f.accounts[shuf]);
  createStoreSelections(f.db).choose(f.shopper.userId, f.accounts[shuf], shuf);
  assert.equal((await f.call(names[2], args, f.shopper)).state, 'unknown');
  assertApplyAudit(f, 'unknown', 'ok');
  assert.equal(f.state.writes, 1);
});

test('concurrent calls across journal connections return pending or busy without a second write', async t => {
  const f = await fixture(t);
  const { args } = await f.prepare();
  const other = f.connection();
  const second = await other.prepare(f.shopper);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.state.pause = () => { entered.resolve(); return release.promise; };
  const active = f.call(names[2], args);
  await entered.promise;
  try {
    assert.equal((await other.call(names[2], args)).state, 'pending');
    assert.equal((await other.call(names[3], { preview_id: args.preview_id })).state, 'pending');
    assert.equal((await other.call(names[2], second.args, f.shopper)).reason, 'CART_BUSY');
  } finally { release.resolve(); }
  assert.equal((await active).state, 'verified');
  assert.equal((await other.call(names[2], second.args, f.shopper)).state, 'not_sent');
  assert.equal(f.state.writes, 1);
});

test('partial and uncertain outcomes survive restart without revealing unrelated cart rows or sending again', async t => {
  for (const [variation, expected] of [
    [{ lost: true }, 'unknown'], [{ rejected: true }, 'rejected'], [{ incomplete: true }, 'unverified'], [{ actual: 1 }, 'partial'],
  ]) {
    const f = await fixture(t);
    f.state.cart.push({ code: 'P_555', quantity: 3, sellingMethod: 'BY_UNIT', name: privateText, lineTotal: 10 });
    const { args } = await f.prepare();
    Object.assign(f.state, variation);
    const outcome = await f.call(names[2], args);
    assert.equal(outcome.state, expected, JSON.stringify(outcome));
    assert.equal(outcome.complete, false);
    if (expected === 'partial') assert.deepEqual(outcome.lines, [{ index: 0, before: 0, target: 2, observed: 1 }]);
    if (['unknown', 'unverified'].includes(expected)) assert.equal(outcome.lines, undefined);
    assert.doesNotMatch(JSON.stringify(outcome), /private store information|P_555|private-retry-key/);
    f.close();
    const recovered = f.connection();
    f.clock.time += 3600000;
    assert.deepEqual(await recovered.call(names[3], { preview_id: args.preview_id }), outcome);
    assert.deepEqual(await recovered.call(names[2], args), outcome);
    assert.equal((await recovered.call(names[2], { ...args, idempotency_key: 'different' })).error.code, 'IDEMPOTENCY_KEY_CONFLICT');
    assert.equal(f.state.writes, 1);
    searchCache.clear();
  }
});

test('failure to save a write leaves a durable reservation that becomes unknown on restart', async t => {
  const f = await fixture(t);
  const { args } = await f.prepare();
  const failed = new DatabaseSync(f.file + '.cart-changes-v1/changes.db');
  failed.exec("CREATE TRIGGER sim_failure BEFORE UPDATE OF state ON changes WHEN NEW.state='verified' BEGIN SELECT RAISE(ABORT,'internal fixture text'); END");
  await assert.rejects(f.call(names[2], args), { code: 'ACCOUNT_UNAVAILABLE' });
  assertApplyAudit(f, 'unknown', 'rpc_error');
  failed.close();
  f.close();
  const resumed = f.connection();
  assert.equal((await resumed.call(names[2], args)).state, 'unknown');
  assertApplyAudit(f, 'unknown', 'ok');
  assert.equal((await resumed.call(names[3], { preview_id: args.preview_id })).state, 'unknown');
  assert.equal(f.state.writes, 1);
});

test('a lost reply consumes all earlier and later previews of the same plan, including after restart', async t => {
  const f = await fixture(t);
  const { args, plan } = await f.prepare();
  const sibling = await f.call(names[1], { plan_id: plan.plan_id });
  f.state.onRequest = request => {
    if (request.params?.arguments?.dry_run === false) throw new Error(privateText);
  };
  const unknown = await f.call(names[2], args);
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.nextAction, 'check_in_store');
  assert.equal(f.state.cart[0].quantity, 2);
  f.close();
  const resumed = f.connection();
  f.state.onRequest = null;
  const later = await resumed.call(names[1], { plan_id: plan.plan_id });
  assert.equal(later.canApply, false);
  for (const { preview_id } of [sibling, later]) {
    const blocked = await resumed.call(names[2], { ...args, preview_id, idempotency_key: preview_id });
    assert.equal(blocked.state, 'not_sent');
    assert.equal(blocked.reason, 'PLAN_USED');
  }
  assert.deepEqual(await resumed.call(names[2], args), unknown);
  assert.equal(f.state.writes, 1);
});

test('v1 needs a current internal generation at the exact adapter dispatch and at verification', async t => {
  for (const mode of ['legacy', 'missing-clock-scope', 'changed', 'on-send', 'after-send']) {
    const f = await fixture(t);
    const store = f.stores[shuf];
    const write = request => request.params?.arguments?.dry_run === false;
    f.state.beforeRequest = request => {
      if (mode === 'on-send' && write(request)) store.cacheKey += '-rotated';
    };
    f.state.onRequest = (request, reply) => {
      if (request.op === 'list') {
        for (const entry of reply.accounts) {
          if (mode === 'legacy') delete entry.cartGeneration;
          if (mode === 'missing-clock-scope') delete entry.lookupScope;
        }
      }
      if (mode === 'after-send' && write(request)) store.client = {};
    };
    const { plan, preview, args } = await f.prepare();
    if (mode === 'changed') store.cacheKey += '-rotated';
    const outcome = await f.call(names[2], args);
    assert.equal(outcome.state, mode === 'after-send' ? 'unverified' : 'not_sent', mode);
    assert.equal(f.state.writes, mode === 'after-send' ? 1 : 0);
    assert.doesNotMatch(JSON.stringify([plan, preview, outcome]), /lookupScope|generation|cartGeneration|baseline|private/);
    searchCache.clear();
  }
});

test('a legacy executor cannot accept the final v1 dispatch as an ordinary write', async t => {
  const f = await fixture(t);
  const { args } = await f.prepare();
  let deliveries = 0;
  f.state.beforeRequest = request => {
    if (request.params?.arguments?.dry_run !== false) return;
    deliveries++;
    if (request.op !== 'call') throw Object.assign(new Error(privateText), { code: 'INVALID_ARGUMENT' });
  };
  const outcome = await f.call(names[2], args);
  assert.equal(outcome.complete, false);
  assert.deepEqual(await f.call(names[2], args), outcome);
  assert.equal(deliveries, 1);
  assert.equal(f.state.writes, 0);
});

test('the executor rejects downgraded, redirected, malformed and expired approvals before dispatch', async t => {
  const f = await fixture(t);
  for (const tamper of [
    request => { request.op = 'call'; },
    request => { request.params.name = 'shufersal_add_to_cart'; },
    request => { request.extra = 'unchecked'; },
    request => { request.bindings[0].write = false; },
    request => { delete request.params.cartGeneration; },
    request => { request.params.approval.expires = Date.now() - 1; },
    request => { request.params.approval.subtotalAgorot++; },
    request => { request.params.arguments.items[0].target++; },
    request => { request.params.arguments.items.push({ ...request.params.arguments.items[0] }); },
    request => { request.params.approval.baseline = '0'.repeat(64); },
  ]) {
    const { args } = await f.prepare();
    let attempts = 0;
    f.state.beforeRequest = request => {
      if (request.op === 'apply_cart_change_v1') {
        attempts++;
        tamper(request);
      }
    };
    const outcome = await f.call(names[2], { ...args, idempotency_key: args.preview_id });
    assert.equal(attempts, 1);
    assert.equal(outcome.complete, false);
    assert.equal(f.state.writes, 0);
  }
});

test('a last-moment catalog change or ambiguous lookup blocks the whole approved group', async t => {
  const f = await fixture(t);
  const store = f.stores[shuf];
  const variant = 'P_8765432_01';
  const code = query => query === '8765432' ? variant : sku;
  const items = [base, { productId: variant, quantity: 1 }];
  let changed = null;
  store.search.run = async ({ query }) => {
    const row = { store: shuf, productId: code(query), name: 'חלב', inStock: true, price: 6.5,
      sellingMethod: 'BY_UNIT', priceBasis: 'unit' };
    return row.productId === variant && changed ? changed(row) : [row];
  };
  const original = store.callTool.bind(store);
  store.callTool = (name, args) => name === 'search_products'
    ? respond([{ code: code(args.query), price: '6.50 ₪', sellingMethod: 'BY_UNIT', inStock: true }])
    : original(name, args);
  for (const alter of [
    row => [{ ...row, price: 10 }], row => [{ ...row, sellingMethod: 'BY_WEIGHT', priceBasis: 'kg' }],
    row => [{ ...row, inStock: false }], row => [{ ...row, inStock: null }], row => [{ ...row, priceEstimated: true }],
    row => [{ ...row, productId: 'P_8765432_02' }], row => [row, row], () => [],
  ]) {
    changed = null;
    searchCache.clear();
    const plan = await f.call(names[0], { store: shuf, items });
    const preview = await f.call(names[1], { plan_id: plan.plan_id });
    assert.equal(preview.canApply, true, JSON.stringify(preview));
    f.state.beforeRequest = request => {
      if (request.op === 'apply_cart_change_v1') {
        changed = alter;
        searchCache.clear();
      }
    };
    const result = await f.call(names[2], { preview_id: preview.preview_id, confirm: true, idempotency_key: preview.preview_id });
    assert.equal(result.state, 'not_sent');
    assert.equal(f.state.writes, 0);
  }
});

test('quantity changes require the approved baseline, store reply and target, with no inferred refusal on a lost reply', async t => {
  for (const mode of ['removed', 'already-four', 'changed-again', 'lost', 'confirmed']) {
    const f = await fixture(t);
    const row = quantity => ({ code: sku, quantity, sellingMethod: 'BY_UNIT', lineTotal: 6.5 * quantity });
    f.state.cart = [row(1)];
    const targets = [];
    let additions = 0;
    const shop = f.stores[shuf];
    const original = shop.callTool.bind(shop);
    shop.callTool = async (name, args) => {
      if (name === 'add_to_cart') {
        additions++;
        if (mode === 'changed-again') f.state.cart = [row(4)];
        return respond({ dryRun: false, counts: { complete: true, added: 0, alreadyInCart: 1 },
          lines: [{ line: 1, input: sku, code: sku, status: 'already-in-cart', cartQuantity: mode === 'already-four' ? 4 : 1 }] });
      }
      if (name === 'set_quantity') {
        targets.push(args.quantity);
        if (mode === 'lost') throw new Error(privateText);
        f.state.cart = [row(args.quantity)];
        return respond({ products: f.state.cart, productCount: 1, savings: 0, deliveryWindow: null });
      }
      return original(name, args);
    };
    const { args, preview } = await f.prepare();
    assert.equal(preview.items[0].target, 3);
    f.state.beforeRequest = request => {
      if (mode === 'removed' && request.op === 'apply_cart_change_v1') f.state.cart = [];
    };
    const outcome = await f.call(names[2], args);
    f.close();
    const restarted = f.connection();
    assert.deepEqual(await restarted.call(names[2], args), outcome);
    assert.equal(outcome.complete, mode === 'confirmed', mode);
    assert.notEqual(outcome.state, 'rejected');
    if (mode === 'lost') assert.equal(outcome.state, 'unknown');
    if (mode === 'removed') assert.equal(outcome.state, 'not_sent');
    assert.equal(additions, mode === 'removed' ? 0 : 1);
    assert.deepEqual(targets, ['lost', 'confirmed'].includes(mode) ? [3] : []);
    searchCache.clear();
  }
});
