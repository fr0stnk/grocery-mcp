import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCartJournal } from '../src/db/cart-syncs.js';
import { centralWriteStatus, setCentralWriteLock } from '../src/db/central-write-guard.js';
import { openDatabase } from '../src/db/database.js';
import { signIn } from '../src/db/identities.js';
import { ensureEnvironmentStoreAccount, ensureLocalOwner, recordAudit } from '../src/db/people.js';
import { DbPreferenceStore } from '../src/db/preferences.js';
import { saveAddress, saveProfile } from '../src/db/profile.js';
import { clearSession, loadSession, refreshSession, saveSession } from '../src/db/sessions.js';
import { createVault, newMasterKey } from '../src/db/vault.js';
import { PriceHistory } from '../src/history.js';

const locked = /GROCERY_CENTRAL_WRITES_LOCKED/;
const cli = fileURLToPath(new URL('../src/db/central-write-guard.js', import.meta.url));

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grocery-central-write-guard-'));
  const file = path.join(dir, 'test.db');
  const db = await openDatabase(file);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { db, file };
}

function command(...args) {
  return spawnSync(process.execPath, ['--no-warnings', cli, ...args], { encoding: 'utf8', timeout: 5000 });
}

test('a persistent guard blocks central writes on existing connections and keeps Pi sessions and carts writable', async t => {
  const { db, file } = await fixture(t);
  const other = new DatabaseSync(file);
  t.after(() => other.close());
  const owner = ensureLocalOwner(db, {});
  const store = ensureEnvironmentStoreAccount(db, 'rami-levy', owner.id);
  const identity = { issuer: 'https://example.test', subject: 'fixture', email: 'owner@example.test' };
  const signInOptions = { ownerId: owner.id, ownerEmail: identity.email };
  signIn(db, identity, signInOptions);
  const preferences = new DbPreferenceStore(other, owner.id);
  preferences.save({ name: 'before', query: 'חלב' });
  const history = new PriceHistory(undefined, { db: other });
  await history.record([{ store: 'rami-levy', productId: '42', name: 'חלב', price: 6 }]);
  const vault = createVault({ GROCERY_MASTER_KEY: newMasterKey() });

  assert.deepEqual(centralWriteStatus(db), { locked: false });
  assert.deepEqual(setCentralWriteLock(db, true), { locked: true, changed: true });
  assert.deepEqual(setCentralWriteLock(other, true), { locked: true, changed: false });
  assert.deepEqual(centralWriteStatus(other), { locked: true });
  assert.equal(preferences.list()[0].name, 'before');
  assert.throws(() => preferences.save({ name: 'before', query: 'ביצים' }), locked);
  assert.throws(() => preferences.remove('before'), locked);
  assert.throws(() => signIn(other, identity, signInOptions), locked);
  assert.throws(() => recordAudit(other, { userId: owner.id, tool: 'probe', outcome: 'ok' }), locked);
  assert.throws(() => saveProfile(other, vault, owner.id, {
    firstName: 'Probe', lastName: 'Person', email: identity.email, phone: '050-000-0000',
  }), locked);
  assert.throws(() => saveAddress(other, vault, owner.id, {
    city: 'Probe', street: 'Probe', houseNumber: '1', apartment: '1',
  }), locked);
  await assert.rejects(history.record([{ store: 'rami-levy', productId: '42', name: 'חלב', price: 9 }]), locked);
  assert.throws(() => other.exec("UPDATE store_access SET role='viewer'"), locked);
  assert.throws(() => other.exec("UPDATE store_accounts SET label='new', status='connected'"), locked);
  assert.throws(() => other.exec('UPDATE store_accounts SET rowid=rowid+1'), locked);
  assert.throws(() => other.exec('INSERT OR REPLACE INTO store_accounts SELECT * FROM store_accounts'), locked);
  assert.throws(() => other.exec('DELETE FROM store_accounts'), locked);
  assert.equal(other.prepare('SELECT price FROM prices').get().price, 6);

  saveSession(other, vault, store.id, { fixture: 1 });
  refreshSession(other, vault, store.id, { fixture: 2 });
  assert.deepEqual(loadSession(other, vault, store.id), { fixture: 2 });
  clearSession(other, store.id);
  assert.equal(loadSession(other, vault, store.id), null);

  other.prepare("INSERT INTO carts (store_account_id, product_id, quantity, updated_at) VALUES (?, '42', 1, 'fixture')").run(store.id);
  const journal = createCartJournal(other, file);
  const request = { accountId: store.id, userId: owner.id, operation: 'add_basket_to_cart', key: 'fixture',
    args: { store: 'rami-levy', items: [{ productId: '42', quantity: 1 }] } };
  const response = { content: [{ type: 'text', text: '{"store":"rami-levy","requested":1,"results":[{"productId":"42","quantity":1}]}' }] };
  const recorded = await journal.run(request, async observe => {
    await observe({ '42': 1 }, async () => ({ ok: true, acceptedIds: ['42'], serverTotal: 6 }));
    return response;
  });
  assert.equal(JSON.parse(recorded.content[0].text).verification, 'unverified');
  assert.deepEqual(await journal.run(request, () => assert.fail('replay must not execute')), recorded);
  assert.equal(other.prepare('SELECT status FROM cart_syncs').get().status, 'completed');

  const status = command('status', file);
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout), { locked: true });
  const unlock = command('unlock', file);
  assert.equal(unlock.status, 0, unlock.stderr);
  assert.deepEqual(JSON.parse(unlock.stdout), { locked: false, changed: true });
  assert.deepEqual(setCentralWriteLock(db, false), { locked: false, changed: false });
  preferences.save({ name: 'after', query: 'ביצים' });
  assert.equal(preferences.list().length, 2);
});

test('the guard refuses partial or unsupported databases and rolls back installation errors', async t => {
  const { db, file } = await fixture(t);
  db.exec('DROP TABLE prices');
  assert.throws(() => setCentralWriteLock(db, true), /no such table/);
  assert.deepEqual(centralWriteStatus(db), { locked: false });
  db.exec("CREATE TRIGGER grocery_central_guard_users_insert BEFORE INSERT ON users BEGIN SELECT 1; END");
  assert.throws(() => centralWriteStatus(db), /incomplete or has unexpected rules/);
  assert.throws(() => setCentralWriteLock(db, false), /incomplete or has unexpected rules/);
  db.prepare('DELETE FROM schema_migrations WHERE version=3').run();
  assert.throws(() => setCentralWriteLock(db, true), /requires a complete Grocery schema/);

  assert.match(command('invalid').stderr, /Usage/);
  assert.match(command('status', path.dirname(file)).stderr, /existing file/);
  const missing = file + '-missing';
  assert.notEqual(command('lock', missing).status, 0);
  await assert.rejects(fs.stat(missing), { code: 'ENOENT' });
});
