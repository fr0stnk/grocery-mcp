import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { listenPort, tailnetAddress } from './catalog-rpc.js';
import { StoreError } from './normalize.js';
import { routeError, routingErrors, validAccountId } from './store-routing-contract.js';
import { BUILD } from './version.js';

const ENDPOINT = '/peer/v1';
const LIMIT = 4 * 1024 * 1024;
const fingerprint = value => value?.replaceAll(':', '').trim().toLowerCase();

export function readPeerConfig(env, role) {
  const dir = env.GROCERY_PEER_TLS_DIR;
  if (!dir) return null;
  const pi = tailnetAddress(env.GROCERY_PI_ADDRESS);
  const sentinel = tailnetAddress(env.GROCERY_SENTINEL_ADDRESS);
  if (pi === sentinel) throw new Error('Peer addresses must differ');
  const read = file => fs.readFileSync(path.join(dir, file));
  const peerFingerprint = fingerprint(read('peer.sha256').toString());
  if (!/^[0-9a-f]{64}$/.test(peerFingerprint)) throw new Error('Invalid peer certificate fingerprint');
  const piPort = listenPort(env.GROCERY_PI_PEER_PORT);
  const sentinelPort = listenPort(env.GROCERY_SENTINEL_PEER_PORT);
  return {
    host: role === 'pi' ? pi : sentinel,
    port: role === 'pi' ? piPort : sentinelPort,
    peer: role === 'pi' ? sentinel : pi,
    remotePort: role === 'pi' ? sentinelPort : piPort,
    ca: read('ca.pem'), cert: read('cert.pem'), key: read('key.pem'), peerFingerprint,
  };
}

async function json(stream) {
  let size = 0;
  const parts = [];
  for await (const part of stream) {
    size += part.length;
    if (size > LIMIT) throw new Error('Peer payload exceeds limit');
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts));
}

function reply(res, status, value) {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > LIMIT) return reply(res, 502, { error: 'PEER_UNAVAILABLE' });
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(body);
}

export function startPeer({ host, port, peer, ca, cert, key, peerFingerprint }, dispatch) {
  let active = 0;
  const server = https.createServer({
    ca, cert, key, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3',
    requestTimeout: 12_000, headersTimeout: 10_000, connectionsCheckingInterval: 1_000,
  }, async (req, res) => {
    if (req.socket.remoteAddress !== peer || fingerprint(req.socket.getPeerCertificate()?.fingerprint256) !== peerFingerprint) {
      return reply(res, 403, { error: 'FORBIDDEN' });
    }
    if (req.url === '/health' && req.method === 'GET') return reply(res, 200, { ok: true, commit: BUILD.commit });
    if (req.url !== ENDPOINT || req.method !== 'POST') return reply(res, 404, { error: 'NOT_FOUND' });
    if (active >= 80) return reply(res, 503, { error: 'PEER_UNAVAILABLE' });
    active++;
    try {
      let request;
      try {
        request = await json(req);
      } catch {
        return reply(res, 400, { error: 'INVALID_ARGUMENT' });
      }
      // Await an in-flight write even if its caller loses the connection.
      const result = await dispatch(request);
      return reply(res, 200, { result });
    } catch (error) {
      if (error instanceof StoreError && Object.hasOwn(routingErrors, error.code)) {
        return reply(res, routingErrors[error.code][0], { error: error.code,
          ...(validAccountId(error.storeAccountId) && { storeAccountId: error.storeAccountId }) });
      }
      return reply(res, 503, { error: 'PEER_UNAVAILABLE' });
    } finally {
      active--;
    }
  });
  server.maxConnections = 128;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

export function createPeerClient({ peer, remotePort, ca, cert, key, peerFingerprint, timeoutMs = 125_000 }) {
  const agent = new https.Agent({ keepAlive: true, maxSockets: 32, maxCachedSessions: 0 });
  return (request, { timeoutMs: callTimeout = timeoutMs } = {}) => new Promise((resolve, reject) => {
    const unavailable = () => new StoreError('The remote peer did not confirm this request. Retry a keyed write only with the same key and arguments. Inspect the cart before retrying an unkeyed write.', 'PEER_UNAVAILABLE');
    const body = JSON.stringify(request);
    const req = https.request({
      host: peer, port: remotePort, path: ENDPOINT, method: 'POST', ca, cert, key, agent,
      minVersion: 'TLSv1.3', rejectUnauthorized: true, signal: AbortSignal.timeout(callTimeout),
      // A fingerprint pins the service even if the private CA has other leaf certificates.
      checkServerIdentity: (_host, cert) => fingerprint(cert.fingerprint256) === peerFingerprint
        ? undefined : new Error('Unexpected peer certificate'),
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, async res => {
      try {
        const value = await json(res);
        if (res.statusCode === 200 && Object.hasOwn(value, 'result')) return resolve(value.result);
        if (Object.hasOwn(routingErrors, value.error) && res.statusCode === routingErrors[value.error][0]) {
          return reject(routeError(value.error, value.storeAccountId));
        }
      } catch {
        // The writer might already have committed when a reply is truncated.
      }
      reject(unavailable());
    });
    req.on('error', () => reject(unavailable()));
    req.end(body);
  });
}
