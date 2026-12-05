import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export const bearerToken = /^[A-Za-z0-9_-]{32,128}$/;
export const tokenDigest = token => createHash('sha256').update(token).digest();
export const validMailbox = value => {
  if (typeof value !== 'string' || value.length > 254) return false;
  const [local, domain, extra] = value.split('@');
  return extra === undefined && local.length <= 64 &&
    /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i.test(local) &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(domain ?? '');
};

const fail = setting => new Error(`Invalid mail relay setting: ${setting}`);
async function secret(env, name) {
  try {
    if (!isAbsolute(env[name])) throw fail(name);
    return await readFile(env[name], 'utf8');
  } catch {
    throw fail(name);
  }
}

async function secretJson(env, name) {
  const value = await secret(env, name);
  try { return JSON.parse(value); } catch { throw fail(name); }
}

export function relayClients(configuration, domain) {
  if (!validMailbox('sender@' + (domain ?? '')) || !configuration || typeof configuration !== 'object' || Array.isArray(configuration)) {
    throw fail('MAIL_RELAY_DOMAIN or MAIL_RELAY_CLIENTS_FILE');
  }
  const pairs = Object.entries(configuration);
  if (!pairs.length || pairs.length > 32) throw fail('MAIL_RELAY_CLIENTS_FILE');
  const seen = new Set();
  return pairs.map(([id, entry]) => {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(id) || !entry || Object.keys(entry).length !== 2 ||
        !validMailbox(entry.from) || entry.from.split('@')[1].toLowerCase() !== domain.toLowerCase() ||
        typeof entry.token !== 'string' || !bearerToken.test(entry.token) || seen.has(entry.token)) throw fail('MAIL_RELAY_CLIENTS_FILE');
    seen.add(entry.token);
    return { from: entry.from, digest: tokenDigest(entry.token) };
  });
}

function relayCredentials(configuration) {
  if (configuration && typeof configuration === 'object' &&
      Object.keys(configuration).every(key => ['accessKeyId', 'secretAccessKey', 'sessionToken'].includes(key)) &&
      ['accessKeyId', 'secretAccessKey'].every(key => typeof configuration[key] === 'string' && /^\S+$/.test(configuration[key])) &&
      (!Object.hasOwn(configuration, 'sessionToken') || typeof configuration.sessionToken === 'string' && /^\S+$/.test(configuration.sessionToken))) {
    return configuration;
  }
  throw fail('MAIL_RELAY_SES_CREDENTIALS_FILE');
}

export async function relayConfig(env) {
  const port = Number(env.MAIL_RELAY_PORT ?? '19465');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail('MAIL_RELAY_PORT');
  const region = env.MAIL_RELAY_SES_REGION ?? 'us-east-1';
  if (!/^(?:af|ap|ca|eu|il|me|mx|sa|us)-[a-z]+-\d+$/.test(region)) throw fail('MAIL_RELAY_SES_REGION');
  const [clients, credentials, cert, key] = await Promise.all([
    secretJson(env, 'MAIL_RELAY_CLIENTS_FILE').then(data => relayClients(data, env.MAIL_RELAY_DOMAIN)),
    secretJson(env, 'MAIL_RELAY_SES_CREDENTIALS_FILE').then(relayCredentials),
    secret(env, 'MAIL_RELAY_TLS_CERT_FILE'),
    secret(env, 'MAIL_RELAY_TLS_KEY_FILE'),
  ]);
  return { port, region, clients, credentials, tls: { cert, key } };
}
