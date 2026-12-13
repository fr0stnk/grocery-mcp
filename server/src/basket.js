import { bestCandidates, cleanQuery, matchedTerms, queryTerms, withoutPackaging } from './match.js';
import { activeOn, agorot, findPlan, lineCost as priceLine, pricingOption, quote, shekels } from './basket-pricing.js';
import { dayOf } from './history.js';
import { parseCount, parseSize, shufersalBarcode, StoreError } from './normalize.js';
import { relevantOnly, relevantSearch, searchCache, searchStore, selectStores, singularQueries, storeSearchError, storeStatus } from './search.js';

export const lineCost = (product, quantity, today = dayOf(Date.now())) => priceLine(product, quantity, today);

const MAX_ITEMS = 40;
const MAX_SOURCE_LINES = 80;
const round = (n) => Math.round(n * 100) / 100;

const ORDER_SOURCE_DESCRIPTION =
  'To price a past order in every store ("what would last week\'s order cost at Rami Levy?"), pass source: {store, order: "latest" or an order code}; ' +
  'its lines are matched by barcode where possible, otherwise by name (matchedBy: "name", so say the product may differ), with weighed quantities in kilograms. ' +
  'To order, pass the chosen store\'s offers to add_basket_to_cart.';

export const BASKET_TOOL = {
  name: 'compare_basket',
  title: 'Compare a shopping basket',
  description:
    'Price a whole shopping list in Shufersal and Rami Levy and say which store is cheaper. Give each item as a Hebrew search query ' +
    '(translate Russian or English) with a quantity; optionally pin an exact product with a barcode from earlier results. ' +
    'Sizes, counts, egg grades and percentages in the query (1 ליטר, 12, L, 3%) must hold; a store with no such product lists the item as missing. ' +
    'Of the products that name what was asked for, the tool picks one with the same barcode in every store when one exists (identical: true); otherwise each store\'s ' +
    'closest eligible catalog match (identical: false, so say the products differ). Rami Levy listedAtBranch describes assortment, and inStock:null means stock is unknown. Offers with inStock:false are excluded from every total. ' +
    'Treat the resulting price as a catalog estimate for these offers. Variants the query does not mention (Diet, Zero, flavoured, frozen, wholegrain, a six-pack) ' +
    'are avoided; when a store has only such a product it is marked unrequested, so ask the user before treating it as the item. Multi-buy promotions combine repeated lines of the same offer within each store order. ' +
    'Club-only offers are listed but not applied. Returns per-store totals with missing items, a fair comparison over items both stores have like for like, ' +
    'and the total if each item is bought where it is cheaper. To answer "which store is cheaper", use overall: comparable (the strict like-for-like part) plus items ' +
    'that differ only in pack size, compared by unit price at an equal amount (items[].unitPriceComparison, estimated: true); say how many items it covers, and keep overall.likeForLike (certain) apart from overall.estimated (approximate); when overall.decidedByEstimates is set, the unit-price lines overturn comparable, so say so and name them ' +
    '(itemsCompared of itemsInBasket) and that unit-price lines are estimates. Items marked notEquivalent (different amounts, price bases or an unrequested variant) have no cheapestStore ' +
    'and are left out of both, so never claim savings on them. ' +
    'Each store total carries delivery (fee, minimumOrder, belowMinimum, source: live, configured, site or unknown) and totalWithDelivery; overall.withDelivery and ' +
    'split.withDelivery add one fee per store ordered from, so a split order pays two. A store with belowMinimum: true cannot take the basket as it is; say so. ' +
    'For a complete basket with delivery use deliveryPlan when its status is available. It checks minimum orders and fees on each actual store allocation. If optimal is false, a cheaper plan may exist. ' +
    'For weighed items (soldByWeight) the quantity is in kilograms; Shufersal packaged produce is priced per kg but sold in whole packs: such offers carry packs ' +
    '(quantity ÷ packWeightKg, rounded, half up, at least 1), packWeightKg and packPrice, and add_basket_to_cart takes packs as their quantity. ' +
    'A store with nothing of the requested count or size has the item missing, and the closest product it has is in items[].nearest.<store> (productId, name, count or size, price, pricePerUnit): it is in no total, so ask the user before using it. ' +
    'A multipack of the requested size (6×1.5 L for 1.5 ליטר) is offered only when nothing single is, marked unrequested on the offer and the item. Items may name a saved household preference instead of a query, ' +
    'and usual: true adds every preference in the usual basket. ' + ORDER_SOURCE_DESCRIPTION,
  annotations: { readOnlyHint: true, openWorldHint: true },
  inputSchema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_ITEMS,
        items: {
          type: 'object',
          properties: {
            query: { type: 'string', minLength: 1, description: 'Hebrew search terms for the item, e.g. "חלב 3% 1 ליטר"' },
            preference: { type: 'string', minLength: 1, description: 'Name of a saved household preference instead of a query' },
            quantity: { type: 'number', exclusiveMinimum: 0, maximum: 100, description: 'Units, or kilograms for weighed items (default 1, or the preference\'s quantity)' },
            barcode: { type: 'string', description: 'Optional exact product barcode from earlier search results' },
          },
          additionalProperties: false,
        },
      },
      stores: {
        type: 'array',
        items: { type: 'string', enum: ['shufersal', 'rami-levy'] },
        description: 'Only compare these stores (default: all configured stores)',
      },
      usual: { type: 'boolean', description: 'Add every saved preference marked usual' },
      source: {
        type: 'object',
        description: 'Price a past order instead of (or as well as) items',
        properties: {
          store: { type: 'string', enum: ['shufersal', 'rami-levy'] },
          order: { type: 'string', minLength: 1, default: 'latest', description: '"latest" or an order code from the store\'s list_orders' },
        },
        required: ['store'],
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
};

const { items, stores, usual } = BASKET_TOOL.inputSchema.properties;
export const CATALOG_BASKET_TOOL = {
  ...BASKET_TOOL,
  description: BASKET_TOOL.description.slice(0, -ORDER_SOURCE_DESCRIPTION.length).trimEnd(),
  inputSchema: { ...BASKET_TOOL.inputSchema, properties: { items, stores, usual } },
};

function usable(list) {
  return list.filter((x) => x.price != null && x.inStock !== false);
}

const GRADE = /^(xs|s|m|l|xl|xxl)$/i;
const PERCENT = /(\d+(?:[.,]\d+)?)\s*%/u;
// A diaper size or formula stage: "מידה 4", "מידה 4+", "שלב 2".
const STAGE = /(מידה|שלב)\s*(\d+\+?)/u;
// How far down each store's list a product sold in every store may be to win.
const SHARED_TOP = 3;

/**
 * What the query pins down beyond its words: a pack size ("1 ליטר"), a count
 * ("ביצים 12"), an egg-style grade ("L") and a fat or content percentage
 * ("חלב 3%"). Products that contradict any of them are not the requested item.
 */
export function constraintsOf(query) {
  const text = String(query ?? '');
  const size = parseSize(text);
  // A separated percent sign, a stage or a measurement does not turn its number into a count.
  const rest = text.replace(/(?:מידה|שלב)\s*\d+\+?|\d+(?:[.,]\d+)?\s*%/gu, ' ');
  const stated = parseCount(rest);
  const bare = !size && /(?:^|\s)(\d{1,3})(?=$|\s)/u.exec(rest);
  const count = size?.pack ?? stated ?? (bare ? Number(bare[1]) : null);
  const unclearPack = (size?.pack && stated && stated !== size.pack) || (!size?.pack && /\d\s*[*xX×]\s*\d/u.test(rest));
  const grade = text.split(/\s+/).find((w) => GRADE.test(w));
  const percent = PERCENT.exec(text);
  const stage = STAGE.exec(text);
  return {
    ...(size ? { size } : {}),
    ...(count ? { count } : {}),
    ...(unclearPack ? { unverifiedPack: true } : {}),
    ...(grade ? { grade: grade.toUpperCase() } : {}),
    ...(percent ? { percent: Number(percent[1].replace(',', '.')) } : {}),
    ...(stage ? { stage: `${stage[1]} ${stage[2]}` } : {}),
  };
}

/** A product's size from its normalized label ("1 L", "0.5 kg") or, failing that, its name. */
function sizeOf(x) {
  const m = /^(\d+(?:\.\d+)?) (L|kg)$/.exec(x.size ?? '');
  return m ? { amount: Number(m[1]), unit: m[2], label: x.size } : parseSize(x.name ?? '');
}
const close = (a, b) => Math.abs(a - b) <= Math.max(a, b) * 0.02;

// What a product states about an attribute, or null when it states nothing.
const STATED = {
  percent: (product) => {
    const values = [...String(product.name ?? '').matchAll(new RegExp(PERCENT, 'gu'))].map((m) => Number(m[1].replace(',', '.')));
    return values.length ? values : null;
  },
  count: (product) => {
    const counts = [product.count, product.packCount, parseCount(product.name), parseSize(product.name)?.pack].filter((n) => n != null);
    return counts.length ? [...new Set(counts)] : null;
  },
};
// Attributes judged per store: when any candidate states one, a product that
// states nothing is not taken on trust. "חלב 99%" is impossible where milks say
// 1%, 2% or 3%, while "חלב 3%" keeps unlabelled milks where none say. Where
// eggs state 12 or 30, egg salad and egg noodles state no count and are out.
const STRICT_WHEN_STATED = ['percent', 'count'];

/** The constraints a store's candidates make checkable: those of STRICT_WHEN_STATED that at least one of them states. */
export function statedIn(list, constraints) {
  return STRICT_WHEN_STATED.filter((attr) => constraints[attr] != null && list.some((x) => STATED[attr](x) != null));
}

/**
 * 'match', 'unknown' (cannot be checked) or a reason the product does not fit.
 * An attribute listed in `strict` that the product does not state is a reason, not unknown.
 */
export function fitOf(product, constraints, { strict = [] } = {}) {
  let unknown = Boolean(constraints.unverifiedPack);
  if (constraints.count) {
    const counts = STATED.count(product);
    if (!counts && strict.includes('count')) return `no count stated, not ${constraints.count} units`;
    if (!counts) unknown = true;
    else if (counts.some((n) => n !== constraints.count)) return `${counts.join('/')} units, not ${constraints.count}`;
  }
  if (constraints.size) {
    const s = sizeOf(product);
    const want = constraints.size;
    const fits = (x, target = want) => x && x.unit === target.unit && close(x.amount, target.amount);
    const each = sizeOf({ size: product.itemSize ?? parseSize(product.name)?.each });
    if (want.pack) {
      // A single product with the same total weight cannot satisfy an explicit multipack request.
      const perItem = sizeOf({ size: want.each });
      if (each && !fits(each, perItem)) return `item size ${each.label}, not ${want.each}`;
      if (s && !STATED.count(product)) return `no pack of ${want.pack} stated`;
      if (s && !fits(s) && !(each && fits(s, perItem))) return `size ${s.label}, not ${want.label}`;
      if (!s && !each) unknown = true;
    } else if (!s) unknown = true;
    else if (!fits(s) && !fits(each)) return `size ${s.label}, not ${want.label}`;
  }
  if (constraints.grade) {
    const grades = String(product.name ?? '').split(/[\s,()]+/).filter((w) => GRADE.test(w)).map((w) => w.toUpperCase());
    if (!grades.length) unknown = true;
    else if (!grades.includes(constraints.grade)) return `grade ${grades.join('/')}, not ${constraints.grade}`;
  }
  if (constraints.stage) {
    const [word] = constraints.stage.split(' ');
    const found = [...String(product.name ?? '').matchAll(new RegExp(STAGE, 'gu'))].filter((m) => m[1] === word).map((m) => `${m[1]} ${m[2]}`);
    if (!found.length) unknown = true;
    else if (!found.includes(constraints.stage)) return `${found.join('/')}, not ${constraints.stage}`;
  }
  if (constraints.percent != null) {
    const stated = STATED.percent(product);
    if (!stated && strict.includes('percent')) return `no percentage stated, not ${constraints.percent}%`;
    if (!stated) unknown = true;
    else if (!stated.includes(constraints.percent)) return `${stated.join('/')}%, not ${constraints.percent}%`;
  }
  return unknown ? 'unknown' : 'match';
}

/**
 * Keeps the products that fit the query's constraints, those that verifiably
 * fit first. `rejected` counts products left out for contradicting them.
 */
function fitting(list, constraints) {
  if (!Object.keys(constraints).length) return { list, rejected: 0 };
  const strict = statedIn(list, constraints);
  const scored = list.map((x) => [x, fitOf(x, constraints, { strict })]);
  const ok = scored.filter(([, f]) => f === 'match').map(([x]) => x);
  const unknown = scored.filter(([, f]) => f === 'unknown').map(([x]) => ({ ...x, fit: 'unverified' }));
  return { list: [...ok, ...unknown], rejected: scored.length - ok.length - unknown.length };
}

/** Report a matching unavailable product only when no eligible offer was found. */
function unavailableMatch(list, { barcode, query }, constraints) {
  const unavailable = list.filter((x) => x.inStock === false);
  if (!unavailable.length) return null;
  if (barcode) return unavailable.find((x) => x.barcode === barcode);
  return bestCandidates(fitting(unavailable, constraints).list, query)[0];
}

/**
 * For a store with nothing of the requested count or size: the product of
 * the requested kind closest to it (18 eggs for "ביצים 30"), or null. It is
 * only reported, never priced into a total.
 */
function nearestOf(list, constraints, query) {
  const attr = constraints.count ? 'count' : constraints.size ? 'size' : null;
  if (!attr) return null;
  const { [attr]: want, ...rest } = constraints;
  const amountOf = (x) => {
    if (attr === 'count') return STATED.count(x)?.[0] ?? null;
    const sz = sizeOf(x);
    return sz && sz.unit === want.unit ? sz.amount : null;
  };
  const stating = fitting(usable(list), rest).list.filter((x) => amountOf(x) != null);
  const target = attr === 'count' ? want : want.amount;
  const [best] = bestCandidates(stating, query)
    .filter((x) => !x.unrequested && !x.lacks)
    .map((x, i) => [x, Math.abs(amountOf(x) - target), i])
    .sort((a, b) => a[1] - b[1] || a[2] - b[2])
    .map(([x]) => x);
  if (!best) return null;
  const amount = amountOf(best);
  const each = round(best.price / amount);
  return {
    productId: best.productId,
    name: best.name,
    ...(attr === 'count' ? { count: amount } : { size: `${amount} ${want.unit}` }),
    price: best.price,
    pricePerUnit: each,
    perUnit: attr === 'count' ? 'pc' : want.unit,
    wanted: attr === 'count' ? `${want}-pack` : want.label,
  };
}

/**
 * Chooses one product per store for an item. A pinned barcode must match
 * exactly. Otherwise each store's candidates are narrowed to those fitting the
 * query's constraints and words best (see bestCandidates), and to products
 * sold by weight when `preferKg` is set and there are any. A barcode found
 * among the top three of every store then wins, preferring the one ranked
 * highest by the stores' own relevance; failing that, each store's first
 * candidate.
 */
export function pickMatches(listsByStore, { barcode, constraints = {}, query = '', preferKg = false } = {}) {
  const ids = Object.keys(listsByStore);
  const kgFirst = (list) => (preferKg && list.some((x) => x.priceBasis === 'kg') ? list.filter((x) => x.priceBasis === 'kg') : list);
  const narrow = (list) => kgFirst(withoutOutliers(bestCandidates(fitting(usable(list), constraints).list, query)));
  const lists = Object.fromEntries(ids.map((id) => [id, barcode ? usable(listsByStore[id] ?? []) : narrow(listsByStore[id] ?? [])]));
  if (barcode) {
    const matches = Object.fromEntries(ids.map((id) => [id, lists[id].find((x) => x.barcode === barcode) ?? null]));
    return { matches, identical: ids.length > 1 && ids.every((id) => matches[id]) };
  }
  if (ids.length > 1) {
    const ranks = ids.map((id) => {
      const rank = new Map();
      lists[id].forEach((x, i) => x.barcode && !rank.has(x.barcode) && rank.set(x.barcode, i));
      return rank;
    });
    let best = null;
    for (const [code] of ranks[0]) {
      // A shared barcode far down a store's list is a different kind of product
      // (banana milk for "bananas", whose top results have no barcode).
      if (!ranks.every((r) => r.has(code) && r.get(code) < SHARED_TOP)) continue;
      const score = ranks.reduce((sum, r) => sum + r.get(code), 0);
      if (!best || score < best.score) best = { code, score };
    }
    if (best) {
      return { matches: Object.fromEntries(ids.map((id) => [id, lists[id].find((x) => x.barcode === best.code)])), identical: true };
    }
  }
  return { matches: Object.fromEntries(ids.map((id) => [id, lists[id][0] ?? null])), identical: false };
}

const FRACTIONAL = 'INCOMPATIBLE_QUANTITY_BASIS';
// The catalogs are Hebrew, so a Latin "milk" finds a ₪2,499 "MAGENTA MILK" rather than milk.
const UNTRANSLATED = 'UNTRANSLATED_QUERY';
const untranslated = (it) => !it.barcode && !/[\u0590-\u05FF]/u.test(it.query) && !/^\d+$/.test(it.query);

/**
 * Drops candidates priced more than PRICE_RATIO times the median of a store's
 * best candidates: the ₪295 window-cleaning robot among ₪11 sprays.
 */
function withoutOutliers(list) {
  const unit = list[0]?.perUnit;
  const byUnit = unit && list.every((x) => x.pricePerUnit > 0 && x.perUnit === unit);
  const priceOf = (x) => (byUnit ? x.pricePerUnit : x.price);
  const prices = list.map(priceOf).filter((p) => p > 0).sort((a, b) => a - b);
  if (prices.length < 3) return list;
  const median = prices[Math.floor(prices.length / 2)];
  const kept = list.filter((x) => !(priceOf(x) > median * PRICE_RATIO));
  return kept.length ? kept : list;
}

/**
 * The cost of the same amount in each store, for a line whose products differ
 * only in pack size or count (0.5 kg vs 1 kg): price per kg, litre or piece ×
 * the smaller pack × the quantity. Variants, price outliers and different
 * price bases do not qualify.
 */
function unitPriceComparisonOf(selected, offers, quantity, reason, units = quantity) {
  if (selected.length !== 2) return null;
  const priced = selected.map((st) => offers[st.id]);
  if (!priced.every(isPriced) || priced.some((o) => o.unrequested || o.lacks)) return null;
  const basis = priced[0].priceBasis;
  if (sizeDifference(priced, quantity) !== reason || basis !== priced[1].priceBasis || !['unit', 'kg'].includes(basis)) return null;
  const perUnit = priced[0].perUnit;
  if (!perUnit || priced.some((o) => !(o.pricePerUnit > 0) || o.perUnit !== perUnit)) return null;
  // Weighed lines compare the kilograms each store sells; pack lines one pack of the smaller size, times the quantity.
  const amounts = basis === 'kg'
    ? priced.map((o) => boughtKg(o, quantity))
    : priced.map((o) => (perUnit === 'pc' ? o.count * units : sizeOf(o)?.unit === perUnit ? sizeOf(o).amount * units : null));
  if (amounts.some((x) => !(x > 0))) return null;
  const amount = round(Math.min(...amounts));
  const out = { perUnit, amount, amountLabel: perUnit === 'pc' ? `${amount} pcs` : `${amount} ${perUnit}`, estimated: true };
  selected.forEach((st, i) => { out[st.id] = round(priced[i].pricePerUnit * amount); });
  const [a, b] = selected.map((st) => out[st.id]);
  out.cheaperStore = a === b ? null : a < b ? selected[0].id : selected[1].id;
  out.difference = round(Math.abs(a - b));
  return out;
}

/** Whole packs for a weight in kg: the nearest number of packs, half rounding up, and at least one. */
export function packsFor(quantity, packWeightKg) {
  // A decimal half can land just below the boundary in binary (0.3 / 0.2).
  const ratio = quantity / packWeightKg;
  return Math.max(1, Math.round(ratio + Number.EPSILON * ratio));
}

function offer(match, quantity, today) {
  if (!match) return null;
  const stock = { inStock: match.inStock ?? null, ...(match.store === 'rami-levy' ? { listedAtBranch: match.listedAtBranch ?? null } : {}) };
  if (match.inStock === false) return { excluded: 'OUT_OF_STOCK', productId: match.productId, name: match.name, ...stock };
  // A pack priced per kg (Shufersal packaged produce) is bought in whole packs of about packWeightKg.
  const packs = match.packWeightKg ? packsFor(quantity, match.packWeightKg) : null;
  // A fractional quantity means kilograms; it cannot be multiplied by a unit or package price.
  if (!Number.isInteger(quantity) && (match.priceBasis ?? 'unit') !== 'kg') return { excluded: FRACTIONAL, productId: match.productId, name: match.name, priceBasis: match.priceBasis ?? 'unit' };
  const clubOffer = match.promotions?.find((p) => p.clubOnly && activeOn(p, today))?.text;
  return {
    productId: match.productId,
    barcode: match.barcode,
    name: match.name,
    price: match.price,
    priceBasis: match.priceBasis ?? 'unit',
    ...stock,
    ...(match.priceEstimated ? { priceEstimated: true } : {}),
    ...(match.barcodeInferred ? { barcodeInferred: true } : {}),
    ...(match.size ? { size: match.size } : {}),
    ...(match.count ? { count: match.count } : {}),
    ...(match.pricePerUnit > 0 && match.perUnit ? { pricePerUnit: match.pricePerUnit, perUnit: match.perUnit } : {}),
    ...(match.fit ? { fit: match.fit } : {}),
    ...(match.unrequested ? { unrequested: match.unrequested } : {}),
    ...(match.lacks ? { lacks: match.lacks } : {}),
    // Check for price outliers before promotions. The basket quote supplies the final line total.
    ...(packs ? { packs, packWeightKg: match.packWeightKg, packPrice: match.packPrice, lineTotal: round(packs * match.packPrice) } : { lineTotal: round(match.price * quantity) }),
    ...(clubOffer ? { clubOffer } : {}),
    ...(match.soldByWeight ? { soldByWeight: true } : {}),
  };
}

const isPriced = (o) => Boolean(o && !o.excluded && o.inStock !== false);
const PRICE_RATIO = 3;
// A price per unit may differ more between a premium brand and a house brand (Dubi softener at 16.9/L against 3.98/L) than a line total between two of a kind.
const UNIT_PRICE_RATIO = 5;

/**
 * Whether different products are still like for like: 'match', or why not
 * ("0.5 kg vs 1 kg", "12 vs 18 units", "package vs unit"). A price per kg, per
 * item and per estimated package buy different amounts, so their bases must
 * be the same. Only sizes that are known on both sides can differ; unknown
 * sizes count as a match.
 */
function equivalenceOf(offers, quantity = 1) {
  const variant = offers.find((o) => o.unrequested);
  if (variant) return `${variant.name} is a variant that was not asked for (${variant.unrequested.join(', ')})`;
  const otherForm = offers.find((o) => o.lacks);
  if (otherForm) return `${otherForm.name} is not in the requested form (${otherForm.lacks.join(', ')})`;
  if (offers.length < 2) return 'match';
  // Matching names at prices this far apart are different kinds of product (a ₪295 window-cleaning robot vs a ₪25 spray).
  // Where both have a price per kg, litre or piece, that is what is compared: a 3.1 kg potato pack at 5.9/kg is not an outlier.
  const [a, b] = offers;
  const basis = (o) => o.priceBasis ?? 'unit';
  if (basis(a) !== basis(b)) return `${basis(a)} vs ${basis(b)}`;
  const perUnit = offers.every((o) => o.pricePerUnit > 0 && o.perUnit === a.perUnit);
  const [low, high] = offers.map((o) => (perUnit ? o.pricePerUnit : o.lineTotal)).sort((x, y) => x - y);
  if (low > 0 && high / low > (perUnit ? UNIT_PRICE_RATIO : PRICE_RATIO)) return `price ${Math.round((high / low) * 10) / 10}× the other store's${perUnit ? ` per ${a.perUnit}` : ''}, likely a different product`;
  return sizeDifference(offers, quantity);
}

/** Kilograms an offer buys: whole packs of packWeightKg, or the requested weight. */
const boughtKg = (o, quantity) => (o.packs ? round(o.packs * o.packWeightKg) : quantity);

function sizeDifference(offers, quantity = 1) {
  const [a, b] = offers;
  const basis = (o) => o.priceBasis ?? 'unit';
  if (basis(a) !== basis(b)) return `${basis(a)} vs ${basis(b)}`;
  if (basis(a) === 'kg') {
    const [ka, kb] = [boughtKg(a, quantity), boughtKg(b, quantity)];
    return close(ka, kb) ? 'match' : `${ka} kg vs ${kb} kg`;
  }
  if (basis(a) !== 'unit') return 'match';
  if (a.count && b.count && a.count !== b.count) return `${a.count} vs ${b.count} units`;
  const sa = sizeOf(a);
  const sb = sizeOf(b);
  if (sa && sb && (sa.unit !== sb.unit || !close(sa.amount, sb.amount))) return `${sa.label} vs ${sb.label}`;
  return 'match';
}

/** Each selected store's delivery terms by id; a store whose terms cannot be read has none. */
async function deliveryLookup(selected, delivery) {
  const found = await Promise.all(selected.map(async (s) => [s.id, await Promise.resolve().then(() => delivery(s.id)).catch(() => null)]));
  return Object.fromEntries(found);
}

function charge(t) {
  const service = t?.serviceFee ?? 0;
  if (!Number.isFinite(t?.fee) || t.fee < 0 || !Number.isFinite(service) || service < 0) return null;
  return shekels(agorot(t.fee + service));
}

function ranking(selected, amounts) {
  const ranked = selected.map((s) => [s.id, amounts[s.id]]).sort((a, b) => a[1] - b[1]);
  return { cheaperStore: ranked[0][1] === ranked[1][1] ? null : ranked[0][0], difference: round(ranked.at(-1)[1] - ranked[0][1]) };
}

/**
 * Adds one delivery charge per order: to each store's total, to overall, and
 * to the split, which orders from every store it buys in. Returns the split's
 * figures with delivery, or null when a store it uses has no known fee.
 */
function addDelivery(terms, { selected, totals, overall, splitPlan, allComparable, notes }) {
  const label = (id) => selected.find((s) => s.id === id)?.label ?? id;
  for (const s of selected) {
    const t = terms[s.id];
    if (!t) continue;
    const total = totals[s.id];
    const belowMinimum = t.minimumOrder != null && total.itemsFound > 0 && total.total < t.minimumOrder;
    total.delivery = { ...t, ...(t.minimumOrder != null && total.itemsFound > 0 ? { belowMinimum } : {}) };
    if (charge(t) != null && total.itemsFound > 0) total.totalWithDelivery = round(total.total + charge(t));
    if (belowMinimum) notes.push(`${label(s.id)} has a minimum order of ₪${t.minimumOrder} and this basket comes to ₪${total.total} there, so it cannot be ordered there as it is; add items to reach the minimum.`);
  }
  const unknown = selected.filter((s) => charge(terms[s.id]) == null).map((s) => label(s.id));
  if (unknown.length) notes.push(`The delivery fee of ${unknown.join(' and ')} is unknown, so totals there exclude delivery.`);
  else notes.push('Delivery is one fee per order (delivery.source says where it comes from); store totals and overall.withDelivery add it once per store, and split.withDelivery once for each store it orders from.');

  // A store whose basket is below its minimum cannot take the order, so it is never the recommended store.
  const below = selected.filter((s) => totals[s.id].delivery?.belowMinimum).map((s) => s.id);
  const orderable = selected.filter((s) => !below.includes(s.id));
  if (overall && !unknown.length) {
    const withDelivery = Object.fromEntries(selected.map((s) => [s.id, round(overall[s.id] + charge(terms[s.id]))]));
    const verdict = orderable.length > 1 ? ranking(orderable, withDelivery) : { cheaperStore: orderable[0]?.id ?? null };
    overall.withDelivery = { ...withDelivery, ...verdict, ...(below.length ? { belowMinimum: below } : {}) };
  }

  // What the split buys at each store; each part is its own order.
  if (!splitPlan || splitPlan.stores.some((id) => charge(terms[id]) == null)) return null;
  const { stores, parts } = splitPlan;
  const fees = stores.reduce((sum, id) => sum + agorot(charge(terms[id])), 0);
  const result = { total: shekels(splitPlan.total + fees), deliveryFees: shekels(fees), stores };
  const short = stores.filter((id) => terms[id].minimumOrder != null && parts[id] < agorot(terms[id].minimumOrder));
  if (short.length) {
    result.belowMinimum = short;
    notes.push(`The split cannot be ordered as it is: its ${short.map((id) => `${label(id)} part (₪${shekels(parts[id])}) is below the ₪${terms[id].minimumOrder} minimum`).join(' and ')}.`);
  }
  // Store totals and the split cover the same items only when every item is like for like everywhere.
  if (stores.length > 1 && allComparable && !unknown.length && orderable.length) {
    const best = Math.min(...orderable.map((s) => totals[s.id].totalWithDelivery));
    if (best <= result.total) notes.push(`Splitting the order costs a second delivery fee: ₪${result.total} in all against ₪${best} from one store.`);
  }
  return result;
}

/** A full catalog plan is separate from both unit-price estimates and the possibly partial split. */
function deliveryPlan(lines, rows, storeIds, status, terms) {
  const rates = Object.fromEntries(storeIds.map((id) => {
    const fee = charge(terms[id]);
    return [id, { fee: fee == null ? null : agorot(fee), minimum: agorot(terms[id]?.minimumOrder ?? 0) }];
  }));
  const unknownFees = storeIds.filter((id) => rates[id].fee == null);
  const blockedItems = [];
  const eligible = rows.map((row, index) => {
    const line = lines[index];
    const choices = row.filter(({ store }) => {
      const offer = line.offers[store];
      return status[store].ok && !status[store].stale && !line.notEquivalent &&
        !offer.unrequested && !offer.lacks && offer.fit !== 'unverified' && offer.matchedBy !== 'name';
    });
    if (!choices.length) blockedItems.push({ index, reason: !row.length ? 'no_offer' :
      row.every(({ store }) => !status[store].ok || status[store].stale) ? 'store_unavailable' : 'confirmation_required' });
    return choices.filter(({ store }) => rates[store].fee != null);
  });
  if (blockedItems.length) return { status: 'incomplete', optimal: false, blockedItems };
  const { best, single, exhaustive, cartLimits } = findPlan(eligible, storeIds, rates);
  const limits = {
    ...(unknownFees.length && { unknownFees }),
    ...(!exhaustive && { limited: true }),
  };
  if (!best) return {
    status: !exhaustive ? 'search_limited' : unknownFees.length ? 'unknown_fees' : cartLimits ? 'cart_limits' : 'below_minimum',
    optimal: false, ...limits, ...(cartLimits && { cartLimits }),
  };
  const { shares } = quote(best.options, { allocateLines: true });
  const stores = storeIds.filter((id) => best.stores.includes(id));
  const parts = Object.fromEntries(stores.map((id) => [id, {
    subtotal: shekels(best.parts[id]), deliveryFee: shekels(rates[id].fee),
    total: shekels(best.parts[id] + rates[id].fee),
  }]));
  return {
    status: 'available', estimated: true,
    optimal: exhaustive && !unknownFees.length && storeIds.every((id) => status[id].ok && !status[id].stale && !status[id].failedSearches),
    ...limits, total: shekels(best.total), deliveryFees: shekels(best.fees), stores, parts,
    items: best.options.map((o) => ({ index: o.index, store: o.store, productId: o.productId, quantity: o.quantity, ...shares.get(o) })),
    bestSingle: single ? { store: single.stores[0], total: shekels(single.total) } : null,
  };
}

/**
 * Turns the request into items with a search query. A saved preference or a
 * pinned barcode is searched by its barcode, which returns exactly that
 * product in every store that sells it.
 */
export function resolveItems(args, preferences) {
  const requested = Array.isArray(args.items) ? [...args.items] : [];
  if (args.usual) {
    const usual = (preferences?.list() ?? []).filter((p) => p.usual);
    if (!usual.length) throw new StoreError('no saved preference is marked usual', 'NOT_FOUND');
    const named = new Set(requested.map((it) => it?.preference?.trim().toLocaleLowerCase()).filter(Boolean));
    for (const p of usual) if (!named.has(p.name.toLocaleLowerCase())) requested.push({ preference: p.name });
  }
  if (!requested.length && !args.source) throw new StoreError('items must be a non-empty list, or set usual: true or a source order', 'INVALID_ARGUMENT');
  if (requested.length > MAX_ITEMS) throw new StoreError(`at most ${MAX_ITEMS} items per basket`, 'INVALID_ARGUMENT');
  return requested.map((it, i) => {
    let { query, barcode, quantity } = it ?? {};
    let preference;
    if (it?.preference) {
      const saved = preferences?.get(it.preference);
      if (!saved) throw new StoreError(`item ${i + 1}: no saved preference named ${JSON.stringify(it.preference)}`, 'NOT_FOUND');
      preference = saved.name;
      barcode ??= saved.barcode;
      query ??= saved.query;
      quantity ??= saved.quantity;
    }
    barcode = typeof barcode === 'string' && barcode.trim() ? barcode.trim() : undefined;
    const typed = typeof query === 'string' ? cleanQuery(query) : '';
    // The search runs by barcode, but the item is reported by the words the user knows it by.
    const label = barcode ? typed || preference || undefined : undefined;
    query = barcode ?? typed;
    if (!query) throw new StoreError(`item ${i + 1} needs a query, a barcode or a preference`, 'INVALID_ARGUMENT');
    quantity = quantity == null ? 1 : Number(quantity);
    if (!(quantity > 0 && quantity <= 100)) throw new StoreError(`item ${i + 1}: quantity must be above 0 and at most 100`, 'INVALID_QUANTITY');
    return { query, quantity, barcode, ...(label ? { label } : {}), ...(preference ? { preference } : {}) };
  });
}

function parseToolText(result) {
  const text = (result?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function callStore(store, tool, args) {
  const result = await store.callTool(tool, args);
  const body = parseToolText(result);
  if (result.isError || body?.ok === false) {
    const why = typeof body === 'string' ? body : [body?.reason, body?.details ?? body?.message].filter(Boolean).join(': ');
    throw new StoreError(`${store.label}: ${String(why || 'request failed').slice(0, 300)}`, /no order|not.?found|rejected/i.test(why) ? 'NOT_FOUND' : 'STORE_ERROR');
  }
  return body;
}

/**
 * Turns a past order into basket items. Each line is searched by barcode when
 * it has one (Shufersal's 7-digit codes give an inferred 729000 barcode) and
 * otherwise by name; the order's own store keeps its product (`pin`).
 * Shufersal reports weighed and packaged lines in grams, compared here in kg.
 */
export async function sourceItems(stores, source) {
  const store = stores.find((s) => s.id === source?.store);
  if (!store) throw new StoreError(`${source?.store} is not configured on this server`, 'STORE_UNAVAILABLE');
  const order = typeof source.order === 'string' && source.order.trim() ? source.order.trim() : 'latest';
  let info;
  let lines;
  if (store.id === 'shufersal') {
    const body = await callStore(store, 'get_order', { order });
    info = { store: store.id, order: body.order?.code ?? order, created: body.order?.created ?? null, paid: body.order?.total ?? null };
    lines = sourceLines(body.items).map((i) => {
      const grams = i.unit === 'g' || (!i.unit && i.sellingMethod && i.sellingMethod !== 'BY_UNIT' && i.quantity >= 50);
      const code = shufersalBarcode(i.code);
      const quantity = sourceQuantity(i.quantity);
      // A packaged line (BY_PACKAGE) is one pack of about that weight: priced per kg where a store sells it by weight, otherwise as one pack.
      return { name: i.name, code: i.code, barcode: code.barcode ?? undefined, quantity: grams ? round3(quantity / 1000) : quantity, ...(grams && i.sellingMethod === 'BY_PACKAGE' ? { packs: 1 } : {}) };
    });
  } else {
    let id = order;
    if (order === 'latest') {
      const list = await callStore(store, 'rami_levy_list_orders', { page: 1 });
      id = list.orders?.[0]?.orderId;
      if (id == null) throw new StoreError('Rami Levy has no past orders on this account', 'NOT_FOUND');
    }
    const body = await callStore(store, 'rami_levy_view_order', { orderId: String(id) });
    info = { store: store.id, order: String(body.orderId ?? id), created: body.createdAt ?? null, paid: body.total ?? null };
    lines = sourceLines(body.lines).map((l) => ({ name: l.name, code: l.productId, quantity: sourceQuantity(l.qty) }));
  }
  if (!lines.length) throw new StoreError(`order ${info.order} has no product lines`, 'NOT_FOUND');
  if (lines.length > MAX_SOURCE_LINES) throw new StoreError(`order ${info.order} has more than ${MAX_SOURCE_LINES} lines`, 'INVALID_ARGUMENT');
  const items = lines.map((l, i) => {
    const code = typeof l.code === 'string' || Number.isSafeInteger(l.code) ? String(l.code).trim() : '';
    if (!code || typeof l.name !== 'string' || !l.name.trim()) throw new StoreError(`past order line ${i + 1} needs a product code and name`, 'INVALID_ARGUMENT');
    if (!(l.quantity > 0 && l.quantity <= 100)) throw new StoreError(`past order line ${i + 1}: quantity must be above 0 and at most 100`, 'INVALID_QUANTITY');
    return { query: l.barcode ?? l.name, quantity: l.quantity, ...(l.packs ? { packs: l.packs } : {}), ...(l.barcode ? { barcode: l.barcode, fallbackQuery: l.name, label: l.name } : {}), pin: { [store.id]: code }, sourceLine: { name: l.name, code } };
  });
  return { info, items };
}

function sourceLines(rows = []) {
  if (!Array.isArray(rows) || rows.some((row) => !row || typeof row !== 'object')) throw new StoreError('past order has invalid product lines', 'INVALID_ARGUMENT');
  return rows;
}

const sourceQuantity = (value) => typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) ? Number(value) : NaN;
const round3 = (n) => Math.round(n * 1000) / 1000;

/** A search hit whose value holds only products related to the query (barcode and number queries are exact already). */
async function relevantHit(store, query, opts) {
  if (/^\d+$/.test(query)) return searchStore(store, query, opts);
  const { hit, items } = await relevantSearch(store, query, opts);
  return { ...hit, value: items };
}

function basketStatus(outcomes) {
  const failed = outcomes.filter(o => o.error);
  const hits = outcomes.filter(o => o.hit).map(o => o.hit);
  if (!hits.length) return { ok: false, ...(failed[0] ?? { error: 'no results' }) };
  const oldest = hits.find(h => !h.fetchedAt) ?? hits.reduce((a, b) => (a.fetchedAt < b.fetchedAt ? a : b));
  const status = storeStatus({ ...oldest, cached: hits.some(h => h.cached), stale: hits.some(h => h.stale) });
  delete status.count;
  if (failed.length) status.failedSearches = failed.length;
  return status;
}

export async function compareBasket(stores, args = {}, { timeoutMs = 45_000, cache = searchCache, preferences = null, delivery = null, catalogOnly = false } = {}) {
  if (catalogOnly && Object.hasOwn(args, 'source')) throw new StoreError('Past orders are unavailable on the catalog server', 'INVALID_ARGUMENT');
  const selected = selectStores(stores, args.stores);
  const terms = delivery ? deliveryLookup(selected, delivery) : null;
  const fromOrder = args.source ? await sourceItems(stores, args.source) : null;
  const items = [...(args.items?.length || args.usual ? resolveItems(args, preferences) : []), ...(fromOrder?.items ?? [])];
  if (!items.length) throw new StoreError('items must be a non-empty list, or set usual: true or a source order', 'INVALID_ARGUMENT');

  // One search per distinct query and store; the cache also merges repeats.
  const queries = [...new Set(items.map((it) => it.query))];
  const searches = new Map();
  const retries = new Map();
  await Promise.all(
    selected.flatMap((store) =>
      queries.map(async (q) => {
        try {
          searches.set(`${store.id}|${q}`, { hit: await relevantHit(store, q, { timeoutMs, cache }) });
        } catch (error) {
          searches.set(`${store.id}|${q}`, storeSearchError(error));
        }
      }),
    ),
  );

  // A barcode a store does not stock falls back to searching that store by name.
  const fallbacks = [];
  for (const it of items) {
    for (const s of selected) {
      const list = searches.get(`${s.id}|${it.query}`)?.hit?.value ?? [];
      const pinned = it.pin?.[s.id];
      const found = it.barcode ? list.some((x) => x.barcode === it.barcode) : true;
      if (it.fallbackQuery && (!found || (pinned && !list.some((x) => x.productId === pinned)))) fallbacks.push([s, it.fallbackQuery]);
    }
  }
  await Promise.all(
    [...new Map(fallbacks.map(([s, q]) => [`${s.id}|${q}`, [s, q]])).values()].map(async ([s, q]) => {
      try {
        searches.set(`${s.id}|${q}`, { hit: await relevantHit(s, q, { timeoutMs, cache }) });
      } catch (error) {
        searches.set(`${s.id}|${q}`, storeSearchError(error));
      }
    }),
  );

  // When a store has no plain match for every word of the query, it is searched again with simpler forms:
  // without packaging words (Rami Levy answers "בצל אדום ארוז" with onion rings but "בצל אדום" with red onions)
  // and in the singular (cherry tomatoes for "עגבניות", loose "עגבניה" per kg).
  const singular = new Map();
  await Promise.all(
    items.filter((it) => !it.barcode).flatMap((it) => selected.map(async (s) => {
      const bare = withoutPackaging(it.query);
      const forms = [...new Set([bare, ...singularQueries(bare ?? it.query)].filter(Boolean))];
      const list = searches.get(`${s.id}|${it.query}`)?.hit?.value ?? [];
      if (!forms.length) return;
      const best = bestCandidates(usable(list), it.query);
      const terms = queryTerms(it.query);
      if (best.length && !best[0].unrequested && matchedTerms(best[0], terms) === terms.length) return;
      for (const q of forms) {
        const hit = await relevantSearch(s, q, { timeoutMs, cache }).catch(error => {
          retries.set(`${s.id}|${q}`, storeSearchError(error));
          return null;
        });
        if (hit) retries.set(`${s.id}|${q}`, { hit: hit.hit });
        const plain = hit ? relevantOnly(hit.items, it.query).kept : [];
        if (plain.length) singular.set(`${s.id}|${it.query}`, plain);
        if (usable(plain).length) return;
      }
    })),
  );

  const today = dayOf(cache.now?.() ?? Date.now());
  const rows = items.map(() => []);
  const lines = items.map((it, index) => {
    const lists = Object.fromEntries(selected.map((s) => [s.id, [...(searches.get(`${s.id}|${it.query}`)?.hit?.value ?? []), ...(singular.get(`${s.id}|${it.query}`) ?? [])]]));
    const constraints = it.barcode ? {} : constraintsOf(it.query);
    // A fractional quantity is kilograms: among the right products, prefer those sold per kg.
    const preferKg = !Number.isInteger(it.quantity);
    let { matches, identical } = pickMatches(lists, { barcode: it.barcode, constraints, query: it.query, preferKg });
    const byName = new Set();
    const unavailable = {};
    for (const s of selected) {
      const pinned = it.pin?.[s.id];
      const named = it.fallbackQuery ? searches.get(`${s.id}|${it.fallbackQuery}`)?.hit?.value ?? [] : [];
      const own = pinned ? [...lists[s.id], ...named].filter((x) => x.productId === pinned) : [];
      const original = usable(own)[0];
      if (original && matches[s.id]?.productId !== pinned) {
        matches = { ...matches, [s.id]: original };
        identical = false;
      } else if (!original && own.some((x) => x.inStock === false)) {
        // A past order pins its own store's product. A similar name is not a replacement.
        unavailable[s.id] = own.find((x) => x.inStock === false);
        matches[s.id] = null;
        identical = false;
      } else if (!matches[s.id] && named.length) {
        const options = { query: it.fallbackQuery, preferKg };
        const pick = pickMatches({ [s.id]: named }, options).matches[s.id];
        if (pick) {
          matches = { ...matches, [s.id]: pick };
          byName.add(s.id);
          identical = false;
        } else unavailable[s.id] = unavailableMatch(named, options, {});
      }
      if (it.sourceLine && matches[s.id] && (pinned ? matches[s.id].productId !== pinned : !it.barcode)) {
        byName.add(s.id);
        identical = false;
      }
    }
    const nearest = {};
    for (const s of selected) {
      if (matches[s.id] || it.barcode) continue;
      const near = nearestOf(lists[s.id], constraints, it.query);
      if (near) nearest[s.id] = near;
    }
    const offers = Object.fromEntries(selected.map((s) => {
      // Keep evidence of an unavailable match for the user, outside candidate selection.
      const m = matches[s.id] ?? unavailable[s.id] ?? unavailableMatch(lists[s.id], it, constraints);
      const quantity = it.packs && m?.priceBasis !== 'kg' ? it.packs : it.quantity;
      let o = offer(m, quantity, today);
      if (o && byName.has(s.id)) o = { ...o, matchedBy: 'name' };
      if (isPriced(o) && untranslated(it) && !it.pin?.[s.id]) o = { excluded: UNTRANSLATED, productId: o.productId, name: o.name, price: o.price, priceBasis: o.priceBasis };
      if (isPriced(o)) rows[index].push(pricingOption(s.id, index, it.label ?? it.query, m, quantity, o.packs, today));
      return [s.id, o];
    }));
    // Identity is claimed only for offers that can actually be priced.
    if (identical && !Object.values(offers).every(isPriced)) identical = false;
    const unrequested = [...new Set(Object.values(offers).flatMap((o) => o?.unrequested ?? []))];
    const equivalence = identical ? null : equivalenceOf(Object.values(offers).filter(isPriced), it.quantity);
    const unitPriceComparison = equivalence && equivalence !== 'match' ? unitPriceComparisonOf(selected, offers, it.quantity, equivalence, it.packs) : null;
    return {
      query: it.label ?? it.query,
      ...(it.barcode ? { searchedBy: 'barcode' } : {}),
      ...(it.sourceLine ? { sourceLine: it.sourceLine } : {}),
      ...(equivalence && equivalence !== 'match' ? { notEquivalent: equivalence } : {}),
      ...(Object.keys(constraints).length ? { constraints: { ...constraints, ...(constraints.size ? { size: constraints.size.label } : {}),
        ...(constraints.size?.each ? { itemSize: constraints.size.each } : {}) } } : {}),
      ...(it.preference ? { preference: it.preference } : {}),
      quantity: it.quantity,
      ...(it.packs ? { packs: it.packs, note: `about ${it.quantity} kg; stores selling it by weight are priced for that, others for ${it.packs} pack` } : {}),
      ...(it.barcode ? { barcode: it.barcode } : {}),
      identical,
      ...(unrequested.length ? { unrequested } : {}),
      ...(identical ? { confidence: Object.values(offers).some((o) => o?.barcodeInferred) ? 'inferred' : 'exact' } : {}),
      cheapestStore: null,
      ...(unitPriceComparison ? { unitPriceComparison } : {}),
      offers,
      ...(Object.keys(nearest).length ? { nearest } : {}),
    };
  });

  const storeIds = selected.map((s) => s.id);
  const full = quote(rows.flat(), { allocateLines: true });
  for (const [option, share] of full.shares) Object.assign(lines[option.index].offers[option.store], share);
  const totals = {};
  for (const s of selected) {
    const found = lines.filter((l) => isPriced(l.offers[s.id]));
    const excluded = lines.filter((l) => l.offers[s.id]?.excluded).map((l) => l.query);
    totals[s.id] = {
      total: shekels(full.parts[s.id] ?? 0),
      itemsFound: found.length,
      missing: lines.filter((l) => !l.offers[s.id]).map((l) => l.query),
      ...(excluded.length ? { notComparable: excluded } : {}),
    };
  }

  const priceable = lines.filter((_, i) => rows[i].length === selected.length);
  const common = priceable.filter((l) => !l.notEquivalent);
  const splitRows = rows.filter((row, i) => row.length && !lines[i].notEquivalent);
  const commonRows = splitRows.filter((row) => row.length === selected.length);
  const commonQuote = common.length === lines.length ? full : quote(commonRows.flat(), { allocateLines: true });
  const comparable = {
    items: common.length,
    identicalItems: common.filter((l) => l.identical).length,
    ...(priceable.length > common.length ? { leftOut: priceable.filter((l) => l.notEquivalent).map((l) => ({ query: l.query, reason: l.notEquivalent })) } : {}),
  };
  for (const s of selected) comparable[s.id] = shekels(commonQuote.parts[s.id] ?? 0);
  if (selected.length > 1 && common.length) {
    Object.assign(comparable, ranking(selected, comparable));
    for (const row of commonRows) {
      const amounts = Object.fromEntries(row.map((o) => [o.store, commonQuote.shares.get(o).lineTotal]));
      lines[row[0].index].cheapestStore = ranking(selected, amounts).cheaperStore;
    }
  }

  // Name and singular retries can contribute older offers than the initial searches.
  const status = {};
  for (const { id } of selected) {
    const outcomes = [...searches, ...retries].filter(([key]) => key.startsWith(id + '|')).map(([, result]) => result);
    status[id] = basketStatus(outcomes);
  }

  // overall answers "which store is cheaper" over every item that can be compared: like for like, or at an equal amount.
  const estimated = lines.filter((l) => l.unitPriceComparison);
  let overall = null;
  if (selected.length > 1 && (common.length || estimated.length)) {
    overall = { itemsCompared: common.length + estimated.length, itemsInBasket: lines.length };
    for (const st of selected) overall[st.id] = round((common.length ? comparable[st.id] : 0) + estimated.reduce((sum, l) => sum + l.unitPriceComparison[st.id], 0));
    const ranked = selected.map((st) => [st.id, overall[st.id]]).sort((a, b) => a[1] - b[1]);
    overall.cheaperStore = ranked[0][1] === ranked[1][1] ? null : ranked[0][0];
    overall.difference = round(ranked.at(-1)[1] - ranked[0][1]);
    const parts = [];
    if (estimated.length) parts.push(`${estimated.length} item${estimated.length === 1 ? '' : 's'} sold in different pack sizes ${estimated.length === 1 ? 'is' : 'are'} compared by unit price at an equal amount, an estimate rather than packs you can buy`);
    // Estimates that overturn the like-for-like verdict are named, so a wrong-product estimate cannot flip the answer unseen.
    if (comparable.cheaperStore && overall.cheaperStore !== comparable.cheaperStore) {
      const decisive = estimated.filter((l) => l.unitPriceComparison.cheaperStore !== comparable.cheaperStore).map((l) => l.query);
      overall.decidedByEstimates = decisive;
      parts.push(`${overall.cheaperStore ?? 'neither store'} comes out cheaper only because of unit-price estimates (${decisive.join(', ')}); on like-for-like items ${comparable.cheaperStore} is cheaper by ₪${comparable.difference}, so check those lines before relying on overall`);
    }
    // The certain and the estimated parts are reported apart, so ₪0.10 like for like plus ₪77 of estimates is not read as a ₪77 saving.
    if (estimated.length) {
      const est = Object.fromEntries(selected.map((st) => [st.id, round(estimated.reduce((sum, l) => sum + l.unitPriceComparison[st.id], 0))]));
      overall.likeForLike = common.length ? { items: common.length, cheaperStore: comparable.cheaperStore, difference: comparable.difference } : { items: 0 };
      overall.estimated = { items: estimated.length, ...ranking(selected, est) };
      if (overall.estimated.difference > (comparable.difference ?? 0)) {
        const certain = common.length ? `₪${comparable.difference} is like for like${comparable.cheaperStore ? ` (${comparable.cheaperStore} cheaper)` : ''}` : 'none of it is like for like';
        parts.push(`most of the difference is estimated: ${certain}, and ₪${overall.estimated.difference}${overall.estimated.cheaperStore ? ` (${overall.estimated.cheaperStore} cheaper)` : ''} comes from ${estimated.length} unit-price estimate${estimated.length === 1 ? '' : 's'}; present the estimated part as approximate`);
      }
    }
    if (overall.itemsCompared * 2 < lines.length) parts.push(`only ${overall.itemsCompared} of ${lines.length} items could be compared`);
    overall.note = parts.length ? `${parts.join('; ')}.` : 'Every compared item is the same product or like for like.';
  }

  // Split discounts must be earned by the quantities actually assigned to each store.
  const splitLeftOut = lines.filter((l) => l.notEquivalent).map((l) => l.query);
  const split = findPlan(splitRows, storeIds);
  const commonSplit = commonRows.length === splitRows.length ? split : findPlan(commonRows, storeIds);

  const notes = [terms ? 'Club prices are not included.' : 'Delivery fees, minimum order amounts and club prices are not included.'];
  const rates = await terms;
  const splitWithDelivery = rates ? addDelivery(rates, { selected, totals, overall, splitPlan: split.best, allComparable: common.length === lines.length, notes }) : null;
  const plan = rates ? deliveryPlan(lines, rows, storeIds, status, rates) : null;
  if (plan?.limited) notes.push('The delivery plan search was limited. It may miss a cheaper or feasible allocation.');
  if (!split.exhaustive || !commonSplit.exhaustive) notes.push('The split search was limited. A cheaper allocation may exist.');
  if (full.shares.size && [...full.shares.values()].some((o) => o.promotion)) notes.push('Promotions apply to the combined quantity of each offer per store. Line totals share the full store cost. Comparable items and splits are priced separately.');
  if (lines.some((l) => Object.values(l.offers).some((o) => o?.soldByWeight))) notes.push('For weighed items the quantity is kilograms and the price is per kilogram where the store says so.');
  if (lines.some((l) => Object.values(l.offers).some((o) => o?.inStock === false))) notes.push('OUT_OF_STOCK offers are unavailable and excluded from all totals and comparisons.');
  if (lines.some((l) => Object.values(l.offers).some((o) => isPriced(o) && o.inStock == null))) notes.push('Offers with inStock: null are catalog estimates. Shelf stock is unknown.');
  if (lines.some((l) => !l.identical && Object.values(l.offers).filter(isPriced).length > 1)) notes.push('Items with identical: false compare different products; check that they are acceptable substitutes.');
  if (lines.some((l) => l.notEquivalent)) notes.push('Items whose products differ in size, count or how they are sold (notEquivalent) are in each store\'s total but have no cheapestStore and are left out of comparable and of the split total (split.leftOut); ask which product the user wants.');
  if (lines.some((l) => Object.values(l.offers).some((o) => o?.excluded === FRACTIONAL))) notes.push('A fractional quantity is kilograms; products sold by unit or package cannot be priced for it and are listed in notComparable. Ask for whole units, or choose a product sold by weight.');
  for (const l of lines.filter((x) => x.identical && x.unrequested)) {
    notes.push(`"${l.query}": every store offers only ${l.offers[selected[0].id].name} (${l.unrequested.join(', ')}), the same product, priced as sold; tell the user before ordering.`);
  }
  if (lines.some((l) => Object.values(l.offers).some((o) => o?.packs))) notes.push('Offers with packs are packaged produce priced per kg: the quantity in kg is rounded to whole packs of about packWeightKg (half rounds up, at least one), and lineTotal is packs × packPrice. The final charge follows the actual weight. To order, pass packs as the quantity to add_basket_to_cart.');
  if (lines.some((l) => Object.values(l.offers).some((o) => o?.unrequested))) notes.push('Offers with unrequested are the closest product a store has, but carry a variant or pack the query did not ask for (Diet, flavoured, frozen, a six-pack); confirm them with the user.');
  if (lines.some((l) => Object.values(l.offers).some((o) => o?.lacks))) notes.push('Offers with lacks are the closest product a store has, but not in the form the query names (a spray, a gel, tablets); confirm them with the user.');
  if (lines.some((l) => Object.values(l.offers).some((o) => o?.fit === 'unverified'))) notes.push('Offers with fit: unverified could not be checked against the size, count or grade in the query; confirm them.');
  for (const l of lines) {
    for (const [id, n] of Object.entries(l.nearest ?? {})) {
      const label = selected.find((st) => st.id === id)?.label ?? id;
      const each = n.perUnit === 'pc' ? 'each' : `per ${n.perUnit}`;
      notes.push(`${label} has no ${n.wanted} for ${l.query}; the nearest is ${n.count ?? n.size} at ₪${n.price} (₪${n.pricePerUnit} ${each}), in items[].nearest and in no total. Ask the user before using it.`);
    }
  }
  if (lines.some((l) => l.constraints && Object.values(l.offers).some((o) => !o))) notes.push('A store with no product matching the size, count or grade in the query lists the item as missing rather than offering a different one.');
  if (lines.some((l) => l.constraints?.unverifiedPack || (l.constraints?.itemSize && Object.values(l.offers).some((o) => !o)))) notes.push('Confirm the number of units and the size of each unit before choosing a different pack.');
  const foreign = lines.filter((l) => untranslated(l)).map((l) => l.query);
  if (foreign.length) notes.push(`The store catalogs are in Hebrew and these items have no Hebrew letters: ${foreign.join(', ')}. Their offers are marked ${UNTRANSLATED} and left out of every total. Translate them to Hebrew (for example milk → חלב) and compare again.`);
  for (const [id, st] of Object.entries(status)) if (st.stale) notes.push(st.fetchedAt
    ? `${id} prices may be outdated. The oldest observation is from ${st.fetchedAt}.`
    : `${id} prices may be outdated. The observation time is unknown.`);

  if (fromOrder) notes.push(`Prices are today's, not what order ${fromOrder.info.order} cost; its paid total includes delivery and any weighing differences.`);
  if (lines.some((l) => Object.values(l.offers).some((o) => o?.matchedBy === 'name'))) notes.push('Offers with matchedBy: name were found by product name, not barcode; check they are the same product.');

  return {
    ...(fromOrder ? { source: fromOrder.info } : {}),
    stores: status,
    items: lines,
    totals,
    comparable,
    ...(overall ? { overall } : {}),
    ...(plan ? { deliveryPlan: plan } : {}),
    split: {
      total: shekels(split.best?.total ?? 0),
      ...(splitLeftOut.length ? { leftOut: splitLeftOut } : {}),
      ...(commonSplit.single && selected.length > 1 ? { savingsOnCommonItems: shekels(commonSplit.single.total - commonSplit.best.total) } : {}),
      ...(splitWithDelivery ? { withDelivery: splitWithDelivery } : {}),
    },
    notes,
  };
}
