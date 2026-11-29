import { validToken } from '../shufersal-login-contract.js';

export const ACCOUNT_SESSION_COOKIE = '__Host-grocery_account';

export function readBrowserCookie(req, name) {
  const prefix = name + '=';
  const matches = (req.headers.cookie ?? '').split(';').map(value => value.trim()).filter(value => value.startsWith(prefix));
  const value = matches[0]?.slice(prefix.length);
  return matches.length === 1 && validToken(value) ? value : undefined;
}
