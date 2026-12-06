import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { createChallenge, randomInt, verifySolution } from 'altcha-lib';
import { deriveKey } from 'altcha-lib/algorithms/pbkdf2';
import { transaction } from '../db/database.js';
import { registrationDigest } from '../db/public-registration.js';

export const REGISTRATION_PREFIX = '/account/register';
const endpoint = REGISTRATION_PREFIX + '/assets/';
const CONTENT = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};
const implementations = {
  'bootstrap.js': new URL('./registration-widget.js', import.meta.url),
  'confirm.js': new URL('./registration-confirm.js', import.meta.url),
  'handoff.js': new URL('./registration-handoff.js', import.meta.url),
  'altcha.js': import.meta.resolve('altcha/external'),
  'worker.js': import.meta.resolve('altcha/workers/pbkdf2'),
  'altcha.css': import.meta.resolve('altcha/altcha.css'),
};
const ALGORITHM = 'PBKDF2/SHA-256';
const COST = 1000;
const MAX_COUNTER = 2000;
const AGE = 300_000;
const LIMITS = {
  challenge: { count: 12, ms: 60_000 },
  request: { count: 8, ms: 600_000 },
  confirm: { count: 10, ms: 600_000 },
  continue: { count: 8, ms: 600_000 },
  login: { count: 24, ms: 600_000 },
};
const hex = /^[0-9a-f]{64}$/;
const ingressToken = /^[A-Za-z0-9_-]{32,128}$/;
const digestSecret = value => createHash('sha256').update(value).digest();
export const REGISTRATION_PAGE_CSP = "script-src 'self'; connect-src 'self'; worker-src 'self'";

function validatedIp(input) {
  if (typeof input !== 'string' || /[%\s]/.test(input) || !isIP(input)) return null;
  if (isIP(input) === 4) return input;
  const canonical = new URL(`http://[${input}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(canonical);
  if (!mapped) return canonical;
  return mapped.slice(1).flatMap(word => {
    const n = parseInt(word, 16);
    return [n >> 8, n & 255];
  }).join('.');
}

export function clientRegistrationIp(request, ingress) {
  const local = validatedIp(request.socket.remoteAddress);
  if (!ingress) return local;
  if (local !== '127.0.0.1' && local !== '::1') return null;
  const keys = request.headersDistinct['x-grocery-ingress'];
  if (keys?.length !== 1 || !ingressToken.test(keys[0]) || !timingSafeEqual(ingress, digestSecret(keys[0]))) return null;
  const supplied = request.headersDistinct['x-grocery-client-ip'];
  return supplied?.length === 1 ? validatedIp(supplied[0]) : null;
}

function ipBucket(ip) {
  if (!ip.includes(':')) return ip;
  const [before, after] = ip.split('::');
  const first = before ? before.split(':') : [];
  const last = after ? after.split(':') : [];
  return [...first, ...Array(8 - first.length - last.length).fill('0'), ...last].slice(0, 4).join(':') + '/64';
}

function readPayload(encoded) {
  if (typeof encoded !== 'string' || !encoded || encoded.length > 3072 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  try {
    const { challenge, solution } = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    const p = challenge?.parameters;
    if (p?.algorithm !== ALGORITHM || p.cost !== COST || p.keyLength !== 32 ||
        !Number.isSafeInteger(p.expiresAt) || typeof challenge.signature !== 'string' || !hex.test(challenge.signature) ||
        typeof p.keySignature !== 'string' || !hex.test(p.keySignature) ||
        !Number.isInteger(solution?.counter) || solution.counter < 0 || solution.counter >= MAX_COUNTER ||
        typeof solution.derivedKey !== 'string' || !hex.test(solution.derivedKey)) return null;
    return { challenge, solution };
  } catch {
    return null;
  }
}

export function createRegistrationProtection(db, { hashKey, now, trustProxy, ingressKeyFile }) {
  let ingress = null;
  if (trustProxy) {
    try {
      if (!isAbsolute(ingressKeyFile)) throw new Error();
      const key = readFileSync(ingressKeyFile, 'utf8').trim();
      if (!ingressToken.test(key)) throw new Error();
      ingress = digestSecret(key);
    } catch {
      throw new Error('Public registration requires a readable GROCERY_REGISTRATION_INGRESS_KEY_FILE');
    }
  }
  hashKey ??= ingress ?? randomBytes(32);
  const assets = new Map(Object.entries(implementations).map(([name, location]) =>
    [endpoint + name, { type: CONTENT[name.slice(name.lastIndexOf('.'))], body: readFileSync(new URL(location)) }]));
  const hmacSignatureSecret = registrationDigest(hashKey, 'altcha', 'challenge');
  const hmacKeySignatureSecret = registrationDigest(hashKey, 'altcha', 'derived-key');
  const access = db.prepare('SELECT count(*) AS n FROM public_registration_limits WHERE scope=?');
  const expire = db.prepare('DELETE FROM public_registration_limits WHERE expires_at<=?');
  const record = db.prepare('INSERT INTO public_registration_limits VALUES (?, ?)');
  const clearConsumed = db.prepare('DELETE FROM public_registration_proofs WHERE expires_at<=?');
  const consume = db.prepare('INSERT OR IGNORE INTO public_registration_proofs VALUES (?, ?)');

  function allow(phase, request) {
    const ip = clientRegistrationIp(request, ingress);
    if (!ip) return false;
    const time = now();
    const scope = registrationDigest(hashKey, 'registration-ip:' + phase, ipBucket(ip));
    return transaction(db, () => {
      expire.run(time);
      const limit = LIMITS[phase];
      if (access.get(scope).n >= limit.count || (phase === 'challenge' && access.get('challenge-global').n >= 300)) return false;
      record.run(scope, time + limit.ms);
      if (phase === 'challenge') record.run('challenge-global', time + limit.ms);
      return true;
    });
  }

  return {
    assets,
    allow,
    challenge() {
      return createChallenge({
        algorithm: ALGORITHM, cost: COST, deriveKey, counter: randomInt(1000, MAX_COUNTER),
        hmacSignatureSecret, hmacKeySignatureSecret, expiresAt: new Date(now() + AGE),
      });
    },
    async verify(encoded) {
      const payload = readPayload(encoded);
      if (!payload) return false;
      const expiresAt = payload.challenge.parameters.expiresAt * 1000;
      if (expiresAt <= now()) return false;
      const digest = registrationDigest(hashKey, 'registration-proof', payload.challenge.signature);
      try {
        const { verified } = await verifySolution({ ...payload, deriveKey, hmacSignatureSecret, hmacKeySignatureSecret });
        if (!verified || expiresAt <= now()) return false;
        return transaction(db, () => {
          const time = now();
          if (expiresAt <= time) return false;
          clearConsumed.run(time);
          return consume.run(digest, expiresAt).changes === 1;
        });
      } catch {
        return false;
      }
    },
  };
}
