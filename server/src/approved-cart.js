import { SearchCache } from './cache.js';
import { cartSnapshot, cents, checkBasket, exactPrice, PLAN_LIFETIME, project, shufersalCode } from './cart-change-checks.js';
import { CartDispatchBlocked, cartGeneration } from './cart-change-scope.js';
import { addBasketToCart, ADD_BASKET_TOOL } from './order.js';
import { cartJson } from './rami-cart.js';
import { searchCache, searchStore, storeSearchPrefix } from './search.js';
import { isRecord, routeError } from './store-routing-contract.js';

const exact = (value, keys) => isRecord(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const fingerprint = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const invalid = () => routeError('INVALID_ARGUMENT');
const refused = new Set(['out-of-stock', 'not-found', 'ambiguous', 'by-weight', 'rejected']);

// The approved operation has one fixed destination. It cannot invoke arbitrary
// tools or receive credentials, client-supplied prices or a mutable cart payload.
export function validateApprovedCart(request) {
  const { params, expectedAccountId, accountId } = request;
  const { approval, arguments: args } = params;
  if (!exact(request, ['op', 'routingVersion', 'principal', 'bindings', 'accountId', 'expectedAccountId', 'params']) ||
      accountId !== expectedAccountId || !exact(params, ['name', 'arguments', 'cartGeneration', 'approval']) ||
      params.name !== ADD_BASKET_TOOL.name || !fingerprint(params.cartGeneration) ||
      !exact(approval, ['baseline', 'expected', 'expires', 'subtotalAgorot']) || !fingerprint(approval.baseline) ||
      !fingerprint(approval.expected) || !Number.isSafeInteger(approval.expires) ||
      !exact(args, ['store', 'items', 'dry_run']) || args.store !== 'shufersal' || args.dry_run !== false ||
      !Array.isArray(args.items) || !args.items.length || args.items.length > 10) throw invalid();
  const codes = new Set();
  let subtotal = 0;
  for (const row of args.items) {
    if (!exact(row, ['productId', 'quantity', 'before', 'target', 'unitPriceAgorot']) ||
        typeof row.productId !== 'string' || !shufersalCode.test(row.productId) || codes.has(row.productId) ||
        !Number.isInteger(row.quantity) || row.quantity < 1 || !Number.isInteger(row.before) || row.before < 0 ||
        row.target !== row.quantity + row.before || row.target > 30 ||
        !Number.isSafeInteger(row.unitPriceAgorot) || row.unitPriceAgorot < 1 || row.unitPriceAgorot > 100000000) throw invalid();
    codes.add(row.productId);
    subtotal += row.quantity * row.unitPriceAgorot;
  }
  if (subtotal !== approval.subtotalAgorot) throw invalid();
}

function exactUnit(row, item) {
  // Local normalization can omit BY_UNIT. The direct adapter lookup below
  // must independently and explicitly report BY_UNIT and positive stock.
  return row?.store === 'shufersal' && row.productId === item.productId && row.inStock === true &&
    row.priceBasis === 'unit' && (row.sellingMethod === undefined || row.sellingMethod === 'BY_UNIT') &&
    !row.priceEstimated && !row.soldByWeight && !row.packWeightKg && !row.promotions?.length &&
    cents(row.price) === item.unitPriceAgorot;
}

function matchesReceipt(body, items) {
  if (!Array.isArray(body?.lines) || body.lines.length !== items.length || (body.dryRun !== undefined && body.dryRun !== false)) return false;
  const counts = body.counts;
  if (counts !== undefined) {
    const added = body.lines.filter(row => row?.status === 'added').length;
    const existing = body.lines.filter(row => row?.status === 'already-in-cart').length;
    if (!isRecord(counts) || counts.complete !== (added + existing === items.length) ||
      (counts.requestedLines !== undefined && counts.requestedLines !== items.length) ||
      (counts.added !== undefined && counts.added !== added) ||
      (counts.alreadyInCart !== undefined && counts.alreadyInCart !== existing) ||
      (counts.needsAttention !== undefined && counts.needsAttention !== items.length - added - existing) ||
      ['merged', 'skipped', 'invalid'].some(key => counts[key] !== undefined && counts[key] !== 0)) return false;
  }
  return items.every(({ productId, quantity }, index) => {
    const row = body.lines[index];
    return (row?.code ?? row?.input) === productId && (row.input === undefined || row.input === productId) &&
      (row.line === undefined || row.line === index + 1) && (row.quantity === undefined || row.quantity === quantity) &&
      (row.totalQuantity === undefined || row.totalQuantity === quantity) && row.weightKg === undefined &&
      (row.sellingMethod === undefined || row.sellingMethod === 'BY_UNIT');
  });
}

export async function executeApprovedCart(store, params, tools, now) {
  const { approval, arguments: args, cartGeneration: generation } = params;
  const { items } = args;
  const byCode = new Map(items.map(row => [row.productId, row]));
  const needed = ['shufersal_search_products', 'shufersal_view_cart', 'shufersal_add_to_cart'];
  if (items.some(row => row.before)) needed.push('shufersal_set_quantity');
  const valid = () => store.id === 'shufersal' && cartGeneration(store) === generation && now() < approval.expires &&
    approval.expires - now() <= PLAN_LIFETIME + 60000;
  if (!valid() || !needed.every(name => tools.some(tool => tool.name === name))) return { outcome: 'not_sent' };

  // Use an isolated, freshly populated cache for the existing basket checks.
  // A stale or ambiguous fallback cannot exclude a line and send the remainder.
  const cache = new SearchCache();
  const ensure = condition => { if (!condition) throw invalid(); };
  const read = async (name, input) => {
    ensure(valid());
    const reply = await store.callTool(name, input);
    ensure(!reply.isError && valid());
    return cartJson(reply);
  };
  const checkCached = item => {
    const cached = searchCache.findFresh(p => p.store === store.id && p.productId === item.productId, storeSearchPrefix(store));
    ensure(!cached || exactUnit(cached.item, item));
  };
  const checkPrice = async item => {
    const query = item.productId.split('_')[1];
    const products = await read('search_products', { query, limit: 20 });
    ensure(exactPrice(products, item));
    checkCached(item);
  };

  let sent = false;
  let missingReply = false;
  let uncertain = false;
  let rejected = false;
  let snapshot;
  const pending = new Set();
  const send = async (name, input) => {
    ensure(valid());
    items.forEach(checkCached);
    const priorSend = sent;
    sent = true;
    missingReply = true;
    uncertain = true;
    try {
      const response = await store.callTool(name, input);
      // Expiry constrains dispatch. It cannot invalidate a received answer.
      ensure(!response.isError && cartGeneration(store) === generation);
      missingReply = false;
      return response;
    } catch (error) {
      if (error instanceof CartDispatchBlocked) sent = priorSend;
      throw error;
    }
  };
  async function add(input) {
    ensure(!sent && input.dry_run === false && input.items.length === items.length && input.items.every((row, i) =>
      exact(row, ['code', 'quantity']) && row.code === items[i].productId && row.quantity === items[i].quantity));
    for (const item of items) await checkPrice(item);
    snapshot = cartSnapshot(await read('view_cart', {}));
    const delta = project(snapshot, items);
    ensure(delta?.baseline === approval.baseline && delta.expected === approval.expected &&
      delta.items.every((row, i) => row.before === items[i].before && row.target === items[i].target));
    const response = await send('add_to_cart', input);
    const body = cartJson(response);
    // A stopped bulk write can return the queued lines still marked would-add.
    // The summary and error messages are never evidence of a refusal.
    if (!body?.lines?.length || body.lines.some(row => ['would-add', 'error'].includes(row?.status))) {
      missingReply = true;
      return response;
    }
    if (!matchesReceipt(body, items)) return response;
    if (body.lines.every(row => refused.has(row.status)) && body.counts?.complete === false && body.counts.added === 0 &&
        body.counts.needsAttention === items.length) {
      rejected = true;
      uncertain = false;
      return response;
    }
    for (const [index, line] of body.lines.entries()) {
      const item = items[index];
      if (line.status === 'already-in-cart' && item.before > 0 && line.cartQuantity === item.before) {
        pending.add(item.productId);
      } else if (line.status === 'added' && item.before === 0 && line.cartQuantity === item.target) {
        snapshot.map.set(item.productId, { productId: item.productId, quantity: item.target, totalAgorot: item.target * item.unitPriceAgorot });
      } else return response;
    }
    uncertain = false;
    return response;
  }
  async function topUp(input) {
    const line = byCode.get(input.code);
    ensure(!uncertain && pending.delete(input.code) && exact(input, ['code', 'quantity']) && line.target === input.quantity);
    uncertain = true;
    await checkPrice(line);
    const before = cartSnapshot(await read('view_cart', {}));
    ensure(before?.hash === snapshot.fingerprint(snapshot.map) && before.map.get(input.code)?.quantity === line.before);
    const response = await send('set_quantity', input);
    const after = cartSnapshot(cartJson(response));
    snapshot.map.set(input.code, { productId: input.code, quantity: line.target, totalAgorot: line.target * line.unitPriceAgorot });
    uncertain = after?.hash !== snapshot.fingerprint(snapshot.map);
    return response;
  }

  try {
    for (const item of items) {
      ensure(valid());
      const hit = await searchStore(store, item.productId.split('_')[1], { cache, record: false });
      const matches = hit.value.filter(row => typeof row?.productId === 'string' && row.productId.toUpperCase() === item.productId);
      ensure(!hit.stale && matches.length === 1 && exactUnit(matches[0], item));
    }
    const approvedAdapter = checked => {
      ensure(checked.length === items.length && checked.every((row, i) =>
        row.productId === items[i].productId && row.quantity === items[i].quantity && row.status === undefined &&
        row.sellingMethod === 'BY_UNIT' && row.priceBasis === 'unit' && row.priceSource === 'server' &&
        !row.priceEstimated && cents(row.price) === items[i].unitPriceAgorot));
      return { callTool(name, input) {
        if (name === 'add_to_cart') return add(input);
        if (name === 'set_quantity') return topUp(input);
        throw invalid();
      } };
    };
    const result = await addBasketToCart([store], args, { cache, approvedAdapter });
    if (!sent) return { outcome: 'not_sent' };
    if (missingReply) return { outcome: 'unknown' };
    if (uncertain) return { outcome: 'unverified' };
    if (rejected && result.rejected === items.length) return { outcome: 'rejected' };
    return { outcome: !pending.size && checkBasket(result, items, false) ? 'acknowledged' : 'unverified' };
  } catch {
    return { outcome: sent ? 'unknown' : 'not_sent' };
  }
}
