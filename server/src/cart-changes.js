import { cartSnapshot, checkBasket, classifyChange, exactPrice, PLAN_LIFETIME, project, quote, shufersalCode } from './cart-change-checks.js';
import { KEY_SCHEMA, requestKey } from './cart-args.js';
import { cartErrorResult } from './db/cart-syncs.js';
import { parseCartRequest } from './order.js';
import { cartJson } from './rami-cart.js';
import { isRecord, routeError, validAccountId, validStoreId } from './store-routing-contract.js';

const reference = { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' };
const item = { type: 'object', required: ['productId', 'quantity'], additionalProperties: false, properties: {
  productId: { type: 'string', minLength: 1, maxLength: 64 },
  quantity: { type: 'integer', minimum: 1, maximum: 30 },
  query: { type: 'string', minLength: 1, maxLength: 100, description: 'Optional catalog search term for this exact product.' },
} };
function tool(name, description, fields, write = false) {
  const properties = { version: { type: 'integer', const: 1 }, store_account_id: { type: 'string', maxLength: 128 }, ...fields };
  return { name, description, annotations: { readOnlyHint: !write }, inputSchema: {
    type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
  } };
}

const plan = tool('plan_basket', 'Compare exact products for one explicitly selected store account. Prices are catalog subtotals in agorot.', {
  store: { type: 'string', enum: ['shufersal', 'rami-levy'] }, items: { type: 'array', minItems: 1, maxItems: 10, items: item },
});
const preview = tool('preview_cart_change', 'Check the entire plan against current store conditions without modifying the cart.', { plan_id: reference });
const apply = tool('apply_cart_change', 'Apply one Shufersal preview only after explicit approval of its items, quantities and amount. Reuse the original key for a retry.', {
  preview_id: reference, confirm: { type: 'boolean', const: true }, idempotency_key: { ...KEY_SCHEMA, description: 'Unique key for this preview.' },
}, true);
const get = tool('get_cart_change', 'Check the outcome of your preview. Only verified means the entire change was confirmed.', { preview_id: reference });
const actions = new Map([plan, preview, apply, get].map(action => [action.name, action]));

const validGeneration = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const matches = (entry, planned) => validGeneration(entry.generation) && validGeneration(entry.lookupScope) &&
  entry.generation === planned.generation && entry.lookupScope === planned.lookupScope;
const supports = ({ account, tools, error, generation, lookupScope }) => !error && account.store === 'shufersal' && account.write &&
  validGeneration(generation) && validGeneration(lookupScope) &&
  ['shufersal_view_cart', 'shufersal_search_products', 'shufersal_add_to_cart', 'add_basket_to_cart']
    .every(name => tools.some(t => t.name === name));

export function cartChangeTools(ready) {
  const selected = ready.filter(entry => entry.account.explicit);
  return selected.length ? [plan, preview, ...(selected.some(supports) ? [apply] : []), get] : [];
}

export const isCartChange = name => actions.has(name);
const invalid = () => routeError('INVALID_ARGUMENT');
const hasOnly = (value, keys) => isRecord(value) && Object.keys(value).every(k => Object.hasOwn(keys, k));

function validate(name, args) {
  const schema = actions.get(name).inputSchema;
  if (!hasOnly(args, schema.properties) || !schema.required.every(key => Object.hasOwn(args, key)) ||
      args.version !== 1 || !validAccountId(args.store_account_id)) throw invalid();
  if (name === plan.name) {
    if (!validStoreId(args.store) || !Array.isArray(args.items) || !args.items.length || args.items.length > 10) throw invalid();
    const pattern = args.store === 'shufersal' ? shufersalCode : /^[0-9]{1,20}$/;
    for (const row of args.items) {
      if (!hasOnly(row, item.properties) || typeof row.productId !== 'string' || !pattern.test(row.productId) ||
          !Number.isInteger(row.quantity) || row.quantity < 1 || row.quantity > 30 ||
          (row.query !== undefined && (typeof row.query !== 'string' || !row.query.trim() || row.query.length > 100))) throw invalid();
    }
    if (new Set(args.items.map(row => row.productId)).size !== args.items.length) throw invalid();
    parseCartRequest(args);
  } else {
    const id = name === preview.name ? args.plan_id : args.preview_id;
    if (typeof id !== 'string' || !new RegExp(reference.pattern).test(id)) throw invalid();
    if (name === apply.name) {
      if (args.confirm !== true) throw invalid();
      requestKey(args, true);
    }
  }
}

const body = response => response?.isError ? null : cartJson(response);
const stopped = reason => ({ state: 'not_sent', reason });
const expired = 'PLAN_EXPIRED';

// Read the pinned adapter directly by code as well as running the existing
// basket preview. A cached catalog result alone cannot authorize a write.
async function inspect(port, payload) {
  const { items, generation, lookupScope } = payload;
  const entry = await port.describe();
  if (!supports(entry) || !matches(entry, payload)) return stopped('STORE_UNAVAILABLE');
  const dry = body(await port.call('add_basket_to_cart', { store: 'shufersal', dry_run: true,
    items: items.map(({ productId, quantity }) => ({ productId, quantity })) }));
  if (!checkBasket(dry, items, true)) return stopped('OFFER_CHANGED');
  for (const line of items) {
    const products = body(await port.call('shufersal_search_products', { query: line.productId.split('_')[1], limit: 20 }));
    if (!exactPrice(products, line)) return stopped('PRICE_NOT_CONFIRMED');
  }
  const projected = project(cartSnapshot(body(await port.call('shufersal_view_cart', {}))), items);
  if (!projected) return stopped('CART_NOT_CONFIRMED');
  if (projected.items.some(line => line.before) && !entry.tools.some(t => t.name === 'shufersal_set_quantity')) return stopped('STORE_UNAVAILABLE');
  return { ...projected, generation, lookupScope, subtotalAgorot: payload.subtotalAgorot };
}

async function execute(port, row, now) {
  if (row.reason) return stopped(row.reason);
  if (now() >= row.expires) return stopped(expired);
  let sent = false;
  try {
    const fresh = await inspect(port, row.payload);
    if (fresh.reason) return fresh;
    if (row.payload.baseline !== fresh.baseline || row.payload.expected !== fresh.expected) return stopped('CART_CHANGED');
    const entry = await port.describe();
    if (!supports(entry) || !matches(entry, fresh)) return stopped('STORE_UNAVAILABLE');
    if (now() >= row.expires) return stopped(expired);
    port.verify(true);
    sent = true;
    const { outcome } = await port.apply(fresh, row.expires);
    if (outcome === 'not_sent') return stopped('APPROVAL_OUTDATED');
    if (!['acknowledged', 'rejected', 'unverified'].includes(outcome)) return { state: 'unknown', reason: 'OUTCOME_UNKNOWN' };
    try {
      const after = cartSnapshot(body(await port.call('shufersal_view_cart', {})));
      const final = await port.describe();
      return classifyChange(outcome, final.error || !matches(final, fresh) ? null : after, fresh);
    } catch {
      return { state: 'unverified', reason: 'CART_NOT_CONFIRMED' };
    }
  } catch (error) {
    if (error.code === 'CART_CHANGE_NOT_SENT') return stopped('CART_CONNECTION_CHANGED');
    return sent ? { state: 'unknown', reason: 'OUTCOME_UNKNOWN' } : stopped('STORE_UNAVAILABLE');
  }
}

function present(row, store, now, details = false) {
  const active = row.state === 'not_sent' && !row.key_hash;
  const reason = row.reason ?? (active && now >= row.expires ? expired : null);
  const { items, subtotalAgorot } = row.payload ?? {};
  return { version: 1, store, [row.kind === 'plan' ? 'plan_id' : 'preview_id']: row.id,
    expiresAt: new Date(row.expires).toISOString(), state: row.state, complete: row.state === 'verified',
    ...(row.lines && { lines: JSON.parse(row.lines) }),
    ...(details && items && { items, subtotalAgorot, currency: 'ILS' }),
    ...(reason && { reason }), ...(active && row.kind === 'preview' && { canApply: !reason }),
    ...(reason && { nextAction: ['CART_CHANGED', 'CART_CONNECTION_CHANGED', 'OFFER_CHANGED', 'APPROVAL_OUTDATED', expired].includes(reason) ? 'replan' : 'check_in_store' }),
  };
}

export async function runCartChange({ name, args, principal, journal, access, now }) {
  validate(name, args);
  const port = access(principal, args.store_account_id);
  const { account } = port;
  const { store } = account;
  const scoped = journal.scope(principal.userId, account);
  let row;
  if (name === plan.name) {
    if (args.store !== store) throw invalid();
    let priced;
    try {
      const entry = await port.describe();
      const items = args.items.map(line => ({ query: line.query ?? line.productId.replace(/^P_/, '').split('_')[0], quantity: line.quantity }));
      priced = quote(body(await port.compare(items, entry.lookupScope)), store, args.items, now());
      if (validGeneration(entry.generation) && validGeneration(entry.lookupScope)) {
        priced.generation = entry.generation;
        priced.lookupScope = entry.lookupScope;
      } else if (store === 'shufersal') priced.reason = 'STORE_UNAVAILABLE';
    } catch { priced = { reason: 'CATALOG_UNAVAILABLE' }; }
    const fresh = port.verify();
    const reason = priced.reason ?? (store !== 'shufersal' ? 'NO_INDEPENDENT_CART_READ' : !fresh.write ? 'READ_ONLY' : null);
    row = scoped.save('plan', priced, now() + PLAN_LIFETIME, now(), reason);
  } else if (name === preview.name) {
    const source = scoped.find(args.plan_id, 'plan');
    let payload = source.payload;
    let reason = now() >= source.expires ? expired : source.reason;
    if (!reason && !account.write) reason = 'READ_ONLY';
    if (!reason) {
      try {
        const checked = await inspect(port, payload);
        if (checked.reason) reason = checked.reason;
        else payload = checked;
      } catch { reason = 'STORE_UNAVAILABLE'; }
    }
    port.verify(!reason);
    row = scoped.save('preview', payload, source.expires, now(), reason, source.id);
  } else if (name === apply.name) {
    if (!account.write || store !== 'shufersal') throw routeError('FORBIDDEN');
    try {
      row = await scoped.apply(args.preview_id, args.idempotency_key, current => execute(port, current, now));
    } catch (error) {
      if (error.code === 'IDEMPOTENCY_KEY_CONFLICT') return cartErrorResult(error);
      throw error;
    }
  } else {
    row = scoped.status(args.preview_id);
  }
  port.verify(Boolean(row.key_hash) || (row.kind === 'preview' && !row.reason));
  return present(row, store, now(), name === plan.name || name === preview.name);
}
