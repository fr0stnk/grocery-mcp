import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createTokenVerifier } from '../src/auth.js';
import { createSentinelPeerDispatcher } from '../src/cutover.js';
import { createRemoteSignIn, createSentinelAccountOperations } from '../src/cutover-accounts.js';
import { signIn } from '../src/db/identities.js';
import { registrationDigest } from '../src/db/public-registration.js';
import { createStoreSelections } from '../src/db/store-access.js';
import { storeAccountsFor } from '../src/db/people.js';
import { createPiStoreRouter } from '../src/pi-store-routing.js';
import { cartJson } from '../src/rami-cart.js';
import { bindingOf, STORE_ROUTING_VERSION } from '../src/store-routing-contract.js';
import { startPersonalAccount } from '../src/web/personal-account.js';
import { personalAccountStand, personas } from './fixtures/personal-account-stand.js';

const root = '/account/register';
const enrollmentCookie = '__Host-grocery_registration';
const loginCookie = '__Host-grocery_login';
const accountCookie = '__Host-grocery_account';
const getCookie = (res, name) => res.headers.getSetCookie().find(value => value.startsWith(name + '='));
const pair = (res, name) => getCookie(res, name)?.split(';', 1)[0];
const emailCode = message => message.text.split('\n')[2];

function browser(stand) {
  const { origin, fetcher } = stand;
  const request = (url, cookie, options) => fetcher(new URL(url, origin), {
    ...options, headers: { ...(cookie && { cookie }), ...options?.headers },
  });
  const post = (url, body, cookie, headers) => request(url, cookie, {
    method: 'POST', body: new URLSearchParams(body),
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded', ...headers },
  });
  async function begin(who, variant, enrollment) {
    const started = enrollment ? await request(root + '/continue', enrollment) : await request('/account/login');
    assert.equal(started.status, 303);
    const authorization = new URL(started.headers.get('location'));
    assert.equal(authorization.origin, stand.issuer);
    assert.equal(authorization.searchParams.get('prompt'), enrollment ? 'login' : null);
    authorization.searchParams.set('fixture_user', who);
    if (variant) authorization.searchParams.set('fixture_case', variant);
    const authorized = await request(authorization);
    assert.equal(authorized.status, 303);
    const target = new URL(authorized.headers.get('location'));
    const login = pair(started, loginCookie);
    return { complete: (cookie = enrollment) => request(target, [login, cookie].filter(Boolean).join('; ')) };
  }
  return { request, post, begin };
}

async function waitForMail(stand, count) {
  const { mail } = stand.registration;
  for (let i = 0; mail.length < count && i < 100; i++) await delay(20);
  assert.equal(mail.length, count);
  return mail[count - 1];
}

test('public enrollment uses verified mail and passkey, then exposes only explicitly selected scoped grants', async t => {
  const stand = await personalAccountStand({ registration: true });
  t.after(() => stand.close());
  const { db, pi, env, issuer, owner, member, registration: { users, enrollment } } = stand;
  const { request, post, begin } = browser(stand);
  const address = 'registered@example.test';
  const registered = () => db.prepare('SELECT id FROM users WHERE public_registration=1').all();
  const attempts = () => db.prepare('SELECT * FROM public_registrations').all();
  const login = identity => createSentinelAccountOperations(db, env).get('identity_sign_in')({ ownerId: owner.id, issuer, ...identity });
  const authenticate = createRemoteSignIn({ issuer, ownerId: owner.id,
    request: request => createSentinelAccountOperations(db, env).get(request.op)(request),
    verify: createTokenVerifier({ issuer, audience: 'grocery-mcp-fixture',
      fetchJson: async (url, headers) => (await stand.fetcher(url, { headers })).json() }),
  });
  const [inviteSubject] = personas.first;
  const ownerLogin = { subject: personas.owner[0], email: personas.owner[1] };
  const memberLogin = { subject: personas.member[0], email: personas.member[1] };

  assert.match(await (await request('/account')).text(), /href="\/account\/register"/);
  assert.equal((await request(root + '/confirm?code=inert')).status, 200);
  assert.equal(attempts().length, 0);
  assert.equal((await request(root + '/continue')).headers.get('location'), root);
  assert.equal((await post(root + '/continue', {})).status, 405);
  assert.equal((await post(root, { email: address }, null, { origin: 'https://other.example.test' })).status, 403);
  assert.equal((await post(root, { email: address }, null, { 'content-type': 'application/json' })).status, 415);
  assert.equal((await post(root, { email: address, role: 'owner' })).status, 400);
  assert.equal((await post(root, [['email', 'invalid'], ['email', address]])).status, 400);
  const responses = await Promise.all([address, address.toUpperCase(), ownerLogin.email, memberLogin.email, personas.first[1]].map(email => post(root, { email })));
  assert.ok(responses.every(response => response.status === 202));
  assert.equal(new Set(await Promise.all(responses.map(response => response.text()))).size, 1);
  const mail = await waitForMail(stand, 1);
  assert.equal(mail.to, address);
  assert.equal(new URL(mail.text.match(/https:\/\/\S+/)[0]).search, '');
  const code = emailCode(mail);
  const [reservation] = attempts();
  assert.equal(reservation.phase, 'pending');
  assert.doesNotMatch(JSON.stringify(reservation), new RegExp(address + '|' + code));
  assert.equal(enrollment.creates, 0);
  assert.equal((await request(root + '/confirm?code=' + code)).status, 200);
  assert.equal(attempts()[0].phase, 'pending');
  assert.throws(() => login({ subject: reservation.provider_subject, email: ownerLogin.email }), { code: 'FORBIDDEN' });
  assert.throws(() => login({ subject: 'second-owner-subject', email: ownerLogin.email }), { code: 'FORBIDDEN' });
  assert.throws(() => login({ subject: 'second-member-subject', email: memberLogin.email }), { code: 'FORBIDDEN' });
  assert.equal(login(ownerLogin).role, 'owner');
  assert.equal(login(memberLogin).userId, member.userId);
  const firstLegacy = signIn(db, { issuer, subject: 'legacy-new-subject', email: 'legacy-new@example.test' }, {
    ownerId: owner.id, members: new Map([['legacy-new@example.test', 'viewer']]), allowPublicRegistration: true,
  });
  assert.equal(firstLegacy.role, 'viewer');
  assert.equal(storeAccountsFor(db, firstLegacy.userId).length, 2);
  assert.equal((await (await begin('first')).complete()).status, 303);
  assert.equal(db.prepare('SELECT count(*) AS n FROM identities WHERE subject=?').get(inviteSubject).n, 1);

  const confirmation = await Promise.all([post(root + '/confirm', { code }), post(root + '/confirm', { code })]);
  assert.deepEqual(confirmation.map(response => response.status).sort(), [200, 403]);
  const confirmed = confirmation.find(response => response.ok);
  const enrolled = pair(confirmed, enrollmentCookie);
  const page = await confirmed.text();
  assert.match(page, /TestCode0001/);
  assert.match(page, /\/login\/alternative\/code"/);
  assert.match(page, /href="\/account\/register\/continue"/);
  assert.match(page, /\/logout"/);
  assert.match(getCookie(confirmed, enrollmentCookie), /HttpOnly; Secure; SameSite=Lax; Max-Age=1800$/);
  assert.equal(confirmed.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(page, new RegExp(address + '|' + code));
  assert.equal(users.get(reservation.provider_subject).email, address);
  assert.equal(enrollment.codes, 1);
  assert.equal(registered().length, 0);
  assert.equal(attempts()[0].email_enc, null);
  assert.throws(() => login({ subject: reservation.provider_subject, email: ownerLogin.email }), { code: 'FORBIDDEN' });

  const subject = reservation.provider_subject;
  await assert.rejects(() => authenticate(stand.mcpToken(subject, { email: ownerLogin.email, role: 'owner' })), { code: 'FORBIDDEN' });
  for (const [who, variant, status] of [
    [subject, 'owner-email', 403], [subject, 'otp', 403], [subject, 'unverified', 403],
    [subject, 'nonce', 400], ['owner', '', 403],
  ]) {
    const response = await (await begin(who, variant, enrolled)).complete();
    assert.equal(response.status, status, variant || who);
    if (variant === 'otp') assert.match(await response.text(), /Continue with passkey/);
    assert.equal(registered().length, 0);
  }
  const wrongBrowser = await begin(subject, '', enrolled);
  const tokensBefore = stand.calls.token;
  assert.equal((await wrongBrowser.complete(enrollmentCookie + '=unrelated')).status, 403);
  assert.equal(stand.calls.token, tokensBefore);
  assert.equal((await wrongBrowser.complete()).status, 400);
  assert.equal((await (await begin(subject)).complete()).status, 403);

  await stand.restart();
  const finish = await begin(subject, '', enrolled);
  const callbacks = await Promise.all([finish.complete(), finish.complete()]);
  assert.deepEqual(callbacks.map(response => response.status).sort(), [303, 400]);
  const session = pair(callbacks.find(response => response.status === 303), accountCookie);
  const [{ id }] = registered();
  assert.equal(registered().length, 1);
  assert.equal(attempts().length, 0);
  assert.match(await (await request('/account', session)).text(), /registered@example\.test/);
  assert.equal((await (await begin(subject)).complete()).status, 303);
  assert.equal(db.prepare('SELECT user_id FROM identities WHERE issuer=? AND subject=?').get(issuer, subject).user_id, id);
  assert.equal((await post(root, { email: address })).status, 202);
  assert.equal(attempts().length, 0);
  assert.throws(() => login({ subject: 'other-registered-subject', email: address }), { code: 'FORBIDDEN' });
  assert.throws(() => pi.exec('INSERT INTO registration_mail_attempts VALUES (0)'), /GROCERY_CENTRAL_WRITES_LOCKED/);
  assert.throws(() => pi.exec(`INSERT INTO public_registrations (email_hash, provider_subject, requested_at, expires_at, phase)
    VALUES ('test', 'test', 0, 0, 'pending')`), /GROCERY_CENTRAL_WRITES_LOCKED/);

  const principal = await authenticate(stand.mcpToken(subject, { email: ownerLogin.email, role: 'owner' }));
  assert.deepEqual(principal, { userId: id, role: 'registered' });
  assert.deepEqual(storeAccountsFor(db, id), []);
  const selections = createStoreSelections(db);
  assert.deepEqual(selections.list(id), []);
  const authorized = storeAccountsFor(db, owner.id).find(account => account.store === 'shufersal');
  await assert.rejects(() => createPiStoreRouter({})({ op: 'list', principal, routingVersion: STORE_ROUTING_VERSION,
    bindings: [{ ...bindingOf(authorized), explicit: false, write: false }] }), { code: 'FORBIDDEN' });
  const piCalls = [];
  const history = { now: Date.now, rows: async () => [{ store: 'shufersal', price: 4, product_id: 'P_A', day: '2026-01-01' }] };
  const dispatch = createSentinelPeerDispatcher({ db, history, accountRouting: true, requestPi: async request => {
    piCalls.push(request);
    assert.equal(request.accountId, authorized.id);
    return { content: [{ type: 'text', text: '{"fixture":true}' }] };
  } });
  const call = (name, args = {}) => dispatch({ principal, op: 'call', params: { name, arguments: args } });
  const list = (actor = principal) => dispatch({ principal: actor, op: 'list' });
  assert.deepEqual(cartJson(await call('list_store_accounts')), { accounts: [], selections: [] });
  assert.ok(!(await list()).tools.some(tool => /^(?:shufersal_|rami_levy_|search_all_stores|compare_basket)/.test(tool.name)));
  await assert.rejects(() => list({ ...principal, role: 'owner' }), { code: 'FORBIDDEN' });
  await assert.rejects(() => call('search_all_stores', { query: 'fixture', stores: ['shufersal'] }), { code: 'FORBIDDEN' });
  await assert.rejects(() => call('shufersal_view_cart', { store_account_id: authorized.id }), { code: 'FORBIDDEN' });
  assert.equal((await call('price_history', { productId: 'P_A', store: 'shufersal' })).isError, true);
  db.prepare("INSERT INTO store_access (store_account_id, user_id, role, created_at) VALUES (?, ?, 'viewer', '')").run(authorized.id, id);
  await assert.rejects(() => call('shufersal_view_cart', { store_account_id: authorized.id }), { code: 'ACCOUNT_NOT_SELECTED' });
  assert.equal(piCalls.length, 0);
  selections.choose(id, authorized.id, 'shufersal');
  assert.deepEqual(cartJson(await call('shufersal_view_cart', { store_account_id: authorized.id })), { fixture: true });
  assert.equal(piCalls[0].bindings[0].write, false);
  assert.equal(piCalls[0].routingVersion, STORE_ROUTING_VERSION);
  db.prepare('DELETE FROM store_access WHERE store_account_id=? AND user_id=?').run(authorized.id, id);
  await assert.rejects(() => call('shufersal_view_cart', { store_account_id: authorized.id }), { code: 'FORBIDDEN' });
  assert.equal(piCalls.length, 1);
  db.prepare("UPDATE users SET disabled_at='disabled' WHERE id=?").run(id);
  assert.throws(() => login({ subject }), { code: 'FORBIDDEN' });
  await assert.rejects(() => authenticate(stand.mcpToken(subject)), { code: 'FORBIDDEN' });
  assert.equal((await (await begin(subject)).complete()).status, 403);
  await assert.rejects(list, { code: 'FORBIDDEN' });
});

test('expired or interrupted registration retries reuse its own provider identity and respect the shared mail limit', async t => {
  let time = Date.now();
  const stand = await personalAccountStand({ now: () => time, registration: true });
  t.after(() => stand.close());
  const { db, env, registration: { users, enrollment } } = stand;
  const { request, post, begin } = browser(stand);
  await assert.rejects(() => startPersonalAccount({ ...env, GROCERY_STORE_ACCOUNT_ROUTING: '0' }), /requires scoped store account routing/);
  await assert.rejects(() => startPersonalAccount({ ...env, GROCERY_REGISTRATION_HASH_KEY: '' }), /32-byte hash key/);
  const address = 'interrupted@example.test';
  assert.equal((await post(root, { email: address })).status, 202);
  const first = emailCode(await waitForMail(stand, 1));
  enrollment.failCreateResponse = true;
  assert.equal((await post(root + '/confirm', { code: first })).status, 403);
  const lock = db.prepare('SELECT * FROM public_registrations').get();
  assert.equal(lock.phase, 'provisioning');
  assert.equal(users.size, 1);
  assert.equal(enrollment.codes, 0);
  assert.equal((await post(root + '/confirm', { code: first })).status, 403);
  assert.equal((await post(root, { email: address })).status, 202);
  assert.equal(db.prepare('SELECT count(*) AS n FROM registration_mail_attempts').get().n, 1);

  time += 30 * 60_000;
  enrollment.failCreateResponse = false;
  await stand.restartProvisioner();
  await stand.restart();
  assert.equal((await post(root, { email: address })).status, 202);
  const second = emailCode(await waitForMail(stand, 2));
  assert.notEqual(first, second);
  const recovered = await post(root + '/confirm', { code: second });
  assert.equal(recovered.status, 200);
  assert.equal(enrollment.creates, 1);
  assert.equal(enrollment.reads, 1);
  assert.equal(enrollment.codes, 1);
  assert.equal(users.has(lock.provider_subject), true);
  assert.equal((await (await begin(lock.provider_subject, '', pair(recovered, enrollmentCookie))).complete()).status, 303);
  const person = db.prepare('SELECT user_id FROM identities WHERE subject=?').get(lock.provider_subject);
  assert.ok(person.user_id);
  assert.deepEqual(storeAccountsFor(db, person.user_id), []);

  enrollment.failMail = true;
  assert.equal((await post(root, { email: 'mail-down@example.test' })).status, 202);
  const failedMail = await waitForMail(stand, 3);
  assert.equal(failedMail.to, 'mail-down@example.test');
  time += 15 * 60_000;
  assert.equal((await post(root + '/confirm', { code: emailCode(failedMail) })).status, 403);
  enrollment.failMail = false;
  const requests = await Promise.all(Array.from({ length: 32 }, (_, i) => post(root, { email: `rate-${i}@example.test` })));
  assert.ok(requests.every(response => response.status === 202));
  await waitForMail(stand, 30);
  assert.equal(db.prepare('SELECT count(*) AS n FROM registration_mail_attempts').get().n, 30);
  time += 60 * 60_000;
  assert.equal((await post(root, { email: 'after-limit@example.test' })).status, 202);
  await waitForMail(stand, 31);

  env.GROCERY_PUBLIC_REGISTRATION = '0';
  await stand.restart();
  assert.equal((await request(root)).status, 404);
  assert.doesNotMatch(await (await request('/account')).text(), /Create an account/);
  assert.equal((await (await begin(lock.provider_subject)).complete()).status, 403);
  assert.equal((await (await begin('owner')).complete()).status, 303);
});

test('the socket admits one verified enrollment and cannot adopt another Pocket ID user', async t => {
  let time = Date.now();
  const stand = await personalAccountStand({ now: () => time, registration: true });
  t.after(() => stand.close());
  const { db, env, registration: { users, enrollment } } = stand;
  const socketPath = env.GROCERY_REGISTRATION_SOCKET;
  assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
  assert.ok(!Object.keys(env).some(name => name.includes('POCKET_ID')));
  const key = Buffer.from(env.GROCERY_REGISTRATION_HASH_KEY, 'base64');
  const digest = (kind, value) => registrationDigest(key, kind, value);
  const email = 'scope@example.test';
  const subject = randomUUID();
  const browser = randomBytes(32).toString('base64url');
  const otherBrowser = randomBytes(32).toString('base64url');
  const add = db.prepare(`INSERT INTO public_registrations
    (email_hash, browser_hash, provider_subject, requested_at, expires_at, attempted, phase) VALUES (?,?,?,?,?,1,?)`);
  const update = db.prepare('UPDATE public_registrations SET phase = ?, browser_hash = ?, expires_at = ? WHERE provider_subject = ?');
  const invoke = (body, path = '/provision', type = 'application/json') => new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path, method: 'POST', headers: { 'content-type': type } }, async response => {
      try {
        let data = '';
        for await (const chunk of response) data += chunk;
        resolve({ status: response.statusCode, data: JSON.parse(data) });
      } catch (error) { reject(error); }
    });
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
  const payload = { browser, email };
  add.run(digest('email', email), digest('browser', browser), subject, time, time + 60_000, 'pending');
  assert.equal((await invoke(payload)).status, 403);
  assert.equal((await invoke(payload, '/api/users')).status, 404);
  assert.equal((await invoke(payload, '/provision', 'text/plain')).status, 415);
  for (const extra of [{ subject }, { role: 'owner' }, { userGroupIds: [] }, { issuer: stand.issuer }]) {
    assert.equal((await invoke({ ...payload, ...extra })).status, 400);
  }
  update.run('provisioning', digest('browser', browser), time + 60_000, subject);
  assert.equal((await invoke({ browser, email: 'another@example.test' })).status, 403);
  assert.equal((await invoke({ email, browser: otherBrowser })).status, 403);
  const replies = await Promise.all([invoke(payload), invoke(payload)]);
  assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409]);
  assert.deepEqual(Object.keys(replies.find(reply => reply.status === 200).data), ['code']);
  assert.equal(enrollment.creates, 1);
  assert.equal(enrollment.codes, 1);
  const created = users.get(subject);
  assert.notEqual(created.username, 'grocery-' + subject);
  assert.equal(created.userGroups.length, 1);
  await stand.restartProvisioner();
  assert.equal((await invoke(payload)).status, 409);

  // The upstream ID is the same, but the account no longer carries the broker's private creation marker.
  time += 30 * 60_000;
  users.set(subject, { ...created, username: 'different-account' });
  update.run('provisioning', digest('browser', otherBrowser), time + 60_000, subject);
  assert.equal((await invoke({ email, browser: otherBrowser })).status, 503);
  assert.equal(enrollment.reads, 1);
  assert.equal(enrollment.codes, 1);
  assert.equal(enrollment.creates, 1);
  assert.equal((await invoke(payload)).status, 403);

  const foreignSubject = randomUUID();
  const next = randomBytes(32).toString('base64url');
  const foreignEmail = 'different@example.test';
  users.set(foreignSubject, { ...created, id: foreignSubject, email: foreignEmail, username: 'grocery-' + foreignSubject });
  add.run(digest('email', foreignEmail), digest('browser', next), foreignSubject, time, time + 60_000, 'provisioning');
  assert.equal((await invoke({ browser: next, email: foreignEmail })).status, 503);
  assert.equal(enrollment.reads, 1);
  assert.equal(enrollment.codes, 1);
  assert.equal(enrollment.creates, 2);
});
