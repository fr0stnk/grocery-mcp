import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { transaction } from './database.js';
import { StoreError } from '../normalize.js';

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const conflict = () => new StoreError('Use the original preview and key to retrieve this change.', 'IDEMPOTENCY_KEY_CONFLICT');

function privateDatabase(file) {
  const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077)) throw new Error('Unsafe cart change database');
  } finally {
    fs.closeSync(fd);
  }
  return new DatabaseSync(file);
}

// A separate SQLite gate lets other processes read status while the account's
// writer is awaiting the store. Closing or losing the process releases the gate.
function acquire(file) {
  const gate = privateDatabase(file);
  try {
    gate.exec('BEGIN EXCLUSIVE');
    return () => gate.close();
  } catch (error) {
    gate.close();
    if ([5, 6].includes(error.errcode)) return null;
    throw error;
  }
}

export function openCartChanges(file) {
  const folder = fs.realpathSync(file) + '.cart-changes-v1';
  fs.mkdirSync(folder, { mode: 0o700, recursive: true });
  const directory = fs.lstatSync(folder);
  if (!directory.isDirectory() || (directory.mode & 0o077)) throw new Error('Unsafe cart change directory');
  const db = privateDatabase(path.join(folder, 'changes.db'));
  try {
    db.exec('PRAGMA busy_timeout=1000');
    transaction(db, () => {
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (version === 1) return;
      if (version !== 0) throw new Error('Unsupported cart change schema');
      db.exec(`
        CREATE TABLE changes (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('plan','preview')),
          actor TEXT NOT NULL, account TEXT NOT NULL, revision TEXT NOT NULL,
          expires INTEGER NOT NULL, payload TEXT, key_hash TEXT, lines TEXT, plan_id TEXT,
          state TEXT NOT NULL CHECK(state IN ('not_sent','pending','rejected','unknown','unverified','partial','verified')),
          reason TEXT, UNIQUE (actor, account, key_hash)
        );
        CREATE INDEX expiration ON changes(expires) WHERE key_hash IS NULL;
        CREATE INDEX interrupted ON changes(account) WHERE state='pending';
        CREATE INDEX plan_previews ON changes(plan_id) WHERE key_hash IS NULL;
        PRAGMA user_version=1;
      `);
    });
  } catch (error) {
    db.close();
    throw error;
  }

  function scope(userId, binding) {
    const actor = digest(userId);
    const account = digest(binding.id);
    const gate = () => acquire(path.join(folder, account + '.db'));
    const find = (id, kind = 'preview') => {
      const row = db.prepare('SELECT * FROM changes WHERE id=? AND kind=? AND actor=? AND account=? AND revision=?')
        .get(id, kind, actor, account, binding.revision);
      if (!row) throw new StoreError('No such change for this selection.', 'FORBIDDEN');
      return { ...row, payload: JSON.parse(row.payload) };
    };
    const interrupted = () => db.prepare("UPDATE changes SET state='unknown', reason='OUTCOME_UNKNOWN' WHERE account=? AND state='pending'").run(account);

    function status(id) {
      const row = find(id);
      if (row.state !== 'pending') return row;
      const release = gate();
      if (!release) return row;
      try {
        interrupted();
        return find(id);
      } finally { release(); }
    }

    return {
      find, status,
      save(kind, payload, expires, now, reason = null, source = null) {
        const id = randomUUID();
        return transaction(db, () => {
          // Completed keys and results are durable. Unused references expire.
          db.prepare("DELETE FROM changes WHERE key_hash IS NULL AND expires < ?").run(now - 86400000);
          if (source && find(source, 'plan').reason === 'PLAN_USED') reason = 'PLAN_USED';
          db.prepare(`INSERT INTO changes(id,kind,actor,account,revision,expires,payload,state,reason,plan_id)
            VALUES(?,?,?,?,?,?,?,'not_sent',?,?)`).run(id, kind, actor, account, binding.revision, expires,
            reason === 'PLAN_USED' ? null : JSON.stringify(payload), reason, source);
          return find(id, kind);
        });
      },
      async apply(id, key, execute) {
        const hash = digest(key);
        const replay = row => {
          if (row.key_hash && row.key_hash !== hash) throw conflict();
          const existing = db.prepare('SELECT id FROM changes WHERE actor=? AND account=? AND key_hash=?').get(actor, account, hash);
          if (existing && existing.id !== id) throw conflict();
          return row.key_hash === hash;
        };
        const prior = status(id);
        if (replay(prior)) return prior;
        const release = gate();
        if (!release) return { ...prior, reason: 'CART_BUSY' };
        try {
          const row = transaction(db, () => {
            interrupted();
            const current = find(id);
            if (replay(current)) return null;
            // Reserve the entire plan, including previews issued concurrently.
            db.prepare(`UPDATE changes SET reason='PLAN_USED', payload=NULL
              WHERE (id=? OR plan_id=?) AND id<>? AND key_hash IS NULL`).run(current.plan_id, current.plan_id, id);
            db.prepare("UPDATE changes SET key_hash=?, state='pending', payload=NULL WHERE id=?").run(hash, id);
            return current;
          });
          if (!row) return find(id);
          // No retry path re-enters execute after reservation, even if the
          // process exits or saving the terminal state fails.
          const { state, reason = null, lines } = await execute(row);
          db.prepare("UPDATE changes SET state=?, reason=?, lines=? WHERE id=? AND state='pending'")
            .run(state, reason, lines ? JSON.stringify(lines) : null, id);
          return find(id);
        } finally { release(); }
      },
    };
  }

  return { scope, close: () => db.close() };
}
