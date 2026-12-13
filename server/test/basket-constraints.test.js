import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareBasket, constraintsOf, fitOf, packsFor } from '../src/basket.js';
import { SearchCache } from '../src/cache.js';
import { normalizeShufersal } from '../src/normalize.js';

const shufersal = 'shufersal';
const rami = 'rami-levy';
const opts = () => ({ cache: new SearchCache(), delivery: async () => ({ fee: 0 }) });

function byName(query, ...names) {
  const products = normalizeShufersal(JSON.stringify(names.map((name, i) => ({
    code: 'P_' + (101 + i), name, price: 6, sellingMethod: 'BY_UNIT', inStock: true,
  }))));
  const store = { id: shufersal, search: { maxLimit: 20, run: async () => products } };
  return compareBasket([store], { items: [{ query }] }, opts());
}

test('whole packs round a decimal half up while preserving both neighboring quantities', async () => {
  for (const grams of [100, 125, 150, 200, 350, 460, 650, 1100]) {
    for (const packs of [1, 2, 3, 10, 29]) {
      const halfway = (packs + 0.5) * grams / 1000;
      assert.equal(packsFor(halfway - 0.0001, grams / 1000), packs);
      assert.equal(packsFor(halfway, grams / 1000), packs + 1);
      assert.equal(packsFor(halfway + 0.0001, grams / 1000), packs + 1);
    }
  }
  const product = { store: shufersal, productId: 'P_101', price: 11.9, name: 'קישוא', priceBasis: 'kg',
    packWeightKg: 0.2, packPrice: 2.38, sellingMethod: 'BY_PACKAGE', inStock: true };
  const store = { id: shufersal, search: { maxLimit: 20, run: async () => [product] } };
  const result = await compareBasket([store], { items: [{ query: product.name, quantity: 0.3 }] }, opts());
  assert.equal(result.items[0].offers.shufersal.packs, 2);
  assert.equal(result.deliveryPlan.total, 4.76);
});

test('both the count and per-item measurement survive Hebrew units and reversed pack labels', async () => {
  const cases = ['6×125 גרם', '125גרם*6 יחידות', '125 גרם 6 יחידות', '6 יח׳ × 125 גרם',
    '6 יחידות של 125 גרם', '6X125 ג׳', '6*0.125 ק״ג', '0,125 ק"ג x 6', '6 יחידות 125 גרם'];
  for (const spec of cases) {
    const query = 'מעדן ' + spec;
    const result = await byName(query, 'מעדן 4 יחידות 125 גרם', 'מעדן 750 גרם', 'מעדן 6x125 גרם');
    assert.deepEqual(result.items[0].constraints, { count: 6, size: '0.75 kg', itemSize: '0.125 kg' }, query);
    assert.equal(result.deliveryPlan.items?.[0].productId, 'P_103', query);
    const reversed = await byName('מעדן 6x125 גרם', query);
    assert.equal(reversed.deliveryPlan.status, 'available', spec);
  }
  const liquid = await byName('משקה 4×330 מ"ל', 'משקה 2x660 מ״ל', 'משקה 330 מ״ל × 4');
  assert.equal(liquid.deliveryPlan.items[0].productId, 'P_102');
});

test('a different pack cannot win by equal total weight or an equal individual unit', async () => {
  for (const [query, wrong] of [
    ['רסק עגבניות 3x100 גרם', 'רסק עגבניות 300 גרם'],
    ['יוגורט 6 יחידות 125 גרם', 'יוגורט 4 יחידות 125 גרם'],
    ['טונה 4*160 גרם', 'טונה 8*80 גרם'],
    ['מיץ 200 מ"ל×6', 'מיץ 200 מ"ל×4'],
    ['חטיף 4×50 גרם', 'חטיף 4×90 גרם'],
  ]) {
    const result = await byName(query, wrong);
    assert.equal(result.items[0].offers.shufersal, null, wrong);
    assert.equal(result.deliveryPlan.status, 'incomplete', wrong);
    assert.equal(result.split.total, 0, wrong);
  }
  const request = constraintsOf('חטיף 4×50 גרם');
  assert.equal(fitOf({ packCount: 4, itemSize: '0.05 kg', size: '0.2 kg' }, request), 'match');
  assert.notEqual(fitOf({ packCount: 4, itemSize: '0.08 kg', size: '0.2 kg' }, request), 'match');
});

test('uncertain packs need confirmation and a separated percentage is never a count', async () => {
  assert.deepEqual(constraintsOf('גבינה 5 %'), { percent: 5 });
  assert.deepEqual(constraintsOf('גבינה 3,5 % 250 גרם'), { percent: 3.5, size: { label: '0.25 kg', amount: 0.25, unit: 'kg' } });
  const cheese = await byName('גבינה 5 %', 'גבינה 9%', 'גבינה 5%');
  assert.equal(cheese.deliveryPlan.items[0].productId, 'P_102');
  const uncertain = await byName('מעדן 6x125', 'מעדן 6x125 גרם');
  assert.equal(uncertain.deliveryPlan.status, 'incomplete');
  assert.equal(uncertain.items[0].offers.shufersal.fit, 'unverified');
  const noSize = await byName('מעדן 6x125 גרם', 'מעדן 6 יחידות');
  assert.equal(noSize.deliveryPlan.status, 'incomplete');
  assert.ok(noSize.notes.some((note) => /confirm/i.test(note)));
});

const name = 'מיץ מנגו';
function fromOrder(id, rows, productId) {
  const store = {
    id, label: id,
    search: { maxLimit: 20, run: async () => [{ store: id, productId, name, price: 7, inStock: true, priceBasis: 'unit' }] },
    callTool: async () => ({ content: [{ type: 'text', text: JSON.stringify(id === shufersal ? { items: rows } : { lines: rows }) }] }),
  };
  return compareBasket([store], { source: { store: id, order: '123' } }, opts());
}

for (const id of [rami, shufersal]) {
  const productId = id === shufersal ? 'P_101' : '101';
  const row = (quantity) => id === shufersal ? { code: productId, name, quantity } : { productId, name, qty: quantity };
  test(id + ' past orders retain their product code and flag same-name substitutes', async () => {
    const control = await fromOrder(id, [row('2')], productId);
    assert.equal(control.deliveryPlan.total, 14);
    const changed = await fromOrder(id, [row(2)], id === shufersal ? 'P_102' : '102');
    assert.equal(changed.items[0].offers[id].matchedBy, 'name');
    assert.equal(changed.deliveryPlan.status, 'incomplete');
    assert.equal(changed.deliveryPlan.blockedItems[0].reason, 'confirmation_required');
  });

  test(id + ' rejects a malformed order instead of silently dropping or replacing lines', async () => {
    for (const qty of [0, -1, 101, null, undefined, '', 'oops', false]) {
      await assert.rejects(fromOrder(id, [row(1), row(qty)], productId), { code: 'INVALID_QUANTITY' });
    }
    for (const bad of [null, { ...row(1), name: '' }, { ...row(1), code: null, productId: null }]) {
      await assert.rejects(fromOrder(id, [row(1), bad], productId), { code: 'INVALID_ARGUMENT' });
    }
  });
}
