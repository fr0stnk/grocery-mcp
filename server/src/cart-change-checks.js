import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const byCode = (a, b) => a.productId.localeCompare(b.productId);
export const shufersalCode = /^P_\d{1,20}(?:_\d{1,20})?$/;
const units = n => Number.isInteger(n) && n >= 1 && n <= 30;
const cents = n => typeof n === 'number' && n > 0 && n <= 1e6 && Math.round(n * 100) / 100 === n ? Math.round(n * 100) : null;
const estimated = offer => offer.priceEstimated || offer.soldByWeight || offer.packs || offer.packWeightKg || offer.clubOffer ||
  offer.promotion || offer.promotions?.length || offer.discount || offer.priceChanged || offer.excluded || offer.unrequested ||
  offer.lacks || offer.fit === 'unverified' || offer.matchedBy === 'name';

export function quote(value, store, items, now) {
  const status = value?.stores?.[store];
  const time = Date.parse(status?.fetchedAt);
  if (!status?.ok || status.stale || status.failedSearches || !Number.isFinite(time) ||
      new Date(time).toISOString() !== status.fetchedAt || now < time || now - time >= 15 * 60_000 ||
      !Array.isArray(value.items) || value.items.length !== items.length) return { reason: 'CATALOG_UNAVAILABLE' };
  const lines = [];
  for (const [index, { productId, quantity }] of items.entries()) {
    const line = value.items[index];
    const offer = line?.offers?.[store];
    if (!offer || offer.productId !== productId || line.quantity !== quantity || line.notEquivalent || line.unrequested ||
        estimated(offer) || offer.inStock === false || offer.priceBasis !== 'unit') return { reason: 'OFFER_NOT_CONFIRMED' };
    const price = cents(offer.price);
    if (!price || cents(offer.lineTotal) !== price * quantity) return { reason: 'PRICE_NOT_CONFIRMED' };
    lines.push({ productId, quantity, unitPriceAgorot: price });
  }
  return { items: lines, subtotalAgorot: lines.reduce((sum, item) => sum + item.unitPriceAgorot * item.quantity, 0) };
}

// The pinned search_products tool returns price as a formatted ILS amount.
// Multi-buy text, unit-price suffixes and estimates are deliberately excluded.
export function exactPrice(products, item) {
  if (!Array.isArray(products)) return false;
  const matches = products.filter(row => row?.code === item.productId);
  if (matches.length !== 1) return false;
  const row = matches[0];
  if (row.sellingMethod !== 'BY_UNIT' || row.inStock !== true || row.stale || estimated(row)) return false;
  const match = typeof row.price === 'string' && /^(\d{1,6}(?:\.\d{1,2})?)\s*₪$/.exec(row.price.trim());
  return Boolean(match && cents(Number(match[1])) === item.unitPriceAgorot);
}

export function checkBasket(result, items, dryRun) {
  if (result?.store !== 'shufersal' || result.dryRun !== dryRun || result.complete !== true ||
      result.requested !== items.length || result.accepted !== items.length || result.rejected !== 0 ||
      (!dryRun && result.added !== items.length) || !Array.isArray(result.results) || result.results.length !== items.length) return false;
  return items.every((item, i) => {
    const row = result.results[i];
    return row?.productId === item.productId && row.quantity === item.quantity && row.priceSource === 'server' &&
      cents(row.price) === item.unitPriceAgorot && !estimated(row) && (!row.priceBasis || row.priceBasis === 'unit') &&
      row.status === (dryRun ? 'would-add' : 'added') && (dryRun || row.cartQuantity === item.target);
  });
}

// Only a complete, unique, fixed-unit cart can establish a baseline. Include
// unrelated rows in both fingerprints so that a partial comparison cannot pass.
export function cartSnapshot(cart) {
  if (!Array.isArray(cart?.products) || cart.productCount !== cart.products.length || cart.products.length > 1000 ||
      cart.stale || cart.complete === false || (cart.deliveryWindow != null && typeof cart.deliveryWindow !== 'string') ||
      (cart.savings != null && cart.savings !== 0)) return null;
  const map = new Map();
  for (const row of cart.products) {
    if (typeof row?.code !== 'string' || !shufersalCode.test(row.code) || map.has(row.code) || row.sellingMethod !== 'BY_UNIT' ||
        !units(row.quantity) || !cents(row.lineTotal)) return null;
    map.set(row.code, { productId: row.code, quantity: row.quantity, totalAgorot: cents(row.lineTotal) });
  }
  const fingerprint = rows => digest([cart.deliveryWindow ?? null, [...rows.values()].sort(byCode)]);
  return { map, fingerprint, hash: fingerprint(map) };
}

export function project(snapshot, items) {
  if (!snapshot) return null;
  const after = new Map(snapshot.map);
  const lines = [];
  for (const item of items) {
    const prior = snapshot.map.get(item.productId);
    const before = prior?.quantity ?? 0;
    const target = before + item.quantity;
    if (!units(target) || (prior && prior.totalAgorot !== before * item.unitPriceAgorot)) return null;
    lines.push({ ...item, before, target });
    after.set(item.productId, { productId: item.productId, quantity: target, totalAgorot: target * item.unitPriceAgorot });
  }
  return { items: lines, baseline: snapshot.hash, expected: snapshot.fingerprint(after) };
}

export function classifyChange(response, after, preview) {
  if (!after) return { state: 'unverified', reason: 'CART_NOT_CONFIRMED' };
  const { items, baseline, expected } = preview;
  const lines = items.map(({ productId, before, target }, index) =>
    ({ index, before, target, observed: after.map.get(productId)?.quantity ?? 0 }));
  if (after.hash === expected && checkBasket(response, items, false)) return { state: 'verified', lines };
  if (after.hash === baseline && response?.store === 'shufersal' && response.dryRun === false && response.complete === false &&
    response.rejected === items.length && response.added === 0 && Array.isArray(response.results) &&
    response.results.length === items.length && items.every((item, i) =>
      response.results[i]?.productId === item.productId && response.results[i].quantity === item.quantity &&
      response.results[i].status === 'rejected')) return { state: 'rejected', reason: 'STORE_REJECTED', lines };
  if (after.hash !== expected && after.hash !== baseline) return { state: 'partial', reason: 'CART_MISMATCH', lines };
  return { state: 'unverified', reason: 'CART_NOT_CONFIRMED', lines };
}
