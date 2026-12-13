import { RAMI_CART_WRITES } from './cart-args.js';

// Do not copy adapter names or exception codes into diagnostics.
const tools = new Set([
  'server_info', 'account_status', 'search_all_stores', 'compare_basket', 'add_basket_to_cart', 'price_history',
  'list_preferences', 'save_preference', 'remove_preference', 'list_store_accounts', 'select_store_account',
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
  if (parts?.length !== 1 || parts[0]?.type !== 'text' || typeof parts[0].text !== 'string') return null;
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

function confirmsRows(name, body, rows) {
  // A clear has no item rows. Only the separate empty-cart check can confirm it.
  if (name === 'rami_levy_clear_cart') return body.ok === true && body.verification === 'verified' &&
    body.totals?.mismatch === false && Array.isArray(body.results) && !rows.length;
  const remove = name === 'rami_levy_remove_item';
  if (!rows.length || !rows.every(row => row?.status === (remove ? 'removed' : 'added') &&
      typeof row.productId === 'string' && row.productId.trim() && Number.isFinite(row.cartQuantity) &&
      (remove ? row.cartQuantity === 0 : Number.isFinite(row.quantity) && row.quantity > 0 && row.cartQuantity >= row.quantity))) return false;
  if (name === 'add_basket_to_cart') {
    if (body.added !== rows.length || body.rejected !== 0 || (body.accepted !== undefined && body.accepted !== rows.length)) return false;
    if (body.store === 'shufersal') return body.verification === undefined || body.verification === 'verified';
    if (body.store !== 'rami-levy') return false;
  } else if (!RAMI_CART_WRITES.has(name) || body.ok !== true || body.rejected?.length) return false;
  return body.verification === 'verified';
}

// A reply can be delivered successfully even when no item was confirmed.
export function toolOutcome(name, { body, error, isError = false, preview = false, requested, store, notSent = false } = {}) {
  if (!cartChange(name)) return error || isError || body?.ok === false || body?.error ? 'error' : 'ok';
  const code = error?.code ?? body?.error?.code;
  if (notSent || refused.has(code)) return 'rejected';
  if ((preview || body?.dryRun === true) && !RAMI_CART_WRITES.has(name)) return error || isError || body?.error ? 'rejected' : 'preview';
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
  if (body.ok === false || body.complete !== true || body.totals?.mismatch || body.unverified || rows.length > 100 ||
      (store && name === 'add_basket_to_cart' && store !== body.store) ||
      (requested !== undefined && requested !== rows.length) || (body.requested !== undefined && body.requested !== rows.length)) return 'unverified';
  return confirmsRows(name, body, rows) ? 'verified' : 'unverified';
}

export function requestFacts(args) {
  return { preview: args?.dry_run === true, requested: Array.isArray(args?.items) ? args.items.length : undefined,
    store: ['shufersal', 'rami-levy'].includes(args?.store) ? args.store : null };
}

/** A failed audit sink cannot replace a result, mask a denial or cause a retry. */
export async function auditCall({ name, arguments: args }, record, run, notSent = () => false) {
  const start = Date.now();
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
      const outcome = toolOutcome(name, { body, error, isError: response?.isError, notSent: notSent(), ...requestFacts(args) });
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
