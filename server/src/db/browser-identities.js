import { randomUUID } from 'node:crypto';
import { StoreError } from '../normalize.js';
import { transaction } from './database.js';
import { linkIdentity, normalizeIdentityEmail, reservedRegistrationSubject, touchIdentity } from './identities.js';
import { findLocalOwner } from './people.js';

const refused = () => new StoreError('This account is unavailable.', 'FORBIDDEN');
const validEmail = email => email && email.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

export function parseAccountInvites(input = '') {
  const invites = new Set();
  for (const entry of input.split(',').map(normalizeIdentityEmail).filter(Boolean)) {
    if (!validEmail(entry)) throw new Error('GROCERY_PERSONAL_ACCOUNT_INVITES must contain valid email addresses');
    invites.add(entry);
  }
  return invites;
}

export function createBrowserIdentities(db, { issuer, ownerEmail, members, invites, allowPublicRegistration = false, now = Date.now }) {
  const owner = findLocalOwner(db);
  if (!owner || owner.disabled_at) throw new Error('The personal account requires an imported active owner');
  const reservedOwner = normalizeIdentityEmail(ownerEmail) ?? normalizeIdentityEmail(owner.email);
  const bySubject = db.prepare(`SELECT u.id, u.email, u.disabled_at, u.public_registration, i.email AS verifiedEmail FROM identities i
    JOIN users u ON u.id = i.user_id WHERE i.issuer = ? AND i.subject = ?`);
  const byEmail = db.prepare(`SELECT DISTINCT u.id, u.email, u.disabled_at, u.public_registration, i.email AS verifiedEmail FROM identities i
    JOIN users u ON u.id = i.user_id WHERE i.issuer = ? AND lower(i.email) = ?`);
  // The binding email is immutable here, so changing legacy contact details cannot free a used invitation.
  const claimed = db.prepare(`SELECT 1 FROM identities WHERE lower(email) = ?
    UNION ALL SELECT 1 FROM users WHERE lower(email) = ? LIMIT 1`);

  const active = person => person && !person.disabled_at && (person.public_registration ? allowPublicRegistration :
    person.id === owner.id || members.has(normalizeIdentityEmail(person.email)) || invites.has(normalizeIdentityEmail(person.verifiedEmail)));

  function allowed(person) {
    if (!active(person)) throw refused();
    return person;
  }

  function signIn(subject, verifiedEmail) {
    return transaction(db, () => {
      const at = new Date(now()).toISOString();
      const existing = bySubject.get(issuer, subject);
      let userId;
      if (existing) userId = allowed(existing).id;
      else {
        const email = normalizeIdentityEmail(verifiedEmail);
        if (reservedRegistrationSubject(db, subject) || !invites.has(email) || email === reservedOwner || members.has(email) || claimed.get(email, email)) throw refused();
        userId = randomUUID();
        db.prepare('INSERT INTO users (id, idp_sub, email, created_at) VALUES (?, ?, ?, ?)')
          .run(userId, `oidc:${issuer}#${subject}`, email, at);
        linkIdentity(db, { issuer, subject, userId, email, at });
      }
      touchIdentity(db, { issuer, subject, userId, at });
      return { userId, subject };
    });
  }

  return {
    knows: subject => Boolean(bySubject.get(issuer, subject)),
    canRegister(email) {
      return validEmail(email) && email !== reservedOwner && !members.has(email) && !invites.has(email) && !claimed.get(email, email);
    },
    signIn,
    recipient(email) {
      const address = normalizeIdentityEmail(email);
      if (!validEmail(address)) throw new StoreError('Enter the recipient’s sign-in email.', 'INVALID_ARGUMENT');
      const ids = new Set(byEmail.all(issuer, address).filter(active).map(person => person.id));
      if (ids.size !== 1) throw new StoreError('The recipient needs an active Grocery profile for this email.', 'RECIPIENT_UNAVAILABLE');
      return ids.values().next().value;
    },
    requireUser({ userId, subject }) {
      const person = allowed(bySubject.get(issuer, subject));
      if (person.id !== userId) throw refused();
      return person;
    },
  };
}
