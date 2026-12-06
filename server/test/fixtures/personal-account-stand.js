import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { backup } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createRemoteProfileStore, createSentinelAccountOperations } from '../../src/cutover-accounts.js';
import { setCentralWriteLock } from '../../src/db/central-write-guard.js';
import { openDatabase } from '../../src/db/database.js';
import { parseMembers, signIn } from '../../src/db/identities.js';
import { ensureEnvironmentStoreAccount, ensureLocalOwner } from '../../src/db/people.js';
import { saveProfile } from '../../src/db/profile.js';
import { createVault, newMasterKey } from '../../src/db/vault.js';
import { startAccountServer } from '../../src/web/account.js';
import { startPersonalAccount } from '../../src/web/personal-account.js';
import { startRegistrationProvisioner } from '../../src/web/registration-provisioner.js';
import { SHUFERSAL_CREDENTIALS } from '../../src/web/pi-shufersal-login.js';

export const personas = {
  first: ['first-subject', 'one@example.test'],
  second: ['second-subject', 'two@example.test'],
  third: ['third-subject', 'three@example.test'],
  owner: ['owner-subject', 'owner@example.test'],
  member: ['member-subject', 'member@example.test'],
  unknown: ['unknown-subject', 'unknown@example.test'],
  duplicate: ['other-subject', 'one@example.test'],
};

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

function fixtureFetch(cert) {
  return async (url, options = {}) => new Promise((resolve, reject) => {
    const { method, headers, body, signal } = options;
    const request = https.request(url, { method, headers: Object.fromEntries(new Headers(headers)), signal, ca: cert, family: 4 }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const headers = new Headers();
        for (let i = 0; i < response.rawHeaders.length; i += 2) headers.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
        resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers }));
      });
    });
    request.on('error', reject);
    request.end(body?.toString());
  });
}

const registrationGroup = 'ea7320d3-cf70-4e16-b9fc-ba3fb039ec6e';

async function requestBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

function fixtureIssuer(tls, registration, now) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256', use: 'sig' };
  const codes = new Map();
  const tokens = new Map();
  const calls = { token: 0, userinfo: 0 };
  const users = new Map();
  const mail = [];
  const enrollment = { creates: 0, codes: 0, reads: 0, failCreateResponse: false, failMail: false, dropMailResponse: false };
  const base = () => `https://localhost:${server.address().port}`;
  const jwt = (claims, badSignature = false) => {
    const parts = [{ alg: 'RS256', kid: 'fixture' }, claims].map(value => Buffer.from(JSON.stringify(value)).toString('base64url'));
    const input = parts.join('.');
    return `${input}.${sign('sha256', Buffer.from(badSignature ? input + '.' : input), privateKey).toString('base64url')}`;
  };
  const mcpToken = (who, claims = {}) => {
    const user = users.get(who);
    const [sub, email] = personas[who] ?? [user.id, user.email];
    return jwt({ iss: base(), sub, email, email_verified: true, aud: 'grocery-mcp-fixture', exp: Math.floor(Date.now() / 1000) + 300, ...claims });
  };
  const server = https.createServer(tls, async (req, res) => {
    const url = new URL(req.url, base());
    const json = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (url.pathname === '/.well-known/openid-configuration') return json({
      issuer: base(), authorization_endpoint: `${base()}/authorize`, token_endpoint: `${base()}/token`,
      jwks_uri: `${base()}/jwks`, userinfo_endpoint: `${base()}/userinfo`, response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_post'],
      id_token_signing_alg_values_supported: ['RS256'],
    });
    if (url.pathname === '/jwks') return json({ keys: [jwk] });
    if (registration && url.pathname === '/fixture-mail') {
      if (req.method !== 'POST' || req.headers.authorization !== 'Bearer fixture-mail-key') return json({}, 401);
      mail.push(JSON.parse(await requestBody(req)));
      if (enrollment.dropMailResponse) return req.socket.destroy();
      return json({}, enrollment.failMail ? 503 : 202);
    }
    if (url.pathname === '/authorize') {
      const params = url.searchParams;
      if (params.get('client_id') !== 'grocery-fixture' || params.get('redirect_uri') !== server.redirectUri ||
          params.get('code_challenge_method') !== 'S256' || !params.get('nonce') || !params.get('state')) return json({ error: 'invalid_request' }, 400);
      const who = params.get('fixture_user');
      if (!who) {
        const forms = ['first', 'second', 'owner', 'unknown'].map(name => {
          const link = new URL(url);
          link.searchParams.set('fixture_user', name);
          return `<li><a href="${link.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}">Sign in as ${name}</a></li>`;
        });
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(`<h1>Grocery test issuer</h1><ul>${forms.join('')}</ul>`);
      }
      if (!Object.hasOwn(personas, who) && !users.has(who)) return json({ error: 'invalid_request' }, 400);
      const code = randomUUID();
      codes.set(code, { params, who });
      const redirect = new URL(server.redirectUri);
      redirect.searchParams.set('state', params.get('state'));
      redirect.searchParams.set('code', code);
      res.writeHead(303, { location: redirect.href });
      return res.end();
    }
    if (url.pathname === '/token') {
      calls.token++;
      const body = new URLSearchParams(await requestBody(req));
      const code = body.get('code');
      const fixture = codes.get(code);
      codes.delete(code);
      const challenge = createHash('sha256').update(body.get('code_verifier') ?? '').digest('base64url');
      if (!fixture || body.get('client_id') !== 'grocery-fixture' || body.get('client_secret') !== 'stand-only' || body.get('redirect_uri') !== server.redirectUri ||
          body.get('grant_type') !== 'authorization_code' || challenge !== fixture.params.get('code_challenge')) return json({ error: 'invalid_grant' }, 400);
      const user = users.get(fixture.who);
      const [sub, usualEmail] = personas[fixture.who] ?? [user.id, user.email];
      const variant = fixture.params.get('fixture_case');
      const email = variant === 'owner-email' ? personas.owner[1] : usualEmail;
      const iat = Math.floor(Date.now() / 1000);
      const claims = { iss: base(), sub, aud: 'grocery-fixture', nonce: fixture.params.get('nonce'), iat, exp: iat + 300 };
      if (fixture.who !== 'second') Object.assign(claims, { email, email_verified: variant !== 'unverified' });
      if (user) Object.assign(claims, { amr: [variant === 'otp' ? 'otp' : 'phr'], auth_time: Math.floor(now() / 1000) - (variant === 'stale-auth' ? 300 : 0), groups: ['owner'], role: 'owner' });
      if (variant === 'audience') claims.aud = 'another-fixture-client';
      if (variant === 'extra-audience') claims.aud = ['grocery-fixture', 'another-fixture-client'];
      if (variant === 'azp') claims.azp = 'another-fixture-client';
      if (variant === 'nonce') claims.nonce = 'unrelated-fixture-nonce';
      if (variant === 'issuer') claims.iss = 'https://another-issuer.example.test';
      const access = randomUUID();
      tokens.set(access, { sub: variant === 'userinfo-subject' ? 'other-fixture-subject' : sub, email, email_verified: variant !== 'unverified' });
      return json({ id_token: jwt(claims, variant === 'signature'), access_token: access, token_type: 'Bearer' });
    }
    if (url.pathname === '/userinfo') {
      calls.userinfo++;
      const claims = tokens.get(req.headers.authorization?.slice(7));
      return claims ? json(claims) : json({ error: 'invalid_token' }, 401);
    }
    return json({ error: 'not_found' }, 404);
  });
  const admin = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (url.pathname === '/api/users' || url.pathname.startsWith('/api/users/')) {
      if (req.headers['x-api-key'] !== 'fixture-pocket-key') return json({}, 401);
      const [, , , id, action] = url.pathname.split('/');
      const user = users.get(id);
      if (req.method === 'POST' && !id) {
        enrollment.creates++;
        const { id, username, email, emailVerified, isAdmin, disabled, userGroupIds } = JSON.parse(await requestBody(req));
        if (!/^grocery-[a-f0-9]{32}$/.test(username) || emailVerified !== true || isAdmin !== false || disabled !== false ||
            userGroupIds?.length !== 1 || userGroupIds[0] !== registrationGroup) return json({}, 400);
        if (users.has(id) || [...users.values()].some(user => user.email === email)) return json({}, 409);
        const created = { id, username, email, emailVerified, isAdmin, disabled, userGroups: [{ id: registrationGroup }] };
        users.set(id, created);
        return enrollment.failCreateResponse ? req.destroy() : json(created, 201);
      }
      if (req.method === 'GET' && !action) {
        enrollment.reads++;
        return user ? json(user) : json({}, 404);
      }
      if (req.method === 'POST' && action === 'one-time-access-token' && user) {
        const { ttl, groceryEnrollment } = JSON.parse(await requestBody(req));
        if (ttl !== '20m' || groceryEnrollment !== true) return json({}, 400);
        enrollment.codes++;
        return json({ token: 'TestCode0001', groceryEnrollment: true }, 201);
      }
      return json({}, 404);
    }
    return json({}, 404);
  });
  return { server, admin, calls, base, mcpToken, users, mail, enrollment };
}

export async function personalAccountStand({ now = Date.now, statusNow, provision, registration = false, enrollmentStateLimit, logRegistration } = {}) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'grocery-personal-account-'));
  const folders = [folder];
  const databases = [];
  const servers = [];
  let stage;
  const closeServer = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  const close = async () => {
    for (const server of servers.reverse()) if (server.listening) await closeServer(server);
    await stage?.close();
    for (const db of databases) db.close();
    for (const dir of folders) await fs.rm(dir, { recursive: true, force: true });
  };
  const fixtureFile = async role => {
    const mount = process.env[`GROCERY_TEST_${role.toUpperCase()}_DIR`];
    if (!mount) return path.join(folder, role, 'grocery.db');
    const dir = await fs.mkdtemp(path.join(mount, 'personal-account-'));
    folders.push(dir);
    return path.join(dir, 'grocery.db');
  };
  try {
    const tlsDir = process.env.GROCERY_TEST_TLS_DIR;
    const ca = path.join(tlsDir ?? folder, 'local-cert.pem');
    const certKey = path.join(tlsDir ?? folder, 'local-key.pem');
    if (!tlsDir) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', certKey, '-out', ca], { stdio: 'ignore' });
    const tls = { cert: await fs.readFile(ca), key: await fs.readFile(certKey) };
    const fetcher = fixtureFetch(tls.cert);
    const provider = fixtureIssuer(tls, registration, now);
    servers.push(provider.server);
    await listen(provider.server);
    const issuer = provider.base();
    const registrationIngress = 'synthetic-only-registration-ingress-token';
    let account;
    const proxy = https.createServer(tls, (req, res) => {
      const port = stage && req.url === SHUFERSAL_CREDENTIALS ? stage.credentialPort() : account.address().port;
      const headers = { ...req.headers, 'x-grocery-client-ip': req.headers['x-fixture-ip'] ?? req.socket.remoteAddress,
        'x-grocery-ingress': registrationIngress };
      delete headers['x-fixture-ip'];
      const upstream = http.request({ hostname: '127.0.0.1', port, method: req.method, path: req.url, headers }, response => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      });
      upstream.on('error', () => { res.writeHead(502); res.end(); });
      req.pipe(upstream);
    });
    servers.push(proxy);
    const origin = `https://127.0.0.1:${await listen(proxy)}`;
    provider.server.redirectUri = `${origin}/account/callback`;

    const file = await fixtureFile('sentinel');
    const env = {
      GROCERY_DATABASE_FILE: file, GROCERY_CUTOVER_ISSUER: issuer, GROCERY_PERSONAL_ACCOUNT_ORIGIN: origin,
      GROCERY_PERSONAL_ACCOUNT_CLIENT_ID: 'grocery-fixture', GROCERY_PERSONAL_ACCOUNT_CLIENT_SECRET: 'stand-only',
      GROCERY_PERSONAL_ACCOUNT_PORT: '0', GROCERY_PERSONAL_ACCOUNT_INVITES: ' One@example.test , two@example.test ',
      GROCERY_OWNER_EMAIL: personas.owner[1], GROCERY_OAUTH_USERS: `${personas.member[1]}:shopper`, GROCERY_MASTER_KEY: newMasterKey(),
    };
    if (registration) Object.assign(env, {
      GROCERY_PUBLIC_REGISTRATION: '1', GROCERY_STORE_ACCOUNT_ROUTING: '1',
      GROCERY_REGISTRATION_MAIL_URL: issuer + '/fixture-mail', GROCERY_REGISTRATION_MAIL_TOKEN: 'fixture-mail-key',
      GROCERY_REGISTRATION_MAIL_FROM: 'grocery@example.test', GROCERY_REGISTRATION_SOCKET: path.join(folder, 'provision.sock'),
      GROCERY_REGISTRATION_HASH_KEY: Buffer.alloc(32, 13).toString('base64'),
      GROCERY_REGISTRATION_INGRESS_KEY_FILE: path.join(folder, 'registration-ingress.key'),
    });
    if (registration) await fs.writeFile(env.GROCERY_REGISTRATION_INGRESS_KEY_FILE, registrationIngress, { mode: 0o400 });
    const db = await openDatabase(file);
    databases.push(db);
    const vault = createVault(env);
    const owner = ensureLocalOwner(db, env);
    for (const store of ['rami-levy', 'shufersal']) ensureEnvironmentStoreAccount(db, store, owner.id);
    const ownerInfo = { firstName: 'Owner Fixture', lastName: 'Profile', email: owner.email, phone: '050-000-0001' };
    saveProfile(db, vault, owner.id, ownerInfo);
    const members = parseMembers(env.GROCERY_OAUTH_USERS);
    const signInLegacy = who => signIn(db, { issuer, subject: personas[who][0], email: personas[who][1] }, { ownerId: owner.id, members });
    signInLegacy('owner');
    const member = signInLegacy('member');

    const piFile = await fixtureFile('pi');
    await fs.mkdir(path.dirname(piFile), { recursive: true });
    await backup(db, piFile);
    const pi = await openDatabase(piFile);
    databases.push(pi);
    setCentralWriteLock(pi, true);
    const operations = createSentinelAccountOperations(db, env);
    const legacy = await startAccountServer({ host: '127.0.0.1', port: 0, db: pi, vault, ownerId: owner.id,
      profiles: createRemoteProfileStore(async request => operations.get(request.op)(request), owner.id) });
    servers.push(legacy);
    stage = await provision?.({ env, origin, issuer, db, pi, piFile, owner, folder });
    let provisioner;
    let provisionerEnv;
    if (registration) {
      servers.push(provider.admin);
      const adminPort = await listen(provider.admin);
      const keyFile = path.join(folder, 'private-key');
      await fs.writeFile(keyFile, 'fixture-pocket-key', { mode: 0o400 });
      provisionerEnv = {
        GROCERY_DATABASE_FILE: file, GROCERY_REGISTRATION_SOCKET: env.GROCERY_REGISTRATION_SOCKET,
        GROCERY_REGISTRATION_HASH_KEY: env.GROCERY_REGISTRATION_HASH_KEY, GROCERY_REGISTRATION_POCKET_ID_GROUP: registrationGroup,
        GROCERY_REGISTRATION_POCKET_ID_ADMIN: 'http://127.0.0.1:' + adminPort,
        GROCERY_REGISTRATION_POCKET_ID_KEY_FILE: keyFile, GROCERY_REGISTRATION_JOURNAL: path.join(folder, 'private', 'enrollments.db'),
      };
      provisioner = await startRegistrationProvisioner(provisionerEnv, { now });
      servers.push(provisioner);
    }
    const start = async () => {
      account = await startPersonalAccount(env, { now, statusNow, fetcher, requestPi: stage?.requestPi, enrollmentStateLimit, logRegistration });
      servers.push(account);
    };
    await start();
    return { ca, origin, issuer, fetcher, env, db, pi, piFile, owner, ownerInfo, member, calls: provider.calls, mcpToken: provider.mcpToken, signInLegacy, stage,
      registration: { users: provider.users, mail: provider.mail, enrollment: provider.enrollment },
      legacyUrl: `http://127.0.0.1:${legacy.address().port}/account`, close,
      get privateUrl() { return `http://127.0.0.1:${account.address().port}/account`; },
      async restart() { await closeServer(account); await start(); },
      async restartProvisioner() {
        await closeServer(provisioner);
        provisioner = await startRegistrationProvisioner(provisionerEnv, { now });
        servers.push(provisioner);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stand = await personalAccountStand();
  assert.notEqual(stand.origin, stand.issuer);
  console.log(JSON.stringify({ account: `${stand.origin}/account`, testCA: stand.ca, fixtureOnly: true }));
  const stop = async () => { await stand.close(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
