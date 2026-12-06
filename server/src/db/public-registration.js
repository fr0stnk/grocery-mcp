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
function normalizeConfirmationCode(value) {
  if (validRegistrationToken(value)) return value;
  if (typeof value !== 'string' || value.length > 80) return null;
  const normalized = value.replace(/[\s-]/g, '').toUpperCase();
  return /^[A-F0-9]{20}$/.test(normalized) ? normalized : null;
}

export const registrationDigest = (key, kind, value) => createHmac('sha256', key).update(kind + '\0' + value).digest('hex');
export const validPocketCode = code => typeof code === 'string' && /^[A-Za-z0-9]{12}$/.test(code);
const unavailable = reason => Object.assign(
  new StoreError('Registration could not be completed. Start again after the enrollment window expires.', 'FORBIDDEN'),
  { registrationReason: reason },
);
export const registrationLog = event => console.info(JSON.stringify({ event: 'public_registration', ...event }));
export const registrationEmail = input => {
  const email = normalizeIdentityEmail(input);
  return email?.length <= 120 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email) ? email : null;
};

export function createPublicRegistration(db, { issuer, vault, identities, now, services, log = registrationLog }) {
  const digest = (kind, value) => registrationDigest(services.hashKey, kind, value);
  const addressContext = key => 'public_registrations:' + key;
  const byEmail = db.prepare('SELECT * FROM public_registrations WHERE email_hash = ?');
  const byCode = db.prepare("SELECT * FROM public_registrations WHERE code_hash = ? AND phase = 'pending'");
  const byProof = db.prepare("SELECT * FROM public_registrations WHERE confirmation_link_hash = ? AND phase = 'pending'");
  const browserRecord = db.prepare("SELECT * FROM public_registrations WHERE browser_hash = ? AND phase = 'ready'");
  const byBrowser = db.prepare("SELECT * FROM public_registrations WHERE browser_hash = ? AND phase = 'ready' AND cleanup_started_at IS NULL AND expires_at > ?");
  const ready = browser => validRegistrationToken(browser) && byBrowser.get(digest('browser', browser), now());
  const bySubject = db.prepare('SELECT 1 FROM identities WHERE issuer = ? AND subject = ?');

  async function deliver(email, code, proof, attemptId) {
    try {
      await services.sendEmail(email, code, proof);
      log({ attemptId, stage: 'mail', outcome: 'accepted' });
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599 ? error.status : undefined;
      log({ attemptId, stage: 'mail', outcome: 'failed', reason: status === undefined ? 'transport_error' : 'relay_http_error', status });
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
    const code = randomBytes(10).toString('hex').toUpperCase();
    const proof = token();
    const attemptId = randomUUID();
    const queued = transaction(db, () => {
      const at = now();
      db.prepare('DELETE FROM registration_mail_attempts WHERE at <= ?').run(at - HOUR);
      db.prepare('DELETE FROM public_registrations WHERE expires_at <= ? AND attempted = 0').run(at);
      db.prepare('UPDATE public_registrations SET email_enc = NULL, code_hash = NULL, confirmation_link_hash = NULL, browser_hash = NULL WHERE expires_at <= ? AND attempted = 1').run(at);
      const row = byEmail.get(key);
      if ((row && (row.cleanup_started_at !== null || row.expires_at > at)) || db.prepare('SELECT count(*) AS n FROM registration_mail_attempts').get().n >= HOURLY_LIMIT) return false;
      if (row?.attempted && at + MAIL_AGE + ENROLLMENT_WINDOW > (row.first_attempt_expires_at ?? row.expires_at) + REGISTRATION_CLEANUP_GRACE) return false;
      db.prepare(`INSERT INTO public_registrations
        (email_hash, email_enc, code_hash, confirmation_link_hash, attempt_id, provider_subject, requested_at, expires_at, phase)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending') ON CONFLICT(email_hash) DO UPDATE SET
        email_enc=excluded.email_enc, code_hash=excluded.code_hash, confirmation_link_hash=excluded.confirmation_link_hash,
        attempt_id=excluded.attempt_id, browser_hash=NULL,
        first_attempt_expires_at=coalesce(public_registrations.first_attempt_expires_at,
          CASE WHEN public_registrations.attempted=1 THEN public_registrations.expires_at END),
        requested_at=excluded.requested_at, expires_at=excluded.expires_at, phase='pending'`).run(
        key, vault.seal(email, addressContext(key)), digest('code', code), digest('link', proof), attemptId, randomUUID(), at, at + MAIL_AGE);
      db.prepare('INSERT INTO registration_mail_attempts (at) VALUES (?)').run(at);
      return true;
    });
    if (queued) {
      log({ attemptId, stage: 'email_request', outcome: 'queued' });
      void deliver(email, code, proof, attemptId);
    }
  }

  async function confirm({ code, proof }) {
    const method = proof === undefined ? 'code' : 'link';
    const manualCode = normalizeConfirmationCode(code);
    if ((code !== undefined) === (proof !== undefined) || !(method === 'link' ? validRegistrationToken(proof) : manualCode)) {
      throw unavailable('invalid_confirmation');
    }
    const browser = token();
    const hash = digest('browser', browser);
    const { email, attemptId } = transaction(db, () => {
      const row = method === 'link' ? byProof.get(digest('link', proof)) : byCode.get(digest('code', manualCode));
      if (!row) throw unavailable('confirmation_missing_or_used');
      const attemptId = row.attempt_id ?? randomUUID();
      const at = now();
      const failConfirmation = reason => {
        log({ attemptId, stage: 'email_confirmation', outcome: 'rejected', reason, method });
        throw unavailable(reason);
      };
      if (row.expires_at <= at || row.cleanup_started_at !== null) failConfirmation('confirmation_expired');
      const expiresAt = at + ENROLLMENT_WINDOW;
      const firstAttemptExpiresAt = row.first_attempt_expires_at ?? (row.attempted ? row.expires_at : expiresAt);
      if (expiresAt > firstAttemptExpiresAt + REGISTRATION_CLEANUP_GRACE) failConfirmation('enrollment_expired');
      const email = vault.open(row.email_enc, addressContext(row.email_hash));
      if (!identities.canRegister(email)) failConfirmation('identity_conflict');
      db.prepare(`UPDATE public_registrations SET phase='provisioning', attempted=1, code_hash=NULL, confirmation_link_hash=NULL,
        email_enc=NULL, browser_hash=?, attempt_id=?, expires_at=?, first_attempt_expires_at=coalesce(first_attempt_expires_at, ?)
        WHERE email_hash=?`).run(hash, attemptId, expiresAt, firstAttemptExpiresAt, row.email_hash);
      return { email, attemptId };
    });
    log({ attemptId, stage: 'email_confirmation', outcome: 'verified', method });
    let enrollmentCode;
    try {
      enrollmentCode = await services.provision(browser, email);
    } catch {
      log({ attemptId, stage: 'issuer_provisioning', outcome: 'rejected', reason: 'issuer_unavailable' });
      throw unavailable('issuer_unavailable');
    }
    const promoted = db.prepare(`UPDATE public_registrations SET phase='ready'
      WHERE browser_hash=? AND phase='provisioning' AND cleanup_started_at IS NULL AND expires_at>?`).run(hash, now());
    if (promoted.changes !== 1) {
      log({ attemptId, stage: 'issuer_provisioning', outcome: 'rejected', reason: 'enrollment_expired' });
      throw unavailable('enrollment_expired');
    }
    log({ attemptId, stage: 'issuer_provisioning', outcome: 'ready' });
    return { browser, enrollmentCode, attemptId };
  }

  function finish(browser, { subject, email: providerEmail, passkey, authenticatedAt }, { attemptId, since } = {}) {
    const result = transaction(db, () => {
      const enrollment = validRegistrationToken(browser) && browserRecord.get(digest('browser', browser));
      const reject = reason => {
        log({ attemptId: attemptId ?? enrollment?.attempt_id, stage: 'callback', outcome: 'rejected', reason });
        throw unavailable(reason);
      };
      if (!enrollment) reject('browser_state_missing');
      if (enrollment.expires_at <= now() || enrollment.cleanup_started_at !== null) reject('enrollment_expired');
      if (subject !== enrollment.provider_subject) reject('subject_mismatch');
      if (passkey !== true || !Number.isSafeInteger(authenticatedAt) || authenticatedAt < Math.floor((since ?? enrollment.requested_at) / 1000) ||
          authenticatedAt > Math.floor(now() / 1000) + 5) reject('fresh_passkey_required');
      const email = registrationEmail(providerEmail);
      if (!email || digest('email', email) !== enrollment.email_hash) reject('verified_email_mismatch');
      if (!identities.canRegister(email) || bySubject.get(issuer, subject)) reject('identity_conflict');
      const userId = randomUUID();
      const at = new Date(now()).toISOString();
      db.prepare('INSERT INTO users (id, idp_sub, email, created_at, public_registration) VALUES (?, ?, ?, ?, 1)')
        .run(userId, `oidc:${issuer}#${subject}`, email, at);
      linkIdentity(db, { issuer, subject, userId, email, at });
      touchIdentity(db, { issuer, subject, userId, at });
      db.prepare('DELETE FROM public_registrations WHERE email_hash = ?').run(enrollment.email_hash);
      return { userId, subject, recordedAttempt: attemptId ?? enrollment.attempt_id };
    });
    log({ attemptId: result.recordedAttempt, stage: 'callback', outcome: 'completed' });
    return { userId: result.userId, subject: result.subject };
  }

  return { request, confirm, finish, ready };
}
