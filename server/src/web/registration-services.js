import { httpsUrl } from './browser-oidc.js';

const failed = () => new Error('Registration service unavailable');

async function post(fetcher, url, headers, value) {
  return fetcher(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(value) });
}

export function registrationServices(env, issuer, origin, fetcher = fetch) {
  const mailUrl = httpsUrl(env.GROCERY_REGISTRATION_MAIL_URL, 'GROCERY_REGISTRATION_MAIL_URL');
  const mailToken = env.GROCERY_REGISTRATION_MAIL_TOKEN;
  const key = env.GROCERY_REGISTRATION_POCKET_ID_KEY;
  const group = env.GROCERY_REGISTRATION_POCKET_ID_GROUP;
  const hashKey = Buffer.from(env.GROCERY_REGISTRATION_HASH_KEY ?? '', 'base64');
  const from = env.GROCERY_REGISTRATION_MAIL_FROM;
  if (issuer.pathname !== '/' || !mailToken || !key || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(group ?? '') ||
      hashKey.length !== 32 || !from || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from)) {
    throw new Error('Public registration requires a root Pocket ID issuer, API key, dedicated group ID, 32-byte hash key and authenticated mail relay');
  }

  const api = path => new URL('/api/users' + path, issuer);
  const headers = { 'x-api-key': key };
  return {
    hashKey,
    async sendEmail(email, code) {
      const link = new URL('/account/register/confirm', origin).href;
      const response = await post(fetcher, mailUrl, { authorization: `Bearer ${mailToken}` }, {
        from, to: email, subject: 'Confirm your Grocery registration',
        text: `Open ${link} and enter this one-time code within 15 minutes:\n\n${code}\n\nIf you did not request registration, you can ignore this message.`,
      });
      await response.body?.cancel();
      if (!response.ok) throw failed();
    },
    async provision(subject, email, recover) {
      const username = 'grocery-' + subject;
      let existing;
      if (recover) {
        const found = await fetcher(api('/' + subject), { headers, redirect: 'error', signal: AbortSignal.timeout(8000) });
        if (found.status === 200) existing = await found.json();
        else {
          await found.body?.cancel();
          if (found.status !== 404) throw failed();
        }
      }
      if (!existing) {
        const created = await post(fetcher, api(''), headers, {
          id: subject, username, email, emailVerified: true, isAdmin: false, disabled: false, userGroupIds: [group],
        });
        if (created.status !== 201) {
          await created.body?.cancel();
          throw failed();
        }
        existing = await created.json();
      }
      if (existing?.id !== subject || existing.username !== username || existing.email?.toLowerCase() !== email ||
          existing.emailVerified !== true || existing.isAdmin !== false || existing.disabled !== false ||
          existing.userGroups?.length !== 1 || existing.userGroups[0]?.id !== group) throw failed();
      const response = await post(fetcher, api(`/${subject}/one-time-access-token`), headers, { ttl: '20m' });
      if (response.status !== 201) {
        await response.body?.cancel();
        throw failed();
      }
      const { token } = await response.json();
      if (typeof token !== 'string' || !/^[A-Za-z0-9]{12}$/.test(token)) throw failed();
      return token;
    },
  };
}
