import { randomBytes, randomUUID } from 'node:crypto';
import { transaction } from './db/database.js';
import { LOGIN_OPERATIONS, LOGIN_OUTCOMES, LOGIN_VERSION, PERMIT_MS, proofHash, requireLoginVersion, SHUFERSAL,
  validGeneration, validHash } from './shufersal-login-contract.js';
import { bindingOf, checkBinding, requireRoutingVersion, routeError, STORE_ROUTING_VERSION, validAccountId } from './store-routing-contract.js';

function ownership(db) {
  const byUser = db.prepare(`SELECT p.*, a.status, u.disabled_at,
      EXISTS(SELECT 1 FROM store_access x WHERE x.store_account_id = a.id AND x.user_id = p.user_id AND x.role = 'owner') AS owner_grant
    FROM personal_shufersal p JOIN users u ON u.id = p.user_id JOIN store_accounts a ON a.id = p.store_account_id
    WHERE p.user_id = ? AND a.owner_user_id = p.user_id AND a.store = 'shufersal'`);
  return userId => {
    const row = byUser.get(userId);
    if (row && (row.disabled_at || (row.granted && !row.owner_grant))) throw routeError('FORBIDDEN');
    return row;
  };
}

export function createShufersalPermitVerifier(db, now = Date.now) {
  const owned = ownership(db);
  return request => {
    const { loginVersion, generation, attemptHash, browserHash, binding: projected } = request;
    const binding = checkBinding(projected);
    requireLoginVersion(loginVersion, binding.id);
    if (binding.store !== SHUFERSAL || !validGeneration(generation) || !validHash(attemptHash) || !validHash(browserHash)) {
      throw routeError('FORBIDDEN');
    }
    const row = owned(binding.ownerId);
    if (!row || row.store_account_id !== binding.id || row.generation !== generation || row.disconnect_pending ||
        row.attempt_hash !== attemptHash || row.browser_hash !== browserHash || !(row.permit_until > now())) throw routeError('FORBIDDEN');
    return { allowed: true };
  };
}

const bindingFor = row => bindingOf({ id: row.store_account_id, store: SHUFERSAL, ownerId: row.user_id });

export function createSentinelShufersal({ db, requestPi, now = Date.now }) {
  const owned = ownership(db);
  const canAdopt = db.prepare(`SELECT 1 FROM store_accounts a JOIN store_access x ON x.store_account_id = a.id
    WHERE a.id = ? AND a.store = 'shufersal' AND a.owner_user_id = ? AND x.user_id = a.owner_user_id AND x.role = 'owner'`);
  const revoke = db.prepare('UPDATE personal_shufersal SET attempt_hash=NULL, browser_hash=NULL, permit_until=NULL WHERE browser_hash=?');

  function account(userId, expectedId, required = true) {
    const row = owned(userId);
    if ((required && !row) || (expectedId !== undefined && row?.store_account_id !== expectedId)) throw routeError('FORBIDDEN');
    return row;
  }

  async function askPi(action, row, extra = {}, options) {
    const binding = bindingFor(row);
    const response = await requestPi({ op: LOGIN_OPERATIONS[action], loginVersion: LOGIN_VERSION, binding, ...extra }, options);
    requireLoginVersion(response?.loginVersion, binding.id);
    if (response.storeAccountId !== binding.id || !Number.isSafeInteger(response.generation) || response.generation < 0 ||
        !LOGIN_OUTCOMES.has(response.outcome) || typeof response.connected !== 'boolean' ||
        (response.expiresAt !== null && !(typeof response.expiresAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(response.expiresAt) &&
          Number.isFinite(Date.parse(response.expiresAt))))) throw routeError('ACCOUNT_PROTOCOL_MISMATCH', binding.id);
    return { storeAccountId: binding.id, generation: response.generation, outcome: response.outcome,
      connected: response.connected, expiresAt: response.expiresAt };
  }

  function project(userId, row, status) {
    return transaction(db, () => {
      const current = account(userId, row.store_account_id);
      if (current.generation !== row.generation || status.generation !== row.generation) {
        return { storeAccountId: current.store_account_id, outcome: 'unknown', connected: current.status === 'connected' };
      }
      const at = new Date(now()).toISOString();
      if (status.outcome === 'connected' && !current.disconnect_pending) {
        if (!current.granted) {
          db.prepare(`INSERT INTO store_access (store_account_id,user_id,role,created_at) VALUES (?,?,'owner',?)`).run(row.store_account_id, userId, at);
          db.prepare('UPDATE personal_shufersal SET granted=1 WHERE store_account_id=?').run(row.store_account_id);
          db.prepare(`INSERT OR IGNORE INTO store_account_selections (user_id,store,store_account_id) VALUES (?,'shufersal',?)`).run(userId, row.store_account_id);
        }
        db.prepare(`UPDATE store_accounts SET status=?, expires_at=?, last_verified_at=?, updated_at=? WHERE id=?`)
          .run(status.connected ? 'connected' : 'expired', status.expiresAt, at, at, row.store_account_id);
      }
      if (status.outcome === 'disconnected' && current.disconnect_pending) {
        db.prepare('UPDATE personal_shufersal SET disconnect_pending=0 WHERE store_account_id=?').run(row.store_account_id);
      }
      return status;
    });
  }

  async function status(userId, options) {
    const row = account(userId, undefined, false);
    if (!row) return { outcome: 'disconnected', connected: false };
    try {
      const result = row.disconnect_pending ? await askPi('disconnect', row, { generation: row.generation }, options) : await askPi('status', row, {}, options);
      if (row.disconnect_pending && (result.generation !== row.generation || result.outcome !== 'disconnected' || result.connected)) {
        return { storeAccountId: row.store_account_id, outcome: 'disconnect_pending', connected: false };
      }
      return project(userId, row, result);
    } catch (error) {
      if (error.code === 'FORBIDDEN') throw error;
      return { storeAccountId: row.store_account_id, outcome: row.disconnect_pending ? 'disconnect_pending' : 'unknown', connected: row.status === 'connected' };
    }
  }

  async function begin(userId, expectedId, browser, browserExpires) {
    const existing = owned(userId);
    if (expectedId !== undefined && !validAccountId(expectedId)) throw routeError('INVALID_ARGUMENT');
    if (existing && expectedId !== undefined) account(userId, expectedId);
    if (!existing && expectedId !== undefined) {
      if (!canAdopt.get(expectedId, userId)) throw routeError('FORBIDDEN');
      const registry = await requestPi({ op: 'account_bindings', routingVersion: STORE_ROUTING_VERSION });
      requireRoutingVersion(registry?.routingVersion, expectedId);
      if (!Array.isArray(registry.legacy) || registry.legacy.some(binding => checkBinding(binding).id === expectedId)) throw routeError('FORBIDDEN');
    }
    if (existing?.disconnect_pending) await status(userId);
    const attempt = randomBytes(32).toString('base64url');
    const attemptHash = proofHash('attempt', attempt);
    const expiresAt = Math.min(browserExpires, now() + PERMIT_MS);
    const row = transaction(db, () => {
      if (!(expiresAt > now()) || !db.prepare('SELECT 1 FROM users WHERE id=? AND disabled_at IS NULL').get(userId)) throw routeError('FORBIDDEN');
      let current = owned(userId);
      if (!current) {
        const id = expectedId ?? randomUUID();
        if (expectedId !== undefined) {
          if (!canAdopt.get(id, userId)) throw routeError('FORBIDDEN');
        } else {
          const at = new Date(now()).toISOString();
          db.prepare(`INSERT INTO store_accounts (id,store,owner_user_id,status,created_at,updated_at) VALUES (?,'shufersal',?,'disconnected',?,?)`)
            .run(id, userId, at, at);
        }
        db.prepare('INSERT INTO personal_shufersal (store_account_id,user_id,granted) VALUES (?,?,?)').run(id, userId, Number(expectedId !== undefined));
        current = owned(userId);
      }
      if (expectedId !== undefined && current.store_account_id !== expectedId) throw routeError('FORBIDDEN');
      if (current.disconnect_pending) throw routeError('ACCOUNT_UNAVAILABLE', current.store_account_id);
      db.prepare(`UPDATE personal_shufersal SET generation=generation+1, attempt_hash=?, browser_hash=?, permit_until=? WHERE user_id=?`)
        .run(attemptHash, proofHash('browser', browser), expiresAt, userId);
      return owned(userId);
    });
    const result = await askPi('begin', row, { generation: row.generation, attemptHash, expiresAt });
    if (result.generation !== row.generation || result.outcome !== 'pending' || account(userId, row.store_account_id).attempt_hash !== attemptHash) {
      throw routeError('LOGIN_SUPERSEDED', row.store_account_id);
    }
    return { storeAccountId: row.store_account_id, attempt };
  }

  async function disconnect(userId, expectedId) {
    if (!validAccountId(expectedId)) throw routeError('INVALID_ARGUMENT');
    transaction(db, () => {
      const row = account(userId, expectedId);
      if (row.disconnect_pending) return;
      db.prepare(`UPDATE personal_shufersal SET generation=generation+1, disconnect_pending=1,
        attempt_hash=NULL, browser_hash=NULL, permit_until=NULL WHERE store_account_id=?`).run(expectedId);
      db.prepare(`UPDATE store_accounts SET status='disconnected', expires_at=NULL, last_verified_at=NULL, last_error=NULL, updated_at=? WHERE id=?`)
        .run(new Date(now()).toISOString(), expectedId);
    });
    return status(userId);
  }

  return { begin, disconnect, status, revokeBrowser: browser => { if (browser) revoke.run(proofHash('browser', browser)); },
    revokeAll: () => db.exec('UPDATE personal_shufersal SET attempt_hash=NULL, browser_hash=NULL, permit_until=NULL WHERE browser_hash IS NOT NULL') };
}
