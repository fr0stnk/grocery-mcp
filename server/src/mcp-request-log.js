import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { RAMI_CART_WRITES } from './cart-args.js';
import { cartChange, knownTool, lineCounts, requestFacts, toolBody, toolOutcome } from './tool-outcomes.js';
import { BUILD } from './version.js';

const methods = new Set(['initialize', 'server/discover', 'ping', 'tools/list', 'tools/call', 'resources/list', 'resources/read',
  'resources/templates/list', 'prompts/list', 'prompts/get', 'completion/complete']);
const notifications = new Set(['notifications/initialized', 'notifications/cancelled', 'notifications/progress']);
export const validMcpRequestId = id => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
export const mcpRequestLogEnabled = (env = process.env) => env.GROCERY_MCP_REQUEST_LOG !== '0';
const writeLine = line => process.stderr.write(`${line}\n`);
const elapsed = (start, end) => Math.round((end - start) * 100) / 100;
const priorities = { ok: 0, tool_error: 1, rpc_error: 2 };
const requestContext = new AsyncLocalStorage();
const cartOutcomes = new Set(['verified', 'partial', 'unverified', 'legacy_unverified', 'unknown', 'completed', 'no_write', 'legacy']);
const cartWriteOutcomes = new Set(['acknowledged', 'unconfirmed', 'not_applied', 'legacy']);
const writeReasons = new Set(['auth_expired', 'not_found', 'rejected', 'blocked_by_cloudflare', 'network_error', 'internal_error']);
const ingresses = new Set(['local', 'private', 'public', 'stdio', 'bridge', 'sentinel-peer']);
const transports = new Set(['http', 'stdio', 'peer']);
const reasons = new Set(['aborted', 'server_error', 'rejected', 'auth_denied', 'auth_error', 'invalid_json', 'notified',
  'superseded', 'input_error', 'transport_error', 'rpc_error']);
const httpStatus = status => Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;

export const currentMcpRequestId = () => requestContext.getStore();
export function withMcpRequestId(id, run) {
  return validMcpRequestId(id) ? requestContext.run(id, run) : run();
}

export function recordCartRequestOutcome({ operation, outcome, operationId, duration, replay, writeOutcome, upstream, body, args }) {
  const requestId = currentMcpRequestId();
  if (!requestId || !mcpRequestLogEnabled() || !cartOutcomes.has(outcome) || !validMcpRequestId(operationId) ||
      (!RAMI_CART_WRITES.has(operation) && operation !== 'add_basket_to_cart')) return;
  try {
    const result = outcome === 'unknown' ? 'unknown' : outcome === 'no_write' ? 'rejected' :
      outcome.startsWith('legacy') ? 'unverified' : toolOutcome(operation, { body, ...requestFacts(operation, args) });
    writeLine(JSON.stringify({ event: 'rami_cart_sync', at: new Date().toISOString(), request_id: requestId,
      version: BUILD.version, commit: BUILD.commit, adapter_commit: BUILD.upstream['rami-levy'],
      store: 'rami-levy', operation, operation_id: operationId, duration_ms: Number.isFinite(duration) && duration >= 0 ? elapsed(0, duration) : null,
      outcome: result, replay: replay === true,
      write_outcome: cartWriteOutcomes.has(writeOutcome) ? writeOutcome : null,
      write_http_status: httpStatus(upstream?.status),
      write_reason: writeReasons.has(upstream?.reason) ? upstream.reason : null,
      totals_mismatch: body?.totals?.mismatch === true, counts: lineCounts(body) }));
  } catch { /* The journal is independent of stderr. */ }
}

export function beginMcpRequest(ingress, transport, { enabled = mcpRequestLogEnabled(), write = writeLine } = {}, id,
  started = performance.now()) {
  if (!enabled) return null;
  if (!validMcpRequestId(id)) id = randomUUID();
  const phases = {};
  let rpc = 'unknown';
  let tool = null;
  let outcome = 'ok';
  let facts, cartOutcome;
  let done = false;
  const duration = (key, end) => phases[key] ? elapsed(phases[key].start, phases[key].end ?? end) : null;
  return {
    id,
    metadata() { rpc = 'oauth_metadata'; },
    message(message) {
      const method = message?.method;
      rpc = Array.isArray(message) ? 'batch' : notifications.has(method) || methods.has(method) ? method :
        typeof method === 'string' && message.id === undefined ? 'notification' : 'unknown';
      if (rpc === 'tools/call') {
        tool = knownTool(message.params?.name);
        if (cartChange(tool)) facts = requestFacts(tool, message.params.arguments);
      }
    },
    phase(key, start = performance.now()) {
      const interval = phases[key] = { start };
      return () => { interval.end = performance.now(); };
    },
    response(message) {
      const state = message?.error ? 'rpc_error' : message?.result?.isError === true ? 'tool_error' : 'ok';
      if (facts) cartOutcome = toolOutcome(tool, { ...facts, body: toolBody(message?.result), isError: message?.result?.isError, error: message?.error });
      if (priorities[state] > priorities[outcome]) outcome = state;
    },
    finish({ status = null, reason } = {}) {
      if (done) return;
      done = true;
      const end = performance.now();
      try {
        write(JSON.stringify({ event: 'mcp_request', at: new Date().toISOString(), request_id: id,
          ingress: ingresses.has(ingress) ? ingress : 'unknown', transport: transports.has(transport) ? transport : 'unknown',
          version: BUILD.version, commit: BUILD.commit, rpc, tool, http_status: httpStatus(status),
          ...(cartOutcome && { cart_outcome: cartOutcome }),
          outcome: reasons.has(reason) ? reason : status === 202 && outcome === 'ok' ? 'notified' : outcome, elapsed_ms: elapsed(started, end),
          auth_ms: duration('auth', end), read_parse_ms: duration('read_parse', end), sdk_ms: duration('sdk', end),
          dispatch_ms: duration('dispatch', end) }));
      } catch { /* A diagnostic sink must not change the MCP result. */ }
    },
  };
}

export async function logSentinelDispatch(request, dispatch, options) {
  if (!validMcpRequestId(request?.requestId) || !['list', 'call'].includes(request.op)) return dispatch(request);
  const trace = beginMcpRequest('sentinel-peer', 'peer', options, request.requestId);
  if (!trace) return withMcpRequestId(request.requestId, () => dispatch(request));
  trace.message({ method: `tools/${request.op}`, params: request.params });
  trace.phase('dispatch');
  try {
    const result = await withMcpRequestId(trace.id, () => dispatch(request));
    trace.response({ result });
    trace.finish();
    return result;
  } catch (error) {
    trace.response({ error });
    trace.finish({ reason: 'rpc_error' });
    throw error;
  }
}
