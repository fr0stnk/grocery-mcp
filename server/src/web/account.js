import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { createProfileStore } from '../db/profile.js';
import { storeAccountsFor } from '../db/people.js';
import { clearSession, effectiveStatus, saveSession } from '../db/sessions.js';
import { StoreError } from '../normalize.js';
import { ramiSessionFromCurl } from '../rami-curl.js';
import { renderPage } from './pages.js';

const MAX_BODY = 64 * 1024;
export const ACCOUNT_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  // no-referrer makes Chrome send Origin: null on the page's own forms.
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

/**
 * The local owner's account page uses its listening address as its boundary.
 * Permit loopback or the tailnet
 * (100.64.0.0/10, fd7a:115c:a1e0::/48), never 0.0.0.0 or a public address.
 */
export function allowedListenHost(host) {
  if (host === 'localhost') return true;
  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    return a === 127 || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(host)) return host === '::1' || /^fd7a:115c:a1e0:/i.test(host);
  return false;
}

export function readForm(req, { limit = MAX_BODY, rejectDuplicates = false } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('the form is too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const fields = Object.fromEntries(form);
      if (rejectDuplicates && form.size !== Object.keys(fields).length) {
        reject(Object.assign(new Error('Duplicate form field'), { status: 400 }));
      } else resolve(fields);
    });
    req.on('error', reject);
  });
}

/**
 * Handlers for the account page, separate from the listener so tests can call
 * them. `ctx` holds the database, the vault, the owner and a hook to restart a
 * store's adapter after its session changes.
 */
export function accountHandler({ db, vault, ownerId, hostAllow, onSessionChange = () => {}, connectShufersal = null, csrfSecret = null, log = () => {}, now = () => Date.now(), profiles = createProfileStore(db, vault, ownerId) }) {
  // A secret derived from the master key keeps open pages working across restarts; otherwise one per process.
  const secret = csrfSecret ?? crypto.randomBytes(32);
  const csrf = (form) => crypto.createHmac('sha256', secret).update(`csrf:${form}`).digest('base64url');
  const validCsrf = (form, token) => {
    const expected = Buffer.from(csrf(form));
    const given = Buffer.from(String(token ?? ''));
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  };

  const view = async (flash = null, skipProfile = false) => {
    const accounts = storeAccountsFor(db, ownerId).map((a) => ({ ...a, shown: effectiveStatus(a, now()) }));
    let details;
    try {
      if (!skipProfile) details = await profiles.read();
    } catch (error) {
      if (error.code !== 'PEER_UNAVAILABLE') throw error;
    }
    return renderPage({ ...details, profileUnavailable: !details, accounts, csrf, flash, vaultReady: vault.available });
  };

  const actions = {
    profile: async (form) => {
      await profiles.saveProfile(form);
      return 'Profile saved.';
    },
    address: async (form) => {
      await profiles.saveAddress(form);
      return 'Address saved.';
    },
    'connect-rami-levy': (form) => {
      const account = storeAccountsFor(db, ownerId).find((a) => a.store === 'rami-levy' && a.role === 'owner');
      if (!account) throw Object.assign(new Error('Rami Levy is not configured on this server'), { status: 400 });
      const { session, expiresAt } = ramiSessionFromCurl(form.curl, { now: now() });
      saveSession(db, vault, account.id, session, { expiresAt, now: now() });
      onSessionChange('rami-levy');
      return `Rami Levy connected${expiresAt ? `; the login lasts until ${expiresAt.slice(0, 10)}` : ''}.`;
    },
    'connect-shufersal': async (form) => {
      const account = storeAccountsFor(db, ownerId).find((a) => a.store === 'shufersal' && a.role === 'owner');
      if (!account || !connectShufersal) throw Object.assign(new Error('Shufersal is not configured on this server'), { status: 400 });
      const username = String(form.username ?? '').trim();
      if (!username || !form.password) throw new StoreError('enter the Shufersal email or ID and the password', 'INVALID_ARGUMENT');
      // The password lives only in this request: it goes to the adapter's login and nowhere else.
      const { session, expiresAt } = await connectShufersal(username, form.password);
      saveSession(db, vault, account.id, session, { expiresAt, now: now() });
      onSessionChange('shufersal');
      return 'Shufersal connected. The password was used to log in and was not stored.';
    },
    disconnect: (form) => {
      const account = storeAccountsFor(db, ownerId).find((a) => a.id === form.account && a.role === 'owner');
      if (!account) throw Object.assign(new Error('no such store account'), { status: 404 });
      clearSession(db, account.id, { now: now() });
      onSessionChange(account.store);
      return `${account.store === 'rami-levy' ? 'Rami Levy' : 'Shufersal'} disconnected. Its saved login was deleted.`;
    },
  };

  return async function handle(req, res) {
    const send = (status, body, type = 'text/html; charset=utf-8') => {
      res.writeHead(status, {
        ...ACCOUNT_HEADERS,
        'content-type': type,
      });
      res.end(body);
    };
    // A DNS-rebinding page could reach the listener under another name.
    const host = String(req.headers.host ?? '');
    if (!hostAllow(host)) return send(421, 'Unknown host', 'text/plain; charset=utf-8');
    const url = new URL(req.url, `http://${host}`);
    try {
      if (req.method === 'GET' && url.pathname === '/account') return send(200, await view());
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(303, { location: '/account' });
        return res.end();
      }
      const action = url.pathname.startsWith('/account/') ? url.pathname.slice('/account/'.length) : null;
      if (req.method !== 'POST' || !Object.hasOwn(actions, action)) return send(404, 'Not found', 'text/plain; charset=utf-8');
      const origin = req.headers.origin;
      if (origin && origin !== `http://${host}` && origin !== `https://${host}`) return send(403, 'Cross-site form refused', 'text/plain; charset=utf-8');
      const form = await readForm(req);
      if (!validCsrf(action, form.csrf)) return send(403, 'The form expired; reload the page and try again.', 'text/plain; charset=utf-8');
      try {
        const message = await actions[action](form);
        log(`account page: ${action} ok`);
        return send(200, await view({ ok: true, message }));
      } catch (error) {
        if (error.status) throw error;
        log(`account page: ${action} refused: ${error.code ?? 'error'}`);
        if (error.code === 'PEER_UNAVAILABLE') {
          return send(503, await view({ ok: false, message: 'The profile service did not confirm the change. Reload the page to check.' }, true));
        }
        return send(400, await view({ ok: false, message: error.message }));
      }
    } catch (error) {
      return send(error.status ?? 500, error.status ? error.message : 'Something went wrong; see the server log.', 'text/plain; charset=utf-8');
    }
  };
}

/** Starts the account page on `host:port`, refusing any address outside loopback and the tailnet. */
export async function startAccountServer({ host, port, extraHosts = [], ...ctx }) {
  if (!allowedListenHost(host)) throw new Error(`the account page may only listen on loopback or the tailnet, not ${host}`);
  // The listener's own address, the loopback names an SSH tunnel arrives with,
  // and names the owner adds (GROCERY_ACCOUNT_HOSTS, e.g. a MagicDNS name).
  const names = new Set([host, `[${host}]`, 'localhost', '127.0.0.1', ...extraHosts.map((h) => h.trim().toLowerCase()).filter(Boolean)]);
  const hostAllow = (h) => {
    const m = /^(.+):(\d+)$/.exec(h.toLowerCase());
    // A tunnel's local port may differ; rebinding protection comes from the name.
    return Boolean(m) && names.has(m[1]);
  };
  const server = http.createServer(accountHandler({ ...ctx, hostAllow }));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  ctx.log?.(`account page on http://${net.isIPv6(host) ? `[${host}]` : host}:${port}/account`);
  return server;
}
