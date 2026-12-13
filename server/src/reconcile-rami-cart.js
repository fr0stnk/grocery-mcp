// Operator-only recovery for a retailer whose pinned adapter cannot read its
// remote cart independently. Never expose this command through an MCP tool.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { fitsRamiCartPrecision } from './cart-args.js';
import { createStores } from './config.js';
import { acquireCartLock, cartContext, recoverInterruptedCart } from './db/cart-syncs.js';
import { centralWriteStatus } from './db/central-write-guard.js';
import { transaction } from './db/database.js';
import { loadPiStoreBindings } from './db/people.js';
import { ramiCartLocation } from './rami-cart.js';
import { validAccountId } from './store-routing-contract.js';

const failed = () => new Error('CART_RECONCILIATION_REQUIRED');
const exactFields = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));

function existing(file) {
  if (!file || !fs.lstatSync(file).isFile()) throw failed();
  return fs.realpathSync(file);
}

function pending(db, account) {
  return db.prepare(`SELECT s.id, s.cart_context FROM cart_syncs s
    LEFT JOIN cart_reconciliations r ON r.operation_id = s.id
    WHERE s.store_account_id = ? AND (s.status = 'in_progress' OR (r.operation_id IS NOT NULL AND r.resolved_at IS NULL))
    ORDER BY s.rowid DESC LIMIT 1`).get(account);
}

function validateAccount(db, id) {
  if (!validAccountId(id) || !db.prepare(`SELECT 1 FROM store_accounts a JOIN users u ON a.owner_user_id = u.id
    WHERE a.id = ? AND a.store = 'rami-levy' AND a.status IN ('environment', 'connected', 'expiring')
      AND u.disabled_at IS NULL AND (u.idp_sub = 'execution:' || u.id OR EXISTS (
        SELECT 1 FROM store_access WHERE store_account_id = a.id AND user_id = u.id AND role = 'owner'
      ))`).get(id)) throw failed();
}

// Schema 9 recorded neither branch nor cart file. Require the configured
// adapter location or the account's own isolated directory for old entries.
function legacyLocation(db, journal, account) {
  const folder = path.dirname(journal);
  if (path.dirname(folder).endsWith('.store-accounts')) {
    if (path.basename(journal) !== 'grocery.db' || path.basename(folder) !== createHash('sha256').update(account).digest('hex') ||
      db.prepare('SELECT count(*) AS n FROM store_accounts').get().n !== 1) throw failed();
    return { file: path.join(folder, 'cart.db'), branch: process.env.RAMI_LEVY_STORE || '412' };
  }
  if (loadPiStoreBindings(db, ['rami-levy']).accounts[0].id !== account) throw failed();
  const [store] = createStores({ ...process.env, GROCERY_STORES: 'rami-levy' });
  return ramiCartLocation(store);
}

function quantities(items, local = false) {
  const map = new Map();
  for (const row of items) {
    if (!exactFields(row, ['productId', 'quantity']) || typeof row.productId !== 'string' || !/^[0-9]{1,20}$/.test(row.productId) ||
      map.has(row.productId) || !Number.isFinite(row.quantity) || row.quantity < 0.01 || !fitsRamiCartPrecision(row.quantity) ||
      (!local && Math.round(row.quantity * 100) / 100 !== row.quantity) ||
      !Number.isSafeInteger(Math.round(row.quantity * 100))) throw failed();
    map.set(row.productId, Math.round(row.quantity * 100));
  }
  return map;
}

function verifyMirror(mirror, items) {
  const remote = quantities(items);
  for (const table of ['cart_items', 'meta']) {
    if (!mirror.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) throw failed();
  }
  const local = quantities(mirror.prepare('SELECT product_id AS productId, qty AS quantity FROM cart_items').all(), true);
  if (remote.size !== local.size || [...remote].some(([id, qty]) => local.get(id) !== qty)) throw failed();
  return mirror.prepare("SELECT value FROM meta WHERE key='grocery_cart_id'").get()?.value ?? null;
}

function reconcile(db, journal, cart, input) {
  if (!exactFields(input, ['storeAccountId', 'operationId', 'branch', 'complete', 'items']) ||
    !validAccountId(input.operationId) || typeof input.branch !== 'string' || !/^[0-9]{1,20}$/.test(input.branch) ||
    input.complete !== true || !Array.isArray(input.items)) throw failed();
  const { storeAccountId: account, branch, operationId } = input;
  validateAccount(db, account);
  const release = acquireCartLock(journal, account);
  let mirror;
  try {
    const file = existing(cart);
    mirror = new DatabaseSync(`${pathToFileURL(file).href}?mode=rw`);
    // Hold both files stable through the journal commit. No mirror rows change.
    return transaction(mirror, () => transaction(db, () => {
      validateAccount(db, account);
      recoverInterruptedCart(db, account);
      const open = pending(db, account);
      const current = open ?? db.prepare(`SELECT s.id, s.cart_context FROM cart_syncs s
        JOIN cart_reconciliations r ON r.operation_id = s.id
        WHERE s.store_account_id = ? AND r.resolved_at IS NOT NULL AND
          s.rowid = (SELECT max(rowid) FROM cart_syncs WHERE store_account_id = ?)`).get(account, account);
      if (current?.id !== operationId) throw failed();
      const identity = verifyMirror(mirror, input.items);
      if (current.cart_context) {
        const expected = current.cart_context.startsWith('preparing:')
          ? 'preparing:' + cartContext(db, account, { file, branch }) : cartContext(db, account, { file, branch }, identity);
        if (current.cart_context !== expected) throw failed();
      } else {
        const expected = legacyLocation(db, journal, account);
        if (expected.branch !== branch || existing(expected.file) !== file) throw failed();
      }
      if (!open) return { resolved: true };
      const result = db.prepare(`UPDATE cart_reconciliations SET resolved_at = ?
        WHERE store_account_id = ? AND resolved_at IS NULL`).run(new Date().toISOString(), account);
      if (!result.changes) throw failed();
      return { resolved: true };
    }));
  } finally {
    mirror?.close();
    release();
  }
}

function main() {
  const { values } = parseArgs({ options: {
    status: { type: 'boolean' }, journal: { type: 'string' }, account: { type: 'string' }, cart: { type: 'string' },
  } });
  if (!exactFields(values, values.status ? ['journal', 'status', 'account'] : ['journal', 'cart'])) throw failed();
  const journal = existing(values.journal);
  const db = new DatabaseSync(`${pathToFileURL(journal).href}?mode=${values.status ? 'ro' : 'rw'}`);
  try {
    centralWriteStatus(db);
    if (values.status) {
      validateAccount(db, values.account);
      return { operationId: pending(db, values.account)?.id ?? null };
    }
    return reconcile(db, journal, values.cart, JSON.parse(fs.readFileSync(0, 'utf8')));
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(main()));
  } catch (error) {
    console.error(error.code === 'CART_SYNC_IN_PROGRESS' ? 'CART_SYNC_IN_PROGRESS' : 'CART_RECONCILIATION_REQUIRED');
    process.exitCode = 1;
  }
}
