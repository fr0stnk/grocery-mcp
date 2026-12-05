import { AuthError } from './auth.js';
import { parseAccountInvites } from './db/browser-identities.js';
import { transaction } from './db/database.js';
import { knownIdentity, parseMembers, signIn } from './db/identities.js';
import { findLocalOwner } from './db/people.js';
import { createProfileStore } from './db/profile.js';
import { createVault } from './db/vault.js';
import { StoreError } from './normalize.js';

const profileFields = ['firstName', 'lastName', 'email', 'phone'];
const addressFields = ['city', 'street', 'houseNumber', 'apartment', 'floor', 'entrance', 'notes'];
const invalid = () => new StoreError('Invalid account request.', 'INVALID_ARGUMENT');
const forbidden = () => new StoreError('The cutover account is unavailable.', 'FORBIDDEN');

function formFields(input, fields) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.entries(input).some(([key, value]) => !fields.includes(key) || typeof value !== 'string')) throw invalid();
  return input;
}

export function createSentinelAccountOperations(db, env) {
  const issuer = env.GROCERY_CUTOVER_ISSUER?.replace(/\/+$/, '');
  if (!issuer) return new Map();
  const owner = findLocalOwner(db);
  const ownerEmail = env.GROCERY_OWNER_EMAIL?.trim();
  const vault = createVault(env);
  if (!owner || owner.disabled_at || !ownerEmail || !vault.available) {
    throw new Error('Cutover accounts require an imported active owner, GROCERY_OWNER_EMAIL and a Sentinel master key');
  }
  const members = parseMembers(env.GROCERY_OAUTH_USERS);
  const existingInvites = env.GROCERY_STORE_ACCOUNT_ROUTING === '1' ? parseAccountInvites(env.GROCERY_PERSONAL_ACCOUNT_INVITES) : undefined;
  const allowPublicRegistration = Boolean(existingInvites && env.GROCERY_PUBLIC_REGISTRATION === '1');
  const profiles = createProfileStore(db, vault, owner.id);
  // Check existing encrypted data before opening the listener.
  profiles.read();

  function verifiedIdentity({ issuer: received, subject, email }) {
    if (received !== issuer || typeof subject !== 'string' || !subject.trim() ||
        (email != null && typeof email !== 'string')) throw invalid();
    return { issuer, subject, email };
  }
  const operations = [
    ['accounts_health', request => {
      if (request.issuer !== issuer) throw invalid();
      return { ok: true };
    }],
    ['identity_known', request => {
      const { subject } = verifiedIdentity(request);
      return knownIdentity(db, issuer, subject);
    }],
    ['identity_sign_in', request => transaction(db, () => {
      const { userId, role } = signIn(db, verifiedIdentity(request), {
        ownerId: owner.id, ownerEmail, members, existingUsersOnly: true, existingInvites, allowPublicRegistration,
      });
      return { userId, role };
    })],
    ['profile_read', () => profiles.read()],
    ['profile_save', ({ fields }) => {
      profiles.saveProfile(formFields(fields, profileFields));
      return { ok: true };
    }],
    ['address_save', ({ fields }) => {
      profiles.saveAddress(formFields(fields, addressFields));
      return { ok: true };
    }],
  ];
  return new Map(operations.map(([op, run]) => [op, request => {
    if (request.ownerId !== owner.id) throw forbidden();
    return run(request);
  }]));
}

export function createRemoteSignIn({ request, ownerId, issuer, verify }) {
  return async token => {
    const claims = await verify(token);
    const identity = { ownerId, issuer, subject: claims.sub };
    try {
      const known = await request({ ...identity, op: 'identity_known' });
      const email = known ? null : await verify.email(token, claims);
      return await request({ ...identity, email, op: 'identity_sign_in' });
    } catch (error) {
      if (error.code === 'PEER_UNAVAILABLE') throw new AuthError('the central identity service cannot be reached', 'server_error');
      throw error;
    }
  };
}

export function createRemoteProfileStore(request, ownerId) {
  const save = (op, form, names) => request({
    op, ownerId, fields: Object.fromEntries(names.filter(name => Object.hasOwn(form, name)).map(name => [name, form[name]])),
  });
  return {
    read: () => request({ op: 'profile_read', ownerId }),
    saveProfile: form => save('profile_save', form, profileFields),
    saveAddress: form => save('address_save', form, addressFields),
  };
}

export function createRemoteAccountHealth(request, ownerId, issuer) {
  return async () => {
    try {
      const ready = await request({ op: 'accounts_health', ownerId, issuer });
      return { ok: ready.ok === true };
    } catch {
      return { ok: false };
    }
  };
}
