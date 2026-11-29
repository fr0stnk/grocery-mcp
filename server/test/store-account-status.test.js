import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createTokenVerifier } from '../src/auth.js';
import { createRemoteSignIn } from '../src/cutover-accounts.js';
import { createSentinelRelay } from '../src/cutover.js';
import { EXPIRY_WARNING_MS, STATUS, accountDetailPath, configuredAccountOrigin } from '../src/store-account-status.js';
import { BUILD, FULL_VERSION } from '../src/version.js';
import { SHUFERSAL_CREDENTIALS } from '../src/web/pi-shufersal-login.js';
import { personalAccountStand } from './fixtures/personal-account-stand.js';
import { shufersalStage } from './fixtures/shufersal-login-stand.js';

const store = 'shufersal';
const parsed = response => JSON.parse(response.content[0].text);
const cookie = (response, name) => response.headers.getSetCookie().find(value => value.startsWith(name + '='))?.split(';', 1)[0];
const hidden = (html, field) => html.match(new RegExp(`name="${field}" value="([^"]+)"`))?.[1];
const csrfIn = (html, action) => hidden(html.split(`action="/account/${action}"`)[1] ?? '', 'csrf');

test('only a configured HTTPS origin can produce a store account link', () => {
  assert.equal(configuredAccountOrigin('https://account.example.test/'), 'https://account.example.test');
  assert.equal(configuredAccountOrigin(''), null);
  for (const invalid of ['http://account.example.test', 'https://account.example.test/elsewhere', 'https://user@account.example.test',
    'https://account.example.test/?next=somewhere', 'https://account.example.test/#next', '//account.example.test']) {
    assert.throws(() => configuredAccountOrigin(invalid), /HTTPS origin/);
  }
  assert.throws(() => accountDetailPath('//elsewhere.example.test'), { code: 'INVALID_ARGUMENT' });
});

test('connection status follows the exact selection, Pi clock, session and browser grant', async t => {
  let clock = Date.now();
  const statusNow = () => clock;
  const stand = await personalAccountStand({ statusNow, provision: context => shufersalStage(context, { statusNow, statusTimeoutMs: 2000 }) });
  const { origin, stage, db } = stand;
  const { fixture } = stage;
  const clients = [];
  t.after(async () => {
    try {
      for (const { client, server } of clients) { await client.close(); await server.close(); }
    } finally { await stand.close(); }
  });
  const browse = (url, options) => stand.fetcher(new URL(url, origin), options);
  const post = (url, session, fields) => browse(url, { method: 'POST', body: new URLSearchParams(fields),
    headers: { origin, cookie: session, 'content-type': 'application/x-www-form-urlencoded' } });
  async function signIn(who, start = '/account/login', expected = '/account') {
    let request = await browse(start, { headers: { 'user-agent': 'Grocery synthetic mobile HTTP client' } });
    if (start !== '/account/login') {
      assert.equal(request.status, 303);
      assert.match(request.headers.get('location'), /^\/account\/login\?store_account_id=/);
      request = await browse(request.headers.get('location') + '&next=https%3A%2F%2Fexample.invalid');
    }
    const authorize = new URL(request.headers.get('location'));
    assert.equal(authorize.origin, stand.issuer);
    authorize.searchParams.set('fixture_user', who);
    const verified = await browse(authorize);
    const callback = await browse(verified.headers.get('location'), { headers: { cookie: cookie(request, '__Host-grocery_login') } });
    assert.equal(callback.status, 303);
    assert.equal(callback.headers.get('location'), expected);
    return cookie(callback, '__Host-grocery_account');
  }
  const page = async (session, url = '/account') => (await browse(url, { headers: { cookie: session } })).text();
  const form = (session, html, action, fields) => post(`/account/${action}`, session, { csrf: csrfIn(html, action), ...fields });
  async function connect(session, retailAccount) {
    const opened = await form(session, await page(session), 'connect-shufersal', {});
    const html = await opened.text();
    assert.equal(opened.status, 200);
    const id = hidden(html, 'store_account_id');
    const saved = await post(SHUFERSAL_CREDENTIALS, session, { store_account_id: id, attempt: hidden(html, 'attempt'),
      username: fixture.username(retailAccount), password: fixture.password(retailAccount) });
    assert.equal(saved.status, 303);
    assert.match(await page(session), />Connected<\/span>/);
    return id;
  }
  const verifier = createTokenVerifier({ issuer: stand.issuer, audience: 'grocery-mcp-fixture',
    fetchJson: async (url, headers) => (await stand.fetcher(url, { headers })).json() });
  const authenticate = createRemoteSignIn({ request: stage.requestSentinel, ownerId: stand.owner.id, issuer: stand.issuer, verify: verifier });
  async function mcp(who) {
    const identity = await authenticate(stand.mcpToken(who));
    const server = createSentinelRelay(identity, stage.requestSentinel);
    const [left, right] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'store-status-fixture', version: '1.0.0' });
    clients.push({ client, server });
    await server.connect(right);
    await client.connect(left);
    return { client, identity };
  }
  const call = async (client, name, args = {}) => parsed(await client.callTool({ name, arguments: args }));
  const pinned = id => ({ store_account_id: id });
  const select = (client, id) => call(client, 'select_store_account', { ...pinned(id), store });
  const status = (client, id) => call(client, 'account_status', id === undefined ? {} : pinned(id));
  const local = id => {
    const account = new DatabaseSync(stage.paths(id).accountDb, { readOnly: true });
    try {
      return account.prepare('SELECT status, expires_at, session_enc, last_verified_at, last_error FROM store_accounts WHERE id=?').get(id);
    } finally { account.close(); }
  };
  const oBrowser = await signIn('first');
  const sBrowser = await signIn('second');
  const A = await connect(oBrowser, 'A');
  const B = await connect(sBrowser, 'B');
  const { client: O } = await mcp('first');
  const { client: S, identity: shopper } = await mcp('second');
  const { client: family } = await mcp('owner');
  assert.ok((await family.listTools()).tools.some(tool => tool.name === 'shufersal_view_cart'));
  assert.equal((await call(O, 'server_info')).commit, BUILD.commit);
  const schema = (await O.listTools()).tools.find(tool => tool.name === 'account_status').inputSchema;
  assert.ok(schema.properties.store_account_id);
  const granted = await form(oBrowser, await page(oBrowser), 'grant-store-access', { ...pinned(A), recipient_email: 'two@example.test', role: 'shopper' });
  assert.equal(granted.status, 200);
  assert.equal((await select(O, A)).state, 'ready');
  assert.equal((await select(S, B)).state, 'ready');
  const carts = { A: fixture.snapshots('A').cart, B: fixture.snapshots('B').cart };
  const aExpiry = Date.parse(local(A).expires_at);
  const bExpiry = Date.parse(local(B).expires_at);
  assert.notEqual(aExpiry, bExpiry);
  const proof = { kind: 'store-account-status', version: FULL_VERSION, commit: BUILD.commit, boundary: [], expiry: [], cases: {}, carts };

  for (const [offset, expected] of [[-1000, STATUS.connected], [0, STATUS.expiring], [1000, STATUS.expiring]]) {
    clock = aExpiry - EXPIRY_WARNING_MS + offset;
    const answer = await status(O, A);
    assert.equal(Date.parse(answer.checkedAt), clock);
    assert.equal(answer.stores[store].storeAccountId, A);
    assert.equal(answer.stores[store].loggedIn, true);
    assert.equal(answer.stores[store].code, expected);
    assert.equal(answer.warnings.length, expected === STATUS.connected ? 0 : 1);
    const search = await call(O, 'search_all_stores', { query: 'חלב 3%' });
    assert.equal(search.stores[store].ok, true);
    assert.equal(search.accountStatuses[store].code, expected);
    assert.equal(search.accountStatuses[store].storeAccountId, A);
    assert.equal(search.accountWarnings?.length ?? 0, answer.warnings.length);
    assert.ok(!JSON.stringify(search).includes(B));
    proof.boundary.push({ offset, checkedAt: answer.checkedAt, status: expected, warnings: answer.warnings.length });
  }
  const beforeForeign = fixture.probes('B');
  assert.equal((await status(O, B)).error.code, 'FORBIDDEN');
  assert.equal(fixture.probes('B'), beforeForeign);
  assert.equal((await status(S, B)).stores[store].code, STATUS.connected);
  assert.equal((await status(S, A)).error.code, 'ACCOUNT_SELECTION_CHANGED');
  assert.equal((await select(S, A)).state, 'ready');

  for (const [offset, expected] of [[-1000, STATUS.expiring], [0, STATUS.reconnect], [1000, STATUS.reconnect]]) {
    clock = aExpiry + offset;
    const before = fixture.probes('A');
    const answer = await status(O, A);
    const value = answer.stores[store];
    assert.equal(value.code, expected);
    assert.equal(value.action.type, 'reconnect');
    assert.equal(value.reason, offset >= 0 ? 'expired' : undefined);
    assert.equal(fixture.probes('A') - before, offset >= 0 ? 0 : 1);
    proof.expiry.push({ offset, checkedAt: answer.checkedAt, status: expected });
  }

  clock = aExpiry - 60_000;
  const beforeFault = local(A);
  for (const mode of ['timeout', 'reset', 'challenge', 'empty', 'foreign_redirect']) {
    fixture.statusMode('A', mode);
    const unavailable = await status(O, A);
    assert.equal(unavailable.stores[store].code, STATUS.unavailable);
    assert.equal(unavailable.stores[store].loggedIn, null);
    assert.equal(unavailable.stores[store].action.type, 'retry');
    assert.equal(unavailable.warnings.length, 1);
    assert.deepEqual(local(A), beforeFault);
    proof.cases[mode] = STATUS.unavailable;
  }
  await stage.setPeerOnline(false);
  assert.equal((await status(O, A)).stores[store].code, STATUS.unavailable);
  const implicit = await status(family);
  assert.equal(implicit.stores[store].code, STATUS.unavailable);
  assert.equal(implicit.stores[store].storeAccountId, undefined);
  assert.equal(implicit.stores[store].action.url, undefined);
  assert.ok(implicit.warnings.length > 0);
  await stage.setPeerOnline(true);
  fixture.statusMode('A', 'ok');
  assert.equal((await status(O, A)).stores[store].code, STATUS.expiring);
  proof.cases.peerBreak = { explicit: STATUS.unavailable, legacy: STATUS.unavailable, recovered: STATUS.expiring };

  fixture.statusMode('A', 'redirect');
  assert.equal((await status(O, A)).stores[store].reason, 'rejected');
  fixture.statusMode('A', 'reject');
  const rejected = await status(O, A);
  const ownerStatus = rejected.stores[store];
  const shopperStatus = (await status(S, A)).stores[store];
  assert.equal(ownerStatus.reason, 'rejected');
  assert.equal(ownerStatus.code, STATUS.reconnect);
  assert.equal(ownerStatus.loggedIn, false);
  assert.equal(local(A).last_error, STATUS.reconnect);
  assert.equal(local(B).last_error, null);
  assert.equal((await call(O, 'compare_basket', { items: [{ query: 'חלב 3%' }] })).accountStatuses[store].reason, 'rejected');
  assert.equal(ownerStatus.action.type, 'reconnect');
  assert.equal(shopperStatus.action.type, 'contact_owner');
  assert.equal(ownerStatus.action.url, origin + accountDetailPath(A));
  assert.equal(shopperStatus.action.url, ownerStatus.action.url);
  assert.equal(new URL(ownerStatus.action.url).search, '');
  const at = accountDetailPath(A);
  const oNew = await signIn('first', ownerStatus.action.url, at);
  const sNew = await signIn('second', shopperStatus.action.url, at);
  const ownerDetail = await page(oNew, at);
  const shopperDetail = await page(sNew, at);
  assert.match(ownerDetail, /data-status-code="ACCOUNT_RECONNECT_REQUIRED"/);
  assert.equal(hidden(ownerDetail, 'store_account_id'), A);
  assert.match(shopperDetail, /Ask the store account owner/);
  assert.doesNotMatch(shopperDetail, /connect-shufersal/);
  const deniedByUi = await browse(accountDetailPath(B), { headers: { cookie: oNew } });
  assert.equal(deniedByUi.status, 403);
  assert.equal(fixture.probes('B'), beforeForeign + 1);
  const wrongAction = await form(sNew, await page(sNew), 'connect-shufersal', pinned(A));
  assert.equal(wrongAction.status, 403);
  assert.equal((await browse('/account/login?store_account_id=a&store_account_id=b')).status, 400);
  assert.equal((await browse('/account/login?store_account_id=https://example.invalid')).status, 400);
  proof.cases.confirmedRejection = { code: ownerStatus.code, owner: ownerStatus.action.type, shopper: shopperStatus.action.type, foreign: deniedByUi.status };

  if (process.env.GROCERY_TEST_PLAYWRIGHT_ENTRY) {
    const { chromium, devices } = await import(process.env.GROCERY_TEST_PLAYWRIGHT_ENTRY);
    const browser = await chromium.launch({ headless: true, channel: process.env.GROCERY_TEST_CHROMIUM_CHANNEL });
    try {
      for (const [who, link, manages] of [['first', ownerStatus.action.url, true], ['second', shopperStatus.action.url, false]]) {
        const mobile = await browser.newContext({ ...devices['Pixel 7'], ignoreHTTPSErrors: true });
        try {
          const tab = await mobile.newPage();
          await tab.goto(link);
          assert.equal(new URL(tab.url()).origin, stand.issuer);
          await tab.getByRole('link', { name: `Sign in as ${who}` }).click();
          await tab.getByRole('heading', { name: 'Shufersal connection' }).waitFor();
          assert.equal(tab.url(), link);
          assert.equal(await tab.locator('code').textContent(), A);
          const viewport = await tab.evaluate(() => ({ width: globalThis.innerWidth, mobile: /Mobile/.test(globalThis.navigator.userAgent) }));
          assert.ok(viewport.mobile && viewport.width < 500);
          assert.equal(await tab.locator('form[action="/account/connect-shufersal"]').count(), manages ? 1 : 0);
          if (manages) {
            assert.equal(await tab.locator('input[name="store_account_id"]').inputValue(), A);
            await tab.getByRole('button', { name: 'Log in to Shufersal again' }).click();
            await tab.getByRole('heading', { name: 'Connect Shufersal' }).waitFor();
            assert.equal(await tab.locator('input[name="store_account_id"]').inputValue(), A);
          } else {
            assert.equal(await tab.getByText('Ask the store account owner', { exact: false }).count(), 1);
          }
          proof.cases[manages ? 'mobileOwner' : 'mobileShopper'] = { browser: browser.version(), viewport, returnedToSameAccount: true, manages };
        } finally { await mobile.close(); }
      }
    } finally { await browser.close(); }
  }

  clock = Date.now();
  fixture.statusMode('A', 'ok');
  assert.equal((await status(O, A)).stores[store].state, 'ok');
  assert.equal(local(A).last_error, null);
  const centralExpiry = db.prepare('SELECT expires_at FROM store_accounts WHERE id=?').get(A).expires_at;
  fixture.rotate('A');
  assert.deepEqual((await call(O, 'shufersal_view_cart', pinned(A))).cart, carts.A);
  const rotated = local(A).expires_at;
  assert.ok(Date.parse(rotated) > aExpiry);
  assert.equal(db.prepare('SELECT expires_at FROM store_accounts WHERE id=?').get(A).expires_at, centralExpiry);
  clock = aExpiry - EXPIRY_WARNING_MS;
  const afterRotation = (await status(O, A)).stores[store];
  assert.equal(afterRotation.expiresAt, rotated);
  assert.equal(afterRotation.code, STATUS.connected);
  proof.cases.rotatedExpiry = { fromPi: true, earlierCentralExpiryIgnored: true, code: afterRotation.code };

  const removed = await form(oBrowser, await page(oBrowser), 'revoke-store-access', { ...pinned(A), recipient_user_id: shopper.userId });
  assert.equal(removed.status, 200);
  const beforeRevoked = fixture.probes('A');
  const revoked = (await status(S, A)).stores[store];
  assert.equal(revoked.storeAccountId, A);
  assert.equal(revoked.code, STATUS.revoked);
  assert.deepEqual(revoked.action, { type: 'select_account' });
  assert.equal((await browse(at, { headers: { cookie: sNew } })).status, 403);
  assert.equal(fixture.probes('A'), beforeRevoked);
  assert.equal((await select(S, B)).state, 'ready');
  assert.equal((await status(S)).stores[store].storeAccountId, B);
  assert.equal((await status(S, A)).error.code, 'FORBIDDEN');
  assert.equal(fixture.snapshots('legacy').logins, 0);
  const familyStatus = (await status(family)).stores[store];
  assert.equal(familyStatus.state, 'ok', JSON.stringify(familyStatus));
  assert.equal(fixture.snapshots('legacy').logins, 1);
  assert.deepEqual(fixture.snapshots('A').cart, carts.A);
  assert.deepEqual(fixture.snapshots('B').cart, carts.B);
  assert.equal(fixture.snapshots('A').writes + fixture.snapshots('B').writes, 0);
  const publicOutput = JSON.stringify({ rejected, shopperStatus, implicit, revoked, ownerDetail, shopperDetail });
  for (const marker of [...fixture.markers, 'synthetic-stage5-address']) assert.ok(!publicOutput.includes(marker));
  proof.cases.revoked = revoked.code;
  proof.cases.legacyFallback = 'connected';
  proof.cases.cartWrites = 0;
  proof.cases.privateMarkers = 0;
  t.diagnostic(JSON.stringify(proof));
});
