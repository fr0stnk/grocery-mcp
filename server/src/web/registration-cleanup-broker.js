import { DatabaseSync } from 'node:sqlite';
import { registrationDigest, registrationEmail } from '../db/public-registration.js';

export function createRegistrationCleanup({ centralFile, issuer, group, hashKey, journal, request, now, activeSubjects }) {
  const marker = journal.prepare('SELECT * FROM enrollments WHERE subject=?');
  const begin = journal.prepare('UPDATE enrollments SET cleanup_started_at=coalesce(cleanup_started_at, ?) WHERE subject=?');
  const complete = journal.prepare('UPDATE enrollments SET cleanup_completed_at=? WHERE subject=?');
  const remove = journal.prepare('DELETE FROM enrollments WHERE subject=?');
  const entries = journal.prepare('SELECT subject, cleanup_completed_at FROM enrollments WHERE subject>? ORDER BY subject LIMIT 128');
  let cursor = '';

  function readCentral(fn) {
    const db = new DatabaseSync(centralFile, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=1000');
      return fn(db.prepare('SELECT issuer FROM identities WHERE subject=?'),
        db.prepare('SELECT email_hash, expires_at, cleanup_started_at FROM public_registrations WHERE provider_subject=?'));
    } finally { db.close(); }
  }

  const matchingIssuer = value => URL.parse(value)?.href === issuer;
  const state = subject => readCentral((identity, enrollment) => {
    const bindings = identity.all(subject);
    return { bound: bindings.some(row => matchingIssuer(row.issuer)), hasBinding: bindings.length > 0, enrollment: enrollment.get(subject) };
  });

  function pruneJournal() {
    const batch = entries.all(cursor);
    cursor = batch.length === 128 ? batch.at(-1).subject : '';
    readCentral((identity, enrollment) => {
      for (const { subject, cleanup_completed_at: completed } of batch) {
        if (activeSubjects.has(subject)) continue;
        if (identity.all(subject).some(row => matchingIssuer(row.issuer)) || (completed !== null && !enrollment.get(subject))) remove.run(subject);
      }
    });
  }

  function owns(user, record, subject) {
    const email = registrationEmail(user?.email);
    return user?.id === subject && user.username === record.username && user.isAdmin === false && user.disabled === false &&
      user.emailVerified === true && user.userGroups?.length === 1 && user.userGroups[0]?.id === group &&
      !!email && registrationDigest(hashKey, 'email', email) === record.email_hash;
  }

  async function reconcile(subject) {
    if (!issuer) return 503;
    if (subject === null) {
      pruneJournal();
      return 204;
    }
    const before = state(subject);
    if (before.bound) {
      if (!activeSubjects.has(subject)) remove.run(subject);
      return 204;
    }
    const row = before.enrollment;
    if (before.hasBinding || !row || row.cleanup_started_at === null || row.expires_at > now() || activeSubjects.has(subject)) return 409;
    const record = marker.get(subject);
    if (record && (record.email_hash !== row.email_hash || record.started_at > row.expires_at)) return 409;
    // Keep an unfinished cleanup in the journal before contacting Pocket ID.
    if (record) begin.run(now(), subject);
    activeSubjects.add(subject);
    try {
      const account = await request('/' + subject);
      if (account.status === 404) {
        await account.body?.cancel();
        if (record) complete.run(now(), subject);
        return 204;
      }
      if (account.status !== 200 || !record || record.cleanup_completed_at !== null) {
        await account.body?.cancel();
        return 409;
      }
      if (!owns(await account.json(), record, subject)) return 409;

      const credentials = await request(`/${subject}/webauthn-credentials`);
      if (credentials.status !== 200) {
        await credentials.body?.cancel();
        return 409;
      }
      // A Pocket passkey without a Grocery binding can also indicate skew between restored snapshots.
      const currentCredentials = await credentials.json();
      if (!Array.isArray(currentCredentials) || currentCredentials.length) return 409;

      const latest = state(subject);
      if (latest.bound) {
        remove.run(subject);
        return 204;
      }
      if (latest.hasBinding || latest.enrollment?.cleanup_started_at !== row.cleanup_started_at ||
          latest.enrollment.email_hash !== row.email_hash || latest.enrollment.expires_at !== row.expires_at) return 409;
      const deleted = await request('/' + subject, undefined, 'DELETE');
      await deleted.body?.cancel();
      if (deleted.status !== 204 && deleted.status !== 404) return 503;
      complete.run(now(), subject);
      return 204;
    } finally { activeSubjects.delete(subject); }
  }

  return reconcile;
}
