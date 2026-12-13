import { fitsRamiCartPrecision, RAMI_CART_WRITES } from './cart-args.js';

// Do not copy adapter names or exception codes into diagnostics.
const tools = new Set([
  'server_info', 'account_status', 'search_all_stores', 'compare_basket', 'add_basket_to_cart', 'price_history',
  'list_preferences', 'save_preference', 'remove_preference', 'list_store_accounts', 'select_store_account',
  'plan_basket', 'preview_cart_change', 'apply_cart_change', 'get_cart_change',
  ...['status', 'login', 'search_products', 'view_cart', 'add_to_cart', 'remember_choice', 'list_choices', 'forget_choice',
    'fill_cart_from_list', 'set_quantity', 'remove_from_cart', 'list_orders', 'get_order', 'add_order_to_cart', 'list_saved_lists',
    'get_saved_list', 'add_saved_list_to_cart', 'list_delivery_slots', 'choose_delivery_slot'].map(name => `shufersal_${name}`),
  ...['suggest_reorder', 'list_orders', 'view_order', 'search_products', 'add_item', 'add_items', 'view_cart', 'remove_item',
    'clear_cart', 'reorder_from_history', 'check_status'].map(name => `rami_levy_${name}`),
]);
const shufersalChanges = new Set(['shufersal_add_to_cart', 'shufersal_fill_cart_from_list', 'shufersal_set_quantity',
  'shufersal_remove_from_cart', 'shufersal_add_order_to_cart', 'shufersal_add_saved_list_to_cart']);
const refused = new Set(['INVALID_ARGUMENT', 'INVALID_QUANTITY', 'FORBIDDEN', 'ACCOUNT_ID_REQUIRED', 'ACCOUNT_NOT_SELECTED',
  'ACCOUNT_SELECTION_CHANGED', 'ACCOUNT_RECONNECT_REQUIRED', 'ACCOUNT_BINDING_MISMATCH', 'ACCOUNT_PROTOCOL_MISMATCH',
  'CART_SYNC_NOT_SENT', 'CART_SYNC_UNAVAILABLE', 'CART_SYNC_IN_PROGRESS', 'IDEMPOTENCY_KEY_CONFLICT',
  'CART_RECONCILIATION_REQUIRED', 'CART_CONTEXT_MISMATCH', 'CART_BASELINE_MISMATCH', 'STORE_UNAVAILABLE',
  'CART_GATEWAY_UNAVAILABLE', 'CART_GATEWAY_BUSY']);
const uncertain = new Set(['CART_SYNC_UNKNOWN', 'CART_SYNC_UNCONFIRMED', 'PEER_UNAVAILABLE']);

export const knownTool = name => tools.has(name) ? name : null;
export const cartChange = name => name === 'add_basket_to_cart' || RAMI_CART_WRITES.has(name) || shufersalChanges.has(name);

export function toolBody(response) {
  const parts = response?.content;
  if (!Array.isArray(parts) || parts.length !== 1 || parts[0]?.type !== 'text' || typeof parts[0].text !== 'string') return null;
  try {
    const body = JSON.parse(parts[0].text);
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch { return null; }
}

export function lineCounts(body) {
  const counts = { added: 0, removed: 0, rejected: 0, unverified: 0, preview: 0 };
  if (Array.isArray(body?.results)) for (const row of body.results.slice(0, 100)) {
    const status = row?.status === 'would-add' ? 'preview' : row?.status;
    if (typeof status === 'string' && Object.hasOwn(counts, status)) counts[status]++;
    else counts.unverified++;
  }
  return counts;
}

const basket = 'add_basket_to_cart';
const remove = 'rami_levy_remove_item';
const clear = 'rami_levy_clear_cart';
const reorder = 'rami_levy_reorder_from_history';

function code(store, productId) {
  if (typeof productId !== 'string' || !productId.trim()) return null;
  if (store === 'shufersal') return /^P_\d+(?:_\d+)?$/i.test(productId) ? productId.toUpperCase() : null;
  return store === 'rami-levy' ? productId : null;
}

function expectedLine(name, store, item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const id = code(store, item.productId);
  if (!id || (item.store !== undefined && item.store !== store)) return null;
  if (name === remove) return { id };
  const quantity = name === basket ? item.quantity : item.qty;
  if (quantity !== undefined && (!Number.isFinite(quantity) || quantity <= 0 || (name === basket && quantity > 100))) return null;
  return { id, quantity: quantity ?? 1, unit: item.unit, priceBasis: item.priceBasis };
}

function matchesQuantity(store, line, row) {
  if (row.quantity !== line.quantity || row.cartQuantity <= 0 ||
      (line.unit !== undefined && line.unit !== row.unit) ||
      (line.priceBasis !== undefined && line.priceBasis !== row.priceBasis) ||
      (row.unit !== undefined && row.priceBasis !== undefined && row.priceBasis !== row.unit)) return false;
  const basis = row.priceBasis ?? row.unit;
  if (basis !== undefined && !['unit', 'kg', 'package'].includes(basis)) return false;
  if (basis === 'unit' || basis === 'package') return Number.isInteger(row.quantity) && Number.isInteger(row.cartQuantity);
  return store === 'shufersal' ? Number.isInteger(row.quantity * 2) && Number.isInteger(row.cartQuantity * 2) :
    fitsRamiCartPrecision(row.quantity) && fitsRamiCartPrecision(row.cartQuantity);
}

// Keep a bounded snapshot in memory only. Never spread these fields into audit entries.
export function requestFacts(name, args) {
  const preview = args?.dry_run === true;
  const store = name === basket ? args?.store : 'rami-levy';
  const direct = name === 'rami_levy_add_item' || name === remove;
  const items = direct ? [args] : name === basket || name === 'rami_levy_add_items' ? args?.items : null;
  const expected = Array.isArray(items) && items.length <= (name === basket ? 60 : 100)
    ? items.map(item => expectedLine(name, store, item)) : null;
  const validMode = args?.dry_run === undefined || typeof args.dry_run === 'boolean';
  return { preview, matches: (body, rows) => {
    if (!validMode || preview || (body.dryRun !== undefined && body.dryRun !== false)) return false;
    if (name === basket) {
      if (body.store !== store || body.dryRun !== false || body.requested !== rows.length ||
          body.accepted !== rows.length || body.added !== rows.length || body.rejected !== 0) return false;
      if (store !== 'shufersal' && body.verification !== 'verified') return false;
    } else {
      if (!RAMI_CART_WRITES.has(name) || body.ok !== true || body.verification !== 'verified' ||
          (body.store !== undefined && body.store !== store) ||
          (body.rejected !== undefined && (!Array.isArray(body.rejected) || body.rejected.length))) return false;
      if (name === clear) return body.totals?.mismatch === false && Array.isArray(body.results) && rows.length === 0;
    }
    // Reorder derives its lines from history. The adapter's added list describes that submission.
    const lines = name === reorder && Array.isArray(body.added) && body.added.length === rows.length ?
      body.added.map(item => expectedLine(name, store, item)) : expected;
    if (!rows.length || lines?.length !== rows.length) return false;
    const totals = new Map();
    return rows.every((row, i) => {
      const line = lines[i];
      if (!line || code(store, row?.productId) !== line.id || !Number.isFinite(row.cartQuantity) ||
          (row.store !== undefined && row.store !== store) || row.safeToRetry === true) return false;
      if (name === remove) return row.status === 'removed' && row.cartQuantity === 0;
      if (row.status !== 'added' || !matchesQuantity(store, line, row)) return false;
      // Repeated product lines must agree on the final quantity and cover the combined addition.
      const previous = totals.get(line.id);
      const sum = (previous?.sum ?? 0) + line.quantity;
      const basis = row.priceBasis ?? row.unit;
      if (previous && (previous.cartQuantity !== row.cartQuantity || previous.basis !== basis)) return false;
      totals.set(line.id, { sum, cartQuantity: row.cartQuantity, basis });
      return row.cartQuantity + 1e-8 >= sum;
    });
  } };
}

// A reply can be delivered successfully even when no item was confirmed.
export function toolOutcome(name, { body, error, isError = false, preview = false, matches, notSent = false } = {}) {
  if (!cartChange(name)) return error || isError || body?.ok === false || body?.error ? 'error' : 'ok';
  const code = error?.code ?? body?.error?.code;
  if (notSent || refused.has(code)) return 'rejected';
  if (preview && !RAMI_CART_WRITES.has(name)) {
    if (error || isError || body?.error) return 'rejected';
    return body?.dryRun === false ? 'unverified' : 'preview';
  }
  if (uncertain.has(code) || error || ['network_error', 'internal_error'].includes(body?.reason)) return 'unknown';
  if (!body) return isError ? 'unknown' : 'unverified';

  const rows = Array.isArray(body.results) ? body.results : [];
  const counts = lineCounts(body);
  if (rows.length && counts.rejected === rows.length && body.complete !== true) return 'rejected';
  if (body.verification === 'partial') return 'partial';
  if (body.verification === 'unverified') return 'unverified';
  if (counts.added + counts.removed && (counts.rejected || counts.unverified)) return 'partial';
  if (body.ok === false && ['auth_expired', 'not_found', 'rejected', 'invalid_args', 'not_in_cart'].includes(body.reason)) return 'rejected';
  if (isError || body.error) return 'unknown';
  if ((body.ok !== undefined && body.ok !== true) || body.complete !== true || body.verificationCode || body.totals?.mismatch || rows.length > 100 ||
      (body.unverified !== undefined && body.unverified !== 0) || (body.verification !== undefined && body.verification !== 'verified') ||
      (body.requested !== undefined && body.requested !== rows.length)) return 'unverified';
  return matches?.(body, rows) ? 'verified' : 'unverified';
}

/** A failed audit sink cannot replace a result, mask a denial or cause a retry. */
export async function auditCall({ name, arguments: args }, record, run, notSent = () => false) {
  const start = Date.now();
  const facts = cartChange(name) ? requestFacts(name, args) : null;
  let response, error;
  try {
    response = await run();
    return response;
  } catch (failure) {
    error = failure;
    throw failure;
  } finally {
    try {
      const body = toolBody(response);
      const outcome = toolOutcome(name, { body, error, isError: response?.isError, notSent: notSent(), ...facts });
      const details = { delivery: error ? 'rpc_error' : response?.isError ? 'tool_error' : 'ok' };
      if (cartChange(name)) details.counts = lineCounts(body);
      if (name === 'search_all_stores' || name === 'compare_basket') {
        for (const store of ['shufersal', 'rami-levy']) {
          const status = body?.stores?.[store];
          if (status) details[store] = !status.ok ? 'error' : status.stale ? 'stale' : status.cached ? 'cached' : 'live';
        }
      }
      await record({ tool: knownTool(name) ?? 'unknown', outcome, durationMs: Date.now() - start, details: JSON.stringify(details) });
    } catch { /* The cart journal remains authoritative. */ }
  }
}
