import { createHash } from 'node:crypto';
import { STORE_DEFS } from './config.js';
import { StoreError } from './normalize.js';

export const STORE_ROUTING_VERSION = 1;
export const validStoreId = value => typeof value === 'string' && Object.hasOwn(STORE_DEFS, value);
export const validAccountId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/.test(value);
export const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);

const shufersalReads = new Set(['status', 'search_products', 'view_cart', 'list_choices', 'list_orders', 'get_order',
  'list_saved_lists', 'get_saved_list', 'list_delivery_slots'].map(name => `shufersal_${name}`));

export function routedRead(store, name) {
  if (store === 'shufersal') return shufersalReads.has(name);
  return STORE_DEFS[store]?.annotations?.[name]?.readOnlyHint === true;
}

export const routedOwnerOnly = name => name === 'shufersal_login' || name === 'shufersal_login_with_password';

export function checkExpectedAccount(binding, expected, required) {
  if (expected === undefined) {
    if (required) throw routeError('ACCOUNT_ID_REQUIRED', binding.id);
  } else if (!validAccountId(expected)) throw routeError('INVALID_ARGUMENT', binding.id);
  else if (expected !== binding.id) throw routeError('ACCOUNT_SELECTION_CHANGED', expected);
}

export const routingErrors = {
  FORBIDDEN: [403, 'Access denied for this user or store account.'],
  INVALID_ARGUMENT: [400, 'Invalid peer request.'],
  ACCOUNT_PROTOCOL_MISMATCH: [409, 'Sentinel and Pi must use the same store account routing protocol.'],
  ACCOUNT_BINDING_MISMATCH: [409, 'The account binding does not match the Pi registry.'],
  CART_CHANGE_NOT_SENT: [409, 'The cart connection changed before dispatch. Prepare a new plan.'],
  ACCOUNT_ID_REQUIRED: [400, 'Provide the selected store_account_id for this write.'],
  ACCOUNT_NOT_SELECTED: [409, 'Select an account for this store before calling its tools.'],
  ACCOUNT_SELECTION_CHANGED: [409, 'The selected store account changed. Check the selection before retrying.'],
  ACCOUNT_RECONNECT_REQUIRED: [409, 'The selected store account requires reconnection.'],
  ACCOUNT_UNAVAILABLE: [503, 'The selected store account is unavailable. Retry keyed changes with the same account, key and arguments. Check the store state before retrying an unkeyed change.'],
  LOGIN_SUPERSEDED: [409, 'Start a new Shufersal sign-in from your account page.'],
  CART_SYNC_UNCONFIRMED: [503, 'Pi did not confirm the cart change. Retry a keyed write with the same account, key and arguments. Inspect the cart before retrying an unkeyed write.'],
};

export function routeError(code, id) {
  const error = new StoreError(routingErrors[code][1], code, { retryable: code === 'ACCOUNT_UNAVAILABLE' || code === 'CART_SYNC_UNCONFIRMED' });
  if (validAccountId(id)) error.storeAccountId = id;
  return error;
}

const revisionOf = ({ id, store, ownerId }) => createHash('sha256')
  .update(JSON.stringify([STORE_ROUTING_VERSION, id, store, ownerId])).digest('hex');

export function bindingOf({ id, store, ownerId }) {
  if (!validAccountId(id) || !validStoreId(store) || !validAccountId(ownerId)) throw routeError('INVALID_ARGUMENT');
  return { id, store, ownerId, revision: revisionOf({ id, store, ownerId }) };
}

export function checkBinding(binding) {
  if (!isRecord(binding)) throw routeError('INVALID_ARGUMENT');
  const expected = bindingOf(binding);
  if (binding.revision !== expected.revision) throw routeError('ACCOUNT_BINDING_MISMATCH', expected.id);
  return expected;
}

export function requireRoutingVersion(value, id) {
  if (value !== STORE_ROUTING_VERSION) throw routeError('ACCOUNT_PROTOCOL_MISMATCH', id);
}
