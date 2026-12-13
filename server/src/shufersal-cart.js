import { StoreError } from './normalize.js';

const MAX_COUNT = 30;
const MAX_WEIGHT_KG = 100;
const changing = new WeakSet();
const refused = new Set(['out-of-stock', 'not-found', 'ambiguous', 'by-weight', 'error', 'unavailable', 'rejected']);
const codeOf = value => typeof value === 'string' ? value.toUpperCase() : null;
const unverified = (cartQuantity) => ({
  status: 'unverified', code: 'CART_UNVERIFIED', safeToRetry: false,
  message: 'Check the quantity in the Shufersal cart before making another change.',
  ...(Number.isFinite(cartQuantity) && cartQuantity >= 0 ? { cartQuantity } : {}),
});

// The adapter leaves existing products alone. Each code needs a single delta
// and a single starting quantity, including when the caller split it over rows.
function groupItems(checked) {
  const groups = new Map();
  for (const item of checked) {
    if (item.status === 'rejected') continue;
    const code = codeOf(item.productId);
    const group = groups.get(code) ?? { code, method: item.sellingMethod, quantity: 0 };
    group.quantity += item.quantity;
    const limit = group.method === 'BY_WEIGHT' ? MAX_WEIGHT_KG : MAX_COUNT;
    if (group.method !== item.sellingMethod || group.quantity > limit) {
      group.outcome = { status: 'rejected', code: 'INVALID_QUANTITY',
        message: 'Use one selling method per product and at most 30 units or packs, or 100 kg, in total.' };
    }
    groups.set(code, group);
  }
  return groups;
}

function bulkLines(body, groups) {
  const { lines, counts } = body ?? {};
  if (!Array.isArray(lines) || (body.dryRun !== undefined && body.dryRun !== false) || lines.length > groups.length) return [];
  const added = lines.filter(l => l?.status === 'added').length;
  const existing = lines.filter(l => l?.status === 'already-in-cart').length;
  const attention = lines.filter(l => refused.has(l?.status) || l?.status === 'unverified').length;
  // A normal partial response can confirm individual additions alongside
  // declined or unverifiable products. An unexplained stop cannot.
  if (counts !== undefined && (!counts || typeof counts.complete !== 'boolean' ||
    (counts.requestedLines !== undefined && counts.requestedLines !== groups.length) ||
    (counts.added !== undefined && counts.added !== added) ||
    (counts.alreadyInCart !== undefined && counts.alreadyInCart !== existing) ||
    (counts.needsAttention !== undefined && counts.needsAttention !== attention) ||
    ['merged', 'skipped', 'invalid'].some(key => counts[key] !== undefined && counts[key] !== 0) ||
    counts.complete !== (added + existing === groups.length))) return [];
  return lines;
}

function assess(group, index, lines) {
  const { code, method, quantity } = group;
  const matches = lines.filter(l => codeOf(l?.code) === code || codeOf(l?.input) === code);
  const line = matches[0];
  if (matches.length !== 1 || (line.line !== undefined && line.line !== index + 1) ||
    (line.input !== undefined && codeOf(line.input) !== code) ||
    (line.code !== undefined && codeOf(line.code) !== code)) return unverified();
  if (refused.has(line.status)) return { status: 'rejected', code: 'STORE_REJECTED', message: line.status };
  const { cartQuantity } = line;
  const weighed = method === 'BY_WEIGHT';
  if (codeOf(line.code) !== code || !Number.isFinite(cartQuantity) || cartQuantity <= 0 ||
    (line.sellingMethod !== undefined && line.sellingMethod !== method) ||
    (line.quantity !== undefined && line.quantity !== (weighed ? 1 : quantity)) ||
    (line.totalQuantity !== undefined && line.totalQuantity !== quantity) ||
    (line.weightKg !== undefined && (!weighed || line.weightKg !== quantity))) return unverified();
  if (line.status === 'added') {
    // The pinned adapter omits sellingMethod only for BY_UNIT additions.
    if ((line.sellingMethod ?? 'BY_UNIT') !== method) return unverified();
    if (cartQuantity !== quantity || (weighed && line.weightKg !== quantity)) return unverified(cartQuantity);
    return { status: 'added', cartQuantity };
  }
  if (line.status !== 'already-in-cart') return unverified();
  if (weighed) return { status: 'rejected', code: 'ALREADY_IN_CART', cartQuantity,
    message: 'This weighed product is already in the cart. Change its weight in the Shufersal app.' };
  if (!Number.isInteger(cartQuantity)) return unverified();
  const target = cartQuantity + quantity;
  if (target > MAX_COUNT) return { status: 'rejected', code: 'INVALID_QUANTITY', cartQuantity,
    message: `${cartQuantity} already in the cart. ${target} would exceed Shufersal's limit of ${MAX_COUNT}.` };
  return { status: 'top-up', target };
}

async function topUp(call, { code, method, outcome }) {
  const { target } = outcome;
  const body = await call('set_quantity', { code, quantity: target });
  const matches = Array.isArray(body?.products) ? body.products.filter(p => codeOf(p?.code) === code) : [];
  if (matches.length !== 1 || (matches[0].sellingMethod ?? 'BY_UNIT') !== method) return unverified();
  const { quantity } = matches[0];
  return quantity === target ? { status: 'added', cartQuantity: target } : unverified(quantity);
}

async function applyGroups(groups, call) {
  const items = groups.map(({ code, method, quantity }) => method === 'BY_WEIGHT' ? { code, weight_kg: quantity } : { code, quantity });
  const body = await call('add_to_cart', { items, dry_run: false });
  const lines = bulkLines(body, groups);
  groups.forEach((g, i) => { g.outcome = assess(g, i, lines); });
  let uncertain = groups.some(g => g.outcome.status === 'unverified');
  const topUps = groups.filter(g => g.outcome.status === 'top-up');
  for (const group of topUps) {
    group.outcome = uncertain ? unverified() : await topUp(call, group);
    uncertain ||= group.outcome.status === 'unverified';
  }
  // A raw summary can include exception text or describe only the first step.
  if (body?.summary && !uncertain && !topUps.length) {
    return `Added ${groups.filter(g => g.outcome.status === 'added').length} of ${groups.length}.`;
  }
}

export async function shufersalBasket(store, checked, { dryRun, call, describe }) {
  const byCode = groupItems(checked);
  const groups = [...byCode.values()].filter(g => !g.outcome);
  let storeSummary;
  if (!dryRun && groups.length) {
    // The adapter serializes individual calls, but a top-up spans two calls.
    if (changing.has(store)) throw new StoreError('A Shufersal basket change is still running. This request was not sent.',
      'CART_SYNC_IN_PROGRESS', { retryable: true });
    changing.add(store);
    try {
      const summary = await applyGroups(groups, call);
      if (byCode.size === checked.filter(item => item.status !== 'rejected').length) storeSummary = summary;
    } finally {
      changing.delete(store);
    }
  }
  const results = checked.map(item => {
    if (item.status === 'rejected') return item;
    const outcome = byCode.get(codeOf(item.productId)).outcome ?? { status: 'would-add' };
    return { ...describe(item, outcome.status), ...outcome };
  });
  return { results, storeSummary };
}
