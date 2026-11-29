import { randomUUID } from 'node:crypto';
import { BUILD } from './version.js';

const methods = new Set(['initialize', 'server/discover', 'ping', 'tools/list', 'tools/call', 'resources/list', 'resources/read',
  'resources/templates/list', 'prompts/list', 'prompts/get', 'completion/complete']);
const notifications = new Set(['notifications/initialized', 'notifications/cancelled', 'notifications/progress']);
// Only names shipped by Grocery and its pinned adapters may appear in the log.
const tools = new Set([
  'server_info', 'account_status', 'search_all_stores', 'compare_basket', 'add_basket_to_cart', 'price_history',
  'list_preferences', 'save_preference', 'remove_preference', 'list_store_accounts', 'select_store_account',
  ...['status', 'login', 'search_products', 'view_cart', 'add_to_cart', 'remember_choice', 'list_choices', 'forget_choice',
    'fill_cart_from_list', 'set_quantity', 'remove_from_cart', 'list_orders', 'get_order', 'add_order_to_cart', 'list_saved_lists',
    'get_saved_list', 'add_saved_list_to_cart', 'list_delivery_slots', 'choose_delivery_slot'].map(name => `shufersal_${name}`),
  ...['suggest_reorder', 'list_orders', 'view_order', 'search_products', 'add_item', 'add_items', 'view_cart', 'remove_item',
    'clear_cart', 'reorder_from_history', 'check_status'].map(name => `rami_levy_${name}`),
]);

export const validMcpRequestId = id => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
export const mcpRequestLogEnabled = (env = process.env) => env.GROCERY_MCP_REQUEST_LOG !== '0';
const writeLine = line => process.stderr.write(`${line}\n`);
const elapsed = (start, end) => Math.round((end - start) * 100) / 100;
const priorities = { ok: 0, tool_error: 1, rpc_error: 2 };

export function beginMcpRequest(ingress, transport, { enabled = mcpRequestLogEnabled(), write = writeLine } = {}, id,
  started = performance.now()) {
  if (!enabled) return null;
  id ??= randomUUID();
  const phases = {};
  let rpc = 'unknown';
  let tool = null;
  let outcome = 'ok';
  let done = false;
  const duration = (key, end) => phases[key] ? elapsed(phases[key].start, phases[key].end ?? end) : null;
  return {
    id,
    metadata() { rpc = 'oauth_metadata'; },
    message(message) {
      const method = message?.method;
      rpc = Array.isArray(message) ? 'batch' : notifications.has(method) || methods.has(method) ? method :
        typeof method === 'string' && message.id === undefined ? 'notification' : 'unknown';
      if (rpc === 'tools/call') tool = tools.has(message.params?.name) ? message.params.name : null;
    },
    phase(key, start = performance.now()) {
      const interval = phases[key] = { start };
      return () => { interval.end = performance.now(); };
    },
    response(message) {
      const state = message?.error ? 'rpc_error' : message?.result?.isError === true ? 'tool_error' : 'ok';
      if (priorities[state] > priorities[outcome]) outcome = state;
    },
    finish({ status = null, reason } = {}) {
      if (done) return;
      done = true;
      const end = performance.now();
      try {
        write(JSON.stringify({ event: 'mcp_request', at: new Date().toISOString(), request_id: id, ingress, transport,
          version: BUILD.version, commit: BUILD.commit, rpc, tool, http_status: status,
          outcome: reason ?? (status === 202 && outcome === 'ok' ? 'notified' : outcome), elapsed_ms: elapsed(started, end),
          auth_ms: duration('auth', end), read_parse_ms: duration('read_parse', end), sdk_ms: duration('sdk', end),
          dispatch_ms: duration('dispatch', end) }));
      } catch { /* A diagnostic sink must not change the MCP result. */ }
    },
  };
}

export async function logSentinelDispatch(request, dispatch, options) {
  if (!validMcpRequestId(request?.requestId) || !['list', 'call'].includes(request.op)) return dispatch(request);
  const trace = beginMcpRequest('sentinel-peer', 'peer', options, request.requestId);
  if (!trace) return dispatch(request);
  trace.message({ method: `tools/${request.op}`, params: request.params });
  trace.phase('dispatch');
  try {
    const result = await dispatch(request);
    trace.response({ result });
    trace.finish();
    return result;
  } catch (error) {
    trace.finish({ reason: 'rpc_error' });
    throw error;
  }
}
