import { routeError, validAccountId, validStoreId } from '../store-routing-contract.js';
import { transaction } from './database.js';
import { recordAudit, storeAccountsFor } from './people.js';
import { effectiveStatus } from './sessions.js';

const delegated = new Set(['shopper', 'viewer']);
const shareable = (account, now) => ['connected', 'expiring', 'environment'].includes(effectiveStatus(account, now));

export function createStoreSelections(db) {
  const selected = db.prepare('SELECT store, store_account_id AS id FROM store_account_selections WHERE user_id = ? ORDER BY store');
  const choose = db.prepare(`INSERT INTO store_account_selections (user_id, store, store_account_id)
    SELECT u.id, a.store, a.id FROM users u JOIN store_access x ON x.user_id=u.id JOIN store_accounts a ON a.id=x.store_account_id
    WHERE u.id=? AND u.disabled_at IS NULL AND a.id=? AND (? IS NULL OR a.store=?)
    ON CONFLICT (user_id, store) DO UPDATE SET store_account_id=excluded.store_account_id
    RETURNING store, store_account_id AS id`);
  return {
    list: userId => selected.all(userId),
    choose(userId, id, store = null) {
      if (!validAccountId(id) || (store !== null && !validStoreId(store))) throw routeError('INVALID_ARGUMENT', id);
      const choice = choose.get(userId, id, store, store);
      if (!choice) throw routeError('FORBIDDEN', id);
      return choice;
    },
  };
}

export function createStoreAccessManager(db, { issuer, recipient, now = Date.now }) {
  const selection = createStoreSelections(db);
  const owner = db.prepare(`SELECT a.id, a.status, a.expires_at FROM store_accounts a
    JOIN users u ON u.id=a.owner_user_id AND u.disabled_at IS NULL
    JOIN store_access x ON x.store_account_id=a.id AND x.user_id=u.id AND x.role='owner'
    WHERE u.id=? AND a.id=?`);
  const members = db.prepare(`SELECT x.user_id AS userId, x.role,
    (SELECT min(i.email) FROM identities i WHERE i.user_id=x.user_id AND i.issuer=?) AS email
    FROM store_access x WHERE x.store_account_id=? AND x.role IN ('shopper','viewer') ORDER BY email, userId`);
  const grant = db.prepare(`INSERT INTO store_access (store_account_id,user_id,role,created_at) VALUES (?,?,?,?)
    ON CONFLICT (store_account_id,user_id) DO UPDATE SET role=excluded.role
    WHERE store_access.role IN ('shopper','viewer') AND store_access.role<>excluded.role`);
  const revoke = db.prepare(`DELETE FROM store_access WHERE store_account_id=? AND user_id=? AND role IN ('shopper','viewer')`);

  function requireOwner(userId, id) {
    if (!validAccountId(id)) throw routeError('INVALID_ARGUMENT');
    const account = owner.get(userId, id);
    if (!account) throw routeError('FORBIDDEN', id);
    return account;
  }

  function audit(userId, storeAccountId, name, recipientId, role) {
    recordAudit(db, { userId, storeAccountId, tool: name, outcome: 'ok', details: JSON.stringify({ recipientId, ...(role && { role }) }) });
  }

  return {
    view(userId) {
      const choices = selection.list(userId);
      const accounts = storeAccountsFor(db, userId).map(account => {
        const { id, store, label, role, ownerId } = account;
        const selected = choices.some(choice => choice.store === store && choice.id === id);
        const managesAccess = ownerId === userId && role === 'owner';
        return { id, store, label, role, selected, managesAccess, canShare: managesAccess && shareable(account, now()),
          ...(managesAccess && { members: members.all(issuer, id) }) };
      });
      return { accounts, revoked: choices.filter(choice => !accounts.some(account => account.id === choice.id)).map(choice => choice.store) };
    },
    choose: selection.choose,
    grant(userId, id, email, role) {
      if (!delegated.has(role)) throw routeError('INVALID_ARGUMENT', id);
      transaction(db, () => {
        const account = requireOwner(userId, id);
        if (!shareable(account, now())) throw routeError('ACCOUNT_RECONNECT_REQUIRED', id);
        const recipientId = recipient(email);
        if (recipientId === userId) throw routeError('FORBIDDEN', id);
        if (grant.run(id, recipientId, role, new Date(now()).toISOString()).changes) audit(userId, id, 'grant_store_access', recipientId, role);
      });
    },
    revoke(userId, id, recipientId) {
      if (!validAccountId(recipientId)) throw routeError('INVALID_ARGUMENT', id);
      transaction(db, () => {
        requireOwner(userId, id);
        if (recipientId === userId) throw routeError('FORBIDDEN', id);
        if (revoke.run(id, recipientId).changes) audit(userId, id, 'revoke_store_access', recipientId);
      });
    },
  };
}
