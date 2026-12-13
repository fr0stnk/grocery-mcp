import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { transaction } from './database.js';
import { CART_RECONCILIATION_GUARDS, PERSONAL_SHUFERSAL_GUARDS, REGISTRATION_GUARDS, REGISTRATION_PROTECTION_GUARDS, STORE_SELECTION_GUARDS } from './migrations.js';

const prefix = 'grocery_central_guard_';
const centralTables = ['users', 'identities', 'store_access', 'preferences', 'addresses', 'prices', 'audit_log'];
const storeLocalFields = new Set(['status', 'session_enc', 'expires_at', 'last_verified_at', 'last_error', 'updated_at']);

const identifier = name => '"' + name.replaceAll('"', '""') + '"';

function rules(db) {
  const versions = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(row => row.version);
  if (versions.length < 3 || versions.length > 10 || versions.some((version, index) => version !== index + 1)) {
    throw new Error('The central write guard requires a complete Grocery schema through a version from 3 to 10');
  }
  const lookup = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?");
  const missing = set => set.some(({ name, sql }) => lookup.get(name)?.sql !== sql);
  if (versions.includes(4) && missing(STORE_SELECTION_GUARDS)) throw new Error('The store selection write guard is incomplete');
  if (versions.includes(5) && missing(PERSONAL_SHUFERSAL_GUARDS)) throw new Error('The personal Shufersal write guard is incomplete');
  if (versions.includes(6) && missing(REGISTRATION_GUARDS)) throw new Error('The public registration write guard is incomplete');
  if (versions.includes(7) && missing(REGISTRATION_PROTECTION_GUARDS)) throw new Error('The registration protection write guard is incomplete');
  if (versions.includes(10) && missing(CART_RECONCILIATION_GUARDS)) throw new Error('The cart reconciliation guard is incomplete');

  const columns = db.prepare("PRAGMA table_info('store_accounts')").all().map(row => row.name);
  const storeIdentity = columns.filter(column => !storeLocalFields.has(column));
  if (!storeIdentity.includes('id') || [...storeLocalFields].some(column => !columns.includes(column))) {
    throw new Error('Unexpected store_accounts schema');
  }
  const storeUpdate = ['rowid', ...storeIdentity].map(name => {
    const column = identifier(name);
    return `OLD.${column} IS NOT NEW.${column}`;
  }).join(' OR ');

  const triggers = new Map();
  for (const table of [...centralTables, 'store_accounts']) {
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      const name = prefix + table + '_' + operation.toLowerCase();
      const when = table === 'store_accounts' && operation === 'UPDATE' ? ` WHEN ${storeUpdate}` : '';
      triggers.set(name, `CREATE TRIGGER ${identifier(name)} BEFORE ${operation} ON ${identifier(table)}${when} BEGIN SELECT RAISE(ABORT, 'GROCERY_CENTRAL_WRITES_LOCKED'); END`);
    }
  }
  return triggers;
}

function guardTriggers(db) {
  return db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND substr(name, 1, ?) = ?")
    .all(prefix.length, prefix);
}

export function hasCentralWriteGuard(db) {
  return guardTriggers(db).length > 0;
}

function lockStatus(db, expected) {
  const found = guardTriggers(db);
  if (!found.length) return false;
  if (found.length !== expected.size || found.some(({ name, sql }) => sql !== expected.get(name))) {
    throw new Error('The central write guard is incomplete or has unexpected rules');
  }
  return true;
}

export function centralWriteStatus(db) {
  return { locked: lockStatus(db, rules(db)) };
}

export function setCentralWriteLock(db, locked) {
  return transaction(db, () => {
    const expected = rules(db);
    const current = lockStatus(db, expected);
    if (current === locked) return { locked, changed: false };
    for (const [name, sql] of expected) db.exec(locked ? sql : `DROP TRIGGER ${identifier(name)}`);
    return { locked, changed: true };
  });
}

function main([command, file, ...extra]) {
  if (!['status', 'lock', 'unlock'].includes(command) || !file || extra.length) {
    throw new Error('Usage: node src/db/central-write-guard.js status|lock|unlock <existing SQLite file>');
  }
  if (!statSync(file).isFile()) throw new Error('The SQLite path must be an existing file');
  const db = new DatabaseSync(file, { readOnly: command === 'status' });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return command === 'status' ? centralWriteStatus(db) : setCentralWriteLock(db, command === 'lock');
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
