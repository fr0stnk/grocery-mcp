import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { backup } from 'node:sqlite';
import test from 'node:test';
import { openDatabase } from '../src/db/database.js';
import { linkIdentity } from '../src/db/identities.js';
import { ensureLocalOwner } from '../src/db/people.js';
import { createPublicRegistration, registrationDigest } from '../src/db/public-registration.js';
import { createVault, newMasterKey } from '../src/db/vault.js';
import { createRegistrationMaintenance } from '../src/web/registration-maintenance.js';
import { startRegistrationProvisioner } from '../src/web/registration-provisioner.js';

const hour = 3600_000;

test('registration maintenance reconciles expired records, interrupted sends and conflicting restores safely', async t => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'grocery-registration-maintenance-'));
  const socket = path.join(folder, 'provision.sock');
  const keyFile = path.join(folder, 'key');
  const journal = path.join(folder, 'broker.db');
  const source = path.join(folder, 'grocery.db');
  const snapshot = path.join(folder, 'rollback.db');
  const issuer = 'https://fixture-issuer.example.test';
  const group = randomUUID();
  const hashKey = randomBytes(32);
  const vault = createVault({ GROCERY_MASTER_KEY: newMasterKey() });
  const users = new Map();
  const credentials = new Set();
  const deletions = [];
  const reports = [];
  const faults = {};
  let time = Date.UTC(2026, 1, 5);
  let server;
  let db = await openDatabase(source);
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    db.close();
    await rm(folder, { recursive: true, force: true });
  });
  const owner = ensureLocalOwner(db, { GROCERY_OWNER_EMAIL: 'owner@example.test' });
  await writeFile(keyFile, 'fixture-admin-key', { mode: 0o400 });

  const fakeIssuer = async (target, options) => {
    const resource = new URL(target);
    const [, , , subject, action] = resource.pathname.split('/');
    assert.equal(options.headers['x-api-key'], 'fixture-admin-key');
    if (!subject && options.method === 'POST') {
      const row = JSON.parse(options.body);
      await faults.beforeUserCreate?.(row.id);
      const user = { ...row, userGroups: [{ id: group }] };
      users.set(row.id, user);
      return Response.json(user, { status: 201 });
    }
    assert.notEqual(options.method, 'DELETE', 'never use ordinary user deletion');
    if (subject === 'expire-grocery-enrollment') {
      assert.equal(options.method, 'POST');
      const { subject: id, username, groupId, emailSha256 } = JSON.parse(options.body);
      if (faults.olderIssuer === id) return new Response(null, { status: 404 });
      if (faults.concurrentPasskey === id) credentials.add(id);
      const account = users.get(id);
      if (credentials.has(id) || !account || account.username !== username ||
          account.userGroups[0].id !== groupId || createHash('sha256').update(account.email).digest('hex') !== emailSha256) {
        return new Response(null, { status: 409 });
      }
      deletions.push(id);
      users.delete(id);
      if (faults.lostAcknowledgement === id) throw new Error('test response lost after removal');
      return new Response(null, { status: 204 });
    }
    const user = users.get(subject);
    if (!user) return new Response(null, { status: 404 });
    if (action === 'one-time-access-token') return Response.json({ token: 'TestCode0001', groceryEnrollment: true }, { status: 201 });
    assert.equal(action, undefined);
    const response = Response.json(user);
    await faults.afterUserRead?.(subject);
    return response;
  };
  const start = async filename => {
    server = await startRegistrationProvisioner({
      GROCERY_DATABASE_FILE: filename, GROCERY_REGISTRATION_SOCKET: socket, GROCERY_REGISTRATION_JOURNAL: journal,
      GROCERY_REGISTRATION_POCKET_ID_KEY_FILE: keyFile, GROCERY_REGISTRATION_POCKET_ID_ADMIN: 'http://127.0.0.1:19094',
      GROCERY_REGISTRATION_POCKET_ID_GROUP: group, GROCERY_REGISTRATION_HASH_KEY: hashKey.toString('base64'),
      GROCERY_CUTOVER_ISSUER: issuer + '/',
    }, { fetcher: fakeIssuer, now: () => time });
  };
  const invoke = (route, fields) => new Promise((resolve, reject) => {
    const request = http.request({ socketPath: socket, path: route, method: 'POST', headers: { 'content-type': 'application/json' } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('error', reject);
    request.end(JSON.stringify(fields));
  });
  const readyRow = subject => db.prepare('SELECT * FROM public_registrations WHERE provider_subject=?').get(subject);
  const identity = (subject, issuerOverride = issuer) => linkIdentity(db, {
    issuer: issuerOverride, subject, userId: owner.id, email: 'owner@example.test', at: new Date(time).toISOString(),
  });
  const createAttempt = async (name, { remotelyCreated = true, attempted = true } = {}) => {
    const subject = randomUUID();
    const browser = randomBytes(32).toString('base64url');
    const email = name + '@example.test';
    const key = registrationDigest(hashKey, 'email', email);
    db.prepare(`INSERT INTO public_registrations
      (provider_subject, email_hash, email_enc, code_hash, browser_hash, requested_at, expires_at, attempted, phase)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(subject, key, vault.seal(email, 'public_registrations:' + key), null,
      registrationDigest(hashKey, 'browser', browser), time, time + 30 * 60_000, attempted ? 1 : 0, 'provisioning');
    if (remotelyCreated) assert.equal(await invoke('/provision', { email, browser }), 200);
    db.prepare("UPDATE public_registrations SET phase='ready' WHERE provider_subject=?").run(subject);
    return { subject, browser, email };
  };
  const maintenance = () => createRegistrationMaintenance(db, {
    now: () => time, reconcile: async subject => (await invoke('/maintenance', { subject })) === 204,
    report: record => reports.push(record),
  })();
  await start(source);
  const removed = await createAttempt('removed');
  const mismatched = await createAttempt('mismatch');
  const bound = await createAttempt('bound');
  const hasPasskey = await createAttempt('has-passkey');
  const lost = await createAttempt('lost');
  const absent = await createAttempt('absent', { remotelyCreated: false });
  const neverSent = await createAttempt('never-sent', { remotelyCreated: false, attempted: false });
  const late = await createAttempt('late');
  const otherIssuer = await createAttempt('other-issuer');
  const restored = await createAttempt('restored', { remotelyCreated: false });
  const concurrentPasskey = await createAttempt('concurrent-passkey');
  const olderIssuer = await createAttempt('older-issuer');

  const registration = createPublicRegistration(db, {
    issuer, vault, now: () => time, identities: { canRegister: () => true }, services: { hashKey, sendEmail: async () => {} },
  });
  assert.equal(!!registration.ready(late.browser), true);
  assert.equal(await invoke('/maintenance', { subject: removed.subject }), 409);
  assert.equal(await invoke('/maintenance', { subject: 'invalid' }), 400);
  assert.equal(await invoke('/maintenance', { subject: removed.subject, other: true }), 400);
  identity(bound.subject);
  identity(otherIssuer.subject, 'https://different-issuer.example.test');
  users.get(mismatched.subject).username = 'different-owner';
  credentials.add(hasPasskey.subject);

  time += hour;
  await maintenance();
  assert.equal(readyRow(neverSent.subject), undefined);
  const redacted = readyRow(late.subject);
  assert.equal(redacted.email_enc, null);
  assert.equal(redacted.code_hash, null);
  assert.equal(redacted.browser_hash, null);
  assert.equal(redacted.cleanup_started_at, null);
  assert.deepEqual(deletions, []);

  // Restore an earlier central snapshot beside a newer journal. That mismatch must prevent deletion.
  await backup(db, snapshot);
  db.prepare("UPDATE public_registrations SET phase='provisioning', expires_at=?, browser_hash=? WHERE provider_subject=?")
    .run(time + hour, registrationDigest(hashKey, 'browser', restored.browser), restored.subject);
  assert.equal(await invoke('/provision', { browser: restored.browser, email: restored.email }), 200);
  await new Promise(resolve => server.close(resolve));
  db.close();
  db = await openDatabase(snapshot);
  await start(snapshot);

  time += 25 * hour;
  faults.lostAcknowledgement = lost.subject;
  faults.concurrentPasskey = concurrentPasskey.subject;
  faults.olderIssuer = olderIssuer.subject;
  faults.afterUserRead = subject => {
    if (subject !== late.subject) return;
    const ownerRegistration = createPublicRegistration(db, {
      issuer, vault, now: () => time, identities: { canRegister: () => true },
      services: { hashKey, sendEmail: async () => { assert.fail('Cleanup sent a registration email'); } },
    });
    assert.equal(Boolean(ownerRegistration.ready(late.browser)), false);
    assert.throws(() => ownerRegistration.finish(late.browser, { subject, email: late.email, passkey: true }), { code: 'FORBIDDEN' });
    ownerRegistration.request(late.email);
    assert.equal(readyRow(subject).cleanup_started_at, time);
    assert.equal(db.prepare('SELECT count(*) AS n FROM registration_mail_attempts').get().n, 0);
    identity(subject);
  };
  await maintenance();
  assert.deepEqual(new Set(deletions), new Set([removed.subject, lost.subject]));
  assert.equal(readyRow(removed.subject), undefined);
  assert.equal(readyRow(absent.subject), undefined);
  assert.equal(readyRow(bound.subject), undefined);
  assert.equal(readyRow(late.subject), undefined);
  assert.ok(readyRow(lost.subject)?.cleanup_started_at);
  for (const { subject } of [bound, late, mismatched, hasPasskey, otherIssuer, restored, concurrentPasskey, olderIssuer]) {
    assert.ok(users.has(subject));
  }
  assert.ok(credentials.has(concurrentPasskey.subject));
  assert.ok(readyRow(olderIssuer.subject), '404 at the new route does not prove that the account is gone');
  assert.deepEqual(reports.at(-1), { event: 'registration_cleanup_overdue', count: 7 });

  await new Promise(resolve => server.close(resolve));
  await start(snapshot);
  await maintenance();
  assert.equal(readyRow(lost.subject), undefined);
  assert.equal(deletions.filter(subject => subject === lost.subject).length, 1);
  assert.deepEqual(reports.at(-1), { event: 'registration_cleanup_overdue', count: 6 });

  // Simulate a still-running provisioner while maintenance catches up after a long interruption.
  const inflight = await createAttempt('inflight', { remotelyCreated: false });
  db.prepare("UPDATE public_registrations SET phase='provisioning' WHERE provider_subject=?").run(inflight.subject);
  let finishCreate;
  let createStarted;
  const createStartedPromise = new Promise(resolve => { createStarted = resolve; });
  faults.beforeUserCreate = async subject => {
    if (subject !== inflight.subject) return;
    await new Promise(resolve => { finishCreate = resolve; createStarted(); });
  };
  const pendingProvision = invoke('/provision', { email: inflight.email, browser: inflight.browser });
  try {
    await createStartedPromise;
    time += 25 * hour;
    await maintenance();
    assert.ok(readyRow(inflight.subject));
    assert.ok(!deletions.includes(inflight.subject));
  } finally { finishCreate?.(); }
  assert.equal(await pendingProvision, 200);
  await maintenance();
  assert.equal(readyRow(inflight.subject), undefined);
  assert.ok(!users.has(inflight.subject));
});

test('new mail and reconfirmation preserve the first enrollment expiration and cleanup deadline', async t => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'grocery-registration-deadline-'));
  const db = await openDatabase(path.join(folder, 'grocery.db'));
  t.after(async () => {
    db.close();
    await rm(folder, { recursive: true, force: true });
  });
  const sent = [];
  const reconciled = [];
  const reports = [];
  const hashKey = randomBytes(32);
  const email = 'deadline@example.test';
  const row = () => db.prepare('SELECT * FROM public_registrations').get();
  let time = Date.UTC(2026, 1, 5);
  let available = false;
  const registration = createPublicRegistration(db, {
    issuer: 'https://fixture-issuer.example.test', vault: createVault({ GROCERY_MASTER_KEY: newMasterKey() }),
    now: () => time, identities: { canRegister: () => true },
    services: { hashKey, sendEmail: async (_email, code) => sent.push(code), provision: async () => 'TestCode0001' },
  });
  const sweep = createRegistrationMaintenance(db, {
    now: () => time, reconcile: subject => { if (subject) reconciled.push(subject); return available; },
    report: record => reports.push(record),
  });
  registration.request(email);
  const first = await registration.confirm({ code: sent[0] });
  const expiration = row().expires_at;
  const subject = row().provider_subject;
  assert.equal(row().first_attempt_expires_at, expiration);
  time = expiration + hour;
  registration.request(email);
  assert.ok(row().expires_at > expiration);
  await registration.confirm({ code: sent[1] });
  assert.equal(row().first_attempt_expires_at, expiration);
  assert.equal(row().provider_subject, subject);

  time = expiration + 19.5 * hour;
  registration.request(email);
  assert.equal(sent.length, 2, 'new mail may not open an enrollment past the first cleanup window');
  await sweep();
  assert.deepEqual(reconciled, []);

  time = expiration + 20 * hour;
  await sweep();
  assert.deepEqual(reconciled, [subject]);
  assert.equal(row().cleanup_started_at, time);
  assert.throws(() => registration.finish(first.browser, { subject, email, passkey: true }), { code: 'FORBIDDEN' });
  time = expiration + 24 * hour;
  await sweep();
  assert.deepEqual(reports, [{ event: 'registration_cleanup_overdue', count: 1 }]);
  registration.request(email);
  assert.equal(sent.length, 2);
  available = true;
  await sweep();
  assert.equal(row(), undefined);
  registration.request(email);
  assert.equal(sent.length, 3);
  assert.notEqual(row().provider_subject, subject);
});
