import { fitsRamiCartPrecision } from './cart-args.js';

// Only the final charge for a product is rounded. All sums and allocations use integer agorot.
export const agorot = (amount) => Math.round(amount * 100 * (1 + Number.EPSILON));
export const shekels = (amount) => amount / 100;

export const activeOn = (p, today) => !p.until || (typeof p.until === 'string' && /^\d{4}-\d\d-\d\d/.test(p.until) && p.until.slice(0, 10) >= today);

function promotionsOf(product, today) {
  const basis = product.priceBasis ?? 'unit';
  return (product.promotions ?? [])
    .filter((p) => !p.clubOnly && !p.personal && p.quantity > 0 && p.price > 0)
    .filter((p) => activeOn(p, today))
    .filter((p) => !p.perUnit || p.perUnit === basis)
    .filter((p) => basis !== 'unit' || Number.isInteger(p.quantity))
    .map(({ quantity, price, text, perUnit, until }) => ({ quantity, price, text, perUnit, until }))
    .sort((a, b) => a.quantity - b.quantity || a.price - b.price || String(a.text).localeCompare(String(b.text)));
}

function cost({ price, promotions }, quantity) {
  let best = { amount: agorot(price * quantity) };
  for (const p of promotions) {
    if (quantity < p.quantity) continue;
    const bundles = Math.floor((quantity / p.quantity) * (1 + Number.EPSILON));
    const extra = Math.max(0, quantity - bundles * p.quantity);
    const amount = agorot(bundles * p.price + extra * price);
    if (amount < best.amount) best = { amount, promotion: p.text };
  }
  return best;
}

export function lineCost(product, quantity, today) {
  const { amount, promotion } = cost({ price: product.price, promotions: promotionsOf(product, today) }, quantity);
  return { lineTotal: shekels(amount), ...(promotion && { promotion }) };
}

/** One eligible store option for an input line, including its actual sale quantity. */
export function pricingOption(store, index, label, product, quantity, packs, today) {
  // A per-kg promotion cannot be applied to an estimated number of whole packs.
  const price = packs ? product.packPrice : product.price;
  const promotions = packs ? [] : promotionsOf(product, today);
  const { productId, barcode, size, count, sellingMethod, priceBasis, packWeightKg } = product;
  const method = sellingMethod === 'CUSTOMER_SELECTION' ? 'BY_UNIT' :
    sellingMethod ?? (packs || priceBasis === 'package' ? 'BY_PACKAGE' : priceBasis === 'kg' ? 'BY_WEIGHT' : 'BY_UNIT');
  const key = JSON.stringify([store, productId, barcode, size, count, method, priceBasis ?? 'unit',
    packWeightKg, price, promotions, productId == null ? index : null]);
  return { store, index, productId, quantity: packs ?? quantity, method, key, price, promotions, label };
}

// Largest remainders get the remaining agorot. Resolve equal remainders by input
// identity, so reordering different requests does not move a cent between them.
function allocate(shares, rows, quantity, { amount, promotion }) {
  const portions = rows.map((row) => {
    const exact = amount * row.quantity / quantity;
    const floor = Math.floor(exact);
    return { row, floor, remainder: exact - floor };
  });
  const left = amount - portions.reduce((sum, part) => sum + part.floor, 0);
  portions.sort((a, b) => b.remainder - a.remainder || a.row.quantity - b.row.quantity || a.row.label.localeCompare(b.row.label));
  portions.forEach(({ row, floor }, i) => {
    shares.set(row, { lineTotal: shekels(floor + Number(i < left)), ...(promotion && { promotion }) });
  });
}

/** Quote exactly the options in this plan. Never reuse an allocation from another subset. */
export function quote(options, { allocateLines = false } = {}) {
  const groups = new Map();
  const shares = new Map();
  const parts = {};
  let total = 0;
  for (const option of options) {
    if (!groups.has(option.key)) groups.set(option.key, []);
    groups.get(option.key).push(option);
  }
  for (const rows of groups.values()) {
    const first = rows[0];
    // Keep decimal weights stable across additions and permutations.
    const quantity = rows.length === 1 ? first.quantity : Number(rows.reduce((sum, row) => sum + row.quantity, 0).toPrecision(14));
    const charge = cost(first, quantity);
    parts[first.store] = (parts[first.store] ?? 0) + charge.amount;
    total += charge.amount;
    if (allocateLines) allocate(shares, rows, quantity, charge);
  }
  return { total, parts, shares };
}

// At most 4,096 assignments for two stores. Larger searches retain the best
// actual quote from each store alone and the two per-line selections.
const MAX_ASSIGNMENTS = 4096;
const better = (plan, best) => !best || plan.total < best.total ||
  (plan.total === best.total && plan.stores.length < best.stores.length);

// Catalog quotes can describe larger quantities. A complete delivery plan must
// also fit one add_basket_to_cart request per store, before any existing cart.
function cartProblem(options) {
  const lines = new Map();
  const byCode = new Map();
  for (const { store, productId, method, quantity } of options) {
    lines.set(store, (lines.get(store) ?? 0) + 1);
    if (lines.get(store) > 60) return 'Each store can take up to 60 lines in one request.';
    if (!(quantity > 0 && quantity <= 100)) return 'Each line must request more than zero and at most 100.';
    if (!productId || productId.length > 64) return 'A valid catalog product code is required.';
    const weighed = method === 'BY_WEIGHT';
    if (!weighed && !Number.isInteger(quantity)) return 'Units and packs require whole quantities.';
    if (store === 'rami-levy') {
      if (!fitsRamiCartPrecision(quantity)) return 'Rami Levy allows at most two decimal places for kilograms.';
      continue;
    }
    if (!/^P_\d+(?:_\d+)?$/i.test(productId)) return 'Shufersal requires its own product code.';
    if (weighed && !Number.isInteger(quantity * 2)) return 'Shufersal requires 0.5 kg steps.';
    const code = productId.toUpperCase();
    const group = byCode.get(code) ?? { method, quantity: 0 };
    if (group.method !== method) return 'Each Shufersal code requires one selling method.';
    group.quantity += quantity;
    if (group.quantity > (weighed ? 100 : 30)) return 'Shufersal allows at most 30 units or packs or 100 kg per product.';
    byCode.set(code, group);
  }
  return null;
}

/**
 * Each row supplies one or more eligible store options. With no terms this
 * prices the legacy split. With terms each selected store pays its own fee
 * and has to meet its own minimum. Terms and all totals here are in agorot.
 */
export function findPlan(rows, storeIds, terms = null) {
  if (!rows.length || rows.some((row) => !row.length)) return { best: null, single: null, exhaustive: true };
  let best = null;
  let single = null;
  const problems = new Set();
  let withinLimits = false;
  const consider = (options) => {
    const problem = terms && cartProblem(options);
    if (problem) return problems.add(problem);
    withinLimits = true;
    const { parts, total } = quote(options);
    const stores = Object.keys(parts);
    if (terms && stores.some((id) => terms[id]?.fee == null || parts[id] < terms[id].minimum)) return;
    const fees = terms ? stores.reduce((sum, id) => sum + terms[id].fee, 0) : 0;
    const plan = { parts, stores, total: total + fees, fees };
    if (!better(plan, best) && !(stores.length === 1 && better(plan, single))) return;
    plan.options = [...options];
    if (better(plan, best)) best = plan;
    if (stores.length === 1 && better(plan, single)) single = plan;
  };
  for (const id of storeIds) {
    const all = rows.map((row) => row.find((option) => option.store === id));
    if (all.every(Boolean)) consider(all);
  }

  const choices = rows.flat();
  const counts = new Map();
  for (const option of choices) counts.set(option.key, (counts.get(option.key) ?? 0) + 1);
  const { shares } = quote(choices, { allocateLines: true });
  const pick = (price) => rows.map((row) => row.reduce((a, b) => price(a) <= price(b) ? a : b));
  const selected = pick((option) => shares.get(option).lineTotal);
  consider(selected);
  // A row with no shared product is independent when delivery is not being optimized.
  const flexible = rows.filter((row) => row.length > 1 && (terms || row.some((option) => counts.get(option.key) > 1)));
  const exhaustive = flexible.reduce((count, row) => count * row.length, 1) <= MAX_ASSIGNMENTS;
  if (!exhaustive) {
    consider(pick((option) => cost(option, option.quantity).amount));
  } else if (flexible.length) {
    const positions = new Map(rows.map((row, i) => [row, i]));
    flexible.sort((a, b) => a[0].label.localeCompare(b[0].label) || a[0].quantity - b[0].quantity);
    const visit = (depth) => {
      if (depth === flexible.length) return consider(selected);
      const row = flexible[depth];
      for (const option of row) {
        selected[positions.get(row)] = option;
        visit(depth + 1);
      }
    };
    visit(0);
  }
  return { best, single, exhaustive, ...(!withinLimits && { cartLimits: [...problems] }) };
}
