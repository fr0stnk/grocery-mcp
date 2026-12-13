import { STORE_DEFS } from './config.js';
import { ACCOUNT_TOOL } from './accounts.js';
import { bindingOf, routeError, STORE_ROUTING_VERSION, validAccountId } from './store-routing-contract.js';

export const EXPIRY_WARNING_MS = 7 * 86_400_000;
export const ACCOUNT_STATUS_OPERATION = 'account_status';
export const ACCOUNT_STATUS_PEER_TIMEOUT_MS = 8000;
export const SHUFERSAL_CONNECT_PATH = '/account/connect/shufersal';
export const SCOPED_ACCOUNT_TOOL = { ...ACCOUNT_TOOL,
  description: 'Check the selected account, its saved login, live access and nextAction. A saved connection alone does not confirm cart access.',
  inputSchema: { ...ACCOUNT_TOOL.inputSchema, properties: { store: { type: 'string', enum: Object.keys(STORE_DEFS) }, store_account_id: {
    type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$', description: 'Optionally check only this selected account.',
  } } },
};
export const STATUS = {
  connected: 'ACCOUNT_CONNECTED', expiring: 'ACCOUNT_EXPIRING', reconnect: 'ACCOUNT_RECONNECT_REQUIRED',
  unavailable: 'ACCOUNT_STATUS_UNAVAILABLE', revoked: 'ACCOUNT_ACCESS_REVOKED',
  connect: 'ACCOUNT_CONNECTION_REQUIRED', selfServiceUnavailable: 'ACCOUNT_SELF_SERVICE_UNAVAILABLE', unselected: 'ACCOUNT_NOT_SELECTED',
};
const conditions = new Set(['connected', 'rejected', 'missing', 'unavailable', 'unchecked']);
const accountPrefix = '/account/store/';

export function accountDetailPath(id) {
  if (!validAccountId(id)) throw routeError('INVALID_ARGUMENT');
  return accountPrefix + id;
}

export function accountIdFromPath(pathname) {
  return pathname.startsWith(accountPrefix) ? pathname.slice(accountPrefix.length) : undefined;
}

export function configuredAccountOrigin(value) {
  if (!value) return null;
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('GROCERY_PERSONAL_ACCOUNT_ORIGIN must be an HTTPS origin');
  }
  return url.origin;
}

export function expiryIso(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

export function firstConnectionStatus(store, origin) {
  const missing = { state: 'disconnected', loggedIn: false, expiresAt: null, selection: 'none', loginSaved: false,
    liveCheck: 'unchecked', access: 'none' };
  if (store === 'shufersal' && origin) return { ...missing, code: STATUS.connect, nextAction: 'connect',
    message: 'Connect Shufersal to use this store in Grocery.', action: { type: 'connect', url: origin + SHUFERSAL_CONNECT_PATH } };
  return { ...missing, code: STATUS.selfServiceUnavailable, nextAction: 'ask_administrator',
    message: `${STORE_DEFS[store].label} self-service connection is unavailable. Ask the Grocery administrator about access.` };
}

export function unselectedStatus(store, canSelect) {
  const nextAction = canSelect ? 'select_account' : 'contact_owner';
  return { selection: 'none', loginSaved: null, liveCheck: 'unchecked', access: 'none', nextAction,
    state: 'disconnected', code: STATUS.unselected, loggedIn: null, expiresAt: null,
    message: `No ${STORE_DEFS[store].label} account is selected. ${canSelect ? 'Select an available account.' : 'Ask the owner about access.'}` };
}

export function accountStatusView(account, snapshot, { owner = false, canSelect = false, origin = null, now = Date.now() } = {}) {
  const { id, store, personalShufersal } = account;
  const { condition } = snapshot;
  const expiresAt = expiryIso(snapshot.expiresAt);
  const left = expiresAt ? Date.parse(expiresAt) - now : Infinity;
  const selection = account.explicit === true ? 'explicit' : account.explicit === false ? 'default' : 'unknown';
  const status = { storeAccountId: id, expiresAt, selection, loginSaved: null, liveCheck: 'unchecked', access: 'none' };
  const label = STORE_DEFS[store].label;
  const action = type => ({ type, ...(origin && id && { url: origin + accountDetailPath(id) }) });
  const reconnect = owner ? (personalShufersal ? 'reconnect' : 'owner_login') : 'contact_owner';

  if (condition === 'revoked') {
    const nextAction = canSelect ? 'select_account' : 'contact_owner';
    return { ...status, expiresAt: null, code: STATUS.revoked, state: 'denied', loggedIn: null, nextAction,
      message: `Access to the selected ${label} account ended. ${canSelect ? 'Select an available account.' : 'Ask the owner about access.'}`,
      action: { type: nextAction } };
  }
  if (condition === 'unavailable') return { ...status, code: STATUS.unavailable, state: 'unknown', loggedIn: null,
    liveCheck: 'unavailable', access: 'unknown', nextAction: 'retry',
    message: `${label} login could not be checked. Try again shortly.`, action: action('retry') };
  if (condition === 'rejected' || condition === 'missing' || left <= 0) {
    const reason = condition === 'rejected' ? 'rejected' : left <= 0 ? 'expired' : 'missing';
    return { ...status, code: STATUS.reconnect, state: 'rejected', loggedIn: false, reason,
      loginSaved: reason !== 'missing', liveCheck: reason, nextAction: reconnect,
      message: `${label} needs a new sign-in.`, action: action(reconnect) };
  }
  const live = condition === 'connected';
  const access = live ? (account.write && snapshot.cartWrites === true ? 'write' : 'read') : 'unknown';
  const checked = { ...status, state: 'ok', loginSaved: true, loggedIn: live ? true : null, liveCheck: live ? 'verified' : 'unchecked', access };
  if (left <= EXPIRY_WARNING_MS) return { ...checked, code: STATUS.expiring, nextAction: reconnect,
    message: `${label} login is due to expire within 7 days.`, action: action(reconnect) };
  // Keep the legacy code for saved connections, as on the account page.
  if (!live) return { ...checked, code: STATUS.connected, nextAction: 'check_status',
    message: `${label} connection is saved. Use account_status to check access.` };
  return { ...checked, code: STATUS.connected, nextAction: access === 'write' ? 'preview_change' : 'view_cart',
    message: `${label} is connected.` };
}

export const accountWarnings = statuses => Object.values(statuses).filter(status => status.code !== STATUS.connected).map(status => status.message);

/** All peer replies pass through the allowlist before the MCP or account page renders them. */
export async function readAccountStatus(requestPi, account, principal, live = true) {
  const binding = bindingOf(account);
  try {
    const reply = await requestPi({ op: ACCOUNT_STATUS_OPERATION, routingVersion: STORE_ROUTING_VERSION, accountId: binding.id, live,
      principal, bindings: [{ ...binding, write: false, explicit: true }] }, { timeoutMs: ACCOUNT_STATUS_PEER_TIMEOUT_MS });
    if (reply?.storeAccountId === binding.id && conditions.has(reply.condition)) {
      return { condition: reply.condition, expiresAt: expiryIso(reply.expiresAt), cartWrites: reply.cartWrites === true };
    }
  } catch (error) {
    if (error.code === STATUS.reconnect) return { condition: 'missing' };
  }
  return { condition: 'unavailable' };
}
