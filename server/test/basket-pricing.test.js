import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareBasket, pickMatches } from '../src/basket.js';
import { SearchCache } from '../src/cache.js';
import { normalizeShufersal } from '../src/normalize.js';
import { addBasketToCart } from '../src/order.js';
import { searchAllStores } from '../src/search.js';

const a = 'shufersal';
const b = 'rami-levy';
const barcode = '1234567890128';
const product = (store, price, fields = {}) => ({
  store, productId: store === a ? 'P_101' : '101', name: 'חלב', barcode, price,
  priceBasis: 'unit', inStock: true, ...fields,
});
const catalog = (id, items) => ({
  id, label: id,
  search: { maxLimit: 20, run: async ({ query }) => typeof items === 'function' ? items(query) : items },
});
const compare = (stores, items, opts = {}) => compareBasket(stores, { items }, { cache: new SearchCache(), ...opts });
const terms = async () => ({ fee: 3, minimumOrder: 5, source: 'configured' });

test('a known stockout cannot win a search, comparison, split or delivery quote', async () => {
  const out = product(a, 4, { inStock: false });
  const unknown = product(b, 9, { inStock: null, listedAtBranch: true });
  const stores = [catalog(a, [out]), catalog(b, [unknown])];
  const cache = new SearchCache();
  const search = await searchAllStores(stores, { query: barcode }, { cache });
  assert.deepEqual(search.sameProduct, []);
  assert.equal(search.results.find((x) => x.store === a).inStock, false);
  for (const sortBy of ['price', 'unitPrice']) {
    const sorted = await searchAllStores(stores, { query: barcode, sortBy }, { cache });
    assert.deepEqual(sorted.results.map((item) => item.store), [b, a]);
  }
  for (const item of [{ barcode }, { query: 'חלב' }]) {
    const { items: [line], totals, comparable, overall, split, notes } = await compare(stores, [item], { cache, delivery: terms });
    assert.equal(line.offers[a].excluded, 'OUT_OF_STOCK');
    assert.equal(line.offers[a].inStock, false);
    assert.equal(line.offers[a].lineTotal, undefined);
    assert.equal(line.offers[b].inStock, null);
    assert.equal(line.offers[b].listedAtBranch, true);
    assert.deepEqual([line.identical, line.cheapestStore, line.unitPriceComparison], [false, null, undefined]);
    assert.deepEqual([totals[a].itemsFound, totals[a].total, totals[a].totalWithDelivery], [0, 0, undefined]);
    assert.deepEqual([comparable.items, overall, split.total], [0, undefined, 9]);
    assert.deepEqual(split.withDelivery, { total: 12, deliveryFees: 3, stores: [b] });
    assert.ok(notes.some((note) => note.includes('unknown')));
  }
  const preview = await addBasketToCart(stores, { store: a, items: [{ productId: out.productId }], dry_run: true }, { cache });
  assert.equal(preview.results[0].code, 'OUT_OF_STOCK');
  const bothOut = await compare([stores[0], catalog(b, [{ ...unknown, listedAtBranch: false, inStock: false }])], [{ barcode }], { delivery: terms });
  assert.equal(bothOut.items[0].offers[b].listedAtBranch, false);
  assert.deepEqual(bothOut.split, { total: 0 });
});

test('unavailable candidates stay out of shared barcodes and nearest alternatives', async () => {
  const out = product(a, 4, { inStock: false });
  assert.equal(pickMatches({ [a]: [out] }, { barcode }).matches[a], null);
  const alt = product(a, 8, { productId: 'P_102', barcode: null });
  const available = product(b, 9);
  const line = await compare([catalog(a, [out, alt]), catalog(b, [available])], [{ query: 'חלב' }]);
  assert.deepEqual([line.items[0].identical, line.items[0].offers[a].productId], [false, alt.productId]);
  const unavailable = catalog(a, [{ ...out, name: 'ביצים', count: 12 }, { ...alt, name: 'ביצים', count: 18 }]);
  const eggs = await compare([unavailable], [{ query: 'ביצים 12' }]);
  assert.equal(eggs.items[0].offers[a].excluded, 'OUT_OF_STOCK');
  assert.equal(eggs.items[0].nearest[a].count, 18);
  const noNearest = await compare([catalog(a, [{ ...out, name: 'ביצים', count: 12 }])], [{ query: 'ביצים 30' }]);
  assert.equal(noNearest.items[0].nearest, undefined);
});

test('a past order pin cannot reinstate an out-of-stock product or silently substitute another', async () => {
  const original = product(a, 4, { barcode: null, inStock: false });
  const store = catalog(a, [original, product(a, 6, { productId: 'P_102' })]);
  const order = { items: [{ code: original.productId, name: original.name, quantity: 1, sellingMethod: 'BY_UNIT' }] };
  store.callTool = async () => ({ content: [{ type: 'text', text: JSON.stringify(order) }] });
  const result = await compareBasket([store, catalog(b, [product(b, 9)])], { source: { store: a } }, { cache: new SearchCache() });
  assert.equal(result.items[0].offers[a].excluded, 'OUT_OF_STOCK');
  assert.equal(result.items[0].offers[a].productId, original.productId);
  assert.equal(result.comparable.items, 0);
  assert.equal(result.split.total, 9);
});

test('adapter quantity checks preserve BY_WEIGHT while its price basis remains unconfirmed', async () => {
  const items = normalizeShufersal(JSON.stringify(['BY_WEIGHT', 'BY_PACKAGE', 'BY_UNIT'].map((sellingMethod, i) =>
    ({ code: 'P_' + (101 + i), name: 'בננה', price: 8, inStock: true, sellingMethod }))));
  assert.deepEqual([items[0].sellingMethod, items[0].priceEstimated, items[0].pricePerUnit], ['BY_WEIGHT', true, null]);
  const store = catalog(a, items);
  const check = async (id, quantity) => {
    const result = await addBasketToCart([store], { store: a, items: [{ productId: id, quantity }], dry_run: true }, { cache: new SearchCache() });
    return result.results[0].code ?? result.results[0].status;
  };
  assert.equal(await check('P_101', 1.5), 'would-add');
  assert.equal(await check('P_101', 1.25), 'INVALID_QUANTITY');
  assert.equal(await check('P_102', 1.5), 'INVALID_QUANTITY');
  assert.equal(await check('P_103', 1.5), 'INVALID_QUANTITY');
});

test('the equal-count estimate scales by the requested packs and stays separate from their full cost', async () => {
  const eggs = (store, count, pricePerUnit) => catalog(store, [product(store, count * pricePerUnit, {
    barcode: null, name: 'ביצים', count, pricePerUnit, perUnit: 'pc',
  })]);
  const result = await compare([eggs(a, 12, 1), eggs(b, 18, 1.5)], [{ query: 'ביצים', quantity: 3 }]);
  assert.deepEqual(result.items[0].unitPriceComparison, {
    perUnit: 'pc', amount: 36, amountLabel: '36 pcs', estimated: true, [a]: 36, [b]: 54, cheaperStore: a, difference: 18,
  });
  assert.deepEqual([result.totals[a].total, result.totals[b].total, result.overall.difference], [36, 81, 18]);
  assert.equal(result.comparable.items, 0);
  assert.equal(result.split.total, 0);
});

const pair = { quantity: 2, price: 15, text: '2 for 15' };
const discounted = product(b, 10, { promotions: [pair] });
const promoStores = [catalog(a, [product(a, 9)]), catalog(b, [discounted])];

test('one line of two and two lines of one earn the same discount and verdict', async () => {
  for (const quantities of [[2], [1, 1]]) {
    const result = await compare(promoStores, quantities.map((quantity) => ({ barcode, quantity })), { delivery: terms });
    const { items, comparable, overall, totals, split, deliveryPlan } = result;
    assert.deepEqual([comparable[a], comparable[b], comparable.cheaperStore, comparable.difference], [18, 15, b, 3]);
    assert.deepEqual([overall[a], overall[b], overall.cheaperStore, overall.withDelivery.cheaperStore], [18, 15, b, b]);
    assert.deepEqual([totals[b].total, totals[b].totalWithDelivery], [15, 18]);
    assert.deepEqual([split.total, split.savingsOnCommonItems, split.withDelivery.total], [15, 0, 18]);
    assert.deepEqual([deliveryPlan.total, deliveryPlan.stores], [18, [b]]);
    for (const line of items) {
      assert.equal(line.offers[b].lineTotal, 7.5 * line.quantity);
      assert.equal(line.offers[b].promotion, pair.text);
      assert.equal(line.cheapestStore, b);
    }
  }
});

test('allocation conserves agorot and is independent of label and quantity order', async () => {
  const quote = (labels) => compare(promoStores, labels.map(([query, quantity]) => ({ query, barcode, quantity })), { delivery: terms });
  for (const rows of [[['x', 1], ['y', 2]], [['x', 1], ['y', 1], ['z', 1]]]) {
    const original = await quote(rows);
    const reversed = await quote([...rows].reverse());
    const byLabel = (result) => Object.fromEntries(result.items.map((line) => [line.query, line.offers[b].lineTotal]));
    assert.deepEqual(byLabel(original), rows.length === 2 ? { x: 8.33, y: 16.67 } : { x: 8.34, y: 8.33, z: 8.33 });
    assert.deepEqual(byLabel(original), byLabel(reversed));
    assert.deepEqual([original.totals[b].total, original.comparable[b], original.overall[b]], [25, 25, 25]);
    assert.deepEqual([original.split.total, original.split.savingsOnCommonItems, original.split.withDelivery.total], [24, 1, 30]);
    assert.deepEqual([original.deliveryPlan.total, original.deliveryPlan.stores], [28, [b]]);
    assert.equal(original.split.total, reversed.split.total);
    assert.equal(original.deliveryPlan.total, reversed.deliveryPlan.total);
  }
});

test('a partial basket cannot borrow a promotion from missing or non-equivalent lines', async () => {
  const right = catalog(b, [{ ...discounted, barcode: null, name: 'חלב טרי', size: '1 L' }]);
  const milk = product(a, 9, { barcode: null, name: 'חלב טרי', size: '1 L' });
  for (const other of [[], [{ ...milk, size: '2 L', productId: 'P_102' }]]) {
    const left = catalog(a, (q) => q === 'חלב' ? [milk] : other);
    const result = await compare([left, right], [{ query: 'חלב' }, { query: 'חלב טרי' }], { delivery: terms });
    assert.equal(result.totals[b].total, 15);
    assert.equal(result.items[0].offers[b].lineTotal, 7.5);
    assert.equal(result.items[0].cheapestStore, a);
    assert.deepEqual([result.comparable[b], result.comparable.cheaperStore], [10, a]);
    assert.deepEqual([result.overall[b], result.overall.cheaperStore], [10, a]);
    assert.equal(result.split.savingsOnCommonItems, 0);
    if (other.length) {
      assert.equal(result.split.total, 9);
      assert.equal(result.split.withDelivery.total, 12);
      assert.equal(result.deliveryPlan.status, 'incomplete');
    } else {
      assert.equal(result.split.total, 15);
      assert.equal(result.split.withDelivery.total, 18);
      assert.equal(result.deliveryPlan.total, 18);
    }
  }
});

test('a split pays the base price when only one unit remains in the promotion store', async () => {
  const left = catalog(a, (q) => [product(a, q === 'חלב' ? 4 : 12, { productId: q === 'חלב' ? 'P_101' : 'P_102', barcode: null, name: 'חלב טרי' })]);
  const right = catalog(b, [{ ...discounted, barcode: null, name: 'חלב טרי' }]);
  const result = await compare([left, right], [{ query: 'חלב' }, { query: 'חלב טרי' }], { delivery: async () => ({ fee: 0 }) });
  assert.equal(result.comparable[b], 15);
  assert.equal(result.split.total, 14);
  assert.equal(result.split.withDelivery.total, 14);
  assert.equal(result.deliveryPlan.total, 14);
  assert.deepEqual(result.deliveryPlan.items.map((i) => [i.store, i.lineTotal, i.promotion]), [[a, 4, undefined], [b, 10, undefined]]);
});

test('incompatible product, price, basis and promotion terms cannot combine', async () => {
  const milk = { ...discounted, name: 'חלב טרי' };
  for (const changed of [
    { productId: '102' }, { barcode: '1234567890135' }, { price: 11 }, { priceBasis: 'kg' },
    { promotions: [] }, { promotions: [{ ...pair, price: 14 }] }, { promotions: [{ ...pair, until: '2026-01-01' }] },
    { promotions: [{ ...pair, clubOnly: true }] }, { promotions: [{ ...pair, personal: true }] },
    { promotions: [{ ...pair, perUnit: 'kg' }] },
  ]) {
    const store = catalog(b, (q) => q === 'חלב' ? [milk] : [{ ...milk, ...changed }]);
    const result = await compare([store], [{ query: 'חלב' }, { query: 'חלב טרי' }]);
    assert.equal(result.totals[b].total, milk.price + (changed.price ?? milk.price), JSON.stringify(changed));
    assert.ok(result.items.every((item) => !item.offers[b].promotion));
  }
});

test('a past packaged line contributes one pack and loose weight combines in kilograms', async () => {
  const pack = product(a, 10, { priceBasis: 'package', barcode: null, promotions: [pair] });
  const store = catalog(a, [pack]);
  const order = { items: [{ code: 'P_101', name: pack.name, quantity: 250, unit: 'g', sellingMethod: 'BY_PACKAGE' }] };
  store.callTool = async () => ({ content: [{ type: 'text', text: JSON.stringify(order) }] });
  const result = await compareBasket([store], { items: [{ query: pack.name }], source: { store: a } }, { cache: new SearchCache(), delivery: terms });
  assert.deepEqual(result.items.map((line) => line.offers[a].lineTotal), [7.5, 7.5]);
  assert.deepEqual(result.deliveryPlan.items.map((line) => line.quantity), [1, 1]);

  const produce = catalog(b, [product(b, 10, { priceBasis: 'kg', promotions: [{ quantity: 0.3, price: 2.5, text: '300 g', perUnit: 'kg' }] })]);
  const kg = await compare([produce], [{ barcode, quantity: 0.1 }, { barcode, quantity: 0.2 }]);
  assert.deepEqual(kg.items.map((line) => line.offers[b].lineTotal), [0.83, 1.67]);
  assert.equal(kg.split.total, 2.5);
});

test('a cached promotion expires at the end of its stated Israeli calendar day', async () => {
  let clock = Date.parse('2026-12-03T21:59:59Z');
  const cache = new SearchCache({ now: () => clock });
  const ending = { ...pair, until: '2026-12-03' };
  const store = catalog(b, [{ ...discounted, promotions: [ending, { ...ending, clubOnly: true, text: 'club' }] }]);
  const request = () => compare([store], [{ barcode }, { barcode }], { cache, delivery: terms });
  const before = await request();
  assert.equal(before.totals[b].total, 15);
  assert.equal(before.items[0].offers[b].clubOffer, 'club');
  clock += 2000;
  const after = await request();
  assert.equal(after.stores[b].cached, true);
  assert.equal(after.items[0].offers[b].promotion, undefined);
  assert.equal(after.items[0].offers[b].clubOffer, undefined);
  assert.deepEqual([after.totals[b].total, after.split.total, after.deliveryPlan.total], [20, 20, 23]);
});

test('delivery plans validate combined Shufersal quantities and may divide repeated lines between stores', async () => {
  const plan = async (stores, quantities) => (await compare(stores, quantities.map((quantity) => ({ barcode, quantity })),
    { delivery: async () => ({ fee: 0 }) })).deliveryPlan;
  const units = catalog(a, [product(a, 1)]);
  const kg = catalog(a, [product(a, 1, { priceBasis: 'kg', sellingMethod: 'BY_WEIGHT' })]);
  const packs = catalog(a, [product(a, 1, { priceBasis: 'kg', sellingMethod: 'BY_PACKAGE', packWeightKg: 0.5, packPrice: 0.5 })]);
  assert.equal((await plan([units], [15, 15])).total, 30);
  assert.equal((await plan([units], [30, 1])).status, 'cart_limits');
  assert.equal((await plan([units], [31])).status, 'cart_limits');
  assert.equal((await plan([units], [1.5])).status, 'incomplete');
  const split = await plan([units, catalog(b, [product(b, 2)])], [20, 20]);
  assert.deepEqual([split.total, split.bestSingle, split.stores], [60, { store: b, total: 80 }, [a, b]]);
  assert.equal((await plan([kg], [1.5, 98.5])).total, 100);
  assert.equal((await plan([kg], [50.5, 50])).status, 'cart_limits');
  assert.match((await plan([kg], [1.25])).cartLimits[0], /0\.5 kg/);
  assert.equal((await plan([packs], [15])).items[0].quantity, 30);
  assert.equal((await plan([packs], [15.5])).status, 'cart_limits');
  const rami = catalog(b, [product(b, 2, { priceBasis: 'kg' })]);
  assert.equal((await plan([rami], [1.234])).status, 'cart_limits');
  assert.equal((await plan([kg, rami], [1.23])).total, 2.46);
});

test('a promotion may move an order below the store minimum', async () => {
  const result = await compare(promoStores, [{ barcode }, { barcode }], { delivery: async () => ({ fee: 0, minimumOrder: 16 }) });
  assert.deepEqual(result.split.withDelivery.belowMinimum, [b]);
  assert.equal(result.totals[b].delivery.belowMinimum, true);
  assert.deepEqual([result.deliveryPlan.total, result.deliveryPlan.stores], [18, [a]]);
});
