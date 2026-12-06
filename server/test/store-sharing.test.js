import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createTokenVerifier } from '../src/auth.js';
import { createRemoteSignIn } from '../src/cutover-accounts.js';
import { createSentinelRelay } from '../src/cutover.js';
import { storeAccountsFor } from '../src/db/people.js';
import { writeCookieJar } from '../src/shufersal-session.js';
import { BUILD, FULL_VERSION } from '../src/version.js';
import { SHUFERSAL_CREDENTIALS } from '../src/web/pi-shufersal-login.js';
import { personalAccountStand, personas } from './fixtures/personal-account-stand.js';
import { shufersalStage } from './fixtures/shufersal-login-stand.js';

const store = 'shufersal';
const addTool = 'shufersal_add_to_cart';
const viewTool = 'shufersal_view_cart';
const selectTool = 'select_store_account';
const shareForm = 'grant-store-access';
const revokeForm = 'revoke-store-access';
const selectForm = 'select-store-account';
const testProduct = 'P_900001';
const parsed = response => JSON.parse(response.content[0].text);
const cookie = (response, name) => response.headers.getSetCookie().find(value => value.startsWith(name + '='))?.split(';', 1)[0];
const tokenIn = (html, action) => html.match(new RegExp(`action="/account/${action}">\\s*<input type="hidden" name="csrf" value="([^"]+)"`))?.[1];
const hidden = (html, field) => html.match(new RegExp(`name="${field}" value="([^"]+)"`))?.[1];
const card = (html, id) => html.split('<div class="account-entry" data-account-id="').find(entry => entry.startsWith(`${id}"`))?.split('</article>', 1)[0];

test('owners share one Shufersal cart and revocation stops an already opened MCP client', async t => {
  const stand = await personalAccountStand({ provision: context => {
    context.env.GROCERY_PERSONAL_ACCOUNT_INVITES += ',three@example.test,later@example.test';
    return shufersalStage(context);
  } });
  const { stage, origin, db } = stand;
  const { fixture } = stage;
  const clients = [];
  t.after(async () => {
    try {
      for (const { client, server } of clients) { await client.close(); await server.close(); }
    } finally { await stand.close(); }
  });

  const browse = (url, options) => stand.fetcher(new URL(url, origin), options);
  async function browser(who) {
    const started = await browse('/account/login');
    const authorize = new URL(started.headers.get('location'));
    authorize.searchParams.set('fixture_user', who);
    const verified = await browse(authorize);
    const callback = await browse(verified.headers.get('location'), { headers: { cookie: cookie(started, '__Host-grocery_login') } });
    assert.equal(callback.status, 303);
    return cookie(callback, '__Host-grocery_account');
  }
  const page = async session => (await browse('/account', { headers: { cookie: session } })).text();
  function post(url, session, payload, headers = {}) {
    return browse(url, { method: 'POST', body: new URLSearchParams(payload), headers: {
      origin, 'content-type': 'application/x-www-form-urlencoded', ...(session && { cookie: session }), ...headers,
    } });
  }
  function form(session, action, fields, csrf, headers) {
    return post('/account/' + action, session, { csrf, ...fields }, headers);
  }
  const send = async (session, action, fields) => {
    const csrf = tokenIn(await page(session), action);
    assert.ok(csrf, `Missing expected ${action} form`);
    return form(session, action, fields, csrf);
  };
  async function connect(session, retailAccount) {
    const form = await send(session, 'connect-shufersal', {});
    assert.equal(form.status, 200);
    const html = await form.text();
    const id = hidden(html, 'store_account_id');
    assert.ok(id);
    const response = await post(SHUFERSAL_CREDENTIALS, session, { store_account_id: id, attempt: hidden(html, 'attempt'),
      username: fixture.username(retailAccount), password: fixture.password(retailAccount) });
    assert.equal(response.status, 303);
    assert.match(await page(session), /data-status-code="ACCOUNT_EXPIRING">Expires soon<\/span>/);
    return id;
  }
  const isolated = id => {
    const local = new DatabaseSync(stage.paths(id).accountDb, { readOnly: true });
    try {
      return { ...local.prepare('SELECT status, session_enc, expires_at, last_verified_at FROM store_accounts WHERE id=?').get(id) };
    } finally { local.close(); }
  };
  const access = (id, email, role) => ({ store_account_id: id, recipient_email: email, role });
  const revoke = (id, user) => ({ store_account_id: id, recipient_user_id: user });
  const choose = id => ({ store_account_id: id });
  const chooseMcp = id => ({ ...choose(id), store });
  const add = id => ({ ...choose(id), items: [{ code: testProduct, quantity: 1 }], dry_run: false });
  const call = (client, name, args = {}) => client.callTool({ name, arguments: args });
  const stored = user => db.prepare('SELECT store_account_id FROM store_account_selections WHERE user_id=? AND store=?').get(user, store)?.store_account_id;
  const accounts = async client => parsed(await call(client, 'list_store_accounts'));
  const cart = async (client, id) => {
    const response = await call(client, viewTool, id ? choose(id) : undefined);
    assert.equal(response.isError, undefined, JSON.stringify(response));
    return parsed(response).cart;
  };
  function denied(response, id, code = 'FORBIDDEN') {
    assert.equal(response.isError, true);
    const { error } = parsed(response);
    assert.equal(error.code, code);
    assert.equal(error.storeAccountId, id);
    return error.code;
  }

  const verifier = createTokenVerifier({ issuer: stand.issuer, audience: 'grocery-mcp-fixture', fetchJson: async (url, headers) =>
    (await stand.fetcher(url, { headers })).json() });
  const authenticate = createRemoteSignIn({ request: stage.requestSentinel, ownerId: stand.owner.id, issuer: stand.issuer, verify: verifier });
  async function mcp(who) {
    const identity = await authenticate(stand.mcpToken(who));
    const server = createSentinelRelay(identity, stage.requestSentinel);
    const [left, right] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'shared-store-fixture', version: '1.0.0' });
    clients.push({ client, server });
    await server.connect(right);
    await client.connect(left);
    return { client, identity };
  }

  const oBrowser = await browser('first');
  const sBrowser = await browser('second');
  const vBrowser = await browser('third');
  const A = await connect(oBrowser, 'A');
  const B = await connect(sBrowser, 'B');
  const C = await connect(vBrowser, 'C');
  const { client: O, identity: owner } = await mcp('first');
  const { client: S, identity: shopper } = await mcp('second');
  const { client: V, identity: viewer } = await mcp('third');
  assert.equal(owner.role, 'shopper', 'the store owner is an invited Grocery profile');
  assert.equal(shopper.role, 'shopper');
  assert.equal(viewer.role, 'shopper');
  assert.equal(new Set([A, B, C]).size, 3);

  const baseline = Object.fromEntries(['A', 'B', 'C', 'legacy'].map(id => [id, fixture.snapshots(id)]));
  const bSession = isolated(B);
  const cSession = isolated(C);
  const aSession = isolated(A);
  const sEmail = personas.second[1];
  const vEmail = personas.third[1];
  const sGrant = access(A, sEmail, 'shopper');
  const vGrant = access(A, vEmail, 'viewer');
  const sRevoke = revoke(A, shopper.userId);
  const vRevoke = revoke(A, viewer.userId);
  const evidence = { version: FULL_VERSION, commit: BUILD.commit, kind: 'store-sharing', cases: {}, baseline };

  assert.deepEqual((await accounts(S)).accounts.map(row => row.storeAccountId), [B]);
  assert.deepEqual((await accounts(V)).accounts.map(row => row.storeAccountId), [C]);
  denied(await call(S, viewTool, choose(A)), A);
  denied(await call(V, selectTool, chooseMcp(A)), A);
  assert.equal((await form(undefined, shareForm, sGrant, 'fake')).status, 401);
  const oCsrf = tokenIn(await page(oBrowser), shareForm);
  assert.ok(oCsrf);
  assert.equal((await form(oBrowser, shareForm, sGrant, oCsrf, { origin: 'https://outside.example.test' })).status, 403);
  assert.equal((await form(oBrowser, shareForm, sGrant, 'wrong')).status, 403);
  assert.equal((await form(sBrowser, shareForm, sGrant, oCsrf)).status, 403);
  const fields = new URLSearchParams({ ...sGrant, csrf: oCsrf });
  fields.append('role', 'viewer');
  assert.equal((await post('/account/' + shareForm, oBrowser, fields)).status, 400);
  assert.equal((await send(oBrowser, shareForm, { ...sGrant, user_id: viewer.userId })).status, 400);
  assert.equal((await send(oBrowser, shareForm, { ...sGrant, role: 'owner' })).status, 400);
  assert.equal((await send(oBrowser, shareForm, { ...sGrant, recipient_email: 'not-an-email' })).status, 400);
  assert.equal((await send(oBrowser, shareForm, { ...sGrant, recipient_email: personas.first[1] })).status, 403);
  const unavailableRecipient = await send(oBrowser, shareForm, { ...sGrant, recipient_email: 'later@example.test' });
  assert.equal(unavailableRecipient.status, 409);
  assert.match(await unavailableRecipient.text(), /Store accounts<\/h2>\s*<p class="flash err" role="alert">The recipient needs an active Grocery profile/);
  db.prepare("UPDATE store_accounts SET status='expired' WHERE id=?").run(A);
  const reconnect = await form(oBrowser, shareForm, sGrant, oCsrf);
  assert.equal(reconnect.status, 409);
  assert.match(await reconnect.text(), /Store accounts<\/h2>\s*<p class="flash err" role="alert">Reconnect this store account before sharing it\./);
  const disable = db.prepare('UPDATE users SET disabled_at=? WHERE id=?');
  disable.run('fixture', viewer.userId);
  assert.equal((await send(oBrowser, shareForm, vGrant)).status, 409);
  disable.run(null, viewer.userId);
  assert.deepEqual(storeAccountsFor(db, viewer.userId).map(x => x.id), [C]);

  assert.equal((await send(oBrowser, shareForm, { ...sGrant, recipient_email: ' TWO@EXAMPLE.TEST ' })).status, 200);
  assert.equal((await send(oBrowser, shareForm, vGrant)).status, 200);
  assert.equal((await send(oBrowser, shareForm, sGrant)).status, 200);
  assert.deepEqual((await accounts(S)).accounts.map(row => [row.storeAccountId, row.role]).sort(), [[A, 'shopper'], [B, 'owner']].sort());
  assert.deepEqual((await accounts(V)).accounts.map(row => [row.storeAccountId, row.role]).sort(), [[A, 'viewer'], [C, 'owner']].sort());
  assert.equal(stored(shopper.userId), B);
  assert.equal(stored(viewer.userId), C);
  assert.ok(card(await page(oBrowser), A)?.includes(sEmail) && card(await page(oBrowser), A)?.includes(vEmail));
  const sPage = await page(sBrowser);
  assert.ok(card(sPage, A));
  assert.ok(!card(sPage, A).includes('Manage access') && !sPage.includes(C) && !sPage.includes(vEmail));
  assert.ok(!card(await page(vBrowser), A).includes('Manage access'));
  assert.ok(!((await page(oBrowser)).includes(C)));
  const staleSelection = tokenIn(sPage, selectForm);
  assert.ok(staleSelection);
  assert.equal((await form(sBrowser, selectForm, choose(A), staleSelection)).status, 200);
  assert.equal(stored(shopper.userId), A);
  assert.equal(parsed(await call(V, selectTool, chooseMcp(A))).storeAccountId, A);
  assert.equal((await send(oBrowser, shareForm, { ...sGrant, role: 'viewer' })).status, 200);
  evidence.cases.downgradedWrite = denied(await call(S, addTool, add(A)), A);
  assert.equal(stored(shopper.userId), A);
  assert.equal((await send(oBrowser, shareForm, sGrant)).status, 200);
  for (const client of [O, S, V]) assert.deepEqual(await cart(client, A), baseline.A.cart);

  const counted = fixture.snapshots('A').writes;
  assert.equal(parsed(await call(S, addTool, add(A))).cart[testProduct], 1);
  const updated = { ...baseline.A.cart, [testProduct]: 1 };
  for (const client of [O, S, V]) assert.deepEqual(await cart(client, A), updated);
  assert.equal(fixture.snapshots('A').writes, counted + 1);
  assert.ok(!(await V.listTools()).tools.some(tool => tool.name === addTool || tool.name === 'add_basket_to_cart'));
  const peerBeforeRefusal = stage.peerTraffic.length;
  evidence.cases.viewerWrite = denied(await call(V, addTool, add(A)), A);
  denied(await call(V, 'add_basket_to_cart', { ...chooseMcp(A), items: [{ productId: testProduct, quantity: 1 }] }), A);
  denied(await call(S, 'shufersal_login', choose(A)), A);
  denied(await call(S, 'shufersal_login_with_password', choose(A)), A);
  assert.equal(stage.peerTraffic.length, peerBeforeRefusal);
  for (const session of [sBrowser, vBrowser]) {
    assert.equal((await send(session, 'connect-shufersal', choose(A))).status, 403);
    assert.equal((await send(session, 'disconnect-shufersal', choose(A))).status, 403);
    assert.equal((await send(session, shareForm, sGrant)).status, 403);
  }
  const anyRevokeToken = await send(oBrowser, revokeForm, revoke(A, owner.userId));
  assert.equal(anyRevokeToken.status, 403);
  for (const client of [O, S]) {
    denied(await call(client, viewTool, choose(C)), C);
    denied(await call(client, addTool, add(C)), C);
    denied(await call(client, selectTool, chooseMcp(C)), C);
    assert.ok(!(await accounts(client)).accounts.some(row => row.storeAccountId === C));
  }
  for (const session of [oBrowser, sBrowser]) {
    assert.equal((await send(session, 'connect-shufersal', choose(C))).status, 403);
    assert.equal((await send(session, shareForm, access(C, sEmail, 'shopper'))).status, 403);
  }
  assert.equal(fixture.snapshots('A').writes, counted + 1);
  assert.deepEqual(isolated(A), aSession);

  evidence.afterSharedAdd = fixture.snapshots('A');
  const gate = { started: Promise.withResolvers(), released: Promise.withResolvers() };
  stage.pauseNextRegistry(gate);
  const queued = call(S, addTool, add(A));
  try {
    await gate.started.promise;
    assert.equal((await send(oBrowser, revokeForm, sRevoke)).status, 200);
  } finally { gate.released.resolve(); }
  assert.equal((await send(oBrowser, revokeForm, sRevoke)).status, 200);
  evidence.cases.queuedWrite = denied(await queued, A);
  evidence.cases.revokedRead = denied(await call(S, viewTool, choose(A)), A);
  denied(await call(S, viewTool), A);
  evidence.cases.revokedWrite = denied(await call(S, addTool, add(A)), A);
  denied(await call(S, selectTool, chooseMcp(A)), A);
  assert.equal((await form(sBrowser, selectForm, choose(A), staleSelection)).status, 403);
  assert.equal(stored(shopper.userId), A);
  assert.ok(!(await accounts(S)).accounts.some(row => row.storeAccountId === A));
  const revokedPage = await page(sBrowser);
  assert.match(revokedPage, /Access to the selected Shufersal account ended/);
  assert.ok(!revokedPage.includes(A));
  assert.deepEqual(await cart(V, A), updated);
  assert.deepEqual(await cart(O, A), updated);
  assert.equal(fixture.snapshots('A').writes, counted + 1);
  assert.deepEqual(fixture.snapshots('B'), baseline.B);
  assert.deepEqual(fixture.snapshots('C'), baseline.C);

  disable.run('fixture', viewer.userId);
  assert.equal((await send(oBrowser, revokeForm, vRevoke)).status, 200, 'an inactive recipient’s grant can be revoked');
  disable.run(null, viewer.userId);
  evidence.cases.viewerRevoked = denied(await call(V, viewTool, choose(A)), A);
  assert.equal(stored(viewer.userId), A);
  assert.deepEqual(await cart(O, A), updated);
  assert.deepEqual(parsed(await call(O, 'shufersal_remove_from_cart', { ...choose(A), code: testProduct })).cart, baseline.A.cart);

  assert.equal((await send(sBrowser, selectForm, choose(B))).status, 200);
  assert.equal(parsed(await call(V, selectTool, chooseMcp(C))).storeAccountId, C);
  assert.deepEqual(await cart(O, A), baseline.A.cart);
  assert.deepEqual(await cart(S, B), baseline.B.cart);
  assert.deepEqual(await cart(V, C), baseline.C.cart);
  assert.deepEqual(isolated(B), bSession);
  assert.deepEqual(isolated(C), cSession);
  assert.equal(fixture.snapshots('B').writes, baseline.B.writes);
  assert.equal(fixture.snapshots('C').writes, baseline.C.writes);
  assert.equal(fixture.snapshots('A').writes, 2);
  const accessRows = db.prepare('SELECT user_id,role FROM store_access WHERE store_account_id=?').all(A);
  assert.deepEqual(accessRows.map(row => [row.user_id, row.role]), [[owner.userId, 'owner']]);
  const audit = db.prepare(`SELECT tool,user_id,store_account_id FROM audit_log WHERE tool IN ('grant_store_access','revoke_store_access')`).all();
  assert.equal(audit.length, 6);
  assert.ok(audit.every(entry => entry.user_id === owner.userId && entry.store_account_id === A));

  const familyOwner = (await mcp('owner')).client;
  const familyMember = (await mcp('member')).client;
  writeCookieJar(stage.legacyFile, fixture.makeJar('legacy'));
  assert.deepEqual(await cart(familyOwner), baseline.legacy.cart);
  assert.deepEqual(await cart(familyMember), baseline.legacy.cart);
  assert.ok((await familyOwner.listTools()).tools.some(tool => tool.name === 'shufersal_login'));
  assert.ok(!(await familyMember.listTools()).tools.some(tool => tool.name === 'shufersal_login'));
  denied(await call(familyMember, 'shufersal_login'), stage.legacy.id);
  assert.equal(fixture.snapshots('legacy').writes, 0);
  evidence.final = Object.fromEntries(['A', 'B', 'C', 'legacy'].map(id => [id, fixture.snapshots(id)]));
  evidence.cases.oldFamily = 'both-read-owner-login';
  t.diagnostic(JSON.stringify(evidence));
});
