import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registrationServices } from '../src/web/registration-services.js';
import { personalAccountStand } from './fixtures/personal-account-stand.js';

test('registration mail can use a mounted token and a relay-specific CA while preserving the original contract', async t => {
  const stand = await personalAccountStand({ registration: true });
  const dir = await mkdtemp(path.join(tmpdir(), 'grocery-registration-mail-'));
  t.after(async () => {
    await stand.close();
    await rm(dir, { recursive: true, force: true });
  });
  const tokenFile = path.join(dir, 'token');
  await writeFile(tokenFile, stand.env.GROCERY_REGISTRATION_MAIL_TOKEN + '\n', { mode: 0o400 });
  const env = {
    ...stand.env, GROCERY_REGISTRATION_MAIL_TOKEN: 'wrong-inline-fixture',
    GROCERY_REGISTRATION_MAIL_TOKEN_FILE: tokenFile, GROCERY_REGISTRATION_MAIL_CA_FILE: stand.ca,
  };
  const origin = new URL(stand.origin);
  const target = 'recipient@example.test';
  const code = 'mail-fixture-value';
  const proof = 'independent-proof-value';
  const services = registrationServices(env, origin, () => { throw new Error('The generic OIDC trust should not be used by the private mail relay'); });
  await services.sendEmail(target, code, proof);
  const [delivered] = stand.registration.mail;
  assert.deepEqual(Object.keys(delivered).sort(), ['from', 'html', 'subject', 'text', 'to']);
  assert.equal(delivered.from, env.GROCERY_REGISTRATION_MAIL_FROM);
  assert.equal(delivered.to, target);
  assert.ok(delivered.text.includes(code));
  assert.match(delivered.html, /<h1[^>]*>Confirm your email<\/h1>/);
  assert.match(delivered.html, new RegExp('#proof=' + proof));
  assert.doesNotMatch(delivered.html, /[?&](?:code|proof)=/);
  assert.ok(!delivered.html.includes(target));
  stand.registration.enrollment.failMail = true;
  await assert.rejects(services.sendEmail(target, code, proof), /Registration service unavailable/);
  assert.throws(() => registrationServices({ ...env, GROCERY_REGISTRATION_MAIL_TOKEN_FILE: path.join(dir, 'missing') }, origin), /MAIL_TOKEN_FILE/);
  assert.throws(() => registrationServices({ ...env, GROCERY_REGISTRATION_MAIL_CA_FILE: 'relative.pem' }, origin), /MAIL_CA_FILE/);
  const otherwiseValid = registrationServices({ ...env, GROCERY_REGISTRATION_MAIL_CA_FILE: tokenFile }, origin);
  await assert.rejects(otherwiseValid.sendEmail(target, code, proof), /Registration service unavailable/);
  assert.equal(stand.registration.mail.length, 2, 'TLS refused the connection before sending the bearer');
});
