import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { backup } from 'node:sqlite';
import {
  createRemoteAccountHealth, createRemoteProfileStore, createRemoteSignIn, createSentinelAccountOperations,
} from '../src/cutover-accounts.js';
import { setCentralWriteLock } from '../src/db/central-write-guard.js';
import { openDatabase } from '../src/db/database.js';
import { ensureEnvironmentStoreAccount, ensureLocalOwner, loadPiStoreBindings } from '../src/db/people.js';
import { getAddress, getProfile } from '../src/db/profile.js';
import { loadSession, saveSession } from '../src/db/sessions.js';
import { createVault, newMasterKey } from '../src/db/vault.js';
import { StoreError } from '../src/normalize.js';
import { startAccountServer } from '../src/web/account.js';

const issuer = 'https://identity.example.test';
const ownerEmail = 'owner@example.test';
const shopperEmail = 'shopper@example.test';
const settings = () => ({
  GROCERY_CUTOVER_ISSUER: issuer + '/',
  GROCERY_OWNER_EMAIL: ownerEmail,
  GROCERY_OAUTH_USERS: shopperEmail + ':shopper,unprojected@example.test:viewer',
  GROCERY_MASTER_KEY: newMasterKey(2),
});

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grocery-cutover-accounts-'));
  const source = await openDatabase(path.join(dir, 'pi.db'));
  const owner = ensureLocalOwner(source, { GROCERY_OWNER_EMAIL: ownerEmail });
  const account = ensureEnvironmentStoreAccount(source, 'rami-levy', owner.id);
  source.prepare("INSERT INTO users (id,idp_sub,email,created_at) VALUES ('shopper','seed',?,'fixture')").run(shopperEmail);
  const target = path.join(dir, 'sentinel.db');
  await backup(source, target);
  const central = await openDatabase(target);
  setCentralWriteLock(source, true);
  t.after(async () => {
    central.close();
    source.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { source, central, ownerId: owner.id, account };
}

test('verified cutover sign-in updates the Sentinel identities and keeps existing Pi store bindings', async t => {
  const { source, central, ownerId, account } = await setup(t);
  const env = settings();
  assert.equal(createSentinelAccountOperations(central, {}).size, 0);
  assert.throws(() => createSentinelAccountOperations(central, { ...env, GROCERY_MASTER_KEY: '' }), /Sentinel master key/);
  assert.throws(() => loadPiStoreBindings(source, ['shufersal']), /no shufersal store account/);
  assert.equal(loadPiStoreBindings(source, ['rami-levy']).accounts[0].id, account.id);
  const operations = createSentinelAccountOperations(central, env);
  const seen = [];
  const request = async operation => {
    seen.push(operation);
    return operations.get(operation.op)(operation);
  };
  const claims = { sub: 'subject', email: shopperEmail, email_verified: true };
  let emailCalls = 0;
  const verify = async () => claims;
  verify.email = async (token, verified) => {
    assert.equal(token, 'verified-token');
    assert.equal(verified, claims);
    emailCalls++;
    return verified.email;
  };
  const authenticate = createRemoteSignIn({ request, ownerId, issuer, verify });
  assert.deepEqual(await authenticate('verified-token'), { userId: 'shopper', role: 'shopper' });
  assert.deepEqual(await authenticate('verified-token'), { userId: 'shopper', role: 'shopper' });
  assert.equal(emailCalls, 1);
  assert(seen.every(operation => !Object.values(operation).includes('verified-token')));
  assert.equal(source.prepare('SELECT count(*) AS n FROM identities').get().n, 0);
  assert.equal(source.prepare("SELECT last_seen_at FROM users WHERE id='shopper'").get().last_seen_at, null);
  assert.equal(central.prepare('SELECT user_id FROM identities').get().user_id, 'shopper');
  assert(central.prepare("SELECT last_seen_at FROM users WHERE id='shopper'").get().last_seen_at);
  assert.deepEqual(await createRemoteAccountHealth(request, ownerId, issuer)(), { ok: true });
  assert.deepEqual(await createRemoteAccountHealth(request, 'wrong', issuer)(), { ok: false });
  assert.deepEqual(await createRemoteAccountHealth(request, ownerId, 'wrong')(), { ok: false });
  await assert.rejects(request({ op: 'identity_sign_in', ownerId, issuer, subject: null }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(request({ op: 'identity_sign_in', ownerId, issuer, subject: 'new', email: 'unprojected@example.test' }), { code: 'FORBIDDEN' });
  assert.equal(central.prepare('SELECT count(*) AS n FROM users').get().n, 2);
  central.prepare("UPDATE users SET disabled_at='fixture' WHERE id='shopper'").run();
  await assert.rejects(authenticate('verified-token'), { code: 'FORBIDDEN' });
  const offline = createRemoteSignIn({ ownerId, issuer, verify, request: async () => {
    throw new StoreError('Peer unavailable', 'PEER_UNAVAILABLE');
  } });
  await assert.rejects(offline('verified-token'), { code: 'server_error' });
});

test('the account page writes encrypted profile and address on Sentinel and preserves the local store session', async t => {
  const { source, central, ownerId, account } = await setup(t);
  const env = settings();
  const piVault = createVault({ GROCERY_MASTER_KEY: newMasterKey(1) });
  saveSession(source, piVault, account.id, { fixture: true });
  const operations = createSentinelAccountOperations(central, env);
  let unavailable = false;
  const request = async operation => {
    if (unavailable) throw new StoreError('Peer unavailable', 'PEER_UNAVAILABLE');
    assert(!Object.hasOwn(operation.fields ?? {}, 'password'));
    return operations.get(operation.op)(operation);
  };
  const server = await startAccountServer({
    host: '127.0.0.1', port: 0, db: source, vault: piVault, ownerId,
    profiles: createRemoteProfileStore(request, ownerId),
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/account';
  const load = async () => (await fetch(url)).text();
  const post = (name, fields, html) => {
    const csrf = new RegExp(`action="/account/${name}">\\s*<input type="hidden" name="csrf" value="([^"]+)"`).exec(html)[1];
    return fetch(`${url}/${name}`, { method: 'POST', body: new URLSearchParams({ csrf, ...fields }) });
  };
  const profile = { firstName: 'Fixture', lastName: 'Owner', email: ownerEmail, phone: '0500000000', password: 'excluded' };
  const html = await load();
  assert.equal((await post('profile', profile, html)).status, 200);
  assert.equal((await post('address', { city: 'Fixture', street: 'Test', houseNumber: '1', apartment: '2' }, html)).status, 200);
  assert.match(await load(), /name="firstName"[^>]*value="Fixture"/);
  assert.equal(getProfile(source, piVault, ownerId).firstName, null);
  assert.equal(getAddress(source, piVault, ownerId), null);
  const vault = createVault(env);
  assert.equal(getProfile(central, vault, ownerId).phone, '+972500000000');
  assert.equal(getAddress(central, vault, ownerId).apartment, '2');
  assert.throws(() => getProfile(central, piVault, ownerId), /master key version 2/);
  await assert.rejects(request({ op: 'profile_read', ownerId: 'wrong' }), { code: 'FORBIDDEN' });
  assert.throws(() => operations.get('address_save')({ ownerId, fields: { password: 'excluded' } }), { code: 'INVALID_ARGUMENT' });

  unavailable = true;
  assert.equal((await post('profile', profile, html)).status, 503);
  const unavailablePage = await load();
  assert.match(unavailablePage, /These details are temporarily unavailable/);
  assert.doesNotMatch(unavailablePage, /name="firstName"/);
  assert.deepEqual(loadSession(source, piVault, account.id), { fixture: true });
  const disconnected = await post('disconnect', { account: account.id }, unavailablePage);
  assert.equal(disconnected.status, 200);
  assert.equal(loadSession(source, piVault, account.id), null);
  assert.equal(central.prepare('SELECT session_enc FROM store_accounts').get().session_enc, null);
});
