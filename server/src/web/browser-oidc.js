import * as oidc from 'openid-client';

export const ACCOUNT_CALLBACK = '/account/callback';

export function httpsUrl(value, setting) {
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(`${setting} must be an HTTPS URL without credentials, a query or a fragment`);
  }
  return url;
}

const emailFrom = claims => claims.email_verified === true && typeof claims.email === 'string' ? claims.email : null;

export async function createBrowserOidc({ issuer, origin, clientId, secret, fetcher }) {
  const config = await oidc.discovery(issuer, clientId, undefined, oidc.ClientSecretPost(secret), {
    timeout: 10, execute: [oidc.enableNonRepudiationChecks],
    ...(fetcher && { [oidc.customFetch]: fetcher }),
  });
  const metadata = config.serverMetadata();
  if (new URL(metadata.issuer).href !== issuer.href) throw new Error('The discovered issuer does not match GROCERY_CUTOVER_ISSUER');
  const redirect = new URL(ACCOUNT_CALLBACK, origin).href;
  return {
    issuer: metadata.issuer,
    async start({ passkey = false, passkeyHandoff = false } = {}) {
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const verifier = oidc.randomPKCECodeVerifier();
      const url = oidc.buildAuthorizationUrl(config, {
        redirect_uri: redirect, scope: 'openid email', response_type: 'code', state, nonce,
        code_challenge_method: 'S256', code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        ...(passkeyHandoff ? { max_age: 180 } : passkey && { prompt: 'login' }),
      });
      return { state, nonce, verifier, url };
    },
    async finish(callback, login, knowsSubject) {
      const tokens = await oidc.authorizationCodeGrant(config, callback, {
        expectedState: login.state, expectedNonce: login.nonce, pkceCodeVerifier: login.verifier,
      });
      const claims = tokens.claims();
      const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (!claims.sub || claims.sub.length > 255 || audience.length !== 1 || audience[0] !== clientId ||
          (claims.azp != null && claims.azp !== clientId)) throw new Error('Invalid browser identity');
      let email = emailFrom(claims);
      if (!email && !knowsSubject(claims.sub) && metadata.userinfo_endpoint) {
        email = emailFrom(await oidc.fetchUserInfo(config, tokens.access_token, claims.sub));
      }
      return { subject: claims.sub, email, passkey: Array.isArray(claims.amr) && claims.amr.includes('phr'),
        authenticatedAt: claims.auth_time };
    },
  };
}
