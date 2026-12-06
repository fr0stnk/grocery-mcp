import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { databaseFile, migrate, transaction } from '../db/database.js';
import { registrationDigest, registrationEmail, validPocketCode, validRegistrationToken } from '../db/public-registration.js';
import { createRegistrationCleanup } from './registration-cleanup-broker.js';
import { registrationSocket } from './registration-services.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const cooldown = 21 * 60_000;
const journalMigrations = [{
  version: 1, name: 'provisioning ownership',
  sql: `CREATE TABLE enrollments (
    subject TEXT PRIMARY KEY, email_hash TEXT UNIQUE NOT NULL, username TEXT UNIQUE NOT NULL,
    attempt_hash TEXT UNIQUE NOT NULL, started_at INTEGER NOT NULL
  )`,
}, {
  version: 2, name: 'resumable Pocket ID enrollment cleanup',
  sql: `ALTER TABLE enrollments ADD COLUMN cleanup_started_at INTEGER;
        ALTER TABLE enrollments ADD COLUMN cleanup_completed_at INTEGER;`,
}];

async function jsonBody(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 512) return null;
  }
  try { return JSON.parse(body); }
  catch { return null; }
}

function lookupEnrollment(file, attempt, now) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=1000');
    return db.prepare(`SELECT provider_subject, email_hash FROM public_registrations
      WHERE browser_hash=? AND phase='provisioning' AND attempted=1 AND cleanup_started_at IS NULL AND expires_at>?`).get(attempt, now);
  } finally {
    db.close();
  }
}

function claimEnrollment(journal, subject, emailHash, attempt, now) {
  return transaction(journal, () => {
    const previous = journal.prepare('SELECT * FROM enrollments WHERE subject=?').get(subject);
    if (previous) {
      if (previous.cleanup_started_at !== null || previous.email_hash !== emailHash || previous.attempt_hash === attempt || previous.started_at > now - cooldown) return null;
      journal.prepare('UPDATE enrollments SET attempt_hash=?, started_at=? WHERE subject=?').run(attempt, now, subject);
      return { username: previous.username, recover: true };
    }
    const username = 'grocery-' + randomBytes(16).toString('hex');
    const inserted = journal.prepare('INSERT OR IGNORE INTO enrollments (subject, email_hash, username, attempt_hash, started_at) VALUES (?, ?, ?, ?, ?)').run(subject, emailHash, username, attempt, now);
    return inserted.changes === 1 ? { username, recover: false } : null;
  });
}

function pocketRequests(issuer, key, fetcher) {
  return (resource, body, method = body ? 'POST' : 'GET') => fetcher(new URL('/api/users' + resource, issuer), {
    redirect: 'error', signal: AbortSignal.timeout(8000), headers: { 'x-api-key': key, 'content-type': 'application/json' },
    method, ...(body && { body: JSON.stringify(body) }),
  });
}

function createPocketProvision(request, group) {
  const result = async (response, expected) => {
    if (response.status === expected) return response.json();
    await response.body?.cancel();
    return null;
  };
  return async (subject, email, { username, recover }) => {
    let user;
    if (recover) {
      const found = await request('/' + subject);
      if (found.status === 200) user = await result(found, 200);
      else {
        await found.body?.cancel();
        if (found.status !== 404) return null;
      }
    }
    if (!user) user = await result(await request('', {
      id: subject, username, email, emailVerified: true, isAdmin: false, disabled: false, userGroupIds: [group],
    }), 201);
    if (user?.id !== subject || user.username !== username || user.email?.toLowerCase() !== email || user.emailVerified !== true ||
        user.isAdmin !== false || user.disabled !== false || user.userGroups?.length !== 1 || user.userGroups[0]?.id !== group) return null;
    const reply = await result(await request(`/${subject}/one-time-access-token`, { ttl: '20m', groceryEnrollment: true }), 201);
    return reply?.groceryEnrollment === true && validPocketCode(reply.token) ? reply.token : null;
  };
}

export async function startRegistrationProvisioner(env = process.env, { now = Date.now, fetcher = fetch } = {}) {
  const upstream = URL.parse(env.GROCERY_REGISTRATION_POCKET_ID_ADMIN ?? '');
  const group = env.GROCERY_REGISTRATION_POCKET_ID_GROUP;
  const keyFile = env.GROCERY_REGISTRATION_POCKET_ID_KEY_FILE;
  const hashKey = Buffer.from(env.GROCERY_REGISTRATION_HASH_KEY ?? '', 'base64');
  const socket = env.GROCERY_REGISTRATION_SOCKET ?? registrationSocket;
  const journalFile = env.GROCERY_REGISTRATION_JOURNAL ?? '/data/grocery-registration-store/enrollments.db';
  if (upstream?.protocol !== 'http:' || upstream.hostname !== '127.0.0.1' || !upstream.port ||
      upstream.pathname !== '/' || upstream.search || upstream.hash || upstream.username || upstream.password ||
      !uuid.test(group ?? '') || hashKey.length !== 32 ||
      ![keyFile, socket, journalFile].every(value => value && path.isAbsolute(value))) {
    throw new Error('The provisioner requires a loopback admin upstream, fixed group, secret file, hash key and private storage paths');
  }
  const key = (await readFile(keyFile, 'utf8')).trim();
  if (!key || /\s/.test(key)) throw new Error('The provisioner key file is invalid');

  await mkdir(path.dirname(journalFile), { recursive: true, mode: 0o700 });
  const journal = new DatabaseSync(journalFile);
  const centralFile = databaseFile(env);
  const publicIssuer = URL.parse(env.GROCERY_CUTOVER_ISSUER ?? '');
  const issuer = publicIssuer?.protocol === 'https:' && !publicIssuer.username && !publicIssuer.password &&
    !publicIssuer.search && !publicIssuer.hash ? publicIssuer.href : null;
  const pocket = pocketRequests(upstream, key, fetcher);
  const provision = createPocketProvision(pocket, group);
  const activeSubjects = new Set();
  let running = 0;
  try {
    await chmod(journalFile, 0o600);
    journal.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000');
    migrate(journal, journalMigrations);
    const reconcile = createRegistrationCleanup({ centralFile, issuer, group, hashKey, journal, request: pocket, now, activeSubjects });
    const server = http.createServer({ requestTimeout: 10_000, headersTimeout: 5000 }, async (request, response) => {
      const send = (status, data) => {
        response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json' });
        response.end(status === 204 ? undefined : JSON.stringify(data ?? { error: 'REGISTRATION_UNAVAILABLE' }));
      };
      if (request.method !== 'POST' || !['/provision', '/maintenance'].includes(request.url)) return send(404);
      if (request.headers['content-type'] !== 'application/json') return send(415);
      if (running >= 8) return send(503);
      running++;
      try {
        const input = await jsonBody(request);
        if (request.url === '/maintenance') {
          if (!input || Object.keys(input).length !== 1 || (input.subject !== null && !uuid.test(input.subject ?? ''))) return send(400);
          return send(await reconcile(input.subject));
        }
        if (!input || Object.keys(input).length !== 2 || !validRegistrationToken(input.browser) || typeof input.email !== 'string' ||
            registrationEmail(input.email) !== input.email) return send(400);
        const attempt = registrationDigest(hashKey, 'browser', input.browser);
        const emailHash = registrationDigest(hashKey, 'email', input.email);
        const row = lookupEnrollment(centralFile, attempt, now());
        if (!row || row.email_hash !== emailHash || !uuid.test(row.provider_subject)) return send(403);
        const { provider_subject: subject } = row;
        if (activeSubjects.has(subject)) return send(409);
        const claim = claimEnrollment(journal, subject, emailHash, attempt, now());
        if (!claim) return send(409);
        activeSubjects.add(subject);
        try {
          const code = await provision(subject, input.email, claim);
          return code ? send(200, { code }) : send(503);
        } finally { activeSubjects.delete(subject); }
      } catch {
        return send(503);
      } finally {
        running--;
      }
    });
    await mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
    await rm(socket, { force: true });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, resolve);
    });
    try { await chmod(socket, 0o600); }
    catch (error) {
      await new Promise(resolve => server.close(resolve));
      throw error;
    }
    server.on('close', () => journal.close());
    return server;
  } catch (error) {
    journal.close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startRegistrationProvisioner().catch(() => {
    console.error('Registration provisioner failed to start.');
    process.exitCode = 1;
  });
}
