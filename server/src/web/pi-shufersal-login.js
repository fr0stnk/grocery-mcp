import http from 'node:http';
import { validToken } from '../shufersal-login-contract.js';
import { validAccountId } from '../store-routing-contract.js';
import { ACCOUNT_HEADERS, readForm } from './account.js';
import { ACCOUNT_SESSION_COOKIE, readBrowserCookie } from './browser-cookies.js';

export const SHUFERSAL_CREDENTIALS = '/account/shufersal/credentials';
const FIELDS = ['store_account_id', 'attempt', 'username', 'password'];

export async function startPiShufersalLogin({ origin, port, submit }) {
  const server = http.createServer({ headersTimeout: 10_000, requestTimeout: 15_000, connectionsCheckingInterval: 1_000 }, async (req, res) => {
    const send = (status, body, headers) => res.writeHead(status, { ...ACCOUNT_HEADERS, 'content-type': 'text/plain; charset=utf-8', ...headers }).end(body);
    if (req.headers.host?.toLowerCase() !== origin.host) return send(421, 'Unknown host.');
    if (req.url !== SHUFERSAL_CREDENTIALS || req.method !== 'POST') return send(404, 'Not found.');
    if (req.headers.origin !== origin.origin) return send(403, 'Cross-site form refused.');
    const browser = readBrowserCookie(req, ACCOUNT_SESSION_COOKIE);
    if (!browser) return send(401, 'Start Shufersal sign-in from your Grocery account.');
    if (req.headers['content-type']?.split(';', 1)[0] !== 'application/x-www-form-urlencoded') return send(415, 'Use the sign-in form.');
    if (Number(req.headers['content-length']) > 4096) return send(413, 'The sign-in form is too large.');
    try {
      const form = await readForm(req, { limit: 4096, rejectDuplicates: true });
      const { store_account_id: id, attempt, username, password } = form;
      if (Object.keys(form).some(field => !FIELDS.includes(field)) || !validAccountId(id) || !validToken(attempt) ||
          !username?.trim() || username.length > 200 || !password || password.length > 200) return send(400, 'Enter a valid Shufersal login.');
      await submit({ id, attempt, browser, username: username.trim(), password });
      return send(303, '', { location: '/account', 'referrer-policy': 'no-referrer' });
    } catch (error) {
      if (error.status === 400) return send(400, 'Invalid sign-in form.');
      if (error.code === 'FORBIDDEN') return send(403, 'Start a new Shufersal sign-in from your own Grocery account.');
      if (error.code === 'LOGIN_SUPERSEDED') return send(409, 'Start a new Shufersal sign-in from your account page.');
      return send(503, 'Shufersal sign-in is unavailable. Check your Grocery account for the current connection.');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}
