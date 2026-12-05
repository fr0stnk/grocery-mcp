import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { StoreError } from '../normalize.js';
import { transaction } from './database.js';
import { linkIdentity, normalizeIdentityEmail, touchIdentity } from './identities.js';

const MINUTE = 60_000;
const MAIL_AGE = 15 * MINUTE;
export const REGISTRATION_AGE = 30 * 60;
const HOUR = 60 * MINUTE;
export const REGISTRATION_CLEANUP_GRACE = 20 * HOUR;
const ENROLLMENT_WINDOW = REGISTRATION_AGE * 1000;
const HOURLY_LIMIT = 30;
const token = () => randomBytes(32).toString('base64url');
export const validRegistrationToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
export const registrationDigest = (key, kind, value) => createHmac('sha256', key).update(kind + '\0' + value).digest('hex');
export const validPocketCode = code => typeof code === 'string' && /^[A-Za-z0-9]{12}$/.test(code);
const unavailable = () => new StoreError('Registration could not be completed. Start again after the enrollment window expires.', 'FORBIDDEN');
export const registrationEmail = input => {
  const email = normalizeIdentityEmail(input);
  return email?.length <= 120 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email) ? email : null;
};

export function createPublicRegistration(db, { issuer, vault, identities, now, services }) {
  const digest = (kind, value) => registrationDigest(services.hashKey, kind, value);
  const addressContext = key => 'public_registrations:' + key;
  const byEmail = db.prepare('SELECT * FROM public_registrations WHERE email_hash = ?');
  const byCode = db.prepare("SELECT * FROM public_registrations WHERE code_hash = ? AND phase = 'pending' AND cleanup_started_at IS NULL AND expires_at > ?");
  const byBrowser = db.prepare("SELECT * FROM public_registrations WHERE browser_hash = ? AND phase = 'ready' AND cleanup_started_at IS NULL AND expires_at > ?");
  const ready = browser => validRegistrationToken(browser) && byBrowser.get(digest('browser', browser), now());
  const bySubject = db.prepare('SELECT 1 FROM identities WHERE issuer = ? AND subject = ?');

  async function deliver(email, code) {
    try {
      await services.sendEmail(email, code);
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599 ? error.status : undefined;
      console.warn(JSON.stringify({
        event: 'registration_mail_failure',
        outcome: status === undefined ? 'transport_error' : 'relay_http_error',
        status,
      }));
    }
  }

  function request(input) {
    const email = registrationEmail(input);
    if (!email || !identities.canRegister(email)) return;
    const key = digest('email', email);
    const code = token();
    const queued = transaction(db, () => {
      const at = now();
      db.prepare('DELETE FROM registration_mail_attempts WHERE at <= ?').run(at - HOUR);
      db.prepare('DELETE FROM public_registrations WHERE expires_at <= ? AND attempted = 0').run(at);
      db.prepare('UPDATE public_registrations SET email_enc = NULL, code_hash = NULL, browser_hash = NULL WHERE expires_at <= ? AND attempted = 1').run(at);
      const row = byEmail.get(key);
      if ((row && (row.cleanup_started_at !== null || row.expires_at > at)) || db.prepare('SELECT count(*) AS n FROM registration_mail_attempts').get().n >= HOURLY_LIMIT) return false;
      if (row?.attempted && at + MAIL_AGE + ENROLLMENT_WINDOW > (row.first_attempt_expires_at ?? row.expires_at) + REGISTRATION_CLEANUP_GRACE) return false;
      db.prepare(`INSERT INTO public_registrations
        (email_hash, email_enc, code_hash, provider_subject, requested_at, expires_at, phase)
        VALUES (?, ?, ?, ?, ?, ?, 'pending') ON CONFLICT(email_hash) DO UPDATE SET
        email_enc=excluded.email_enc, code_hash=excluded.code_hash, browser_hash=NULL,
        first_attempt_expires_at=coalesce(public_registrations.first_attempt_expires_at,
          CASE WHEN public_registrations.attempted=1 THEN public_registrations.expires_at END),
        requested_at=excluded.requested_at, expires_at=excluded.expires_at, phase='pending'`).run(
        key, vault.seal(email, addressContext(key)), digest('code', code), randomUUID(), at, at + MAIL_AGE);
      db.prepare('INSERT INTO registration_mail_attempts (at) VALUES (?)').run(at);
      return true;
    });
    if (queued) void deliver(email, code);
  }

  async function confirm(code) {
    if (!validRegistrationToken(code)) throw unavailable();
    const browser = token();
    const hash = digest('browser', browser);
    const email = transaction(db, () => {
      const at = now();
      const row = byCode.get(digest('code', code), at);
      if (!row) throw unavailable();
      const expiresAt = at + ENROLLMENT_WINDOW;
      const firstAttemptExpiresAt = row.first_attempt_expires_at ?? (row.attempted ? row.expires_at : expiresAt);
      if (expiresAt > firstAttemptExpiresAt + REGISTRATION_CLEANUP_GRACE) throw unavailable();
      const email = vault.open(row.email_enc, addressContext(row.email_hash));
      if (!identities.canRegister(email)) throw unavailable();
      db.prepare(`UPDATE public_registrations SET phase='provisioning', attempted=1, code_hash=NULL,
        email_enc=NULL, browser_hash=?, expires_at=?, first_attempt_expires_at=coalesce(first_attempt_expires_at, ?)
        WHERE email_hash=?`).run(hash, expiresAt, firstAttemptExpiresAt, row.email_hash);
      return email;
    });
    let enrollmentCode;
    try { enrollmentCode = await services.provision(browser, email); }
    catch { throw unavailable(); }
    const promoted = db.prepare(`UPDATE public_registrations SET phase='ready'
      WHERE browser_hash=? AND phase='provisioning' AND cleanup_started_at IS NULL AND expires_at>?`).run(hash, now());
    if (promoted.changes !== 1) throw unavailable();
    return { browser, enrollmentCode };
  }

  function finish(browser, { subject, email: providerEmail, passkey }) {
    return transaction(db, () => {
      const enrollment = ready(browser);
      const email = registrationEmail(providerEmail);
      if (!enrollment || passkey !== true || subject !== enrollment.provider_subject || !email ||
          digest('email', email) !== enrollment.email_hash || !identities.canRegister(email) || bySubject.get(issuer, subject)) throw unavailable();
      const userId = randomUUID();
      const at = new Date(now()).toISOString();
      db.prepare('INSERT INTO users (id, idp_sub, email, created_at, public_registration) VALUES (?, ?, ?, ?, 1)')
        .run(userId, `oidc:${issuer}#${subject}`, email, at);
      linkIdentity(db, { issuer, subject, userId, email, at });
      touchIdentity(db, { issuer, subject, userId, at });
      db.prepare('DELETE FROM public_registrations WHERE email_hash = ?').run(enrollment.email_hash);
      return { userId, subject };
    });
  }
  return { request, confirm, finish, ready };
}
