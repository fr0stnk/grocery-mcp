import { cartJson } from './rami-cart.js';
import { sessionCookieHeader } from './shufersal-search.js';
import { withTimeout } from './stores.js';

const SHUFERSAL_ORIGIN = 'https://www.shufersal.co.il';
const loginPaths = new Set(['/online/he/login', '/online/he/login/', '/login', '/login/']);

export async function probeShufersal(session, { origin = SHUFERSAL_ORIGIN, now, timeoutMs }) {
  try {
    const url = new URL('/online/he/checkout/address/list', origin);
    const cookie = sessionCookieHeader(session, url, now);
    if (!cookie) return 'missing';
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: {
      Cookie: cookie, Accept: '*/*', 'Accept-Language': 'he-IL,he;q=0.9,en;q=0.8',
      'X-Requested-With': 'XMLHttpRequest', Referer: new URL('/online/he/A', url).href,
    } });
    const challenged = response.headers.has('cf-mitigated');
    if (!challenged && response.ok && response.headers.get('content-type')?.includes('json')) {
      // Shufersal's own check requires a nonempty result. An empty list is inconclusive.
      const body = await response.json();
      return Array.isArray(body) && body.length ? 'connected' : 'unavailable';
    }
    const redirect = response.headers.get('location');
    const location = redirect && URL.parse(redirect, url);
    await response.body?.cancel();
    if (challenged) return 'unavailable';
    if (response.status === 401 || (response.status >= 300 && response.status < 400 &&
        location?.origin === url.origin && loginPaths.has(location.pathname))) return 'rejected';
  } catch {
    // Transport errors and malformed responses cannot establish a session rejection.
  }
  return 'unavailable';
}

export async function probeStoreAdapter(store, timeoutMs) {
  const shufersal = store.id === 'shufersal';
  const name = shufersal ? 'status' : 'rami_levy_check_status';
  try {
    const response = await withTimeout(store.callTool(name, {}, timeoutMs), timeoutMs, 'Store status timed out');
    const body = cartJson(response);
    if (!response.isError && (shufersal ? body?.signedIn === true : body?.ok === true)) return 'connected';
    if (!shufersal && body?.reason === 'auth_expired' && [401, 403].includes(body.status)) return 'rejected';
  } catch {
    return 'unavailable';
  }
  return 'unavailable';
}
