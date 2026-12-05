import crypto from 'node:crypto';
import { StoreError } from '../normalize.js';
import { transaction } from './database.js';

export const REGISTERED_ROLE = 'registered';
export const ROLES = ['owner', 'shopper', 'viewer', REGISTERED_ROLE];
const nowIso = (ms) => new Date(ms).toISOString();
export const normalizeIdentityEmail = (s) => (typeof s === 'string' && s.trim() ? s.trim().toLowerCase() : null);

/**
 * Who may sign in, from GROCERY_OAUTH_USERS: "email:role,email:role", where
 * role is shopper or viewer (default shopper). The owner is always allowed.
 */
export function parseMembers(value = '') {
  const members = new Map();
  for (const entry of String(value).split(',').map((s) => s.trim()).filter(Boolean)) {
    const at = entry.lastIndexOf(':');
    const [email, role] = at > entry.indexOf('@') ? [entry.slice(0, at), entry.slice(at + 1).trim()] : [entry, 'shopper'];
    if (!['shopper', 'viewer'].includes(role)) throw new Error(`GROCERY_OAUTH_USERS: role for ${email} must be shopper or viewer, got ${JSON.stringify(role)}`);
    if (!normalizeIdentityEmail(email)?.includes('@')) throw new Error(`GROCERY_OAUTH_USERS: ${JSON.stringify(email)} is not an email address`);
    members.set(normalizeIdentityEmail(email), role);
  }
  return members;
}

const forbidden = (message) => new StoreError(message, 'FORBIDDEN');

/** Whether this identity has signed in before, so its email need not be looked up again. */
export function knownIdentity(db, issuer, subject) {
  return Boolean(db.prepare('SELECT 1 FROM identities WHERE issuer = ? AND subject = ?').get(issuer, subject));
}

export function reservedRegistrationSubject(db, subject) {
  return Boolean(db.prepare('SELECT 1 FROM public_registrations WHERE provider_subject = ?').get(subject));
}

export function linkIdentity(db, { issuer, subject, userId, email, at }) {
  db.prepare('INSERT INTO identities (issuer, subject, user_id, email, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(issuer, subject, userId, email, at, at);
}

export function touchIdentity(db, { issuer, subject, userId, at }) {
  db.prepare('UPDATE identities SET last_seen_at = ? WHERE issuer = ? AND subject = ?').run(at, issuer, subject);
  db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(at, userId);
}

/**
 * The person behind a verified token: { userId, role, email }. A known identity
 * signs in as its person; a new one is linked by email, to the owner when it is
 * the owner's address, otherwise to a new person on the member list, who gets
 * the owner's store accounts in their role. Removing someone from the list, or
 * disabling them, refuses their next request.
 */
export function signIn(db, { issuer, subject, email }, {
  ownerId, ownerEmail = null, members = new Map(), now = Date.now(), existingUsersOnly = false, existingInvites, allowPublicRegistration = false,
}) {
  if (!issuer || !subject) throw forbidden('the token names no subject');
  const owner = db.prepare('SELECT id, email FROM users WHERE id = ?').get(ownerId);
  const ownerAddress = normalizeIdentityEmail(ownerEmail) ?? normalizeIdentityEmail(owner?.email);
  const at = nowIso(now);

  let identity = db.prepare('SELECT user_id, email FROM identities WHERE issuer = ? AND subject = ?').get(issuer, subject);
  if (!identity) {
    if (reservedRegistrationSubject(db, subject)) throw forbidden('complete the original registration before signing in');
    const address = normalizeIdentityEmail(email);
    if (!address) throw forbidden('no verified email came with this sign-in, so it cannot be linked to a person; sign in again allowing the email scope');
    const publicProfile = db.prepare('SELECT 1 FROM users WHERE lower(email) = ? AND public_registration = 1').get(address);
    if (publicProfile) throw forbidden('a registered profile requires its original sign-in');
    let userId;
    if (address === ownerAddress) userId = ownerId;
    else if (members.has(address)) {
      const person = db.prepare('SELECT id FROM users WHERE lower(email) = ? AND id <> ?').get(address, ownerId);
      userId = person?.id ?? null;
      if (!userId) {
        if (existingUsersOnly) throw forbidden('this member must be present in the cutover snapshot before signing in');
        userId = crypto.randomUUID();
        const role = members.get(address);
        transaction(db, () => {
          db.prepare('INSERT INTO users (id, idp_sub, email, created_at) VALUES (?, ?, ?, ?)').run(userId, `oidc:${issuer}#${subject}`, address, at);
          const accounts = db.prepare('SELECT id FROM store_accounts WHERE owner_user_id = ?').all(ownerId);
          const grant = db.prepare('INSERT OR IGNORE INTO store_access (store_account_id, user_id, role, created_at) VALUES (?, ?, ?, ?)');
          for (const a of accounts) grant.run(a.id, userId, role, at);
        });
      }
    } else throw forbidden(`${address} is not allowed to use this server; the owner can add it to GROCERY_OAUTH_USERS`);
    if (allowPublicRegistration && db.prepare('SELECT 1 FROM identities WHERE user_id = ? LIMIT 1').get(userId)) {
      throw forbidden('this profile requires its original sign-in');
    }
    linkIdentity(db, { issuer, subject, userId, email: address, at });
    identity = { user_id: userId };
  }

  const user = db.prepare('SELECT id, email, disabled_at, public_registration FROM users WHERE id = ?').get(identity.user_id);
  if (!user || user.disabled_at) throw forbidden('this account is disabled');
  let role = 'owner';
  if (user.public_registration) {
    if (!allowPublicRegistration || user.id === ownerId) throw forbidden('public registration is unavailable');
    role = REGISTERED_ROLE;
  } else if (user.id !== ownerId) {
    role = members.get(normalizeIdentityEmail(user.email));
    if (!role && existingInvites?.has(normalizeIdentityEmail(identity.email))) role = 'shopper';
    if (!role) throw forbidden(`${user.email} is no longer allowed to use this server`);
  }
  touchIdentity(db, { issuer, subject, userId: user.id, at });
  return { userId: user.id, role, email: user.email };
}
