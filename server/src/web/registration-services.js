import http from 'node:http';
import path from 'node:path';
import { validPocketCode } from '../db/public-registration.js';
import { httpsUrl } from './browser-oidc.js';

const failed = () => new Error('Registration service unavailable');
export const registrationSocket = '/data/grocery-registration-ipc/provision.sock';

export function requestRegistration(socketPath, browser, email) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ browser, email });
    const request = http.request({
      socketPath, path: '/provision', method: 'POST', agent: false, signal: AbortSignal.timeout(27_000),
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, async response => {
      try {
        if (response.statusCode !== 200) throw failed();
        let data = '';
        for await (const chunk of response) {
          data += chunk;
          if (data.length > 256) throw failed();
        }
        const { code } = JSON.parse(data);
        if (!validPocketCode(code)) throw failed();
        resolve(code);
      } catch {
        response.destroy();
        reject(failed());
      }
    });
    request.on('error', () => reject(failed()));
    request.end(body);
  });
}

export function registrationServices(env, origin, fetcher = fetch) {
  const mailUrl = httpsUrl(env.GROCERY_REGISTRATION_MAIL_URL, 'GROCERY_REGISTRATION_MAIL_URL');
  const mailToken = env.GROCERY_REGISTRATION_MAIL_TOKEN;
  const hashKey = Buffer.from(env.GROCERY_REGISTRATION_HASH_KEY ?? '', 'base64');
  const from = env.GROCERY_REGISTRATION_MAIL_FROM;
  const socketPath = env.GROCERY_REGISTRATION_SOCKET ?? registrationSocket;
  if (!mailToken || hashKey.length !== 32 || !path.isAbsolute(socketPath) ||
      !from || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from)) {
    throw new Error('Public registration requires a 32-byte hash key, a local provisioner socket and an authenticated mail relay');
  }

  return {
    hashKey,
    async sendEmail(email, code) {
      const link = new URL('/account/register/confirm', origin).href;
      const response = await fetcher(mailUrl, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${mailToken}` },
        body: JSON.stringify({ from, to: email, subject: 'Confirm your Grocery registration',
          text: `Open ${link} and enter this one-time code within 15 minutes:\n\n${code}\n\nIf you did not request registration, you can ignore this message.`,
        }),
      });
      await response.body?.cancel();
      if (!response.ok) throw failed();
    },
    provision: (browser, email) => requestRegistration(socketPath, browser, email),
  };
}
