import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createTokenVerifier } from '../src/auth.js';
import { createRemoteSignIn } from '../src/cutover-accounts.js';
import { centralWriteStatus, setCentralWriteLock } from '../src/db/central-write-guard.js';
import { migrate, openDatabase } from '../src/db/database.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { ensureEnvironmentStoreAccount, ensureLocalOwner, storeAccountsFor } from '../src/db/people.js';
import { loadSession, saveSession } from '../src/db/sessions.js';
import { LOGIN_OPERATIONS, LOGIN_VERSION, SHUFERSAL } from '../src/shufersal-login-contract.js';
import { jarExpiry, writeCookieJar } from '../src/shufersal-session.js';
import { bindingOf } from '../src/store-routing-contract.js';
import { BUILD, FULL_VERSION } from '../src/version.js';
import { SHUFERSAL_CREDENTIALS } from '../src/web/pi-shufersal-login.js';
import { personalAccountStand, personas } from './fixtures/personal-account-stand.js';
import { shufersalStage, wrong } from './fixtures/shufersal-login-stand.js';

const cookie = (response, name) => response.headers.getSetCookie().find(value => value.startsWith(name + '='))?.split(';', 1)[0];
const field = (html, name) => html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1];
const csrf = (html, action) => html.match(new RegExp(`action="/account/${action}">\\s*<input type="hidden" name="csrf" value="([^"]+)"`))?.[1];
const result = reply => JSON.parse(reply.content[0].text);
const deferredRead = () => ({ started: Promise.withResolvers(), released: Promise.withResolvers() });

test('personal Shufersal login isolates two browser accounts and fences replacement and disconnect', async t => {
  const stand = await personalAccountStand({ provision: shufersalStage });
  const { stage, origin, db, pi, owner } = stand;
  const { fixture } = stage;
  const logs = [];
  const traces = [];
  const write = process.stderr.write;
  process.stderr.write = function (chunk, ...args) {
    const value = String(chunk);
    logs.push(value);
    return fixture.markers.some(marker => value.includes(marker)) ? true : write.call(this, chunk, ...args);
  };
  t.after(async () => {
    try { await stand.close(); } finally { process.stderr.write = write; }
  });

  async function request(url, options = {}) {
    const response = await stand.fetcher(new URL(url, origin), options);
    const html = await response.text();
    traces.push(html, JSON.stringify(Object.fromEntries(response.headers)));
    return { response, html, status: response.status };
  }
  function page(session) { return request('/account', { headers: { cookie: session } }); }
  function post(url, session, body, headers = {}) {
    return request(url, { method: 'POST', body: new URLSearchParams(body), headers: {
      origin, 'content-type': 'application/x-www-form-urlencoded', ...(session && { cookie: session }), ...headers,
    } });
  }
  async function login(who) {
    const { response } = await request('/account/login');
    const authorize = new URL(response.headers.get('location'));
    authorize.searchParams.set('fixture_user', who);
    const authenticated = await request(authorize);
    const callback = await request(authenticated.response.headers.get('location'), { headers: { cookie: cookie(response, '__Host-grocery_login') } });
    assert.equal(callback.status, 303);
    return cookie(callback.response, '__Host-grocery_account');
  }
  const identity = who => db.prepare('SELECT user_id FROM identities WHERE issuer=? AND subject=?').get(stand.issuer, personas[who][0]).user_id;
  async function form(session, action, fields = {}, headers) {
    const { html } = await page(session);
    const token = csrf(html, action);
    assert.ok(token, `Missing form for ${action}`);
    return post('/account/' + action, session, { csrf: token, ...fields }, headers);
  }
  async function ticket(session, id) {
    const submitted = await form(session, 'connect-shufersal', id === undefined ? {} : { store_account_id: id });
    assert.equal(submitted.status, 200);
    assert.ok(submitted.html.includes(`action="${SHUFERSAL_CREDENTIALS}"`));
    const request = { store_account_id: field(submitted.html, 'store_account_id'), attempt: field(submitted.html, 'attempt') };
    assert.ok(request.store_account_id && request.attempt);
    if (id) assert.equal(request.store_account_id, id);
    return request;
  }
  const credentials = (session, request, actor, password = fixture.password(actor), headers) => post(SHUFERSAL_CREDENTIALS, session,
    { ...request, username: fixture.username(actor), password }, headers);
  const disconnect = (browser, id) => form(browser, 'disconnect-shufersal', { store_account_id: id });
  const state = id => {
    const local = new DatabaseSync(stage.paths(id).accountDb, { readOnly: true });
    try {
      const row = local.prepare('SELECT status, session_enc, expires_at, last_verified_at FROM store_accounts WHERE id=?').get(id);
      const receipt = local.prepare('SELECT generation, outcome FROM shufersal_login_attempts WHERE store_account_id=?').get(id);
      return { saved: { ...row }, receipt: { ...receipt } };
    } finally { local.close(); }
  };
  const permitStatus = (id, uid) => stage.requestPi({ op: LOGIN_OPERATIONS.status, loginVersion: LOGIN_VERSION, binding: bindingOf({ id, store: SHUFERSAL, ownerId: uid }) });
  const verifier = createTokenVerifier({ issuer: stand.issuer, audience: 'grocery-mcp-fixture', fetchJson: async (url, headers) =>
    (await stand.fetcher(url, { headers })).json() });
  const principal = createRemoteSignIn({ request: stage.requestSentinel, ownerId: owner.id, issuer: stand.issuer, verify: verifier });
  const mcp = async (who, name, args = {}) => stage.requestSentinel({ op: 'call', principal: await principal(stand.mcpToken(who)), params: { name, arguments: args } });
  const cart = async (who, id) => result(await mcp(who, 'shufersal_view_cart', id ? { store_account_id: id } : {})).cart;

  let aBrowser = await login('first');
  const bBrowser = await login('second');
  const ownerBrowser = await login('owner');
  const A = identity('first');
  const B = identity('second');
  assert.deepEqual(storeAccountsFor(db, A), []);
  assert.deepEqual(storeAccountsFor(db, B), []);
  const aCart = fixture.snapshots('A').cart;
  const bCart = fixture.snapshots('B').cart;
  const beforeLegacy = fixture.snapshots('legacy');
  assert.equal((await form(ownerBrowser, 'connect-shufersal', { store_account_id: stage.legacy.id })).status, 403);

  const first = await ticket(aBrowser);
  const aId = first.store_account_id;
  const bTicket = await ticket(bBrowser);
  const bId = bTicket.store_account_id;
  assert.notEqual(aId, bId);
  assert.equal((await form(bBrowser, 'connect-shufersal', { store_account_id: aId })).status, 403);
  assert.equal((await form(aBrowser, 'connect-shufersal', { user_id: B })).status, 400);
  assert.equal((await form(aBrowser, 'connect-shufersal', { password: fixture.password('A') })).status, 400);
  assert.equal((await form(aBrowser, 'connect-shufersal', { csrf: 'wrong' })).status, 403);
  assert.equal((await form(aBrowser, 'connect-shufersal', {}, { origin: 'https://another.example.test' })).status, 403);
  assert.equal((await credentials(bBrowser, first, 'A')).status, 403);
  assert.equal((await credentials(aBrowser, { ...first, store_account_id: bId }, 'A')).status, 409);
  assert.equal((await credentials(undefined, first, 'A')).status, 401);
  assert.equal((await credentials(aBrowser, first, 'A', undefined, { origin: 'https://another.example.test' })).status, 403);
  assert.equal((await credentials(aBrowser, first, 'A', undefined, { 'content-type': 'text/plain' })).status, 415);
  const duplicate = new URLSearchParams({ ...first, username: fixture.username('A'), password: fixture.password('A') });
  duplicate.append('password', fixture.password('A'));
  assert.equal((await post(SHUFERSAL_CREDENTIALS, aBrowser, duplicate)).status, 400);
  assert.equal(fixture.snapshots('A').logins, 0);
  assert.equal(fixture.snapshots('B').logins, 0);
  assert.equal((await credentials(aBrowser, first, 'A', wrong('A'))).status, 303);
  assert.match((await page(aBrowser)).html, /Shufersal declined this login/);
  assert.equal((await credentials(aBrowser, first, 'A')).status, 409);
  assert.equal(state(aId).saved.session_enc, null);
  assert.equal((await permitStatus(aId, A)).outcome, 'rejected');
  assert.equal(storeAccountsFor(db, A).length, 0);
  assert.equal(fixture.snapshots('A').candidateReads, 0);

  fixture.setup('A', 'timeout');
  assert.equal((await credentials(aBrowser, await ticket(aBrowser, aId), 'A')).status, 303);
  assert.equal(state(aId).receipt.outcome, 'unknown');
  assert.equal(state(aId).saved.session_enc, null);
  assert.match((await page(aBrowser)).html, /latest sign-in result is unavailable/);
  assert.equal(storeAccountsFor(db, A).length, 0);

  assert.equal((await credentials(bBrowser, bTicket, 'B')).status, 303);
  assert.match((await page(bBrowser)).html, /data-status-code="ACCOUNT_EXPIRING">Expires soon<\/span>/);
  assert.deepEqual(await cart('second', bId), bCart);
  const bBaseline = { local: state(bId), retailer: fixture.snapshots('B') };
  const active = deferredRead();
  fixture.setup('A', 'ok', active);
  const aTicket = await ticket(aBrowser, aId);
  const firstSuccess = credentials(aBrowser, aTicket, 'A');
  await active.started.promise;
  assert.equal(state(aId).saved.session_enc, null);
  assert.equal(state(aId).receipt.outcome, 'running');
  assert.equal((await credentials(aBrowser, aTicket, 'A')).status, 409);
  assert.equal(storeAccountsFor(db, A).length, 0);
  assert.match((await page(aBrowser)).html, /Checking the new Shufersal login/);
  active.released.resolve();
  assert.equal((await firstSuccess).status, 303);
  assert.match((await page(aBrowser)).html, /data-status-code="ACCOUNT_EXPIRING">Expires soon<\/span>/);
  assert.deepEqual(storeAccountsFor(db, A).map(x => [x.id, x.role, x.status]), [[aId, 'owner', 'connected']]);
  assert.equal(db.prepare('SELECT store_account_id FROM store_account_selections WHERE user_id=?').get(A).store_account_id, aId);
  assert.deepEqual(await cart('first', aId), aCart);
  const listed = who => principal(stand.mcpToken(who)).then(principal => stage.requestSentinel({ op: 'list', principal }));
  assert.ok((await listed('owner')).tools.some(tool => tool.name === 'shufersal_login'));
  assert.equal((await listed('first')).tools.some(tool => tool.name === 'shufersal_login' || tool.name === 'shufersal_login_with_password'), false);
  const original = state(aId).saved;
  assert.ok(original.session_enc && original.expires_at);
  assert.equal(fixture.snapshots('A').candidateReads, 1);
  assert.equal((await disconnect(bBrowser, aId)).status, 403);
  await assert.rejects(mcp('second', 'shufersal_view_cart', { store_account_id: aId }), { code: 'FORBIDDEN' });

  const failures = [];
  for (const [mode, outcome, notice] of [['reject', 'rejected', /Shufersal declined this login/],
    ['bad_read', 'verification_failed', /new login could not be verified/], ['timeout', 'unknown', /latest sign-in result is unavailable/]]) {
    fixture.setup('A', mode);
    const before = fixture.snapshots('A');
    assert.equal((await credentials(aBrowser, await ticket(aBrowser, aId), 'A')).status, 303);
    assert.deepEqual(state(aId).saved, original);
    assert.equal(state(aId).receipt.outcome, outcome);
    assert.equal(fixture.snapshots('A').logins, before.logins + 1);
    assert.equal(fixture.snapshots('A').candidateReads, before.candidateReads + Number(mode === 'bad_read'));
    assert.match((await page(aBrowser)).html, notice);
    assert.deepEqual(await cart('first', aId), aCart);
    failures.push(outcome);
  }

  const replaced = deferredRead();
  fixture.setup('A', 'ok', replaced);
  const slow = credentials(aBrowser, await ticket(aBrowser, aId), 'A');
  await replaced.started.promise;
  assert.deepEqual(state(aId).saved, original);
  assert.equal((await permitStatus(aId, A)).connected, true);
  fixture.setup('A', 'ok');
  assert.equal((await credentials(aBrowser, await ticket(aBrowser, aId), 'A')).status, 303);
  assert.match((await page(aBrowser)).html, /data-status-code="ACCOUNT_EXPIRING">Expires soon<\/span>/);
  const replacement = state(aId).saved;
  assert.notEqual(replacement.expires_at, original.expires_at);
  assert.ok(replacement.session_enc !== original.session_enc);
  replaced.released.resolve();
  assert.equal((await slow).status, 303);
  assert.deepEqual(state(aId).saved, replacement);
  assert.equal(logs.some(line => fixture.markers.some(marker => line.includes(marker))), false);

  fixture.rotate('A');
  assert.deepEqual(await cart('first', aId), aCart);
  const rotated = state(aId).saved;
  assert.ok(rotated.session_enc !== replacement.session_enc);
  assert.notEqual(rotated.expires_at, replacement.expires_at);
  const interrupted = new DatabaseSync(stage.paths(aId).accountDb);
  interrupted.prepare(`UPDATE shufersal_login_attempts SET outcome='running', worker='interrupted-worker', expires_at=? WHERE store_account_id=?`)
    .run(Date.now() + 60_000, aId);
  interrupted.close();
  await stage.restart();
  assert.equal((await permitStatus(aId, A)).outcome, 'unknown');
  assert.deepEqual(state(aId).saved, rotated);
  assert.deepEqual(await cart('first', aId), aCart);
  assert.deepEqual({ local: state(bId), retailer: fixture.snapshots('B') }, bBaseline);
  const stale = await ticket(aBrowser, aId);
  db.prepare('UPDATE personal_shufersal SET permit_until=? WHERE user_id=?').run(Date.now() - 1, A);
  const attemptsBefore = fixture.snapshots('A').logins;
  assert.equal((await credentials(aBrowser, stale, 'A')).status, 403);
  assert.equal(fixture.snapshots('A').logins, attemptsBefore);
  const logoutTicket = await ticket(aBrowser, aId);
  assert.equal((await form(aBrowser, 'logout')).status, 303);
  assert.equal((await credentials(aBrowser, logoutTicket, 'A')).status, 403);
  aBrowser = await login('first');
  const portalTicket = await ticket(aBrowser, aId);
  await stand.restart();
  assert.equal((await credentials(aBrowser, portalTicket, 'A')).status, 403);
  aBrowser = await login('first');

  const end = deferredRead();
  fixture.setup('A', 'ok', end);
  const late = credentials(aBrowser, await ticket(aBrowser, aId), 'A');
  await end.started.promise;
  const rotation = deferredRead();
  fixture.rotate('A', rotation);
  const lateRead = cart('first', aId);
  await rotation.started.promise;
  stage.offline(true);
  const pending = await disconnect(aBrowser, aId);
  assert.equal(pending.status, 503);
  assert.match(pending.html, /Disconnect is pending/);
  await assert.rejects(mcp('first', 'shufersal_view_cart', { store_account_id: aId }), { code: 'ACCOUNT_RECONNECT_REQUIRED' });
  db.prepare('DELETE FROM store_account_selections WHERE user_id=?').run(A);
  await assert.rejects(mcp('first', 'select_store_account', { store: SHUFERSAL, store_account_id: aId }), { code: 'ACCOUNT_RECONNECT_REQUIRED' });
  assert.equal(db.prepare('SELECT store_account_id FROM store_account_selections WHERE user_id=?').get(A).store_account_id, aId);
  stage.offline(false);
  assert.match((await page(aBrowser)).html, />Not connected<\/span>/);
  end.released.resolve();
  rotation.released.resolve();
  assert.equal((await late).status, 303);
  assert.deepEqual(await lateRead, aCart);
  assert.equal(state(aId).saved.session_enc, null);
  assert.equal(state(aId).saved.expires_at, null);
  assert.equal(state(aId).receipt.outcome, 'disconnected');
  await assert.rejects(fs.stat(path.join(stage.paths(aId).folder, 'cookies.json')), { code: 'ENOENT' });
  await stage.restart();
  await assert.rejects(mcp('first', 'shufersal_view_cart', { store_account_id: aId }), { code: 'ACCOUNT_RECONNECT_REQUIRED' });
  assert.equal(state(aId).saved.session_enc, null);
  assert.deepEqual(fixture.snapshots('A').cart, aCart);
  assert.deepEqual({ local: state(bId), retailer: fixture.snapshots('B') }, bBaseline);
  assert.deepEqual(await cart('second', bId), bCart);

  const legacyJar = fixture.makeJar('legacy');
  saveSession(pi, stage.vault, stage.legacy.id, legacyJar, { expiresAt: jarExpiry(legacyJar) });
  writeCookieJar(stage.legacyFile, legacyJar);
  assert.deepEqual(await cart('owner'), beforeLegacy.cart);
  assert.equal(fixture.snapshots('legacy').logins, beforeLegacy.logins);
  const expired = fixture.makeJar('legacy', { seconds: -3600 });
  saveSession(pi, stage.vault, stage.legacy.id, expired, { expiresAt: jarExpiry(expired) });
  writeCookieJar(stage.legacyFile, expired);
  assert.deepEqual(await cart('owner'), beforeLegacy.cart);
  assert.equal(fixture.snapshots('legacy').logins, beforeLegacy.logins + 1);
  await fs.rm(stage.legacyFile, { force: true });
  fixture.setup('legacy', 'reject');
  assert.equal((await mcp('owner', 'shufersal_view_cart')).isError, true);
  assert.equal((await mcp('owner', 'shufersal_view_cart')).isError, true);
  assert.equal(fixture.snapshots('legacy').logins, beforeLegacy.logins + 2);
  await assert.rejects(mcp('first', 'shufersal_view_cart', { store_account_id: aId }), { code: 'ACCOUNT_RECONNECT_REQUIRED' });
  assert.equal(fixture.snapshots('legacy').logins, beforeLegacy.logins + 2);
  assert.deepEqual(fixture.snapshots('legacy').cart, beforeLegacy.cart);

  const central = Buffer.concat(await Promise.all([stand.env.GROCERY_DATABASE_FILE, `${stand.env.GROCERY_DATABASE_FILE}-wal`].map(file => fs.readFile(file))));
  const counts = Object.fromEntries(Object.entries({ browser: traces.join('\n'), peer: stage.peerTraffic.join('\n'), logs: logs.join('\n'), sentinel: central.toString('utf8') })
    .map(([name, value]) => [name, fixture.markers.reduce((sum, marker) => sum + value.split(marker).length - 1, 0)]));
  assert.deepEqual(counts, { browser: 0, peer: 0, logs: 0, sentinel: 0 });
  assert.equal(db.prepare('SELECT count(*) n FROM store_accounts WHERE session_enc IS NOT NULL').get().n, 0);
  const localB = new DatabaseSync(stage.paths(bId).accountDb, { readOnly: true });
  try { assert.ok(loadSession(localB, stage.vault, bId)); } finally { localB.close(); }
  t.diagnostic(JSON.stringify({ version: FULL_VERSION, commit: BUILD.commit, cases: { first: ['rejected', 'unknown', 'connected'], replacement: failures,
    lateReplacement: 'preserved-newer', lateDisconnect: 'disconnected', disconnectAfterOffline: 'resumed', restart: 'active-preserved-and-interruption-unknown',
    portalRestart: 'permit-refused', expiredPermit: 'refused', signedOutPermit: 'refused', cookieRotation: 'persisted-and-fenced' },
  before: { A: aCart, B: bCart, legacy: beforeLegacy.cart }, after: { A: fixture.snapshots('A'), B: fixture.snapshots('B'), legacy: fixture.snapshots('legacy') },
  untouchedB: true, leaks: counts }));
});

test('migration 5 preserves the central guard on schema 4 and keeps personal login data off the guarded Pi database', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grocery-shufersal-v4-'));
  const file = path.join(dir, 'grocery.db');
  const old = new DatabaseSync(file);
  migrate(old, MIGRATIONS.slice(0, 4));
  const owner = ensureLocalOwner(old, {});
  const account = ensureEnvironmentStoreAccount(old, SHUFERSAL, owner.id);
  assert.deepEqual(setCentralWriteLock(old, true), { locked: true, changed: true });
  old.close();
  const db = await openDatabase(file);
  t.after(async () => { db.close(); await fs.rm(dir, { recursive: true, force: true }); });
  assert.deepEqual(centralWriteStatus(db), { locked: true });
  const add = db.prepare('INSERT INTO personal_shufersal (store_account_id,user_id) VALUES (?,?)');
  assert.throws(() => add.run(account.id, owner.id), /GROCERY_CENTRAL_WRITES_LOCKED/);
  assert.deepEqual(setCentralWriteLock(db, false), { locked: false, changed: true });
  add.run(account.id, owner.id);
  setCentralWriteLock(db, true);
  assert.throws(() => db.exec('UPDATE personal_shufersal SET generation=1'), /GROCERY_CENTRAL_WRITES_LOCKED/);
  assert.throws(() => db.exec('DELETE FROM personal_shufersal'), /GROCERY_CENTRAL_WRITES_LOCKED/);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.prepare('SELECT count(*) n FROM shufersal_login_attempts').get().n, 0);
  db.exec('DROP TRIGGER grocery_personal_shufersal_guard_delete');
  assert.throws(() => centralWriteStatus(db), /personal Shufersal write guard is incomplete/);
});
