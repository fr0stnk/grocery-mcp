import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { beginMcpRequest, mcpRequestLogEnabled, withMcpRequestId } from './mcp-request-log.js';

export function createLoggedStdio(ingress, { input = process.stdin, output = process.stdout, requestLog } = {}) {
  const transport = new StdioServerTransport(input, output);
  if (!(requestLog?.enabled ?? mcpRequestLogEnabled())) return transport;

  const pending = new Map();
  let readStarted;
  const startRead = () => { readStarted = performance.now(); };
  const finishPending = () => {
    input.off('data', startRead);
    input.off('end', finishPending);
    for (const trace of pending.values()) trace.finish({ reason: 'aborted' });
    pending.clear();
  };
  const start = transport.start.bind(transport);
  const send = transport.send.bind(transport);
  // By start(), the SDK has installed its protocol callbacks.
  transport.start = async () => {
    const onMessage = transport.onmessage;
    const onError = transport.onerror;
    const onClose = transport.onclose;
    transport.onmessage = (message, ...extra) => {
      if (typeof message.method !== 'string') return onMessage?.(message, ...extra);
      const trace = beginMcpRequest(ingress, 'stdio', requestLog, undefined, readStarted);
      trace.phase('read_parse', readStarted)();
      trace.message(message);
      trace.phase('sdk');
      if (message.id === undefined) {
        onMessage?.(message, ...extra);
        trace.finish({ reason: 'notified' });
        return;
      }
      pending.get(message.id)?.finish({ reason: 'superseded' });
      pending.set(message.id, trace);
      withMcpRequestId(trace.id, () => onMessage?.(message, ...extra));
    };
    transport.onerror = error => {
      const trace = beginMcpRequest(ingress, 'stdio', requestLog, undefined, readStarted);
      trace.phase('read_parse', readStarted)();
      trace.finish({ reason: 'input_error' });
      onError?.(error);
    };
    transport.onclose = () => {
      finishPending();
      onClose?.();
    };
    input.prependListener('data', startRead);
    input.prependOnceListener('end', finishPending);
    await start();
  };
  transport.send = async message => {
    const trace = message.method === undefined ? pending.get(message.id) : null;
    if (!trace) return send(message);
    try {
      await send(message);
      trace.response(message);
      trace.finish();
    } catch (error) {
      trace.finish({ reason: 'transport_error' });
      throw error;
    } finally {
      if (pending.get(message.id) === trace) pending.delete(message.id);
    }
  };
  return transport;
}
