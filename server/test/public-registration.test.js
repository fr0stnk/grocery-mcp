import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { solveChallenge } from 'altcha-lib';
import { deriveKey } from 'altcha-lib/algorithms/pbkdf2';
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
const enrollmentLoginCookie = '__Host-grocery_enrollment_login';
const accountCookie = '__Host-grocery_account';
const getCookie = (res, name) => res.headers.getSetCookie().find(value => value.startsWith(name + '='));
const pair = (res, name) => getCookie(res, name)?.split(';', 1)[0];
const emailCode = message => /^Verification code: (.+)$/m.exec(message.text)[1];
const emailLink = message => new URL(/^Confirm email: (\S+)$/m.exec(message.text)[1]);
const emailProof = message => new URLSearchParams(emailLink(message).hash.slice(1)).get('proof');
const handoffUrl = async response => new URL(/id="passkey-handoff"[^>]+href="([^"]+)"/.exec(await response.clone().text())[1].replaceAll('&amp;', '&'));

function browser(stand) {
  let browserCount = 0;
  const { origin, fetcher } = stand;
  const request = (url, cookie, options) => fetcher(new URL(url, origin), {
    ...options, headers: { ...(cookie && { cookie }), ...options?.headers },
  });
  const rawPost = (url, body, cookie, headers) => request(url, cookie, {
    method: 'POST', body: new URLSearchParams(body),
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded', ...headers },
  });
  async function challenge(headers) {
    const issued = await request(root + '/challenge', undefined, { headers });
    assert.equal(issued.status, 200);
    const parameters = await issued.json();
    const solution = await solveChallenge({ challenge: parameters, deriveKey, timeout: 8000 });
    assert.ok(solution);
    return Buffer.from(JSON.stringify({ challenge: parameters, solution })).toString('base64');
  }
  async function prepareRegistration(body, cookie, headers) {
    const fixtureHeaders = { 'x-fixture-ip': `198.51.100.${++browserCount}`, ...headers };
    const form = new URLSearchParams(body);
    form.set('altcha', await challenge(fixtureHeaders));
    return () => rawPost(root, form, cookie, fixtureHeaders);
  }
  async function post(url, body, cookie, headers) {
    if (url !== root) return rawPost(url, body, cookie, headers);
    const submit = await prepareRegistration(body, cookie, headers);
    return submit();
  }
  async function begin(who, variant, enrollment, handoff) {
    const started = handoff ?? (enrollment ? await request(root + '/continue', enrollment) : await request('/account/login'));
    assert.equal(started.status, handoff ? 200 : 303);
    const location = handoff ? await handoffUrl(started) : new URL(started.headers.get('location'));
    const authorization = handoff ? new URL(new URLSearchParams(location.hash.slice(1)).get('enrollment'), location.origin) : location;
    assert.equal(authorization.origin, stand.issuer);
    assert.equal(authorization.searchParams.get('prompt'), enrollment && !handoff ? 'login' : null);
    if (handoff) assert.equal(authorization.searchParams.get('max_age'), '180');
    authorization.searchParams.set('fixture_user', who);
    if (variant) authorization.searchParams.set('fixture_case', variant);
    const authorized = await request(authorization);
    assert.equal(authorized.status, 303);
    const target = new URL(authorized.headers.get('location'));
    const login = pair(started, enrollment ? enrollmentLoginCookie : loginCookie);
    return { complete: (cookie = enrollment) => request(target, [login, cookie].filter(Boolean).join('; ')) };
  }

  return { request, post, rawPost, challenge, begin, prepareRegistration };
}

async function waitForMail(stand, count) {
  const { mail } = stand.registration;
  for (let i = 0; mail.length < count && i < 100; i++) await delay(20);
  assert.equal(mail.length, count);
  return mail[count - 1];
}

test('public enrollment uses verified mail and passkey, then exposes only explicitly selected scoped grants', async t => {
  const logs = [];
  const stand = await personalAccountStand({ registration: true, logRegistration: event => logs.push(event) });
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

  const confirmation = await Promise.all([
    post(root + '/confirm', { code: code.toLowerCase() }), post(root + '/confirm', { proof: emailProof(mail) }),
  ]);
  assert.deepEqual(confirmation.map(response => response.status).sort(), [200, 403]);
  const confirmed = confirmation.find(response => response.ok);
  const enrolled = pair(confirmed, enrollmentCookie);
  const issuerHandoff = await handoffUrl(confirmed);
  assert.equal(issuerHandoff.origin, issuer);
  assert.equal(issuerHandoff.pathname, '/login/alternative/code');
  assert.equal(issuerHandoff.search, '');
  const handoff = new URLSearchParams(issuerHandoff.hash.slice(1));
  assert.equal(handoff.get('code'), 'TestCode0001');
  assert.equal(new URL(handoff.get('enrollment'), issuer).searchParams.get('max_age'), '180');
  assert.doesNotMatch(await confirmed.clone().text(), /<strong>TestCode0001<\/strong>/);
  assert.match(getCookie(confirmed, enrollmentCookie), /HttpOnly; Secure; SameSite=Lax; Max-Age=1800$/);
  assert.equal(confirmed.headers.get('cache-control'), 'no-store');
  assert.equal(users.get(reservation.provider_subject).email, address);
  assert.equal(enrollment.codes, 1);
  assert.equal(registered().length, 0);
  assert.equal(attempts()[0].email_enc, null);
  assert.throws(() => login({ subject: reservation.provider_subject, email: ownerLogin.email }), { code: 'FORBIDDEN' });

  const subject = reservation.provider_subject;
  await assert.rejects(() => authenticate(stand.mcpToken(subject, { email: ownerLogin.email, role: 'owner' })), { code: 'FORBIDDEN' });
  for (const [who, variant, status] of [
    [subject, 'owner-email', 403], [subject, 'otp', 403], [subject, 'stale-auth', 403], [subject, 'unverified', 403],
    [subject, 'nonce', 400], ['owner', '', 403],
  ]) {
    const response = await (await begin(who, variant, enrolled, variant === 'otp' ? confirmed : undefined)).complete();
    assert.equal(response.status, status, variant || who);
    if (variant === 'otp') assert.match(await response.text(), /Try your passkey again/);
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
  assert.deepEqual(new Set(logs.filter(event => event.attemptId).map(event => event.attemptId)), new Set([reservation.attempt_id]));
  const reasons = new Set(logs.filter(event => event.stage === 'callback').map(event => event.reason));
  for (const reason of ['subject_mismatch', 'fresh_passkey_required', 'verified_email_mismatch', 'browser_state_mismatch', 'oidc_verification_failed']) {
    assert.ok(reasons.has(reason), reason);
  }
  assert.ok(logs.some(event => event.stage === 'mail' && event.outcome === 'accepted'));
  assert.ok(logs.some(event => event.stage === 'callback' && event.outcome === 'completed'));
  assert.ok([address, code, emailProof(mail), subject, 'TestCode0001'].every(secret => !JSON.stringify(logs).includes(secret)));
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
  const { request, post, begin, prepareRegistration } = browser(stand);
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
  // Prepare proofs serially so the mail quota test can submit all requests concurrently.
  const submissions = [];
  for (let i = 0; i < 32; i++) {
    submissions.push(await prepareRegistration({ email: `rate-${i}@example.test` }));
  }
  const requests = await Promise.all(submissions.map(submit => submit()));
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

test('mail failures have safe diagnostics and preserve the neutral response and retry budget', async t => {
  let time = Date.now();
  const warnings = [];
  t.mock.method(console, 'warn', line => warnings.push(line));
  const stand = await personalAccountStand({ now: () => time, registration: true });
  t.after(() => stand.close());
  const { db, registration: { enrollment } } = stand;
  const { post } = browser(stand);
  const mailCount = () => stand.registration.mail.length;
  const budget = () => db.prepare('SELECT count(*) AS n FROM registration_mail_attempts').get().n;
  const waitForWarnings = async count => {
    for (let i = 0; warnings.length < count && i < 100; i++) await delay(20);
    assert.equal(warnings.length, count);
  };
  const failedAddress = 'temporary-mail-failure@example.test';
  enrollment.failMail = true;
  const failed = await post(root, { email: failedAddress });
  assert.equal(failed.status, 202);
  const confirmation = await failed.text();
  assert.match(confirmation, /wait 15 minutes/);
  const rejectedDelivery = await waitForMail(stand, 1);
  await waitForWarnings(1);
  assert.deepEqual(JSON.parse(warnings[0]), {
    event: 'registration_mail_failure', outcome: 'relay_http_error', status: 503,
  });

  enrollment.failMail = false;
  const retries = await Promise.all([failedAddress, failedAddress, personas.owner[1]].map(email => post(root, { email })));
  for (const response of retries) {
    assert.equal(response.status, 202);
    assert.equal(await response.text(), confirmation);
  }
  assert.equal(budget(), 1);
  assert.equal(mailCount(), 1);

  const unknownAddress = 'unknown-delivery@example.test';
  enrollment.dropMailResponse = true;
  const lost = await post(root, { email: unknownAddress });
  assert.equal(lost.status, 202);
  assert.equal(await lost.text(), confirmation);
  const possiblyDelivered = await waitForMail(stand, 2);
  await waitForWarnings(2);
  assert.deepEqual(JSON.parse(warnings[1]), { event: 'registration_mail_failure', outcome: 'transport_error' });
  assert.equal(budget(), 2);

  enrollment.dropMailResponse = false;
  const repeated = await post(root, { email: unknownAddress });
  assert.equal(repeated.status, 202);
  assert.equal(await repeated.text(), confirmation);
  assert.equal(mailCount(), 2);
  assert.equal(budget(), 2);
  assert.equal((await post(root + '/confirm', { code: emailCode(possiblyDelivered) })).status, 200);
  for (const value of [failedAddress, unknownAddress, emailCode(rejectedDelivery), emailCode(possiblyDelivered), 'fixture-mail-key']) {
    assert.ok(warnings.every(line => !line.includes(value)));
  }

  time += 15 * 60_000;
  const recovered = await post(root, { email: failedAddress });
  assert.equal(recovered.status, 202);
  assert.equal(await recovered.text(), confirmation);
  const replacement = await waitForMail(stand, 3);
  assert.notEqual(emailCode(replacement), emailCode(rejectedDelivery));
  assert.equal(budget(), 3);
  assert.equal(warnings.length, 2);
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

test('ALTCHA is expiring and single-use before mail, and each server-IP lane is bounded', async t => {
  let time = Date.now();
  const stand = await personalAccountStand({ now: () => time, registration: true });
  t.after(() => stand.close());
  const { request, rawPost, challenge } = browser(stand);
  const peer = ip => ({ 'x-fixture-ip': `192.0.2.${ip}` });
  const mail = stand.registration.mail;
  const proofRows = () => stand.db.prepare('SELECT digest,expires_at FROM public_registration_proofs').all();
  const post = (body, headers = peer(10)) => rawPost(root, body, null, headers);
  const email = 'gated@example.test';
  const page = await request(root);
  assert.match(page.headers.get('x-robots-tag'), /noindex/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'; connect-src 'self'; worker-src 'self'/);
  assert.doesNotMatch((await request('/account')).headers.get('content-security-policy'), /script-src/);
  const html = await page.text();
  assert.match(html, /<altcha-widget/);
  assert.doesNotMatch(html, /<script[^>]+https?:/);
  assert.equal((await request(root, null, { method: 'HEAD' })).status, 405);
  assert.equal((await request(root + '/challenge', null, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await post({ email })).status, 403);
  assert.equal((await post({ email, altcha: 'invalid' })).status, 403);

  const old = await challenge(peer(10));
  time += 301_000;
  assert.equal((await post({ email, altcha: old })).status, 403);
  assert.equal(mail.length, 0);
  assert.equal(proofRows().length, 0);

  const proof = await challenge(peer(10));
  const parsed = JSON.parse(Buffer.from(proof, 'base64').toString('utf8'));
  const forged = Buffer.from(JSON.stringify({ ...parsed, challenge: { ...parsed.challenge, signature: '0'.repeat(64) } })).toString('base64');
  assert.equal((await post({ email, altcha: forged })).status, 403);
  assert.equal((await post({ email, altcha: proof }, { ...peer(10), origin: 'https://other.example.test' })).status, 403);
  assert.equal(mail.length, 0);
  const replies = await Promise.all([post({ email, altcha: proof }), post({ email: 'also-gated@example.test', altcha: proof })]);
  assert.deepEqual(replies.map(response => response.status).sort(), [202, 403]);
  await waitForMail(stand, 1);
  assert.equal(proofRows().length, 1);
  assert.doesNotMatch(JSON.stringify(proofRows()), new RegExp(parsed.challenge.signature));
  await stand.restart();
  assert.equal((await post({ email, altcha: proof })).status, 403);
  assert.equal(mail.length, 1);

  for (let i = 0; i < 12; i++) {
    assert.equal((await request(root + '/challenge', null, { headers: peer(20) })).status, 200);
  }
  assert.equal((await request(root + '/challenge', null, { headers: { ...peer(20), 'x-forwarded-for': '203.0.113.99',
    'x-grocery-client-ip': '203.0.113.98' } })).status, 429);
  assert.equal((await request(root + '/challenge', null, { headers: peer(21) })).status, 200);
  for (let i = 0; i < 8; i++) assert.equal((await post({ email }, peer(30))).status, 403);
  assert.equal((await post({ email }, { ...peer(30), 'x-forwarded-for': '203.0.113.99' })).status, 429);
  for (let i = 0; i < 10; i++) assert.equal((await rawPost(root + '/confirm', {}, null, peer(40))).status, 403);
  assert.equal((await rawPost(root + '/confirm', {}, null, peer(40))).status, 429);
  time += 601_000;
  assert.equal((await request(root + '/challenge', null, { headers: peer(20) })).status, 200);
  assert.equal((await post({ email }, peer(30))).status, 403);
  assert.equal((await rawPost(root + '/confirm', {}, null, peer(40))).status, 403);
  assert.equal(mail.length, 1);
});

test('closing enrollment preserves existing browser and MCP identities and makes stale callbacks inert', async t => {
  const stand = await personalAccountStand({ registration: true, enrollmentStateLimit: 1 });
  t.after(() => stand.close());
  const { request, post, begin } = browser(stand);
  const count = () => stand.db.prepare('SELECT count(*) AS n FROM users WHERE public_registration=1').get().n;
  async function enroll(mail) {
    const link = emailLink(mail);
    const code = emailCode(mail);
    const proof = emailProof(mail);
    assert.ok(proof && proof !== code);
    assert.equal(link.search, '');
    const scanner = await request(link);
    assert.equal(scanner.status, 200);
    assert.equal(scanner.headers.get('referrer-policy'), 'same-origin');
    assert.doesNotMatch(await scanner.text(), new RegExp(proof + '|' + code));
    const confirmed = await post(root + '/confirm', { proof });
    assert.equal(confirmed.status, 200);
    const reserved = stand.db.prepare("SELECT provider_subject AS subject FROM public_registrations WHERE phase='ready'").get();
    return { subject: reserved.subject, browser: pair(confirmed, enrollmentCookie), confirmed };
  }
  assert.equal((await post(root, { email: 'first-public@example.test' })).status, 202);
  const firstMail = await waitForMail(stand, 1);
  const first = await enroll(firstMail);
  const pending = await begin(first.subject, '', first.browser, first.confirmed);
  assert.equal((await request(root + '/continue', first.browser)).status, 429);
  assert.equal((await post(root, { email: 'next-public@example.test' })).status, 202);
  const queued = await waitForMail(stand, 2);
  assert.equal((await post(root + '/confirm', { proof: emailProof(queued) })).status, 429);
  assert.equal(stand.db.prepare("SELECT count(*) AS n FROM public_registrations WHERE phase='pending'").get().n, 1);
  assert.equal(stand.registration.enrollment.codes, 1);
  assert.equal((await (await begin('owner')).complete()).status, 303);
  assert.equal((await pending.complete()).status, 303);
  assert.equal((await post(root + '/confirm', { code: emailCode(firstMail) })).status, 403);
  assert.equal(count(), 1);
  const next = await enroll(queued);
  const old = await begin(next.subject, '', next.browser, next.confirmed);
  stand.env.GROCERY_PUBLIC_ENROLLMENT = '0';
  delete stand.env.GROCERY_REGISTRATION_MAIL_URL;
  delete stand.env.GROCERY_REGISTRATION_MAIL_TOKEN;
  await stand.restart();
  for (const path of ['', '/challenge', '/confirm', '/continue', '/assets/bootstrap.js']) {
    assert.equal((await request(root + path, next.browser)).status, 404);
  }
  const tokenBefore = stand.calls.token;
  assert.equal((await old.complete()).status, 400);
  assert.equal(stand.calls.token, tokenBefore);
  assert.equal(count(), 1);
  assert.doesNotMatch(await (await request('/account')).text(), /Create an account/);
  assert.equal((await (await begin(first.subject)).complete()).status, 303);
  assert.equal((await (await begin(next.subject)).complete()).status, 403);
  const signIn = createSentinelAccountOperations(stand.db, stand.env).get('identity_sign_in');
  const identity = signIn({ ownerId: stand.owner.id, issuer: stand.issuer, subject: first.subject });
  assert.equal(identity.role, 'registered');
  assert.deepEqual(storeAccountsFor(stand.db, identity.userId), []);
  assert.equal((await (await begin('owner')).complete()).status, 303);
  const headers = { 'x-fixture-ip': '192.0.2.42' };
  for (let i = 0; i < 24; i++) assert.equal((await request('/account/login', null, { headers })).status, 303);
  assert.equal((await request('/account/login', null, { headers: { ...headers, 'x-forwarded-for': '192.0.2.99' } })).status, 429);
});

test('the registration listener requires authenticated ingress and groups IPv6 clients by /64', async t => {
  const stand = await personalAccountStand({ registration: true });
  t.after(() => stand.close());
  const { request, challenge } = browser(stand);
  const altcha = await challenge({ 'x-fixture-ip': '192.0.2.10' });
  const direct = (ip, key) => new Promise((resolve, reject) => {
    const request = http.request(stand.privateUrl + '/register', {
      method: 'POST', headers: { host: new URL(stand.origin).host, origin: stand.origin, 'x-grocery-client-ip': ip,
        'content-type': 'application/x-www-form-urlencoded', ...(key && { 'x-grocery-ingress': key }) },
    }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject);
    request.end(new URLSearchParams({ email: 'blocked@example.test', altcha }).toString());
  });
  assert.equal(await direct('192.0.2.10'), 429);
  assert.equal(await direct('192.0.2.10', 'fake-ingress-authentication-secret'), 429);
  assert.equal(await direct('192.0.2.10, 192.0.2.99', 'synthetic-only-registration-ingress-token'), 429);
  for (let i = 0; i < 12; i++) {
    assert.equal((await request(root + '/challenge', null, { headers: { 'x-fixture-ip': '2001:db8:0:1::' + i.toString(16) } })).status, 200);
  }
  assert.equal((await request(root + '/challenge', null, { headers: { 'x-fixture-ip': '2001:db8:0:1:0:0:0:ff' } })).status, 429);
  assert.equal((await request(root + '/challenge', null, { headers: { 'x-fixture-ip': '2001:db8:0:2::1' } })).status, 200);
  assert.equal(stand.registration.mail.length, 0);
});
