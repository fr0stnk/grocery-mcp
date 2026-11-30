import { RAMI_ADDS } from './cart-args.js';
import { StoreError } from './normalize.js';

const finite = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const money = (value) => finite(value) ? Math.round(value * 100) / 100 : null;
const equalQty = (a, b) => Math.abs(a - b) < 1e-8;
const quantity = (cart, id) => cart.get(id) ?? 0;
const equalCart = (actual, expected) => actual.size === expected.size &&
  [...expected].every(([id, qty]) => equalQty(quantity(actual, id), qty));
const contextKeys = ['storeAccountId', 'accountRef', 'branch', 'fulfillmentRef'];
const contextError = () => new StoreError('Rami Levy cart verification belongs to a different account, branch or fulfillment context.', 'CART_CONTEXT_MISMATCH');

export function checkRamiCartContext(context, accountId, branch) {
  if (!contextKeys.every(key => typeof context?.[key] === 'string' && context[key]) ||
      context.storeAccountId !== accountId || context.branch !== branch) throw contextError();
}

export function checkRamiCartBaseline(snapshot, items) {
  const local = new Map(items.map(item => [item.productId, item.qty]));
  if (!equalCart(local, snapshot.quantities)) {
    throw new StoreError('The website cart differs from the local cart. No change was sent. Inspect the website cart before making a new change.', 'CART_BASELINE_MISMATCH');
  }
}

// Only a separate, complete read in the same account, branch and fulfillment
// context qualifies. A write response or a local CartStore cannot implement it.
export async function readRamiCartSnapshot(read, context) {
  let data;
  try {
    data = await read(context);
  } catch {
    return null;
  }
  if (!data) return null;
  if (!contextKeys.every(key => data.context?.[key] === context[key])) throw contextError();
  if (data.complete !== true || !Array.isArray(data.items)) return null;
  const rows = new Map();
  const available = new Map();
  const quantities = new Map();
  for (const item of data.items) {
    if (typeof item?.productId !== 'string' || !item.productId || rows.has(item.productId) ||
        !finite(item.quantity) || typeof item.inStock !== 'boolean') return null;
    rows.set(item.productId, item);
    if (item.quantity > 0) quantities.set(item.productId, item.quantity);
    if (item.inStock && item.quantity > 0) available.set(item.productId, item.quantity);
  }
  return { rows, available, quantities,
    productSubtotal: money(data.productSubtotal), deliveryFee: money(data.deliveryFee), checkoutTotal: money(data.checkoutTotal) };
}

export function alignRamiCart(cart, candidates, snapshot) {
  const known = new Map(candidates.map(item => [item.productId, item]));
  if (!equalCart(snapshot.available, snapshot.quantities) || [...snapshot.available.keys()].some(id => !known.has(id))) return false;
  cart.replaceAll([...snapshot.available].map(([id, qty]) => ({ ...known.get(id), qty })));
  cart.setLastServerTotal(snapshot.productSubtotal);
  return true;
}

function totals(lines, writeSubtotal, after) {
  const priced = lines.filter(line => finite(line.price) && finite(line.quantity));
  const estimatedItemsSubtotal = priced.length ? money(priced.reduce((sum, line) => sum + line.price * line.quantity, 0)) : null;
  const verifiedCartSubtotal = after?.productSubtotal ?? null;
  const verifiedDeliveryFee = after?.deliveryFee ?? null;
  const verifiedCheckoutTotal = after?.checkoutTotal ?? null;
  const writeReportedCartSubtotal = money(writeSubtotal);
  const mismatch = (writeReportedCartSubtotal !== null && verifiedCartSubtotal !== null && writeReportedCartSubtotal !== verifiedCartSubtotal) ||
    ([verifiedCartSubtotal, verifiedDeliveryFee, verifiedCheckoutTotal].every(n => n !== null) &&
      money(verifiedCartSubtotal + verifiedDeliveryFee) !== verifiedCheckoutTotal);
  return { estimatedItemsSubtotal, writeReportedCartSubtotal, verifiedCartSubtotal, verifiedDeliveryFee, verifiedCheckoutTotal, mismatch };
}

const unanswered = (line, code = 'CART_UNVERIFIED') => ({ ...line, status: 'unverified', code, safeToRetry: false });
function retryableRejection(line, code, mirrorReady) {
  return { ...line, status: 'rejected', code, safeToRetry: mirrorReady };
}

function requestedLines(body, operation, args, submitted) {
  if (operation === 'add_basket_to_cart') return body.results ?? [];
  if (RAMI_ADDS.has(operation)) {
    const items = operation === 'rami_levy_add_item' ? [args] : args.items ?? body.added ?? [];
    const prices = new Map(submitted.map(item => [item.productId, item.price]));
    return items.map(({ productId, qty, price }) => ({ productId, quantity: qty, price: price ?? prices.get(productId) }));
  }
  if (operation === 'rami_levy_remove_item') return [{ productId: args.productId }];
  return [];
}

export function describeRamiWrite(body, operation, args, { sent = null, before = null, after = null, mirrorReady = false,
  submitted = [], writeSubtotal = body.serverTotal, acknowledged = null, legacy = false } = {}) {
  const basket = operation === 'add_basket_to_cart';
  const addition = basket || RAMI_ADDS.has(operation);
  const lines = requestedLines(body, operation, args, submitted);
  const additions = new Map();
  for (const line of lines) {
    if (addition && (line.status !== 'rejected' || legacy && line.code === 'STORE_REJECTED')) {
      additions.set(line.productId, quantity(additions, line.productId) + line.quantity);
    }
  }
  const expectedBefore = sent ? new Map(sent) : null;
  if (expectedBefore && addition) {
    for (const [id, delta] of additions) {
      const previous = quantity(sent, id) - delta;
      if (equalQty(previous, 0)) expectedBefore.delete(id);
      else expectedBefore.set(id, previous);
    }
  }
  const trustworthy = before && after && sent;
  const results = lines.map(line => {
    const { productId } = line;
    if (line.status === 'rejected' && !(legacy && line.code === 'STORE_REJECTED')) {
      return { ...line, safeToRetry: !legacy && (!sent || Boolean(trustworthy && mirrorReady)) };
    }
    const reported = acknowledged ? { writeReportedAccepted: acknowledged.has(productId) } : {};
    const detail = { ...line, ...reported };
    if (!trustworthy) return unanswered(detail);
    const previous = quantity(addition ? before.available : before.quantities, productId);
    const current = quantity(addition ? after.available : after.quantities, productId);
    if (addition && !equalQty(previous, quantity(expectedBefore, productId))) return unanswered(detail, 'CART_BASELINE_MISMATCH');
    if (equalQty(current, quantity(sent, productId))) {
      return { ...detail, status: addition ? 'added' : 'removed', cartQuantity: current, safeToRetry: false };
    }
    if (equalQty(current, previous)) {
      const code = after.rows.get(productId)?.inStock === false ? 'OUT_OF_STOCK' : 'CART_NOT_APPLIED';
      const retained = quantity(after.quantities, productId);
      const unchanged = equalQty(retained, quantity(before.quantities, productId));
      return retryableRejection({ ...detail, cartQuantity: retained }, code, mirrorReady && unchanged);
    }
    return unanswered(detail, 'CART_QUANTITY_MISMATCH');
  });
  const sums = totals(lines, writeSubtotal, after);
  const outcomeReady = Boolean(trustworthy && mirrorReady && equalCart(after.quantities, sent));
  const full = outcomeReady && (!addition || equalCart(before.available, expectedBefore)) && !sums.mismatch &&
    results.every(line => line.status === (addition ? 'added' : 'removed'));
  const verification = full ? 'verified' : trustworthy ? 'partial' : 'unverified';
  const issue = full ? undefined : sums.mismatch ? 'CART_TOTAL_MISMATCH' : verification === 'partial' ? 'CART_PARTIAL' : 'CART_UNVERIFIED';
  const rejected = results.filter(line => line.status === 'rejected');
  const added = results.filter(line => line.status === 'added');
  const exact = { verification, ...(issue && { verificationCode: issue }), complete: full,
    results, totals: sums, serverTotal: sums.verifiedCartSubtotal };
  if (basket) return { ...body, ...exact, accepted: added.length,
    added: added.length, rejected: rejected.length, unverified: results.filter(line => line.status === 'unverified').length };

  const result = { ...body, ...exact, ok: full };
  if (!full) result.reason = verification === 'partial' ? 'items_rejected' : 'cart_unverified';
  if (Array.isArray(body.added)) result.added = body.added.filter(item => added.some(line => line.productId === item.productId));
  if (Array.isArray(body.rejected) || rejected.length) result.rejected = rejected;
  return result;
}
