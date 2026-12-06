import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { hasCentralWriteGuard } from '../db/central-write-guard.js';
import { databaseFile, openDatabase, transaction } from '../db/database.js';
import { REGISTRATION_CLEANUP_GRACE } from '../db/public-registration.js';
import { registrationSocket } from './registration-services.js';

const cleanupDeadline = 24 * 60 * 60_000;
const interval = 5 * 60_000;
const log = record => console.warn(JSON.stringify(record));

function requestCleanup(socketPath, subject) {
  return new Promise(resolve => {
    const body = JSON.stringify({ subject });
    const request = http.request({
      socketPath, path: '/maintenance', method: 'POST', agent: false, signal: AbortSignal.timeout(27_000),
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, response => {
      response.on('error', () => resolve(false));
      response.resume();
      resolve(response.statusCode === 204);
    });
    request.once('error', () => resolve(false));
    request.end(body);
  });
}

export function createRegistrationMaintenance(db, { reconcile, now = Date.now, report = log } = {}) {
  const removeExpired = db.prepare('DELETE FROM public_registrations WHERE attempted=0 AND expires_at<=?');
  const redact = db.prepare(`UPDATE public_registrations SET email_enc=NULL, code_hash=NULL, confirmation_link_hash=NULL, browser_hash=NULL
    WHERE attempted=1 AND expires_at<=? AND (email_enc IS NOT NULL OR code_hash IS NOT NULL OR confirmation_link_hash IS NOT NULL OR browser_hash IS NOT NULL)`);
  const candidates = db.prepare(`SELECT provider_subject AS subject FROM public_registrations
    WHERE attempted=1 AND expires_at<=? AND coalesce(first_attempt_expires_at, expires_at)<=?
    ORDER BY coalesce(cleanup_checked_at, 0), coalesce(first_attempt_expires_at, expires_at) LIMIT 16`);
  const claim = db.prepare(`UPDATE public_registrations SET cleanup_started_at=coalesce(cleanup_started_at, ?), cleanup_checked_at=?
    WHERE provider_subject=?`);
  const finalized = db.prepare('DELETE FROM public_registrations WHERE provider_subject=? AND cleanup_started_at IS NOT NULL');
  const overdue = db.prepare(`SELECT count(*) AS total FROM public_registrations
    WHERE attempted=1 AND coalesce(first_attempt_expires_at, expires_at)<=?`);

  return async () => {
    const at = now();
    const subjects = transaction(db, () => {
      removeExpired.run(at);
      redact.run(at);
      const queued = candidates.all(at, at - REGISTRATION_CLEANUP_GRACE);
      for (const { subject } of queued) claim.run(at, at, subject);
      return queued;
    });
    // The broker can independently prune its journal entries for users already bound in Grocery.
    await reconcile(null);
    for (const { subject } of subjects) {
      if (await reconcile(subject)) finalized.run(subject);
    }
    const count = overdue.get(now() - cleanupDeadline).total;
    if (count) report({ event: 'registration_cleanup_overdue', count });
  };
}

async function start(env) {
  const socket = env.GROCERY_REGISTRATION_SOCKET ?? registrationSocket;
  if (!path.isAbsolute(socket)) throw new Error('The maintenance socket path must be absolute.');
  const db = await openDatabase(databaseFile(env));
  if (hasCentralWriteGuard(db)) {
    db.close();
    throw new Error('Registration maintenance requires writable central data on Sentinel.');
  }
  const sweep = createRegistrationMaintenance(db, { reconcile: subject => requestCleanup(socket, subject) });
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await sweep(); }
    catch { log({ event: 'registration_cleanup_failed' }); }
    finally { running = false; }
  };
  setInterval(tick, interval);
  void tick();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start(process.env).catch(() => {
    console.error('Registration maintenance failed to start.');
    process.exitCode = 1;
  });
}
