import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:https';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { bearerToken, relayConfig, tokenDigest, validMailbox } from './config.js';
import { createSesSender } from './ses.js';

const MAX_BODY_BYTES = 16_384;
const MESSAGE_FIELDS = new Set(['from', 'to', 'subject', 'text', 'html']);
const MAX_IN_FLIGHT = 8;
const BODY_TIMEOUT_MS = 1500;
const UPSTREAM_TIMEOUT_MS = 5000;
const logLine = event => console.log(JSON.stringify({ at: new Date().toISOString(), ...event }));
const payloadError = (status, code) => Object.assign(new Error(code), { status, code });

function resolveSender(request, clients) {
  const headers = request.headersDistinct.authorization;
  const token = headers?.length === 1 && headers[0].match(/^Bearer ([A-Za-z0-9_-]+)$/i)?.[1];
  if (!token || !bearerToken.test(token)) return null;
  const offered = tokenDigest(token);
  let sender = null;
  for (const client of clients) if (timingSafeEqual(offered, client.digest)) sender = client.from;
  return sender;
}

function readBody(request, timeout) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    const finish = (error, value) => {
      clearTimeout(timer);
      request.off('data', data);
      request.off('end', end);
      request.off('aborted', aborted);
      if (error) reject(error);
      else resolve(value);
    };
    const data = chunk => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        request.pause();
        return finish(payloadError(413, 'BODY_TOO_LARGE'));
      }
      chunks.push(chunk);
    };
    const end = () => {
      try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { finish(payloadError(400, 'INVALID_JSON')); }
    };
    const aborted = () => finish(payloadError(400, 'CLIENT_DISCONNECTED'));
    const timer = setTimeout(() => {
      request.pause();
      finish(payloadError(408, 'BODY_TIMEOUT'));
    }, timeout);
    request.on('error', () => aborted());
    request.on('data', data);
    request.once('end', end);
    request.once('aborted', aborted);
  });
}

function validMessage(body) {
  return body && Object.keys(body).every(key => MESSAGE_FIELDS.has(key)) && validMailbox(body.from) && validMailbox(body.to) &&
    typeof body.subject === 'string' && body.subject.trim() && Buffer.byteLength(body.subject) <= 512 &&
    // Reject mail header controls without limiting the language used in the subject.
    ![...body.subject].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
    typeof body.text === 'string' && body.text.trim() && Buffer.byteLength(body.text) <= 12_288 &&
    (!Object.hasOwn(body, 'html') || (typeof body.html === 'string' && body.html.trim() && Buffer.byteLength(body.html) <= 12_288));
}

export async function startMailRelay({
  port, tls, clients, sender, log = logLine, bodyTimeout = BODY_TIMEOUT_MS, upstreamTimeout = UPSTREAM_TIMEOUT_MS,
}) {
  let active = 0;
  const server = createServer({ ...tls, minVersion: 'TLSv1.2', headersTimeout: 3000, connectionsCheckingInterval: 1000 }, async (request, response) => {
    const started = performance.now();
    const send = (status, outcome) => {
      log({ event: 'mail_relay_request', status, outcome, elapsed_ms: Math.round(performance.now() - started) });
      if (response.destroyed) return;
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
      response.end(JSON.stringify(status === 202 ? { status: 'accepted' } : { error: outcome }));
    };

    if (request.url !== '/send') return send(404, 'NOT_FOUND');
    if (request.method !== 'POST') return send(405, 'METHOD_NOT_ALLOWED');
    const from = resolveSender(request, clients);
    if (!from) return send(401, 'UNAUTHORIZED');
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? '')) return send(415, 'UNSUPPORTED_CONTENT_TYPE');
    if (Number(request.headers['content-length']) > MAX_BODY_BYTES) return send(413, 'BODY_TOO_LARGE');
    if (active >= MAX_IN_FLIGHT) return send(503, 'RELAY_BUSY');
    active++;
    try {
      let body;
      try { body = await readBody(request, bodyTimeout); }
      catch (error) { return send(error.status, error.code); }
      if (!validMessage(body)) return send(400, 'INVALID_MESSAGE');
      if (body.from !== from) return send(403, 'SENDER_NOT_ALLOWED');
      if (response.destroyed) return send(400, 'CLIENT_DISCONNECTED');

      const closed = new AbortController();
      const timeout = AbortSignal.timeout(upstreamTimeout);
      const disconnect = () => closed.abort();
      response.once('close', disconnect);
      try {
        await sender.send({ ...body, from }, AbortSignal.any([closed.signal, timeout]));
        return send(202, 'ACCEPTED');
      } catch (error) {
        if (closed.signal.aborted) return send(499, 'CLIENT_DISCONNECTED');
        if (timeout.aborted || error?.name === 'TimeoutError') return send(504, 'UPSTREAM_TIMEOUT');
        const status = error?.$metadata?.httpStatusCode;
        if (status >= 400 && status < 500 && status !== 429) return send(502, 'UPSTREAM_REJECTED');
        return send(503, 'UPSTREAM_UNAVAILABLE');
      } finally {
        response.off('close', disconnect);
      }
    } finally {
      active--;
    }
  });
  server.once('close', sender.close);
  server.maxConnections = 64;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const config = await relayConfig(process.env);
    const sender = createSesSender(config);
    await startMailRelay({ ...config, sender });
    logLine({ event: 'mail_relay_ready' });
  } catch {
    logLine({ event: 'mail_relay_startup_failed' });
    process.exitCode = 1;
  }
}
