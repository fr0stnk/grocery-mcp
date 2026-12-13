import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountMonitor, tokenExpiry } from './accounts.js';
import { createStores } from './config.js';
import { createCartJournal } from './db/cart-syncs.js';
import { openDatabase, transaction } from './db/database.js';
import { loadSession, refreshSession } from './db/sessions.js';
import { createDelivery } from './delivery.js';
import { probeShufersal, probeStoreAdapter } from './pi-store-status.js';
import { jarExpiry, readCookieJar, writeCookieJar } from './shufersal-session.js';
import { expiryIso, STATUS } from './store-account-status.js';
import { bindingOf, checkBinding, routeError } from './store-routing-contract.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const activeStatuses = new Set(['connected', 'expiring']);
const settings = ['SEARCH', 'ENTRY', 'DELIVERY_FEE', 'SERVICE_FEE', 'MINIMUM_ORDER', 'ORIGIN', 'CATALOG_URL'];

export function storeAdapterLimit(env) {
  const limit = Number(env.GROCERY_ACCOUNT_ADAPTER_LIMIT ?? 2);
  if (!Number.isInteger(limit) || limit < 1 || limit > 4) throw new Error('GROCERY_ACCOUNT_ADAPTER_LIMIT must be between 1 and 4');
  return limit;
}

const rowBinding = row => bindingOf({ id: row?.id, store: row?.store, ownerId: row?.owner_user_id });

function verifiedRow(row, binding) {
  if (!row || rowBinding(row).revision !== binding.revision) throw routeError('ACCOUNT_BINDING_MISMATCH', binding.id);
  return row;
}

function checkSession(row, { legacy = false, now }) {
  if (legacy && row.status !== 'disconnected') return;
  if (!activeStatuses.has(row.status) || !row.session_enc || (row.expires_at && !(Date.parse(row.expires_at) > now))) {
    throw routeError('ACCOUNT_RECONNECT_REQUIRED', row.id);
  }
}

function accountSession(db, vault, binding, now) {
  let session;
  try { session = loadSession(db, vault, binding.id); } catch {
    throw routeError('ACCOUNT_RECONNECT_REQUIRED', binding.id);
  }
  if (binding.store === 'rami-levy') {
    const expiry = tokenExpiry(session?.ecomToken);
    if (![session?.bearerToken, session?.ecomToken, session?.userAgent].every(value => typeof value === 'string' && value && value !== 'placeholder') ||
        (expiry && !(expiry.getTime() > now))) throw routeError('ACCOUNT_RECONNECT_REQUIRED', binding.id);
  } else {
    if (!Array.isArray(session?.cookies) || !session.cookies.length ||
        session.cookies.some(cookie => typeof cookie?.name !== 'string' || typeof cookie?.value !== 'string')) {
      throw routeError('ACCOUNT_RECONNECT_REQUIRED', binding.id);
    }
    const expiry = jarExpiry(session);
    if (expiry && !(Date.parse(expiry) > now)) throw routeError('ACCOUNT_RECONNECT_REQUIRED', binding.id);
  }
  return session;
}

export function isolatedStoreEnvironment(env, store, folder) {
  const prefix = store === 'shufersal' ? 'GROCERY_SHUFERSAL_' : 'GROCERY_RAMI_LEVY_';
  const child = { HOME: folder, GROCERY_STORES: store };
  for (const suffix of settings) {
    const name = prefix + suffix;
    if (env[name] !== undefined) child[name] = env[name];
  }
  return child;
}

function storeEnvironment(env, binding, folder, session, revision, scratch) {
  const child = isolatedStoreEnvironment(env, binding.store, folder);
  if (binding.store === 'rami-levy') {
    return { ...child, RAMI_LEVY_BEARER_TOKEN: session.bearerToken, RAMI_LEVY_ECOM_TOKEN: session.ecomToken,
      RAMI_LEVY_USER_AGENT: session.userAgent, RAMI_LEVY_DB_PATH: path.join(folder, 'cart.db'),
      ...(typeof session.cookie === 'string' && { RAMI_LEVY_COOKIE: session.cookie }),
      ...(typeof session.store === 'string' && { RAMI_LEVY_STORE: session.store }) };
  }
  const cookieFile = path.join(scratch ?? folder, 'cookies.json');
  const marker = path.join(folder, 'cookie-revision');
  if (scratch || !fs.existsSync(marker) || fs.readFileSync(marker, 'utf8') !== revision || !readCookieJar(cookieFile)) {
    writeCookieJar(cookieFile, session);
    if (!scratch) fs.writeFileSync(marker, revision, { mode: 0o600 });
  }
  return { ...child, SHUFERSAL_COOKIE_FILE: cookieFile, SHUFERSAL_CHOICES_FILE: path.join(folder, 'choices.json'),
    SHUFERSAL_USER_DATA_DIR: path.join(scratch ?? folder, 'browser') };
}

export function createPiStoreBindings({ db, file, stores, vault, env = process.env, cartJournal, delivery, monitor,
  makeStores = createStores, makeDelivery = createDelivery, limit = storeAdapterLimit(env), now = Date.now,
  temporaryShufersalSessions = false, statusTimeoutMs = 4000 }) {
  const accountRow = (target, id) => target.prepare('SELECT * FROM store_accounts WHERE id = ?').get(id);
  const legacy = new Map(stores.map(store => {
    const binding = rowBinding(accountRow(db, store.storeAccountId));
    if (binding.store !== store.id) throw routeError('ACCOUNT_BINDING_MISMATCH', binding.id);
    return [binding.id, { binding, store }];
  }));
  const root = `${file}.store-accounts`;
  const resident = new Map();
  let queue = Promise.resolve();
  const coordinate = fn => {
    const result = queue.then(fn);
    queue = result.catch(() => {});
    return result;
  };
  const paths = id => {
    const folder = path.join(root, digest(id));
    return { folder, accountDb: path.join(folder, 'grocery.db') };
  };
  const retire = async entry => {
    resident.delete(entry.id);
    try { await entry.store.close(); } finally {
      if (entry.scratch) fs.rmSync(entry.scratch, { recursive: true, force: true });
    }
  };

  function invalidateShufersal(id) {
    return coordinate(async () => {
      const entry = resident.get(id);
      if (entry) {
        entry.retired = true;
        if (!entry.busy) await retire(entry);
      }
      const { folder } = paths(id);
      for (const name of ['cookies.json', 'cookie-revision']) fs.rmSync(path.join(folder, name), { force: true });
    });
  }

  function persistRotatedCookies(entry, account) {
    if (!entry.scratch || entry.retired) return;
    const session = readCookieJar(entry.store.env.SHUFERSAL_COOKIE_FILE);
    if (!session) return;
    const cookies = JSON.stringify(session.cookies);
    if (cookies === entry.cookies) return;
    const expiresAt = jarExpiry(session);
    if (expiresAt && !(Date.parse(expiresAt) > now())) return;
    const revision = transaction(account, () => {
      const row = accountRow(account, entry.id);
      // An adapter still finishing a read can only refresh the session that it started with.
      if (!row?.session_enc || !activeStatuses.has(row.status) || digest(row.session_enc) !== entry.revision) return null;
      refreshSession(account, vault, entry.id, session, { now: now() });
      account.prepare('UPDATE store_accounts SET expires_at=?, last_error=CASE WHEN last_error=? THEN NULL ELSE last_error END WHERE id=?')
        .run(expiresAt, STATUS.reconnect, entry.id);
      return digest(accountRow(account, entry.id).session_enc);
    });
    if (revision) Object.assign(entry, { revision, cookies });
  }

  async function legacyStatus(binding, store, live) {
    const row = verifiedRow(accountRow(db, binding.id), binding);
    if (row.status === 'disconnected') return { condition: 'missing' };
    const shufersal = store.id === 'shufersal';
    const file = store.env?.SHUFERSAL_COOKIE_FILE ?? env.SHUFERSAL_COOKIE_FILE;
    const jar = shufersal && readCookieJar(file);
    const ramiExpiry = !shufersal && (tokenExpiry(store.env?.RAMI_LEVY_ECOM_TOKEN) ?? monitor?.ramiTokenExpiry);
    const expiresAt = expiryIso(jar ? jarExpiry(jar) : ramiExpiry ? ramiExpiry.toISOString() : row.expires_at);
    if (!live) return { condition: 'unchecked', expiresAt };
    // A verified legacy login can outlive the central copy of its old expiry.
    const verified = (condition, expiry = expiresAt) => ({ condition,
      expiresAt: condition === 'connected' && expiry && Date.parse(expiry) <= now() ? null : expiry });
    if (!shufersal) return verified(await probeStoreAdapter(store, statusTimeoutMs));
    const origin = store.env?.GROCERY_SHUFERSAL_ORIGIN ?? env.GROCERY_SHUFERSAL_ORIGIN;
    const condition = jar ? await probeShufersal(jar, { origin, now: now(), timeoutMs: statusTimeoutMs }) : 'missing';
    if (condition === 'connected' || condition === 'unavailable') return { condition, expiresAt };
    // Only the original binding can invoke the existing password fallback.
    const fallback = store.env?.SHUFERSAL_USERNAME && store.env?.SHUFERSAL_PASSWORD;
    if (jar && !fallback) return { condition, expiresAt };
    const checked = await probeStoreAdapter(store, statusTimeoutMs);
    const after = readCookieJar(file);
    return verified(checked, after ? jarExpiry(after) : expiresAt);
  }

  async function status(input, live) {
    const binding = checkBinding(input);
    const old = legacy.get(binding.id);
    if (old) return legacyStatus(binding, old.store, live);
    const { accountDb } = paths(binding.id);
    if (!fs.existsSync(accountDb)) throw routeError('ACCOUNT_UNAVAILABLE', binding.id);
    const account = await openDatabase(accountDb);
    try {
      const row = verifiedRow(accountRow(account, binding.id), binding);
      const expiresAt = expiryIso(row.expires_at);
      const stamp = now();
      if (!activeStatuses.has(row.status) || !row.session_enc || (expiresAt && Date.parse(expiresAt) <= stamp)) {
        return { condition: 'missing', expiresAt: row.session_enc ? expiresAt : null };
      }
      if (!live) return { condition: row.last_error === STATUS.reconnect ? 'rejected' : 'unchecked', expiresAt };
      const session = loadSession(account, vault, binding.id);
      const condition = binding.store === 'shufersal' ? await probeShufersal(session, {
        origin: env.GROCERY_SHUFERSAL_ORIGIN, now: stamp, timeoutMs: statusTimeoutMs,
      }) : await use(binding, ({ store }) => probeStoreAdapter(store, statusTimeoutMs));
      const current = accountRow(account, binding.id);
      if (current?.session_enc !== row.session_enc || current.status !== row.status) return { condition: 'unavailable' };
      if (condition === 'connected' || condition === 'rejected') {
        const changed = account.prepare(`UPDATE store_accounts SET last_verified_at=?,
          last_error=CASE WHEN ? OR last_error=? THEN ? ELSE last_error END WHERE id=? AND session_enc=? AND status=?`)
          .run(new Date(now()).toISOString(), condition === 'rejected' ? 1 : 0, STATUS.reconnect,
            condition === 'rejected' ? STATUS.reconnect : null, binding.id, row.session_enc, row.status).changes;
        if (!changed) return { condition: 'unavailable' };
      }
      return { condition, expiresAt };
    } finally { account.close(); }
  }

  async function bind(input) {
    const binding = checkBinding(input);
    const { id, store, ownerId } = binding;
    if (legacy.has(id)) {
      const row = verifiedRow(accountRow(db, id), binding);
      return state(binding, row);
    }
    const { accountDb } = paths(id);
    const account = await openDatabase(accountDb);
    try {
      const row = transaction(account, () => {
        const existing = account.prepare('SELECT * FROM store_accounts').all();
        if (existing.length) {
          if (existing.length !== 1) throw routeError('ACCOUNT_BINDING_MISMATCH', id);
          return verifiedRow(existing[0], binding);
        }
        const at = new Date(now()).toISOString();
        account.prepare('INSERT INTO users (id, idp_sub, created_at) VALUES (?, ?, ?)').run(ownerId, 'execution:' + ownerId, at);
        account.prepare(`INSERT INTO store_accounts (id, store, owner_user_id, status, created_at, updated_at)
          VALUES (?, ?, ?, 'disconnected', ?, ?)`).run(id, store, ownerId, at, at);
        return accountRow(account, id);
      });
      return state(binding, row, account);
    } finally { account.close(); }
  }

  function state(binding, row, account) {
    try {
      checkSession(row, { legacy: !account, now: now() });
      if (account) accountSession(account, vault, binding, now());
      return { binding, state: 'ready' };
    } catch {
      return { binding, state: 'reconnect' };
    }
  }

  async function borrow({ binding, folder, account }) {
    return coordinate(async () => {
      const row = verifiedRow(accountRow(account, binding.id), binding);
      checkSession(row, { now: now() });
      const revision = digest(row.session_enc);
      let entry = resident.get(binding.id);
      if (entry && (entry.retired || entry.revision !== revision)) {
        if (entry.busy) throw routeError('ACCOUNT_UNAVAILABLE', binding.id);
        await retire(entry);
        entry = null;
      }
      if (entry) accountSession(account, vault, binding, now());
      if (!entry) {
        if (resident.size >= limit) {
          const idle = [...resident.values()].find(candidate => !candidate.busy);
          if (!idle) throw routeError('ACCOUNT_UNAVAILABLE', binding.id);
          await retire(idle);
        }
        const current = verifiedRow(accountRow(account, binding.id), binding);
        checkSession(current, { now: now() });
        const currentRevision = digest(current.session_enc);
        const session = accountSession(account, vault, binding, now());
        const scratch = temporaryShufersalSessions && binding.store === 'shufersal' ? fs.mkdtempSync(path.join(os.tmpdir(), 'grocery-shufersal-active-')) : null;
        try {
          const childEnv = storeEnvironment(env, binding, folder, session, currentRevision, scratch);
          const [store] = makeStores(childEnv);
          store.storeAccountId = binding.id;
          store.cwd = folder;
          store.cacheKey = digest(JSON.stringify([binding.revision, store.cacheKey, currentRevision]));
          store.historyScope = binding.revision;
          if (scratch) {
            store.quiet = true;
            store.hiddenTools = new Set(['login']);
          }
          entry = { id: binding.id, revision: currentRevision, busy: 0, store, scratch,
            ...(scratch && { cookies: JSON.stringify(session.cookies) }),
            monitor: new AccountMonitor({ env: childEnv }), delivery: makeDelivery(childEnv) };
        } catch (error) {
          if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
          throw error;
        }
      }
      resident.delete(binding.id);
      resident.set(binding.id, entry);
      entry.busy++;
      return entry;
    });
  }

  async function use(input, run) {
    const binding = checkBinding(input);
    const old = legacy.get(binding.id);
    if (old) {
      const row = verifiedRow(accountRow(db, binding.id), binding);
      checkSession(row, { legacy: true, now: now() });
      return run({ store: old.store, cartJournal, delivery, monitor, legacy: true });
    }
    const { folder, accountDb } = paths(binding.id);
    if (!fs.existsSync(accountDb)) throw routeError('ACCOUNT_UNAVAILABLE', binding.id);
    const account = await openDatabase(accountDb);
    let entry;
    try {
      entry = await borrow({ binding, folder, account });
      const result = await run({ ...entry, cartJournal: createCartJournal(account, accountDb) });
      if (!result?.isError) {
        try { persistRotatedCookies(entry, account); } catch {
          process.stderr.write('[grocery] could not persist rotated Shufersal cookies\n');
        }
      }
      return result;
    } finally {
      account.close();
      if (entry) {
        entry.busy--;
        if (!entry.busy && entry.retired) await coordinate(() => resident.get(entry.id) === entry ? retire(entry) : undefined);
      }
    }
  }

  return { bind, use, status, legacy: [...legacy.values()].map(entry => entry.binding), paths, invalidateShufersal,
    close: () => coordinate(() => Promise.all([...resident.values()].map(retire))) };
}
