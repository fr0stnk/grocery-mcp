import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { validPocketCode } from '../db/public-registration.js';
import { httpsUrl } from './browser-oidc.js';

const failed = status => Object.assign(new Error('Registration service unavailable'), { status });
export const registrationSocket = '/data/grocery-registration-ipc/provision.sock';

function privateMailSecret(file, setting) {
  try {
    if (!path.isAbsolute(file)) throw failed();
    const secret = readFileSync(file, 'utf8').trim();
    if (!secret) throw failed();
    return secret;
  } catch {
    throw new Error(`${setting} must name a readable, nonempty absolute file`);
  }
}

function sendToPrivateCa(url, { signal, headers, body }, ca) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, { method: 'POST', ca, rejectUnauthorized: true, signal, headers }, response => {
      response.on('error', () => reject(failed()));
      response.on('end', () => resolve(response.statusCode));
      response.resume();
    });
    request.on('error', () => reject(failed()));
    request.end(body);
  });
}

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
  const mailToken = env.GROCERY_REGISTRATION_MAIL_TOKEN_FILE === undefined ? env.GROCERY_REGISTRATION_MAIL_TOKEN :
    privateMailSecret(env.GROCERY_REGISTRATION_MAIL_TOKEN_FILE, 'GROCERY_REGISTRATION_MAIL_TOKEN_FILE');
  const ca = env.GROCERY_REGISTRATION_MAIL_CA_FILE === undefined ? null :
    privateMailSecret(env.GROCERY_REGISTRATION_MAIL_CA_FILE, 'GROCERY_REGISTRATION_MAIL_CA_FILE');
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
      const request = {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${mailToken}` },
        body: JSON.stringify({ from, to: email, subject: 'Confirm your Grocery registration',
          text: `Open ${link} and enter this one-time code within 15 minutes:\n\n${code}\n\nIf you did not request registration, you can ignore this message.`,
        }),
      };
      let status;
      if (ca) {
        status = await sendToPrivateCa(mailUrl, request, ca);
      } else {
        const response = await fetcher(mailUrl, request);
        await response.body?.cancel();
        status = response.status;
      }
      if (status < 200 || status >= 300) throw failed(status);
    },
    provision: (browser, email) => requestRegistration(socketPath, browser, email),
  };
}
