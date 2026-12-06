import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { relayClients, relayConfig } from '../config.js';
import { startMailRelay } from '../relay.js';
import { createSesSender } from '../ses.js';

const domain = 'example.test';
const clients = {
  grocery: { token: randomBytes(32).toString('base64url'), from: 'grocery@example.test' },
  alerts: { token: randomBytes(32).toString('base64url'), from: 'alerts@example.test' },
};
const credentials = { accessKeyId: 'AKIA' + '0'.repeat(16), secretAccessKey: 'fixture-only-aws-key' };
const marker = randomBytes(16).toString('hex');
const message = { from: clients.grocery.from, to: 'recipient@example.test', subject: 'Confirm כתובת', text: 'Code: ' + marker };
let directory;
let tls;

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'mail-relay-test-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: directory, stdio: 'ignore' });
  tls = { cert: await readFile(path.join(directory, 'cert.pem')), key: await readFile(path.join(directory, 'key.pem')) };
});
after(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

function reply(statusCode, body, headers = {}) {
  return { response: { statusCode, headers: { 'content-type': 'application/json', ...headers }, body: Readable.from([JSON.stringify(body)]) } };
}

async function setup(t, respond, options = {}) {
  const calls = [];
  const logs = [];
  const sender = createSesSender({ region: 'us-east-1', credentials, requestHandler: {
    async handle(request, options) {
      calls.push(request);
      return respond(request, options);
    },
  } });
  const server = await startMailRelay({
    port: 0, tls, clients: relayClients(clients, domain), sender, log: event => logs.push(event), ...options,
  });
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  function request({
    token = clients.grocery.token, body = message, method = 'POST', route = '/send', type = 'application/json', stream,
  } = {}) {
    return new Promise((resolve, reject) => {
      const http = https.request({
        hostname: '127.0.0.1', port: server.address().port, ca: tls.cert, method, path: route,
        headers: { 'content-type': type, ...(token && { authorization: `Bearer ${token}` }) },
      }, response => {
        let data = '';
        response.on('data', chunk => data += chunk);
        response.on('end', () => resolve({ status: response.statusCode, data: JSON.parse(data) }));
        response.on('error', reject);
      });
      http.on('error', reject);
      if (stream) stream(http);
      else http.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  }
  return { request, logs, calls };
}

test('loopback HTTPS relay authorizes only the fixed sender per token and signs one SES v2 send', async t => {
  const { request, logs, calls } = await setup(t, () => reply(200, { MessageId: 'fixture-only' }));
  assert.deepEqual(await request(), { status: 202, data: { status: 'accepted' } });
  assert.equal((await request({ token: clients.alerts.token, body: { ...message, from: clients.alerts.from } })).status, 202);
  for (const token of ['', 'short', randomBytes(32).toString('base64url')]) {
    assert.equal((await request({ token })).status, 401);
  }
  assert.equal((await request({ token: clients.alerts.token })).status, 403);
  assert.equal((await request({ body: { ...message, from: clients.alerts.from } })).status, 403);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].protocol, 'https:');
  assert.equal(calls[0].hostname, 'email.us-east-1.amazonaws.com');
  assert.equal(calls[0].path, '/v2/email/outbound-emails');
  assert.match(calls[0].headers.authorization, new RegExp(`Credential=${credentials.accessKeyId}/`));
  assert.deepEqual(JSON.parse(new TextDecoder().decode(calls[0].body)), {
    FromEmailAddress: message.from,
    Destination: { ToAddresses: [message.to] },
    Content: { Simple: {
      Subject: { Data: message.subject, Charset: 'UTF-8' },
      Body: { Text: { Data: message.text, Charset: 'UTF-8' } },
    } },
  });
  assert.equal(JSON.parse(new TextDecoder().decode(calls[1].body)).FromEmailAddress, clients.alerts.from);
  for (const log of logs) {
    assert.deepEqual(Object.keys(log).sort(), ['elapsed_ms', 'event', 'outcome', 'status']);
    assert.ok(log.elapsed_ms >= 0);
  }
  for (const value of [...Object.values(message), credentials.secretAccessKey, clients.grocery.token, clients.alerts.token]) {
    assert.ok(!JSON.stringify(logs).includes(value));
  }
});

test('a bounded optional HTML part reaches SES beside plain text without entering logs', async t => {
  const { request, logs, calls } = await setup(t, () => reply(200, { MessageId: 'fixture-only' }));
  const html = '<p>Confirm email <strong>' + marker + '</strong></p>';
  assert.equal((await request({ body: { ...message, html } })).status, 202);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(calls[0].body)).Content.Simple.Body, {
    Text: { Data: message.text, Charset: 'UTF-8' },
    Html: { Data: html, Charset: 'UTF-8' },
  });
  assert.equal((await request({ body: { ...message, html: null } })).status, 400);
  assert.equal((await request({ body: { ...message, html: 'a'.repeat(12_289) } })).status, 400);
  assert.doesNotMatch(JSON.stringify(logs), new RegExp(marker));
});

test('rejects alternate routes, invalid recipients, injection and oversized or slow bodies before SES', async t => {
  const { request, logs, calls } = await setup(t, () => reply(200, {}), { bodyTimeout: 80 });
  assert.equal((await request({ route: '/send?code=' + marker })).status, 404);
  assert.equal((await request({ method: 'PUT' })).status, 405);
  assert.equal((await request({ type: 'text/plain' })).status, 415);
  assert.equal((await request({ body: '{invalid' })).status, 400);
  for (const body of [
    { ...message, to: ['one@example.test', 'two@example.test'] },
    { ...message, to: 'one@example.test,two@example.test' },
    { ...message, from: 'Alias <grocery@example.test>' },
    { ...message, replyTo: 'other@example.test' },
    { ...message, subject: 'injected\r\nSubject' },
    { ...message, subject: 'x'.repeat(513) },
    { ...message, text: '' },
    { ...message, text: 'x'.repeat(12_289) },
  ]) assert.equal((await request({ body })).status, 400);
  assert.equal((await request({ body: 'x'.repeat(16_385) })).status, 413);
  assert.equal((await request({ stream(http) {
    http.write('x'.repeat(8192));
    http.end('x'.repeat(8193));
  } })).status, 413);
  assert.equal((await request({ stream(http) {
    http.flushHeaders();
    http.write('{');
  } })).status, 408);
  assert.equal(calls.length, 0);
  assert.ok(!JSON.stringify(logs).includes(marker));
});

test('SES redirects, refusals, disconnects and timeouts are sanitized and never retried', async t => {
  let index = 0;
  const outcomes = [
    () => reply(307, {}, { location: 'https://other.example.test/' + marker }),
    () => reply(400, { message: marker }, { 'x-amzn-errortype': 'BadRequestException' }),
    () => reply(429, { message: marker }, { 'x-amzn-errortype': 'TooManyRequestsException' }),
    () => { throw Object.assign(new Error(marker), { code: 'ECONNREFUSED' }); },
    () => reply(500, { message: marker }),
    () => reply(200, {}),
    () => { throw Object.assign(new Error(marker), { name: 'TimeoutError' }); },
    (_, { abortSignal }) => new Promise((_, reject) => abortSignal.addEventListener('abort', () => reject(new Error(marker)), { once: true })),
  ];
  const { request, logs, calls } = await setup(t, (...args) => outcomes[index++](...args), { upstreamTimeout: 80 });
  const expected = [
    [503, 'UPSTREAM_UNAVAILABLE'], [502, 'UPSTREAM_REJECTED'], [503, 'UPSTREAM_UNAVAILABLE'],
    [503, 'UPSTREAM_UNAVAILABLE'], [503, 'UPSTREAM_UNAVAILABLE'], [503, 'UPSTREAM_UNAVAILABLE'],
    [504, 'UPSTREAM_TIMEOUT'], [504, 'UPSTREAM_TIMEOUT'],
  ];
  for (const [status, error] of expected) assert.deepEqual(await request(), { status, data: { error } });
  assert.equal(calls.length, outcomes.length);
  assert.ok(calls.every(call => call.hostname === 'email.us-east-1.amazonaws.com'));
  assert.ok(!JSON.stringify(logs).includes(marker));
});

test('a ninth in-flight request is refused without calling SES', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { request, calls } = await setup(t, async () => { await gate; return reply(200, { MessageId: 'fixture-only' }); });
  const held = Array.from({ length: 8 }, () => request());
  try {
    for (let i = 0; calls.length < 8 && i < 100; i++) await delay(10);
    assert.equal(calls.length, 8);
    assert.deepEqual(await request(), { status: 503, data: { error: 'RELAY_BUSY' } });
    assert.equal(calls.length, 8);
  } finally {
    release();
    assert.ok((await Promise.all(held)).every(result => result.status === 202));
  }
});

test('configuration uses private explicit files and rejects duplicate tokens or senders outside the configured domain', async () => {
  const clientsFile = path.join(directory, 'clients.json');
  const credsFile = path.join(directory, 'ses.json');
  const env = {
    MAIL_RELAY_DOMAIN: domain, MAIL_RELAY_CLIENTS_FILE: clientsFile, MAIL_RELAY_SES_CREDENTIALS_FILE: credsFile,
    MAIL_RELAY_TLS_CERT_FILE: path.join(directory, 'cert.pem'), MAIL_RELAY_TLS_KEY_FILE: path.join(directory, 'key.pem'),
    AWS_PROFILE: 'unused-fixture-profile', AWS_ACCESS_KEY_ID: 'must-not-be-picked-up',
  };
  await writeFile(clientsFile, JSON.stringify(clients), { mode: 0o400 });
  await writeFile(credsFile, JSON.stringify(credentials), { mode: 0o400 });
  const config = await relayConfig(env);
  assert.equal(config.port, 19465);
  assert.equal(config.region, 'us-east-1');
  assert.deepEqual(config.credentials, credentials);
  assert.throws(() => createSesSender({ region: config.region }), /Explicit SES credentials/);
  assert.ok(config.clients.every(client => !client.token));
  await assert.rejects(relayConfig({ ...env, MAIL_RELAY_PORT: '0' }), /MAIL_RELAY_PORT/);
  await assert.rejects(relayConfig({ ...env, MAIL_RELAY_SES_REGION: 'arbitrary.invalid' }), /MAIL_RELAY_SES_REGION/);
  await assert.rejects(relayConfig({ ...env, MAIL_RELAY_SES_CREDENTIALS_FILE: 'bad-path' }), /MAIL_RELAY_SES_CREDENTIALS_FILE/);
  await assert.rejects(relayConfig({ ...env, MAIL_RELAY_DOMAIN: 'foreign.example' }), /MAIL_RELAY_CLIENTS_FILE/);
  assert.throws(() => relayClients({}, domain), /MAIL_RELAY_CLIENTS_FILE/);
  assert.throws(() => relayClients({ ...clients, extra: clients.grocery }, domain), /MAIL_RELAY_CLIENTS_FILE/);
  assert.throws(() => relayClients({ ...clients, lowercase: { ...clients.grocery, token: 123 } }, domain), /MAIL_RELAY_CLIENTS_FILE/);
  assert.throws(() => relayClients({ 'bad client': clients.grocery }, domain), /MAIL_RELAY_CLIENTS_FILE/);
});
