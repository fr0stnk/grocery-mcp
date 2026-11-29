import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStores } from './config.js';
import { openDatabase, transaction } from './db/database.js';
import { clearSession, saveSession } from './db/sessions.js';
import { isolatedStoreEnvironment } from './pi-store-bindings.js';
import { LOGIN_OPERATIONS, LOGIN_VERSION, PERMIT_MS, proofHash, requireLoginVersion, SHUFERSAL, validGeneration, validHash } from './shufersal-login-contract.js';
import { jarExpiry, readCookieJar } from './shufersal-session.js';
import { bindingOf, checkBinding, routeError, validAccountId } from './store-routing-contract.js';

const payload = result => result?.content?.[0]?.text ?? '';
function signedIn(result) {
  try { return !result.isError && JSON.parse(payload(result)).signedIn === true; } catch { return false; }
}

export function createShufersalCandidate({ env = process.env, makeStores = createStores, now = Date.now, loginTimeoutMs = 50_000, readTimeoutMs = 15_000 } = {}) {
  return async ({ username, password }) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'grocery-shufersal-candidate-'));
    const file = path.join(folder, 'cookies.json');
    let adapter;
    const start = login => {
      const child = { ...isolatedStoreEnvironment(env, SHUFERSAL, folder), SHUFERSAL_COOKIE_FILE: file,
        SHUFERSAL_CHOICES_FILE: path.join(folder, 'choices.json'), SHUFERSAL_USER_DATA_DIR: path.join(folder, 'browser'),
        ...(login && { SHUFERSAL_PASSWORD_TOOL: '1' }) };
      [adapter] = makeStores(child);
      adapter.cwd = folder;
      adapter.quiet = true;
      adapter.connectTimeoutMs = 8_000;
      return adapter;
    };
    try {
      const reply = await start(true).callTool('login_with_password', { username, password }, loginTimeoutMs);
      if (!signedIn(reply)) {
        const reason = payload(reply);
        if (reply?.isError && /login form was accepted, but the session is not signed in/i.test(reason)) return { outcome: 'verification_failed' };
        return { outcome: reply?.isError && /did not accept the login|site refused the request|challenge page/i.test(reason) ? 'rejected' : 'unknown' };
      }
      await adapter.close();
      adapter = null;
      if (!readCookieJar(file)) return { outcome: 'verification_failed' };
      const probe = await start(false).callTool('status', {}, readTimeoutMs);
      const session = readCookieJar(file);
      const expiresAt = jarExpiry(session);
      if (!signedIn(probe) || !session || (expiresAt && !(Date.parse(expiresAt) > now()))) return { outcome: 'verification_failed' };
      return { outcome: 'connected', session, expiresAt };
    } catch {
      return { outcome: 'unknown' };
    } finally {
      try { await adapter?.close(); } finally { fs.rmSync(folder, { recursive: true, force: true }); }
    }
  };
}

function attempts(db, binding, worker, now) {
  const get = () => db.prepare('SELECT * FROM shufersal_login_attempts WHERE store_account_id=?').get(binding.id);
  const save = (generation, attemptHash, expiresAt, owner, outcome) => db.prepare(`INSERT INTO shufersal_login_attempts
    (store_account_id,generation,attempt_hash,expires_at,worker,outcome) VALUES (?,?,?,?,?,?) ON CONFLICT(store_account_id) DO UPDATE SET
    generation=excluded.generation, attempt_hash=excluded.attempt_hash, expires_at=excluded.expires_at, worker=excluded.worker, outcome=excluded.outcome`)
    .run(binding.id, generation, attemptHash, expiresAt, owner, outcome);
  const putOutcome = (row, outcome) => save(row.generation, null, null, null, outcome);
  const current = () => {
    const row = get();
    if (row?.outcome === 'running' && row.worker !== worker) putOutcome(row, 'unknown');
    else if (['running', 'pending'].includes(row?.outcome) && !(row.expires_at > now())) putOutcome(row, 'expired');
    else return row;
    return get();
  };
  const receipt = () => {
    const row = current();
    const active = db.prepare('SELECT status, session_enc IS NOT NULL AS saved, expires_at FROM store_accounts WHERE id=?').get(binding.id);
    const connected = Boolean(active.saved && ['connected', 'expiring'].includes(active.status) &&
      (!active.expires_at || Date.parse(active.expires_at) > now()));
    return { loginVersion: LOGIN_VERSION, storeAccountId: binding.id, generation: row?.generation ?? 0,
      outcome: row?.outcome ?? (connected ? 'connected' : 'disconnected'), connected, expiresAt: active.expires_at };
  };
  return { get, save, current, putOutcome, receipt };
}

export function createPiShufersal({ bindings, vault, requestSentinel, candidate = createShufersalCandidate(), now = Date.now }) {
  const worker = randomUUID();
  let active = 0;

  async function target(id, projected, run) {
    if (!validAccountId(id) || bindings.legacy.some(binding => binding.id === id)) throw routeError('FORBIDDEN');
    const { accountDb } = bindings.paths(id);
    if (!fs.existsSync(accountDb)) throw routeError('ACCOUNT_UNAVAILABLE', id);
    const db = await openDatabase(accountDb);
    try {
      const row = db.prepare('SELECT owner_user_id,store FROM store_accounts WHERE id=?').get(id);
      if (row?.store !== SHUFERSAL) throw routeError('FORBIDDEN');
      const binding = bindingOf({ id, store: row.store, ownerId: row.owner_user_id });
      if (projected && projected.revision !== binding.revision) throw routeError('ACCOUNT_BINDING_MISMATCH', id);
      return await run(db, binding, attempts(db, binding, worker, now));
    } finally { db.close(); }
  }

  async function control(action, { binding: input, loginVersion, generation, attemptHash, expiresAt }) {
    const binding = checkBinding(input);
    requireLoginVersion(loginVersion, binding.id);
    if (binding.store !== SHUFERSAL || bindings.legacy.some(row => row.id === binding.id)) throw routeError('FORBIDDEN');
    if (action !== 'status' && !validGeneration(generation)) throw routeError('INVALID_ARGUMENT', binding.id);
    if (action === 'begin' && (!validHash(attemptHash) || !Number.isSafeInteger(expiresAt) || expiresAt <= now() || expiresAt > now() + PERMIT_MS + 30_000)) {
      throw routeError('LOGIN_SUPERSEDED', binding.id);
    }
    if (action !== 'status') await bindings.bind(binding);
    return target(binding.id, binding, async (db, _binding, login) => {
      if (action === 'status') return transaction(db, login.receipt);
      const status = transaction(db, () => {
        const prior = login.current();
        if (generation < (prior?.generation ?? 0)) throw routeError('LOGIN_SUPERSEDED', binding.id);
        if (prior?.generation === generation) return login.receipt();
        if (action === 'disconnect') {
          clearSession(db, binding.id, { now: now() });
          db.prepare('UPDATE store_accounts SET expires_at=NULL, last_verified_at=NULL WHERE id=?').run(binding.id);
          login.save(generation, null, null, null, 'disconnected');
        } else login.save(generation, attemptHash, expiresAt, null, 'pending');
        return login.receipt();
      });
      if (action === 'disconnect' && status.outcome === 'disconnected') await bindings.invalidateShufersal(binding.id);
      return status;
    });
  }

  async function authorize(binding, proof) {
    const allowed = await requestSentinel({ op: LOGIN_OPERATIONS.authorize, loginVersion: LOGIN_VERSION, binding, ...proof });
    if (allowed?.allowed !== true) throw routeError('FORBIDDEN');
  }

  async function submit({ id, attempt, browser, username, password }) {
    if (active >= 2) throw routeError('ACCOUNT_UNAVAILABLE', id);
    active++;
    try {
      await target(id, null, async (db, binding, login) => {
        const hash = proofHash('attempt', attempt);
        const pending = () => {
          const row = login.current();
          if (row?.outcome !== 'pending' || row.attempt_hash !== hash) throw routeError('LOGIN_SUPERSEDED', id);
          return row;
        };
        const row = transaction(db, pending);
        const proof = { generation: row.generation, attemptHash: hash, browserHash: proofHash('browser', browser) };
        await authorize(binding, proof);
        transaction(db, () => {
          pending();
          login.save(row.generation, hash, row.expires_at, worker, 'running');
        });

        let result;
        try {
          result = await candidate({ username, password });
          if (result.outcome === 'connected') await authorize(binding, proof);
        } catch { result = { outcome: 'unknown' }; }
        const finish = transaction(db, () => {
          const current = login.current();
          if (current?.generation !== row.generation || current.worker !== worker || current.outcome !== 'running') return false;
          if (result.outcome === 'connected') saveSession(db, vault, id, result.session, { expiresAt: result.expiresAt, now: now() });
          login.putOutcome(current, result.outcome);
          return result.outcome === 'connected';
        });
        if (finish) await bindings.invalidateShufersal(id);
      });
    } finally { active--; }
  }

  const operations = new Map(['begin', 'status', 'disconnect'].map(action => [LOGIN_OPERATIONS[action], request => control(action, request)]));
  return { operations, submit };
}
