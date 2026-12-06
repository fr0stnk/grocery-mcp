import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { createBrowserIdentities, parseAccountInvites } from '../db/browser-identities.js';
import { hasCentralWriteGuard } from '../db/central-write-guard.js';
import { databaseFile, openDatabase, transaction } from '../db/database.js';
import { parseMembers } from '../db/identities.js';
import { createPublicRegistration, registrationLog, REGISTRATION_AGE } from '../db/public-registration.js';
import { storeAccountsFor } from '../db/people.js';
import { createProfileStore } from '../db/profile.js';
import { createStoreAccessManager, createStoreSelections } from '../db/store-access.js';
import { createVault } from '../db/vault.js';
import { createPeerClient, readPeerConfig } from '../peer.js';
import { createSentinelShufersal } from '../sentinel-shufersal.js';
import { personalShufersalEnabled } from '../shufersal-login-contract.js';
import { accountDetailPath, accountIdFromPath, accountStatusView, readAccountStatus, SHUFERSAL_CONNECT_PATH } from '../store-account-status.js';
import { routeError, validAccountId } from '../store-routing-contract.js';
import { ACCOUNT_HEADERS, readForm } from './account.js';
import { ACCOUNT_SESSION_COOKIE as SESSION_COOKIE, readBrowserCookie } from './browser-cookies.js';
import { ACCOUNT_CALLBACK, createBrowserOidc, httpsUrl } from './browser-oidc.js';
import { renderPage, renderShufersalConnect, renderShufersalCredentials, renderSignIn, renderStoreAccountDetail } from './pages.js';
import { renderRegistration } from './registration-pages.js';
import { SHUFERSAL_CREDENTIALS } from './pi-shufersal-login.js';
import { registrationServices } from './registration-services.js';
import { createRegistrationProtection, REGISTRATION_PAGE_CSP, REGISTRATION_PREFIX } from './registration-protection.js';

const LOGIN_COOKIE = '__Host-grocery_login';
const ENROLLMENT_LOGIN_COOKIE = '__Host-grocery_enrollment_login';
const LOGIN_AGE = 600;
const SESSION_AGE = 28_800;
const OVERVIEW_STATUS_TIMEOUT_MS = 2000;
const REGISTRATION_COOKIE = '__Host-grocery_registration';
const REGISTRATION_PATH = REGISTRATION_PREFIX;
const STORE_ACTIONS = {
  'select-store-account': ['store_account_id'],
  'grant-store-access': ['store_account_id', 'recipient_email', 'role'],
  'revoke-store-access': ['store_account_id', 'recipient_user_id'],
};
const FIELDS = {
  profile: ['firstName', 'lastName', 'phone'],
  address: ['city', 'street', 'houseNumber', 'apartment', 'floor', 'entrance', 'notes'],
  logout: [],
  'connect-first-shufersal': [],
  'connect-shufersal': ['store_account_id'],
  'disconnect-shufersal': ['store_account_id'],
  ...STORE_ACTIONS,
};
const SHUFERSAL_ACTIONS = new Set(['connect-first-shufersal', 'connect-shufersal', 'disconnect-shufersal']);

const setCookie = (name, value, age) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
const clearCookie = name => setCookie(name, '', 0);
const csrfToken = (session, action) => createHmac('sha256', session).update(`account:${action}`).digest('base64url');

function equal(left, right) {
  if (typeof right !== 'string' || right.length !== left.length) return false;
  const expected = Buffer.from(left);
  const provided = Buffer.from(right);
  return provided.length === expected.length && timingSafeEqual(expected, provided);
}

function records(age, now, limit = 2048) {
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
    expires: id => entries.get(id)?.expires,
    delete: id => entries.delete(id),
    add(value) {
      if (entries.size >= limit) for (const id of entries.keys()) get(id);
      if (entries.size >= limit) return null;
      const id = randomBytes(32).toString('base64url');
      entries.set(id, { value, expires: now() + age * 1000 });
      return id;
    },
  };
}

function personalAccountHandler({ origin, db, vault, oidc, identities, shufersal, storeAccess, requestPi, now, statusNow,
  registration, protection, allowPublicIdentities, enrollmentStateLimit, logRegistration }) {
  const logins = records(LOGIN_AGE, now);
  const enrollments = records(LOGIN_AGE, now, enrollmentStateLimit);
  const sessions = records(SESSION_AGE, now);
  const selections = shufersal && createStoreSelections(db);
  const hasShufersal = id => storeAccountsFor(db, id).some(row => row.store === 'shufersal') ||
    selections.list(id).some(row => row.store === 'shufersal');

  async function view(person, session, flash, status) {
    const actor = sessions.get(session);
    const profile = createProfileStore(db, vault, person.id, { keepEmail: true });
    const grants = storeAccess ? storeAccountsFor(db, person.id) : [];
    // The overview reads Pi session metadata. The connection page still performs the live retailer check.
    const requestOverview = (message) => requestPi(message, { timeoutMs: OVERVIEW_STATUS_TIMEOUT_MS });
    const [connection, snapshots] = await Promise.all([
      shufersal ? status ?? shufersal.status(person.id, { timeoutMs: OVERVIEW_STATUS_TIMEOUT_MS })
        .catch(() => ({ outcome: 'unavailable', connected: false })) : null,
      Promise.all(grants.map(async account => [account.id,
        account.status === 'disconnected' ? { condition: 'missing' } : requestPi ?
          await readAccountStatus(requestOverview, account, { userId: person.id, role: 'viewer', readOnly: true }, false) : { condition: 'unavailable' },
      ])),
    ]);
    const metadata = new Map(snapshots);
    if (!actor || sessions.get(session) !== actor) throw routeError('FORBIDDEN');
    identities.requireUser(actor);
    const access = storeAccess?.view(person.id);
    const current = new Map((storeAccess ? storeAccountsFor(db, person.id) : []).map(account => [account.id, account]));
    const ramiUnavailable = shufersal && !access.accounts.some(row => row.store === 'rami-levy') && !access.revoked.includes('rami-levy');
    for (const account of access?.accounts ?? []) {
      const row = current.get(account.id);
      const snapshot = metadata.get(account.id) ?? (connection?.storeAccountId === account.id && connection.outcome === 'connected' ?
        { condition: connection.connected ? 'connected' : 'missing', expiresAt: connection.expiresAt } : { condition: 'unavailable' });
      account.status = accountStatusView(row, snapshot,
        { owner: account.managesAccess, now: statusNow() });
    }
    let details;
    try { details = profile.read(); } catch (error) {
      if (error.code !== 'STORAGE_ERROR') throw error;
      details = { profileUnavailable: true };
    }
    return renderPage({ ...details, personal: { signInEmail: person.verifiedEmail, shufersal: connection, ramiUnavailable, storeAccess: access }, vaultReady: true,
      csrf: action => csrfToken(session, action), flash });
  }

  return async (req, res) => {
    let responsePolicy = {};
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { ...ACCOUNT_HEADERS, ...responsePolicy, 'content-type': 'text/plain; charset=utf-8', ...headers });
      res.end(body);
    };
    const page = (status, body) => send(status, body, { 'content-type': 'text/html; charset=utf-8' });
    const redirect = (location, cookies) => send(303, '', {
      location, 'referrer-policy': 'no-referrer', ...(cookies && { 'set-cookie': cookies }),
    });
    if (req.headers.host?.toLowerCase() !== origin.host) return send(421, 'Unknown host.');
    const url = URL.parse(req.url, origin);
    if (!url || url.origin !== origin.origin) return send(400, 'Invalid account URL.');

    const session = readBrowserCookie(req, SESSION_COOKIE);
    const loginId = readBrowserCookie(req, LOGIN_COOKIE);
    const registrationBrowser = readBrowserCookie(req, REGISTRATION_COOKIE);
    const report = (stage, reason, attemptId) => logRegistration({ attemptId, stage, outcome: 'rejected', reason });
    const registrationPage = (status, step, options, headers) => send(status, renderRegistration(step, options), {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': ACCOUNT_HEADERS['content-security-policy'].replace("style-src 'unsafe-inline'", "style-src 'self' 'unsafe-inline'") +
        '; ' + REGISTRATION_PAGE_CSP, ...headers,
    });
    async function beginEnrollment(browser, attemptId, passkeyHandoff) {
      enrollments.delete(readBrowserCookie(req, ENROLLMENT_LOGIN_COOKIE));
      const since = now();
      const login = await oidc.start({ passkey: true, passkeyHandoff });
      const entry = { ...login, registrationBrowser: browser, returnPath: '/account', attemptId, since };
      const id = enrollments.add(entry);
      if (!id) {
        report('authorization', 'state_pool_full', attemptId);
        return null;
      }
      if (!passkeyHandoff) logRegistration({ attemptId, stage: 'authorization', outcome: 'started' });
      return { cookie: setCookie(ENROLLMENT_LOGIN_COOKIE, id, LOGIN_AGE), entry, id, url: login.url };
    }

    try {
      if (req.method === 'GET' && url.pathname === '/') return redirect('/account');
      if (url.pathname === REGISTRATION_PATH || url.pathname.startsWith(REGISTRATION_PATH + '/')) {
        responsePolicy = { 'x-robots-tag': 'noindex, nofollow' };
        const path = url.pathname.slice(REGISTRATION_PATH.length);
        if (!registration) return send(404, 'Not found.');
        const asset = protection.assets.get(url.pathname);
        if (asset && req.method === 'GET') return send(200, asset.body, { 'content-type': asset.type });
        const limited = () => send(429, 'Too many registration attempts. Wait a few minutes and try again.');
        if (path === '/challenge') {
          if (req.method !== 'GET') return send(405, 'Open the registration form to verify.');
          if (req.headers['sec-fetch-site'] === 'cross-site') return send(403, 'Cross-site request refused.');
          if (!protection.allow('challenge', req)) return limited();
          return send(200, JSON.stringify(await protection.challenge()), { 'content-type': 'application/json' });
        }
        if (!['', '/confirm', '/continue'].includes(path)) return send(404, 'Not found.');
        if (path === '/continue') {
          if (req.method !== 'GET') return send(405, 'Open the enrollment link to continue.');
          if (!protection.allow('continue', req)) return limited();
          const pending = registration.ready(registrationBrowser);
          if (!pending) {
            report('authorization', 'browser_or_enrollment_expired');
            return redirect(REGISTRATION_PATH);
          }
          const login = await beginEnrollment(registrationBrowser, pending.attempt_id, false);
          return login ? redirect(login.url.href, login.cookie) : send(429, 'Sign-in is busy. Try again shortly.');
        }
        if (req.method === 'GET') {
          const step = path === '/confirm' ? 'confirm' : registration.ready(registrationBrowser) ? 'resume' : 'request';
          return registrationPage(200, step);
        }
        if (req.method !== 'POST') return send(405, 'Use a form to continue.');
        if (req.headers.origin !== origin.origin) {
          report(path === '/confirm' ? 'email_confirmation' : 'email_request', 'origin_mismatch');
          return send(403, 'Cross-site form refused.');
        }
        if (req.headers['content-type']?.split(';', 1)[0] !== 'application/x-www-form-urlencoded') return send(415, 'Use a form to continue.');
        if (!protection.allow(path === '/confirm' ? 'confirm' : 'request', req)) return limited();
        const fields = await readForm(req, { limit: path === '/confirm' ? 2048 : 4096, rejectDuplicates: true });
        const supported = path === '/confirm' ? ['code', 'proof'] : ['email', 'altcha'];
        if (Object.keys(fields).some(key => !supported.includes(key))) return send(400, 'Unexpected form field.');
        if (path === '') {
          if (!(await protection.verify(fields.altcha))) {
            report('email_request', 'captcha_refused');
            return registrationPage(403, 'request', { challengeError: true });
          }
          registration.request(fields.email);
          return registrationPage(202, 'sent');
        }
        const login = await beginEnrollment(undefined, undefined, true);
        if (!login) return send(429, 'Sign-in is busy. Try again shortly.');
        let confirmed;
        try {
          confirmed = await registration.confirm(fields);
        } catch (error) {
          enrollments.delete(login.id);
          if (error.code !== 'FORBIDDEN') throw error;
          if (['invalid_confirmation', 'confirmation_missing_or_used'].includes(error.registrationReason)) {
            report('email_confirmation', error.registrationReason);
          }
          return registrationPage(403, 'confirm', { confirmationError: true });
        }
        const { browser, enrollmentCode, attemptId } = confirmed;
        Object.assign(login.entry, { registrationBrowser: browser, attemptId });
        logRegistration({ attemptId, stage: 'authorization', outcome: 'started' });
        const browserCookie = setCookie(REGISTRATION_COOKIE, browser, REGISTRATION_AGE);
        const next = new URL('/login/alternative/code', oidc.issuer);
        next.hash = new URLSearchParams({ code: enrollmentCode, enrollment: login.url.pathname + login.url.search }).toString();
        return registrationPage(200, 'handoff', { issuerHandoff: next.href }, {
          'set-cookie': [browserCookie, login.cookie], 'referrer-policy': 'no-referrer',
        });
      }
      if (req.method === 'GET' && url.pathname === '/account/login') {
        const targets = url.searchParams.getAll('store_account_id');
        const [accountId] = targets;
        const connect = url.searchParams.getAll('connect');
        if (targets.length && (!storeAccess || targets.length !== 1 || !validAccountId(accountId))) return send(400, 'Choose a valid store account.');
        if (connect.length && (!shufersal || targets.length || connect.length !== 1 || connect[0] !== 'shufersal')) {
          return send(400, 'Choose a valid store connection.');
        }
        if (protection && !protection.allow('login', req)) return send(429, 'Too many sign-in attempts. Try again shortly.');
        logins.delete(loginId);
        const login = await oidc.start();
        const id = logins.add({ ...login, returnPath: connect.length ? SHUFERSAL_CONNECT_PATH : accountId ? accountDetailPath(accountId) : '/account' });
        if (!id) return send(429, 'Sign-in is busy. Try again shortly.');
        return redirect(login.url.href, setCookie(LOGIN_COOKIE, id, LOGIN_AGE));
      }
      if (req.method === 'GET' && url.pathname === ACCOUNT_CALLBACK) {
        const state = url.searchParams.get('state');
        const enrollmentId = readBrowserCookie(req, ENROLLMENT_LOGIN_COOKIE);
        const enrollment = enrollments.get(enrollmentId);
        const isEnrollment = enrollment && equal(enrollment.state, state);
        const login = isEnrollment ? enrollment : logins.get(loginId);
        if (!login || url.searchParams.getAll('state').length !== 1 || !equal(login.state, state)) {
          if (enrollmentId || registrationBrowser) report('callback', 'state_missing_expired_or_mismatched', enrollment?.attemptId);
          return send(400, 'This sign-in has expired or does not match. Start again.', { 'referrer-policy': 'no-referrer' });
        }
        if (isEnrollment) enrollments.delete(enrollmentId);
        else logins.delete(loginId);
        const cleared = clearCookie(isEnrollment ? ENROLLMENT_LOGIN_COOKIE : LOGIN_COOKIE);
        const headers = { 'set-cookie': cleared, 'referrer-policy': 'no-referrer' };
        if (login.registrationBrowser && (!registration || login.registrationBrowser !== registrationBrowser)) {
          report('callback', registration ? 'browser_state_mismatch' : 'enrollment_closed', login.attemptId);
          return send(403, 'This enrollment does not match your browser.', headers);
        }
        let verified;
        try {
          verified = await oidc.finish(url, login, login.registrationBrowser ? () => false : identities.knows);
        } catch {
          if (login.registrationBrowser) report('callback', 'oidc_verification_failed', login.attemptId);
          return send(400, 'Sign-in could not be verified. Start again.', headers);
        }
        let user;
        try {
          user = login.registrationBrowser ? registration.finish(registrationBrowser, verified, login) : identities.signIn(verified.subject, verified.email);
        } catch (error) {
          if (error.code === 'FORBIDDEN') {
            if (login.registrationBrowser && registration.ready(registrationBrowser)) {
              return send(403, renderRegistration('retry'), { ...headers, 'content-type': 'text/html; charset=utf-8' });
            }
            return send(403, error.message, headers);
          }
          throw error;
        }
        shufersal?.revokeBrowser(session);
        sessions.delete(session);
        const id = sessions.add(user);
        if (!id) return send(429, 'Sign-in is busy. Try again shortly.', headers);
        return redirect(login.returnPath, [cleared, setCookie(SESSION_COOKIE, id, SESSION_AGE),
          ...(login.registrationBrowser ? [clearCookie(REGISTRATION_COOKIE)] : [])]);
      }

      const user = sessions.get(session);
      if (req.method === 'GET' && url.pathname === SHUFERSAL_CONNECT_PATH && shufersal) {
        if (!user) return redirect('/account/login?connect=shufersal');
        const person = identities.requireUser(user);
        if (hasShufersal(person.id)) return redirect('/account');
        return page(200, renderShufersalConnect(action => csrfToken(session, action)));
      }
      const accountId = accountIdFromPath(url.pathname);
      if (req.method === 'GET' && storeAccess && validAccountId(accountId)) {
        if (!user) return redirect(`/account/login?${new URLSearchParams({ store_account_id: accountId })}`);
        const person = identities.requireUser(user);
        const granted = () => storeAccountsFor(db, person.id).find(row => row.id === accountId);
        const account = granted();
        if (!account) return send(403, 'You do not have permission for this store account.');
        const snapshot = requestPi && account.status !== 'disconnected' ?
          await readAccountStatus(requestPi, account, { userId: person.id, role: 'viewer', readOnly: true }) : { condition: 'unavailable' };
        if (sessions.get(session) !== user) return send(401, 'Sign in again to continue.');
        identities.requireUser(user);
        const fresh = granted();
        if (!fresh) return send(403, 'You do not have permission for this store account.');
        const owner = fresh.role === 'owner' && fresh.ownerId === person.id;
        const status = accountStatusView(fresh, fresh.status === 'disconnected' ? { condition: 'missing' } : snapshot, { owner, now: statusNow() });
        return page(200, renderStoreAccountDetail({ account: fresh, status, canReconnect: Boolean(owner && fresh.personalShufersal && shufersal),
          csrf: action => csrfToken(session, action) }));
      }
      if (req.method === 'GET' && url.pathname === '/account') {
        return page(200, user ? await view(identities.requireUser(user), session) : renderSignIn(allowPublicIdentities, Boolean(registration)));
      }
      const action = url.pathname.startsWith('/account/') ? url.pathname.slice('/account/'.length) : null;
      if (req.method !== 'POST' || !Object.hasOwn(FIELDS, action)) return send(404, 'Not found.');
      if (SHUFERSAL_ACTIONS.has(action) && !shufersal) return send(404, 'Not found.');
      const storeAction = Object.hasOwn(STORE_ACTIONS, action);
      if (storeAction && !storeAccess) return send(404, 'Not found.');
      if (!user) return send(401, 'Sign in again to continue.');
      if (req.headers.origin !== origin.origin) return send(403, 'Cross-site form refused.');
      if (req.headers['content-type']?.split(';', 1)[0] !== 'application/x-www-form-urlencoded') {
        return send(415, 'Use a form to submit this request.');
      }
      const { csrf, ...fields } = await readForm(req, { rejectDuplicates: storeAction || SHUFERSAL_ACTIONS.has(action) });
      if (sessions.get(session) !== user || !equal(csrfToken(session, action), csrf)) {
        return send(403, 'This form has expired. Reload the page and try again.');
      }
      if (Object.keys(fields).some(name => !FIELDS[action].includes(name))) return send(400, 'Unexpected form field.');
      if (action === 'logout') {
        shufersal?.revokeBrowser(session);
        sessions.delete(session);
        return redirect('/account', clearCookie(SESSION_COOKIE));
      }
      if (storeAction) {
        const person = identities.requireUser(user);
        const { store_account_id: id, recipient_email: email, recipient_user_id: recipient, role } = fields;
        try {
          if (action === 'select-store-account') storeAccess.choose(person.id, id);
          else if (action === 'grant-store-access') storeAccess.grant(person.id, id, email, role);
          else storeAccess.revoke(person.id, id, recipient);
          const message = { 'select-store-account': 'Default store account saved.', 'grant-store-access': 'Store access saved.',
            'revoke-store-access': 'Store access revoked.' }[action];
          return page(200, await view(person, session, { ok: true, message, area: 'store' }));
        } catch (error) {
          if (error.code === 'FORBIDDEN') return send(403, 'You do not have permission for this store account.');
          if (error.code === 'RECIPIENT_UNAVAILABLE') return page(409, await view(person, session, { ok: false, message: error.message, area: 'store' }));
          if (error.code === 'ACCOUNT_RECONNECT_REQUIRED') {
            return page(409, await view(person, session, { ok: false, message: 'Reconnect this store account before sharing it.', area: 'store' }));
          }
          if (error.code === 'INVALID_ARGUMENT') return send(400, 'Check the account, recipient and role.');
          throw error;
        }
      }
      if (SHUFERSAL_ACTIONS.has(action)) {
        const person = identities.requireUser(user);
        try {
          if (action === 'connect-first-shufersal' && hasShufersal(person.id)) return redirect('/account');
          if (action !== 'disconnect-shufersal') {
            const ticket = await shufersal.begin(person.id, fields.store_account_id, session, sessions.expires(session));
            return page(200, renderShufersalCredentials({ ...ticket, action: SHUFERSAL_CREDENTIALS }));
          }
          const connection = await shufersal.disconnect(person.id, fields.store_account_id);
          return page(connection.outcome === 'disconnect_pending' ? 503 : 200, await view(person, session, undefined, connection));
        } catch (error) {
          if (error.code === 'FORBIDDEN') return send(403, 'You can manage only your own Shufersal account.');
          if (error.code === 'INVALID_ARGUMENT') return send(400, 'Choose a valid Shufersal account.');
          if (error.code === 'LOGIN_SUPERSEDED') return send(409, 'Open your account page and start a new Shufersal sign-in.');
          return send(503, 'Shufersal sign-in is temporarily unavailable.');
        }
      }
      try {
        const person = transaction(db, () => {
          const person = identities.requireUser(user);
          const profile = createProfileStore(db, vault, person.id, { keepEmail: true });
          if (action === 'profile') profile.saveProfile(fields);
          else profile.saveAddress(fields);
          return person;
        });
        return page(200, await view(person, session, { ok: true, area: action, message: action === 'profile' ? 'Profile saved.' : 'Address saved.' }));
      } catch (error) {
        if (error.code !== 'INVALID_ARGUMENT') throw error;
        return page(400, await view(identities.requireUser(user), session, { ok: false, area: action, message: error.message }));
      }
    } catch (error) {
      if (error.code === 'FORBIDDEN') {
        try { shufersal?.revokeBrowser(session); } catch { /* The forbidden user cannot authorize a permit. */ }
        sessions.delete(session);
        return send(403, error.message, { 'set-cookie': clearCookie(SESSION_COOKIE) });
      }
      return send(error.status ?? 500, error.status ? error.message : 'The account is temporarily unavailable.');
    }
  };
}

export async function startPersonalAccount(env = process.env, {
  now = Date.now, statusNow = now, fetcher, requestPi, enrollmentStateLimit = 256, logRegistration = registrationLog,
} = {}) {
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
  const allowPublicRegistration = env.GROCERY_PUBLIC_REGISTRATION === '1';
  const enrollmentEnabled = (env.GROCERY_PUBLIC_ENROLLMENT ?? env.GROCERY_PUBLIC_REGISTRATION) === '1';
  if (enrollmentEnabled && !allowPublicRegistration) throw new Error('Public enrollment requires public identity sign-in');
  if (allowPublicRegistration && env.GROCERY_STORE_ACCOUNT_ROUTING !== '1') throw new Error('Public registration requires scoped store account routing');
  const services = enrollmentEnabled ? registrationServices(env, origin, fetcher) : null;
  const db = await openDatabase(databaseFile(env));
  try {
    if (hasCentralWriteGuard(db)) throw new Error('The personal account requires writable central data on Sentinel');
    const oidc = await createBrowserOidc({ issuer, origin, clientId, secret, fetcher });
    const identities = createBrowserIdentities(db, { issuer: oidc.issuer, ownerEmail: env.GROCERY_OWNER_EMAIL, invites, members, allowPublicRegistration, now });
    const registration = services && createPublicRegistration(db, { issuer: oidc.issuer, vault, identities, now, services, log: logRegistration });
    const ingressKeyFile = env.GROCERY_REGISTRATION_INGRESS_KEY_FILE;
    const protection = (services || ingressKeyFile) && createRegistrationProtection(db, { hashKey: services?.hashKey, now,
      trustProxy: env.GROCERY_REGISTRATION_TRUST_PROXY !== '0', ingressKeyFile });
    const storeAccess = env.GROCERY_STORE_ACCOUNT_ROUTING === '1' ? createStoreAccessManager(db, { issuer: oidc.issuer, recipient: identities.recipient, now }) : null;
    const peer = storeAccess && !requestPi ? readPeerConfig(env, 'sentinel') : null;
    const sendPi = requestPi ?? (peer ? createPeerClient({ ...peer, timeoutMs: 8000 }) : null);
    let shufersal;
    if (personalShufersalEnabled(env)) {
      if (!storeAccess || !sendPi) throw new Error('Personal Shufersal requires the Sentinel store routing peer');
      shufersal = createSentinelShufersal({ db, now, requestPi: sendPi });
      shufersal.revokeAll();
    }
    const server = http.createServer(personalAccountHandler({ origin, db, vault, oidc, identities, shufersal, storeAccess,
      requestPi: sendPi, now, statusNow, registration, protection, allowPublicIdentities: allowPublicRegistration, enrollmentStateLimit, logRegistration }));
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
