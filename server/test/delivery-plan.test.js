import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareBasket } from '../src/basket.js';
import { SearchCache } from '../src/cache.js';

const [a, b] = ['shufersal', 'rami-levy'];
const ids = [a, b];
const terms = (fee, minimumOrder = 0, serviceFee = 0) => ({ fee, minimumOrder, serviceFee, source: 'configured' });
const equal = [terms(5, 50), terms(5, 50)];

function basket(matrix, rates = equal, { stores, reverse = false, unavailable = null } = {}) {
  const items = matrix.map((_, i) => ({ barcode: String(1000000000000 + i) }));
  const catalog = ids.map((id, j) => ({
    id, label: id,
    search: { maxLimit: 20, run: async ({ query }) => {
      if (id === unavailable) throw new Error('Store unavailable');
      const price = matrix[Number(query) - 1000000000000][j];
      return price == null ? [] : [{ store: id, productId: j ? query : 'P_' + query, name: 'חלב', barcode: query, price, inStock: true }];
    } },
  }));
  const delivery = async (id) => rates[ids.indexOf(id)];
  return compareBasket(catalog, { items: reverse ? items.reverse() : items, stores }, { cache: new SearchCache(), delivery });
}

test('the cheapest split misses a minimum but a complete delivered plan costs 113', async () => {
  const matrix = [[48, 100], [120, 50], [5, 4]];
  const { split, deliveryPlan: plan, notes } = await basket(matrix);
  assert.deepEqual(split.withDelivery, { total: 112, stores: [a, b], deliveryFees: 10, belowMinimum: [a] });
  assert.ok(notes.some((n) => n.includes('The split cannot be ordered')));
  assert.deepEqual([plan.status, plan.optimal, plan.total, plan.deliveryFees], ['available', true, 113, 10]);
  assert.deepEqual(plan.parts, {
    [a]: { subtotal: 53, deliveryFee: 5, total: 58 },
    [b]: { subtotal: 50, deliveryFee: 5, total: 55 },
  });
  assert.deepEqual(plan.bestSingle, { store: b, total: 159 });
  assert.deepEqual(plan.items.map(({ index, store, lineTotal }) => [index, store, lineTotal]), [[0, a, 48], [1, b, 50], [2, a, 5]]);
  const reversed = (await basket(matrix, equal, { reverse: true })).deliveryPlan;
  assert.deepEqual(reversed.parts, plan.parts);
  assert.deepEqual(reversed.stores, plan.stores);
});

test('delivery fees, service charges, zero fees and minima are evaluated on the chosen orders', async () => {
  const tie = (await basket([[11, 12], [12, 11]], [terms(1), terms(1)])).deliveryPlan;
  assert.deepEqual([tie.total, tie.stores], [24, [a]], 'prefer one order, then the first store');
  const service = (await basket([[10, 12]], [terms(0, 0, 3), terms(0)])).deliveryPlan;
  assert.deepEqual([service.total, service.stores], [12, [b]]);
  const zero = (await basket([[0, 1]], [terms(1), terms(3)])).deliveryPlan;
  assert.deepEqual([zero.total, zero.stores], [1, [a]]);
  const penny = await basket([[0.1, 1], [0.7, 1]], [terms(0, 0.8), terms(1)]);
  assert.equal(penny.deliveryPlan.total, 0.8);
  assert.equal(penny.split.withDelivery.belowMinimum, undefined);
  const impossible = await basket([[4, 9]]);
  assert.equal(impossible.deliveryPlan.status, 'below_minimum');
  assert.equal(impossible.deliveryPlan.total, undefined);
  assert.deepEqual(impossible.split.withDelivery.belowMinimum, [a]);
});

test('unknown fees, missing products and inaccessible stores cannot yield free or partial plans', async () => {
  const unknown = [terms(null), terms(5)];
  const known = (await basket([[4, 7]], unknown)).deliveryPlan;
  assert.deepEqual([known.total, known.stores, known.unknownFees, known.optimal], [12, [b], [a], false]);
  const noFee = (await basket([[4, null]], unknown)).deliveryPlan;
  assert.deepEqual([noFee.status, noFee.total], ['unknown_fees', undefined]);
  const noItem = (await basket([[51, 50], [null, null]])).deliveryPlan;
  assert.deepEqual([noItem.status, noItem.blockedItems, noItem.total], ['incomplete', [{ index: 1, reason: 'no_offer' }], undefined]);
  const denied = (await basket([[50, 70]], equal, { unavailable: a })).deliveryPlan;
  assert.deepEqual([denied.total, denied.stores, denied.optimal], [75, [b], false]);
  const selected = (await basket([[50, 70]], equal, { stores: [b] })).deliveryPlan;
  assert.deepEqual([selected.total, selected.stores, selected.optimal], [75, [b], true]);
  const onlySplit = (await basket([[50, null], [null, 51]])).deliveryPlan;
  assert.deepEqual([onlySplit.total, onlySplit.stores, onlySplit.bestSingle], [111, [a, b], null]);
});

test('an unverified constraint or unrequested variant requires confirmation even for a shared barcode', async () => {
  for (const [query, name] of [['חלב 3%', 'חלב'], ['קוקה קולה', 'קוקה קולה זירו']]) {
    const stores = ids.map((id) => ({ id, search: { maxLimit: 20, run: async () => [
      { store: id, productId: '101', barcode: '1234567890128', name, price: 12, inStock: true },
    ] } }));
    const result = await compareBasket(stores, { items: [{ query }] }, { cache: new SearchCache(), delivery: async () => terms(0) });
    assert.equal(result.items[0].identical, true);
    assert.equal(result.deliveryPlan.status, 'incomplete');
    assert.deepEqual(result.deliveryPlan.blockedItems, [{ index: 0, reason: 'confirmation_required' }]);
  }
});

test('bounded search identifies its limits and does not infer infeasibility', async () => {
  const large = Array.from({ length: 40 }, () => [3, 4]);
  const plan = (await basket(large)).deliveryPlan;
  assert.deepEqual([plan.total, plan.stores, plan.limited, plan.optimal], [125, [a], true, false]);
  const limited = (await basket(large, [terms(5, 500), terms(5, 500)])).deliveryPlan;
  assert.deepEqual([limited.status, limited.limited, limited.optimal], ['search_limited', true, false]);
});

// Independent reference: enumerate every bit mask, rejecting missing items and
// checking each nonempty order before adding fees. Includes ties and zero prices.
function oracle(matrix, rates) {
  const valid = [];
  for (let mask = 0; mask < 2 ** matrix.length; mask++) {
    const parts = [null, null];
    let all = true;
    for (const [i, row] of matrix.entries()) {
      const j = (mask >> i) & 1;
      if (row[j] == null) all = false;
      parts[j] += row[j];
    }
    if (!all || parts.some((part, j) => part !== null && part < rates[j].minimumOrder)) continue;
    const orders = parts.filter((part) => part !== null).length;
    const total = parts.reduce((sum, part, j) => part == null ? sum : sum + part + rates[j].fee + rates[j].serviceFee, 0);
    valid.push({ orders, total });
  }
  return valid.sort((left, right) => left.total - right.total || left.orders - right.orders);
}

test('complete plans match independent enumeration for small synthetic price matrices', async () => {
  let seed = 192;
  const random = (n) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed % n;
  };
  for (let i = 0; i < 80; i++) {
    const matrix = Array.from({ length: 1 + random(7) }, () => ids.map(() => random(9) ? random(26) : null));
    const rates = ids.map(() => terms(random(8), random(36), random(3)));
    const valid = oracle(matrix, rates);
    const plan = (await basket(matrix, rates)).deliveryPlan;
    assert.equal(plan.total, valid[0]?.total, JSON.stringify({ matrix, rates, plan }));
    if (!valid.length) continue;
    assert.equal(plan.stores.length, valid[0].orders);
    assert.equal(plan.optimal, true);
    assert.equal(plan.bestSingle?.total, valid.find((p) => p.orders === 1)?.total);
    assert.equal(plan.items.length, matrix.length);
    assert.equal(plan.items.reduce((sum, item) => sum + item.lineTotal, 0) + plan.deliveryFees, plan.total);
  }
});
