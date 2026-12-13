import assert from 'node:assert/strict';
import test from 'node:test';
import { centralWriteStatus } from '../src/db/central-write-guard.js';
import { storeAccountsFor } from '../src/db/people.js';
import { createProfileStore } from '../src/db/profile.js';
import { createVault } from '../src/db/vault.js';
import { startPersonalAccount } from '../src/web/personal-account.js';
import { personalAccountStand, personas } from './fixtures/personal-account-stand.js';

const sessionName = '__Host-grocery_account';
const loginName = '__Host-grocery_login';
const setCookie = (response, name) => response.headers.getSetCookie().find(value => value.startsWith(`${name}=`));
const cookiePair = (response, name) => setCookie(response, name)?.split(';', 1)[0];
const csrf = (html, action) => html.match(new RegExp(`action="/account/${action}">\\s*<input type="hidden" name="csrf" value="([^"]+)"`))?.[1];

test('personal account acceptance with an HTTPS OIDC issuer and separate Sentinel and Pi databases', async t => {
  let time = Date.now();
  const stand = await personalAccountStand({ now: () => time });
  t.after(() => stand.close());
  const { origin, db, pi, calls } = stand;
  const request = (url, cookie, options = {}) => stand.fetcher(new URL(url, origin), {
    ...options, headers: { ...(cookie && { cookie }), ...options.headers },
  });
  const post = (action, session, form, headers = {}) => request(`/account/${action}`, session, {
    method: 'POST', body: new URLSearchParams(form), headers: { origin, 'content-type': 'application/x-www-form-urlencoded', ...headers },
  });
  const identity = name => db.prepare('SELECT user_id, email FROM identities WHERE issuer=? AND subject=?').get(stand.issuer, personas[name][0]);
  const grants = () => db.prepare('SELECT store_account_id,user_id,role FROM store_access ORDER BY store_account_id,user_id').all();
  const firstNames = db.prepare('SELECT first_name FROM users WHERE id=?');
  const baselineGrants = grants();

  async function begin(who, variant = '', session) {
    const started = await request('/account/login', session);
    assert.equal(started.status, 303);
    assert.match(setCookie(started, loginName), /; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
    assert.equal(started.headers.get('referrer-policy'), 'no-referrer');
    const authorization = new URL(started.headers.get('location'));
    assert.equal(authorization.origin, stand.issuer);
    assert.equal(authorization.searchParams.get('scope'), 'openid email');
    authorization.searchParams.set('fixture_user', who);
    if (variant) authorization.searchParams.set('fixture_case', variant);
    const authorized = await request(authorization);
    assert.equal(authorized.status, 303);
    return { callback: new URL(authorized.headers.get('location')), login: cookiePair(started, loginName), session };
  }

  function complete({ callback, login, session }) {
    return request(callback, [login, session].filter(Boolean).join('; '));
  }

  async function authenticate(who, variant = '', session) {
    const response = await complete(await begin(who, variant, session));
    assert.equal(response.status, 303, await response.clone().text());
    assert.equal(response.headers.get('location'), '/account');
    assert.match(setCookie(response, sessionName), /; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=28800$/);
    assert.match(setCookie(response, loginName), /; Max-Age=0$/);
    return cookiePair(response, sessionName);
  }

  await t.test('callback state belongs to one browser and is consumed before exchanging the code', async () => {
    const guest = await request('/account');
    assert.equal(guest.status, 200);
    assert.match(await guest.text(), /href="\/account\/login"/);
    assert.equal(guest.headers.get('cache-control'), 'no-store');
    assert.equal((await request('/')).headers.get('location'), '/account');
    assert.equal((await request('/account/unknown')).status, 404);
    assert.equal((await fetch(stand.privateUrl, { headers: { host: 'other.example.test' } })).status, 421);
    assert.equal((await post('profile', null, {})).status, 401);

    const attempt = await begin('first');
    const other = await begin('second');
    const wrong = new URL(attempt.callback);
    wrong.searchParams.set('state', 'a'.repeat(43));
    const repeated = new URL(attempt.callback);
    repeated.searchParams.append('state', repeated.searchParams.get('state'));
    for (const [url, cookie] of [[attempt.callback, undefined], [attempt.callback, other.login], [wrong, attempt.login],
      [repeated, attempt.login], [attempt.callback, `${attempt.login}; ${attempt.login}`]]) {
      assert.equal((await request(url, cookie)).status, 400);
    }
    assert.equal(calls.token, 0);
    assert.equal(identity('first'), undefined);
    assert.equal((await complete(attempt)).status, 303);
    assert.equal((await complete(attempt)).status, 400);
    assert.equal(calls.token, 1);

    const expired = await begin('second');
    time += 601_000;
    assert.equal((await complete(expired)).status, 400);
    assert.equal(calls.token, 1);
  });

  await t.test('verified issuer, audience, nonce, signature and UserInfo subject are required', async () => {
    for (const variant of ['audience', 'extra-audience', 'azp', 'nonce', 'issuer', 'signature', 'userinfo-subject']) {
      const before = calls.token;
      const attempt = await begin('second', variant);
      const response = await complete(attempt);
      assert.equal(response.status, 400, variant);
      assert.match(setCookie(response, loginName), /; Max-Age=0$/);
      assert.equal(setCookie(response, sessionName), undefined);
      assert.equal((await complete(attempt)).status, 400);
      assert.equal(calls.token, before + 1);
      assert.equal(identity('second'), undefined);
    }
    const noVerification = await complete(await begin('second', 'unverified'));
    assert.equal(noVerification.status, 403);
    assert.equal(identity('second'), undefined);
    const unknown = await complete(await begin('unknown'));
    assert.equal(unknown.status, 403);
    assert.equal(identity('unknown'), undefined);
    assert.equal((await complete(await begin('duplicate'))).status, 403);
    assert.equal(identity('duplicate'), undefined);
  });

  await t.test('two invitations create stable, isolated profiles with zero grants', async () => {
    let first = await authenticate('first');
    const second = await authenticate('second');
    const firstId = identity('first').user_id;
    const secondId = identity('second').user_id;
    assert.notEqual(firstId, secondId);
    assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n, 4);
    assert.deepEqual(grants(), baselineGrants);
    assert.deepEqual(storeAccountsFor(db, firstId), []);
    assert.deepEqual(storeAccountsFor(db, secondId), []);
    assert.equal(pi.prepare('SELECT count(*) AS n FROM users').get().n, 2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM addresses').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM carts').get().n, 0);

    const htmlA = await (await request('/account', first)).text();
    const htmlB = await (await request('/account', second)).text();
    assert.match(htmlA, /Sign-in email<\/dt><dd><bdi dir="ltr">one@example\.test<\/bdi>/);
    assert.match(htmlA, /You don’t have access to any store accounts yet\./);
    assert.match(htmlA, /<h2[^>]*>Store accounts<\/h2>[\s\S]*<h2>Profile<\/h2>[\s\S]*<h2>Delivery address<\/h2>/);
    assert.doesNotMatch(htmlA, /name="email"|name="user_id"|Store logins|two@example\.test/);
    const form = { firstName: '<i>First private</i>', lastName: 'Fixture', phone: '050-123-4567', csrf: csrf(htmlA, 'profile') };
    assert.ok(form.csrf);
    assert.equal((await post('profile', second, form)).status, 403);
    assert.equal((await post('profile', first, form, { origin: 'https://unrelated.example.test' })).status, 403);
    assert.equal((await post('profile', first, form, { 'content-type': 'application/json' })).status, 415);
    assert.equal((await post('profile', first, { ...form, csrf: undefined })).status, 403);
    assert.equal((await post('profile', first, { ...form, email: personas.member[1] })).status, 400);
    assert.equal((await post('profile', first, { ...form, user_id: secondId })).status, 400);
    assert.equal((await post('connect-shufersal', first, form)).status, 404);
    assert.equal(firstNames.get(firstId).first_name, null);
    assert.equal(firstNames.get(secondId).first_name, null);
    const invalid = await post('profile', first, { ...form, phone: 'invalid' });
    assert.equal(invalid.status, 400);
    assert.match(await invalid.text(), /<h2>Profile<\/h2>\s*<p class="flash err" role="alert">the phone number does not look like an Israeli number/);

    const saved = await post('profile', first, form);
    assert.equal(saved.status, 200);
    assert.match(await saved.text(), /&lt;i&gt;First private&lt;\/i&gt;/);
    assert.equal(identity('first').email, personas.first[1]);
    assert.equal(db.prepare('SELECT email FROM users WHERE id=?').get(firstId).email, personas.first[1]);
    const address = { city: 'Fixture City', street: 'Private Street', houseNumber: '1', apartment: '2', csrf: csrf(htmlA, 'address') };
    assert.equal((await post('address', first, address)).status, 200);
    assert.equal((await post('address', first, { ...address, user_id: secondId })).status, 400);
    assert.equal(db.prepare('SELECT user_id FROM addresses').get().user_id, firstId);
    const envelope = db.prepare('SELECT phone_enc FROM users WHERE id=?').get(firstId).phone_enc;
    db.prepare('UPDATE users SET phone_enc=? WHERE id=?').run('invalid-fixture-envelope', firstId);
    try {
      const unavailable = await request('/account', first);
      assert.equal(unavailable.status, 200);
      const html = await unavailable.text();
      assert.match(html, /Store accounts[\s\S]*These details are temporarily unavailable/);
      assert.doesNotMatch(html, /name="phone"|name="city"|invalid-fixture-envelope/);
    } finally { db.prepare('UPDATE users SET phone_enc=? WHERE id=?').run(envelope, firstId); }
    assert.match(db.prepare('SELECT phone_enc FROM users WHERE id=?').get(firstId).phone_enc, /^gv1\./);
    assert.match(db.prepare('SELECT address_enc FROM addresses').get().address_enc, /^gv1\./);
    assert.doesNotMatch(await (await request('/account', second)).text(), /First private|Private Street|one@example\.test/);
    assert.match(htmlB, /two@example\.test/);
    assert.throws(() => stand.signInLegacy('first'), { code: 'FORBIDDEN' });

    const replaced = first;
    first = await authenticate('first', 'unverified', first);
    assert.notEqual(first, replaced);
    assert.equal(identity('first').user_id, firstId);
    assert.equal((await post('profile', replaced, form)).status, 401);
    assert.equal((await post('profile', first, form)).status, 403);
    assert.match(await (await request('/account', first)).text(), /First private/);
    const loggedOut = await post('logout', first, { csrf: csrf(await (await request('/account', first)).text(), 'logout') });
    assert.equal(loggedOut.status, 303);
    assert.match(setCookie(loggedOut, sessionName), /; Max-Age=0$/);
    assert.equal((await post('profile', first, form)).status, 401);

    const callsBefore = calls.userinfo;
    await stand.restart();
    assert.match(await (await request('/account', second)).text(), /href="\/account\/login"/);
    const afterRestart = await authenticate('second');
    assert.equal(calls.userinfo, callsBefore);
    assert.equal(identity('second').user_id, secondId);
    const afterRestartForm = csrf(await (await request('/account', afterRestart)).text(), 'profile');
    db.prepare("UPDATE users SET disabled_at='fixture' WHERE id=?").run(secondId);
    assert.equal((await post('profile', afterRestart, { ...form, csrf: afterRestartForm })).status, 403);
    assert.equal((await complete(await begin('second'))).status, 403);
    const disabledSession = await authenticate('first');
    db.prepare("UPDATE users SET disabled_at='fixture' WHERE id=?").run(firstId);
    assert.equal((await request('/account', disabledSession)).status, 403);
    db.prepare('UPDATE users SET disabled_at=NULL WHERE id=?').run(firstId);
    const expiredSession = await authenticate('first');
    time += 28_801_000;
    assert.match(await (await request('/account', expiredSession)).text(), /href="\/account\/login"/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n, 4);
  });

  await t.test('legacy owner profile and MCP roles stay compatible with the released Pi guard', async () => {
    const ownerSession = await authenticate('owner');
    assert.match(await (await request('/account', ownerSession)).text(), /Owner Fixture/);
    const legacy = await (await fetch(stand.legacyUrl)).text();
    assert.match(legacy, /Owner Fixture|Store logins/);
    assert.match(legacy, /action="\/account\/connect-shufersal"/);
    const edited = await fetch(`${stand.legacyUrl}/profile`, { method: 'POST', body: new URLSearchParams({
      ...stand.ownerInfo, email: 'different-contact@example.test', csrf: csrf(legacy, 'profile'),
    }) });
    assert.equal(edited.status, 200);
    const ownerProfile = createProfileStore(db, createVault(stand.env), stand.owner.id).read().profile;
    assert.equal(ownerProfile.email, 'different-contact@example.test');
    assert.equal(identity('owner').email, personas.owner[1]);
    assert.equal(stand.signInLegacy('owner').role, 'owner');
    assert.equal(stand.signInLegacy('member').role, 'shopper');
    assert.equal(stand.signInLegacy('member').userId, stand.member.userId);
    assert.deepEqual(grants(), baselineGrants);
    assert.deepEqual(centralWriteStatus(pi), { locked: true });
    assert.equal(pi.prepare('SELECT email FROM users WHERE id=?').get(stand.owner.id).email, personas.owner[1]);
    assert.deepEqual(pi.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(row => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    await assert.rejects(startPersonalAccount({ ...stand.env, GROCERY_DATABASE_FILE: stand.piFile }, { fetcher: stand.fetcher }), /writable central data on Sentinel/);
  });

  await t.test('a separate fixed HTTPS origin, OIDC client and invite configuration are required', async () => {
    for (const origin of ['http://localhost:8080', 'https://user:pass@example.test', 'https://example.test/account', 'https://example.test/?next=1']) {
      await assert.rejects(startPersonalAccount({ ...stand.env, GROCERY_PERSONAL_ACCOUNT_ORIGIN: origin }), /HTTPS/);
    }
    await assert.rejects(startPersonalAccount({ ...stand.env, GROCERY_PERSONAL_ACCOUNT_CLIENT_SECRET: '' }), /OIDC client/);
    await assert.rejects(startPersonalAccount({ ...stand.env, GROCERY_PERSONAL_ACCOUNT_INVITES: 'not-an-email' }), /valid email addresses/);
    await assert.rejects(startPersonalAccount({ ...stand.env, GROCERY_CUTOVER_ISSUER: `${stand.issuer}/.well-known/openid-configuration` },
      { fetcher: stand.fetcher }), /discovered issuer does not match/);
  });
});
