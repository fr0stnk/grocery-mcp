import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { createBrowserIdentities, parseAccountInvites } from '../db/browser-identities.js';
import { hasCentralWriteGuard } from '../db/central-write-guard.js';
import { databaseFile, openDatabase, transaction } from '../db/database.js';
import { parseMembers } from '../db/identities.js';
import { createProfileStore } from '../db/profile.js';
import { createVault } from '../db/vault.js';
import { ACCOUNT_HEADERS, readForm } from './account.js';
import { ACCOUNT_CALLBACK, createBrowserOidc, httpsUrl } from './browser-oidc.js';
import { renderPage, renderSignIn } from './pages.js';

const LOGIN_COOKIE = '__Host-grocery_login';
const SESSION_COOKIE = '__Host-grocery_account';
const LOGIN_AGE = 600;
const SESSION_AGE = 28_800;
const FIELDS = {
  profile: ['firstName', 'lastName', 'phone'],
  address: ['city', 'street', 'houseNumber', 'apartment', 'floor', 'entrance', 'notes'],
  logout: [],
};

function cookie(req, name) {
  const prefix = name + '=';
  const matches = (req.headers.cookie ?? '').split(';').map(value => value.trim()).filter(value => value.startsWith(prefix));
  const value = matches[0]?.slice(prefix.length);
  return matches.length === 1 && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
}

const setCookie = (name, value, age) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
const clearCookie = name => setCookie(name, '', 0);
const csrfToken = (session, action) => createHmac('sha256', session).update(`account:${action}`).digest('base64url');

function equal(left, right) {
  if (typeof right !== 'string' || right.length !== left.length) return false;
  const expected = Buffer.from(left);
  const provided = Buffer.from(right);
  return provided.length === expected.length && timingSafeEqual(expected, provided);
}

function records(age, now) {
  const entries = new Map();
  const get = id => {
    const entry = entries.get(id);
    if (!entry) return undefined;
    if (entry.expires <= now()) {
      entries.delete(id);
      return undefined;
    }
    return entry.value;
  };
  return {
    get,
    delete: id => entries.delete(id),
    add(value) {
      if (entries.size >= 2048) for (const id of entries.keys()) get(id);
      if (entries.size >= 2048) return null;
      const id = randomBytes(32).toString('base64url');
      entries.set(id, { value, expires: now() + age * 1000 });
      return id;
    },
  };
}

function personalAccountHandler({ origin, db, vault, oidc, identities, now }) {
  const logins = records(LOGIN_AGE, now);
  const sessions = records(SESSION_AGE, now);

  function view(person, session, flash) {
    const profile = createProfileStore(db, vault, person.id, { keepEmail: true });
    return renderPage({ ...profile.read(), personal: { signInEmail: person.verifiedEmail }, vaultReady: true,
      csrf: action => csrfToken(session, action), flash });
  }

  return async (req, res) => {
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { ...ACCOUNT_HEADERS, 'content-type': 'text/plain; charset=utf-8', ...headers });
      res.end(body);
    };
    const page = (status, body) => send(status, body, { 'content-type': 'text/html; charset=utf-8' });
    const redirect = (location, cookies) => send(303, '', {
      location, 'referrer-policy': 'no-referrer', ...(cookies && { 'set-cookie': cookies }),
    });
    if (req.headers.host?.toLowerCase() !== origin.host) return send(421, 'Unknown host.');
    const url = URL.parse(req.url, origin);
    if (!url || url.origin !== origin.origin) return send(400, 'Invalid account URL.');

    const session = cookie(req, SESSION_COOKIE);
    const loginId = cookie(req, LOGIN_COOKIE);
    try {
      if (req.method === 'GET' && url.pathname === '/') return redirect('/account');
      if (req.method === 'GET' && url.pathname === '/account/login') {
        logins.delete(loginId);
        const login = await oidc.start();
        const id = logins.add(login);
        if (!id) return send(429, 'Sign-in is busy. Try again shortly.');
        return redirect(login.url.href, setCookie(LOGIN_COOKIE, id, LOGIN_AGE));
      }
      if (req.method === 'GET' && url.pathname === ACCOUNT_CALLBACK) {
        const login = logins.get(loginId);
        if (!login || url.searchParams.getAll('state').length !== 1 || !equal(login.state, url.searchParams.get('state'))) {
          return send(400, 'This sign-in has expired or does not match. Start again.', { 'referrer-policy': 'no-referrer' });
        }
        logins.delete(loginId);
        const headers = { 'set-cookie': clearCookie(LOGIN_COOKIE), 'referrer-policy': 'no-referrer' };
        let verified;
        try {
          verified = await oidc.finish(url, login, identities.knows);
        } catch {
          return send(400, 'Sign-in could not be verified. Start again.', headers);
        }
        let user;
        try {
          user = identities.signIn(verified.subject, verified.email);
        } catch (error) {
          if (error.code === 'FORBIDDEN') return send(403, error.message, headers);
          throw error;
        }
        sessions.delete(session);
        const id = sessions.add(user);
        if (!id) return send(429, 'Sign-in is busy. Try again shortly.', headers);
        return redirect('/account', [clearCookie(LOGIN_COOKIE), setCookie(SESSION_COOKIE, id, SESSION_AGE)]);
      }

      const user = sessions.get(session);
      if (req.method === 'GET' && url.pathname === '/account') {
        return page(200, user ? view(identities.requireUser(user), session) : renderSignIn());
      }
      const action = url.pathname.startsWith('/account/') ? url.pathname.slice('/account/'.length) : null;
      if (req.method !== 'POST' || !Object.hasOwn(FIELDS, action)) return send(404, 'Not found.');
      if (!user) return send(401, 'Sign in again to continue.');
      if (req.headers.origin !== origin.origin) return send(403, 'Cross-site form refused.');
      if (req.headers['content-type']?.split(';', 1)[0] !== 'application/x-www-form-urlencoded') {
        return send(415, 'Use a form to submit this request.');
      }
      const { csrf, ...fields } = await readForm(req);
      if (sessions.get(session) !== user || !equal(csrfToken(session, action), csrf)) {
        return send(403, 'This form has expired. Reload the page and try again.');
      }
      if (Object.keys(fields).some(name => !FIELDS[action].includes(name))) return send(400, 'Unexpected form field.');
      if (action === 'logout') {
        sessions.delete(session);
        return redirect('/account', clearCookie(SESSION_COOKIE));
      }
      try {
        const person = transaction(db, () => {
          const person = identities.requireUser(user);
          const profile = createProfileStore(db, vault, person.id, { keepEmail: true });
          if (action === 'profile') profile.saveProfile(fields);
          else profile.saveAddress(fields);
          return person;
        });
        return page(200, view(person, session, { ok: true, message: action === 'profile' ? 'Profile saved.' : 'Address saved.' }));
      } catch (error) {
        if (error.code !== 'INVALID_ARGUMENT') throw error;
        return page(400, view(identities.requireUser(user), session, { ok: false, message: error.message }));
      }
    } catch (error) {
      if (error.code === 'FORBIDDEN') {
        sessions.delete(session);
        return send(403, error.message, { 'set-cookie': clearCookie(SESSION_COOKIE) });
      }
      return send(error.status ?? 500, error.status ? error.message : 'The account is temporarily unavailable.');
    }
  };
}

export async function startPersonalAccount(env = process.env, { now = Date.now, fetcher } = {}) {
  const origin = httpsUrl(env.GROCERY_PERSONAL_ACCOUNT_ORIGIN, 'GROCERY_PERSONAL_ACCOUNT_ORIGIN');
  const issuer = httpsUrl(env.GROCERY_CUTOVER_ISSUER, 'GROCERY_CUTOVER_ISSUER');
  const port = Number(env.GROCERY_PERSONAL_ACCOUNT_PORT ?? '18997');
  const clientId = env.GROCERY_PERSONAL_ACCOUNT_CLIENT_ID;
  const secret = env.GROCERY_PERSONAL_ACCOUNT_CLIENT_SECRET;
  const vault = createVault(env);
  if (origin.pathname !== '/' || !Number.isInteger(port) || port < 0 || port > 65535 || !clientId || !secret || !vault.available) {
    throw new Error('The personal account requires an HTTPS origin, a valid port, an OIDC client and the Sentinel master key');
  }
  const invites = parseAccountInvites(env.GROCERY_PERSONAL_ACCOUNT_INVITES);
  const members = parseMembers(env.GROCERY_OAUTH_USERS);
  const db = await openDatabase(databaseFile(env));
  try {
    if (hasCentralWriteGuard(db)) throw new Error('The personal account requires writable central data on Sentinel');
    const oidc = await createBrowserOidc({ issuer, origin, clientId, secret, fetcher });
    const identities = createBrowserIdentities(db, { issuer: oidc.issuer, ownerEmail: env.GROCERY_OWNER_EMAIL, invites, members, now });
    const server = http.createServer(personalAccountHandler({ origin, db, vault, oidc, identities, now }));
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    server.on('close', () => db.close());
    return server;
  } catch (error) {
    db.close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await startPersonalAccount();
}
