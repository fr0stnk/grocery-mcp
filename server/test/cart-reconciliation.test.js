import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquireCartLock, createCartJournal } from '../src/db/cart-syncs.js';
import { centralWriteStatus, setCentralWriteLock } from '../src/db/central-write-guard.js';
import { migrate } from '../src/db/database.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { ensureEnvironmentStoreAccount, ensureLocalOwner } from '../src/db/people.js';

const command = fileURLToPath(new URL('../src/reconcile-rami-cart.js', import.meta.url));
const required = 'CART_RECONCILIATION_REQUIRED';

function fixture(t, legacy = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grocery-reconcile-'));
  const file = path.join(dir, 'grocery.db');
  const cart = path.join(dir, 'cart.db');
  const db = new DatabaseSync(file);
  const mirror = new DatabaseSync(cart);
  t.after(() => {
    db.close();
    mirror.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  migrate(db, legacy ? MIGRATIONS.slice(0, 9) : MIGRATIONS);
  const owner = ensureLocalOwner(db, {});
  const { id: accountId } = ensureEnvironmentStoreAccount(db, 'rami-levy', owner.id);
  mirror.exec(`CREATE TABLE cart_items (product_id TEXT PRIMARY KEY, name TEXT NOT NULL, price REAL NOT NULL, qty REAL NOT NULL);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  const request = { accountId, userId: owner.id, operation: 'rami_levy_add_item', key: 'lost',
    args: { productId: '42', name: 'private item', price: 6, qty: 1 }, cart: { file: cart, branch: '412' } };
  const journal = createCartJournal(db, file);
  const lose = (key = request.key) => journal.run({ ...request, key }, observe =>
    observe({ '42': '1.00' }, async () => { throw new Error('private transport failure'); }));
  const invoke = (args, stdin = '') => spawnSync(process.execPath, ['--no-warnings', command, ...args], {
    input: stdin, encoding: 'utf8', timeout: 10000,
    env: { PATH: process.env.PATH, RAMI_LEVY_DB_PATH: cart, RAMI_LEVY_STORE: '412' },
  });
  const status = () => {
    const result = invoke(['--status', '--journal', file, '--account', accountId]);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const apply = (data, target = cart, ...more) => invoke(['--journal', file, '--cart', target, ...more], JSON.stringify(data));
  const snapshot = (operationId, items) => ({ storeAccountId: accountId, operationId, branch: '412', complete: true, items });
  return { db, file, mirror, cart, request, journal, lose, status, apply, snapshot, accountId };
}

function refused(result, reason = required) {
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), reason);
  assert.equal(result.stdout, '');
}

test('recovery compares the whole external cart under the same lock, keeps the original result and permits one fresh attempt', async t => {
  const f = fixture(t);
  f.mirror.exec("INSERT INTO cart_items VALUES ('101','private name',6,1.25), ('102','private name',7,2)");
  const lost = await f.lose();
  const original = f.db.prepare('SELECT * FROM cart_syncs').get();
  assert.deepEqual(f.status(), { operationId: original.id });
  const rows = [{ productId: '102', quantity: 2 }, { productId: '101', quantity: 1.25 }];
  const proof = f.snapshot(original.id, rows);
  const release = acquireCartLock(f.file, f.accountId);
  try {
    refused(f.apply(proof), 'CART_SYNC_IN_PROGRESS');
  } finally {
    release();
  }
  for (const wrong of [
    { items: [] }, { items: [rows[0]] }, { items: [...rows, { productId: '42', quantity: 1 }] },
    { items: [...rows, rows[0]] }, { items: [{ ...rows[0], quantity: 1.001 }, rows[1]] },
    { items: [{ ...rows[0], quantity: 1 }, rows[1]] }, { items: [{ ...rows[0], name: 'private' }, rows[1]] },
    { complete: false }, { storeAccountId: 'other' }, { operationId: 'other' }, { branch: '413' }, { force: true },
  ]) refused(f.apply({ ...proof, ...wrong }));
  refused(f.apply(proof, f.cart, '--force'));
  const missing = f.cart + '.missing';
  refused(f.apply(proof, missing));
  assert.equal(fs.existsSync(missing), false);
  f.db.exec("UPDATE store_access SET role='viewer'");
  refused(f.apply(proof));
  f.db.exec("UPDATE store_access SET role='owner'");
  assert.deepEqual(f.status(), { operationId: original.id });
  assert.throws(() => f.db.prepare(`INSERT INTO cart_syncs(id,store_account_id,at,result,status)
    VALUES('old-client',?,'now','{}','in_progress')`).run(f.accountId), /CART_RECONCILIATION_REQUIRED/);
  const applied = f.apply(proof);
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(JSON.parse(applied.stdout), { resolved: true });
  assert.deepEqual(f.status(), { operationId: null });
  const resolved = f.db.prepare('SELECT resolved_at FROM cart_reconciliations').get();
  assert.ok(resolved.resolved_at);
  assert.equal(f.apply(proof).status, 0);
  assert.deepEqual(f.db.prepare('SELECT resolved_at FROM cart_reconciliations').get(), resolved);
  assert.deepEqual(f.db.prepare('SELECT * FROM cart_syncs').get(), original);
  assert.deepEqual(await f.journal.run(f.request, assert.fail), lost);
  await f.lose('new');
  assert.notEqual(f.status().operationId, original.id);
  refused(f.apply(proof));
  await assert.rejects(f.journal.run({ ...f.request, key: null }, assert.fail), { code: required });
});

test('an empty cart needs the same physical mirror, including its CartStore metadata', async t => {
  const f = fixture(t);
  await f.lose();
  const proof = f.snapshot(f.status().operationId, []);
  const identity = f.mirror.prepare("SELECT value FROM meta WHERE key='grocery_cart_id'").get().value;
  assert.ok(identity);
  f.mirror.exec("INSERT INTO meta VALUES ('last_synced_at','now'), ('last_server_total','0')");
  f.mirror.exec("UPDATE meta SET value='other' WHERE key='grocery_cart_id'");
  refused(f.apply(proof));
  f.mirror.exec("DELETE FROM meta WHERE key='grocery_cart_id'");
  refused(f.apply(proof));
  f.mirror.prepare("INSERT INTO meta VALUES ('grocery_cart_id',?)").run(identity);
  const copy = f.cart + '.other';
  fs.copyFileSync(f.cart, copy);
  refused(f.apply(proof, copy));
  assert.equal(f.apply(proof).status, 0);
  assert.equal(f.mirror.prepare('SELECT count(*) n FROM meta').get().n, 3);
});

test('migration preserves the central guard and fences unresolved history until a complete verified result', t => {
  const f = fixture(t, true);
  const insert = f.db.prepare('INSERT INTO cart_syncs(id, store_account_id, at, status, result) VALUES (?,?,?,?,?)');
  const grants = ['verified', 'unverified', 'partial', 'malformed'];
  for (const name of grants) {
    f.db.prepare(`INSERT INTO store_accounts (id,store,owner_user_id,status,created_at,updated_at)
      VALUES (?,'rami-levy',?,'environment','then','then')`).run(name, f.request.userId);
    insert.run(name, name, 'then', 'unknown', '{}');
    const text = JSON.stringify({ verification: name, complete: name === 'verified' });
    insert.run(name + '-later', name, 'later', 'completed', name === 'malformed' ? '{' :
      JSON.stringify({ response: { content: [{ type: 'text', text }] } }));
  }
  insert.run('interrupted', f.accountId, 'then', 'in_progress', '{}');
  setCentralWriteLock(f.db, true);
  assert.deepEqual(migrate(f.db), [10]);
  assert.deepEqual(centralWriteStatus(f.db), { locked: true });
  assert.deepEqual(f.db.prepare('SELECT operation_id FROM cart_reconciliations ORDER BY 1').all().map(row => row.operation_id),
    ['malformed', 'partial', 'unverified']);
  assert.deepEqual(f.status(), { operationId: 'interrupted' });
  const proof = f.snapshot('interrupted', []);
  const other = f.cart + '.other';
  fs.copyFileSync(f.cart, other);
  refused(f.apply(proof, other));
  assert.equal(f.apply(proof).status, 0);
  assert.deepEqual(f.status(), { operationId: null });
  assert.equal(f.db.prepare("SELECT status FROM cart_syncs WHERE id='interrupted'").get().status, 'unknown');
  assert.deepEqual(centralWriteStatus(f.db), { locked: true });
});
