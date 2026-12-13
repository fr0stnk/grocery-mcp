import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createGroceryToolHandlers } from '../src/app.js';

const item = (productId, quantity = 1) => ({ productId, quantity });
const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const added = { input: 'P_1', code: 'P_1', status: 'added', quantity: 1, cartQuantity: 1 };
const existing = { input: 'P_1', code: 'P_1', status: 'already-in-cart', cartQuantity: 5 };
const methods = { P_1: 'BY_UNIT', P_1_2: 'BY_PACKAGE', P_2: 'BY_WEIGHT', P_3: 'BY_UNIT', P_4: 'CUSTOMER_SELECTION' };

function fixture(reply) {
  return {
    id: 'shufersal', label: 'fixture', cacheKey: randomUUID(), calls: [],
    search: { maxLimit: 20, run: async () => Object.entries(methods).map(([productId, sellingMethod]) =>
      ({ store: 'shufersal', productId, sellingMethod, name: 'fixture', inStock: true, price: 5 })) },
    async callTool(name, args) {
      this.calls.push([name, args]);
      return reply(name, args);
    },
  };
}

async function change(store, items = [item('P_1')], dry_run = false) {
  const handlers = createGroceryToolHandlers([store]);
  const result = await handlers.call({ name: 'add_basket_to_cart', arguments: { store: store.id, items, dry_run } });
  return JSON.parse(result.content[0].text);
}

test('one addition per Shufersal code, including top-ups, packs, variants and weights', async () => {
  let quantity = 5;
  const store = fixture((name, args) => {
    if (name === 'set_quantity') {
      quantity = args.quantity;
      return text({ products: [{ code: 'P_1', quantity, sellingMethod: 'BY_UNIT' }] });
    }
    return text({
      dryRun: false, counts: { requestedLines: 3, added: 2, alreadyInCart: 1, complete: true },
      lines: [
        { ...existing, quantity: 5, line: 1 },
        { code: 'P_1_2', line: 2, status: 'added', quantity: 3, sellingMethod: 'BY_PACKAGE', cartQuantity: 3 },
        { code: 'P_2', line: 3, status: 'added', quantity: 1, sellingMethod: 'BY_WEIGHT', weightKg: 1.5, cartQuantity: 1.5 },
      ],
    });
  });
  const items = [item('P_1', 2), item('P_1_2', 2), item('P_2', 0.5), item('p_1', 3), item('P_2'), item('P_1_2')];
  const result = await change(store, items);
  assert.deepEqual(store.calls, [
    ['add_to_cart', { items: [{ code: 'P_1', quantity: 5 }, { code: 'P_1_2', quantity: 3 }, { code: 'P_2', weight_kg: 1.5 }], dry_run: false }],
    ['set_quantity', { code: 'P_1', quantity: 10 }],
  ]);
  assert.equal(quantity, 10);
  assert.deepEqual(result.results.map(line => line.quantity), [2, 2, 0.5, 3, 1, 1]);
  assert.deepEqual(result.results.map(line => line.cartQuantity), [10, 3, 1.5, 10, 1.5, 3]);
  assert.deepEqual([result.complete, result.added, result.accepted], [true, 6, 6]);
});

test('Shufersal checks per-code quantity limits in previews and writes, keeping unrelated rows', async () => {
  const store = fixture(() => text({ lines: [added] }));
  const items = [item('P_3', 31), item('P_1_2', 28), item('P_2', 100), item('P_1_2', 3), item('P_2', 0.5)];
  for (const preview of [true, false]) {
    const result = await change(store, items, preview);
    assert.equal(result.results.every(line => line.code === 'INVALID_QUANTITY'), true);
    assert.deepEqual([result.complete, result.accepted, result.rejected], [false, 0, 5]);
  }
  assert.deepEqual(store.calls, []);
  const result = await change(store, [...items, item('P_1')]);
  assert.deepEqual(store.calls, [['add_to_cart', { items: [{ code: 'P_1', quantity: 1 }], dry_run: false }]]);
  assert.deepEqual([result.added, result.rejected], [1, 5]);
});

test('new Shufersal rows for the same product share one confirmation and keep their original quantities', async () => {
  const store = fixture(() => text({ summary: 'Added 1 of 1.', lines: [
    { code: 'P_4', input: 'P_4', quantity: 30, status: 'added', cartQuantity: 30 },
  ] }));
  const result = await change(store, [item('P_4', 10), item('p_4', 20)]);
  assert.deepEqual(store.calls[0][1].items, [{ code: 'P_4', quantity: 30 }]);
  assert.deepEqual(result.results.map(line => [line.quantity, line.cartQuantity]), [[10, 30], [20, 30]]);
  assert.deepEqual([result.complete, result.accepted, result.added, result.storeSummary], [true, 2, 2, undefined]);
});

test('a stopped, missing, ambiguous or mismatched Shufersal outcome cannot confirm a write', async () => {
  for (const reply of [
    {}, { lines: [] }, { lines: [null] }, { dryRun: true, lines: [added] },
    { counts: { complete: false }, lines: [added] }, { counts: { complete: true, added: 0 }, lines: [added] },
    ...['merged', 'skipped', 'invalid', 'needsAttention'].map(key => ({ counts: { complete: true, [key]: 1 }, lines: [added] })),
    { lines: [added, added] },
    ...[{ status: undefined }, { status: 'would-add' }, { status: 'unverified' }, { status: 'private' },
      { code: 'P_3' }, { line: 2 }, { sellingMethod: 'BY_WEIGHT' }, { quantity: 2 }, { cartQuantity: null },
      { cartQuantity: '1' }, { cartQuantity: 3 }, { weightKg: 1 }, { totalQuantity: 2 },
    ].map(fields => ({ lines: [{ ...added, ...fields }] })),
    ...[undefined, 0, -1, 1.2, '5'].map(cartQuantity => ({ lines: [{ ...existing, cartQuantity }] })),
  ]) {
    const store = fixture(() => text({ ...reply, summary: 'private adapter details' }));
    const result = await change(store);
    assert.deepEqual([result.complete, result.accepted, result.added, result.rejected, result.unverified], [false, 0, 0, 0, 1], JSON.stringify(reply));
    assert.deepEqual([result.results[0].status, result.results[0].safeToRetry], ['unverified', false]);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    assert.equal(store.calls.length, 1);
  }
});

test('only the Shufersal selling method and actual cart quantity can confirm the requested amount', async () => {
  const store = fixture(() => text({ lines: [
    { ...added, cartQuantity: 1, quantity: 3 },
    { code: 'P_1_2', status: 'added', cartQuantity: 1 },
    { code: 'P_2', status: 'added', sellingMethod: 'BY_WEIGHT', weightKg: 1.5, cartQuantity: 1500 },
  ] }));
  const result = await change(store, [item('P_1', 3), item('P_1_2'), item('P_2', 1.5)]);
  assert.deepEqual([result.added, result.unverified, result.complete], [0, 3, false]);
});

test('a partial reply preserves confirmed rows without starting a second write', async () => {
  const store = fixture(() => text({ counts: { complete: false, requestedLines: 3 }, lines: [
    added, { code: 'P_3', status: 'already-in-cart', cartQuantity: 1 }, { input: 'P_2', status: 'unverified' },
  ] }));
  const result = await change(store, [item('P_1'), item('P_3'), item('P_2')]);
  assert.deepEqual(result.results.map(line => line.status), ['added', 'unverified', 'unverified']);
  assert.deepEqual([result.accepted, result.added, result.unverified, result.complete], [1, 1, 2, false]);
  assert.equal(store.calls.length, 1);
});

test('Shufersal top-ups require a single matching cart row with the expected quantity and selling method', async () => {
  const pack = { code: 'P_1_2', quantity: 6, sellingMethod: 'BY_PACKAGE' };
  for (const products of [undefined, [], [pack, pack], [{ ...pack, quantity: 4 }], [{ ...pack, code: 'P_1' }],
    [{ ...pack, sellingMethod: undefined }], [{ ...pack, sellingMethod: 'BY_UNIT' }]]) {
    const store = fixture(name => name === 'set_quantity' ? text({ products }) : text({ lines: [
      { code: 'P_1_2', status: 'already-in-cart', cartQuantity: 5 }, existing,
    ] }));
    const result = await change(store, [item('P_1_2'), item('P_1')]);
    assert.deepEqual(store.calls.slice(1), [['set_quantity', { code: 'P_1_2', quantity: 6 }]]);
    assert.deepEqual([result.complete, result.accepted, result.unverified], [false, 0, 2]);
  }
});

test('Shufersal never resends a lost reply or exposes transport details', async () => {
  for (const apply of [false, true]) {
    let quantity = 0;
    const store = fixture(() => {
      if (apply) quantity++;
      throw new Error('private transport message');
    });
    const result = await change(store);
    assert.deepEqual([store.calls.length, quantity, result.complete, result.unverified], [1, apply ? 1 : 0, false, 1]);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test('one Shufersal store instance keeps its basket guard across both calls and releases it on failure', async () => {
  const pause = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const store = fixture(name => {
    if (name === 'add_to_cart') return text({ lines: [existing] });
    entered.resolve();
    return pause.promise;
  });
  const first = change(store);
  await entered.promise;
  const second = await change(store);
  assert.equal(second.error.code, 'CART_SYNC_IN_PROGRESS');
  assert.equal((await change(store, [item('P_1')], true)).complete, true);
  assert.equal((await change(fixture(() => text({ lines: [added] })))).complete, true);
  assert.equal(store.calls.length, 2);
  pause.reject(new Error('private transport message'));
  const result = await first;
  assert.deepEqual([result.complete, result.unverified, result.accepted], [false, 1, 0]);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  const next = await change(store);
  assert.equal(next.unverified, 1);
  assert.equal(store.calls.length, 4);
});
