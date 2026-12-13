/**
 * Numbered, append-only migrations. Never edit one that has shipped; add the
 * next. Types are chosen to read the same in PostgreSQL: TEXT ids (UUIDs made
 * by the app), TEXT ISO-8601 timestamps, REAL amounts, INTEGER 0/1 flags (a
 * BOOLEAN in PostgreSQL), and encrypted values as TEXT envelopes (see vault.js).
 */
export const STORE_SELECTION_GUARDS = ['INSERT', 'UPDATE', 'DELETE'].map(operation => {
  const name = `grocery_store_selection_guard_${operation.toLowerCase()}`;
  return { name, sql: `CREATE TRIGGER ${name} BEFORE ${operation} ON store_account_selections
    WHEN EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND name = 'grocery_central_guard_users_insert')
    BEGIN SELECT RAISE(ABORT, 'GROCERY_CENTRAL_WRITES_LOCKED'); END` };
});

export const PERSONAL_SHUFERSAL_GUARDS = ['INSERT', 'UPDATE', 'DELETE'].map(operation => {
  const name = `grocery_personal_shufersal_guard_${operation.toLowerCase()}`;
  return { name, sql: `CREATE TRIGGER ${name} BEFORE ${operation} ON personal_shufersal
    WHEN EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND name = 'grocery_central_guard_users_insert')
    BEGIN SELECT RAISE(ABORT, 'GROCERY_CENTRAL_WRITES_LOCKED'); END` };
});

export const REGISTRATION_GUARDS = ['public_registrations', 'registration_mail_attempts'].flatMap(table =>
  ['INSERT', 'UPDATE', 'DELETE'].map(operation => {
    const name = `grocery_registration_guard_${table}_${operation.toLowerCase()}`;
    return { name, sql: `CREATE TRIGGER ${name} BEFORE ${operation} ON ${table}
    WHEN EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND name = 'grocery_central_guard_users_insert')
    BEGIN SELECT RAISE(ABORT, 'GROCERY_CENTRAL_WRITES_LOCKED'); END` };
  }));

export const REGISTRATION_PROTECTION_GUARDS = ['public_registration_limits', 'public_registration_proofs'].flatMap(table =>
  ['INSERT', 'UPDATE', 'DELETE'].map(operation => {
    const name = `grocery_registration_guard_${table}_${operation.toLowerCase()}`;
    return { name, sql: `CREATE TRIGGER ${name} BEFORE ${operation} ON ${table}
    WHEN EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND name = 'grocery_central_guard_users_insert')
    BEGIN SELECT RAISE(ABORT, 'GROCERY_CENTRAL_WRITES_LOCKED'); END` };
  }));

// Keep the write guard in SQLite too. An older journal can still reserve an
// in_progress row, but must never do so with an unresolved full replacement.
export const CART_RECONCILIATION_GUARDS = [
  ...['INSERT', 'UPDATE OF status'].map(event => {
    const name = 'cart_reconciliation_' + event.split(' ')[0].toLowerCase();
    return { name, sql: `CREATE TRIGGER ${name} AFTER ${event} ON cart_syncs
      WHEN NEW.status = 'unknown'
      BEGIN
        INSERT INTO cart_reconciliations (operation_id, store_account_id) VALUES (NEW.id, NEW.store_account_id)
          ON CONFLICT(operation_id) DO NOTHING;
      END` };
  }),
  { name: 'cart_reconciliation_guard', sql: `CREATE TRIGGER cart_reconciliation_guard BEFORE INSERT ON cart_syncs
    WHEN NEW.status = 'in_progress' AND EXISTS (
      SELECT 1 FROM cart_reconciliations WHERE store_account_id = NEW.store_account_id AND resolved_at IS NULL
    )
    BEGIN SELECT RAISE(ABORT, 'CART_RECONCILIATION_REQUIRED'); END` },
];

export const MIGRATIONS = [
  {
    version: 1,
    name: 'people, store accounts, carts, audit and prices',
    sql: `
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        idp_sub TEXT NOT NULL UNIQUE,
        email TEXT,
        phone_enc TEXT,
        first_name TEXT,
        last_name TEXT,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        disabled_at TEXT
      );

      CREATE TABLE store_accounts (
        id TEXT PRIMARY KEY,
        store TEXT NOT NULL CHECK (store IN ('shufersal', 'rami-levy')),
        owner_user_id TEXT NOT NULL REFERENCES users (id),
        label TEXT,
        status TEXT NOT NULL CHECK (status IN ('environment', 'connected', 'expiring', 'expired', 'error', 'disconnected')),
        session_enc TEXT,
        expires_at TEXT,
        last_verified_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE store_access (
        store_account_id TEXT NOT NULL REFERENCES store_accounts (id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('owner', 'shopper', 'viewer')),
        created_at TEXT NOT NULL,
        PRIMARY KEY (store_account_id, user_id)
      );
      CREATE INDEX store_access_user ON store_access (user_id);

      CREATE TABLE addresses (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        city TEXT,
        street TEXT,
        house_number TEXT,
        apartment TEXT,
        floor TEXT,
        entrance TEXT,
        notes TEXT,
        address_enc TEXT,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE preferences (
        user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        name TEXT NOT NULL,
        query TEXT,
        barcode TEXT,
        quantity REAL NOT NULL,
        usual INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, key)
      );

      CREATE TABLE carts (
        store_account_id TEXT NOT NULL REFERENCES store_accounts (id) ON DELETE CASCADE,
        product_id TEXT NOT NULL,
        name TEXT,
        price REAL,
        quantity REAL NOT NULL,
        unit TEXT NOT NULL DEFAULT 'unit' CHECK (unit IN ('unit', 'kg', 'pack')),
        source TEXT NOT NULL DEFAULT 'mcp',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (store_account_id, product_id)
      );

      CREATE TABLE cart_syncs (
        id TEXT PRIMARY KEY,
        store_account_id TEXT NOT NULL REFERENCES store_accounts (id) ON DELETE CASCADE,
        user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
        at TEXT NOT NULL,
        idempotency_key TEXT,
        request_hash TEXT,
        result TEXT NOT NULL,
        server_total REAL,
        error TEXT
      );
      CREATE UNIQUE INDEX cart_syncs_idempotency ON cart_syncs (store_account_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

      CREATE TABLE audit_log (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
        store_account_id TEXT REFERENCES store_accounts (id) ON DELETE SET NULL,
        tool TEXT NOT NULL,
        outcome TEXT NOT NULL,
        duration_ms INTEGER,
        details TEXT
      );
      CREATE INDEX audit_log_at ON audit_log (at);

      CREATE TABLE IF NOT EXISTS prices (
        store TEXT NOT NULL,
        product_id TEXT NOT NULL,
        day TEXT NOT NULL,
        barcode TEXT,
        name TEXT NOT NULL,
        price REAL NOT NULL,
        regular_price REAL,
        price_basis TEXT,
        promotion TEXT,
        seen_at TEXT NOT NULL,
        PRIMARY KEY (store, product_id, day)
      );
      CREATE INDEX IF NOT EXISTS prices_barcode ON prices (barcode, day);
    `,
  },
  {
    version: 2,
    name: 'sign-in identities',
    // A person may sign in through more than one identity provider, and the owner's
    // row predates sign-in, so identities are their own table rather than users.idp_sub.
    sql: `
      CREATE TABLE identities (
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id),
        email TEXT,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        PRIMARY KEY (issuer, subject)
      );
      CREATE INDEX identities_user ON identities (user_id);
    `,
  },
  {
    version: 3,
    name: 'cart synchronization outcomes',
    sql: `
      ALTER TABLE cart_syncs ADD COLUMN operation TEXT;
      ALTER TABLE cart_syncs ADD COLUMN finished_at TEXT;
      ALTER TABLE cart_syncs ADD COLUMN status TEXT NOT NULL DEFAULT 'legacy'
        CHECK (status IN ('legacy', 'in_progress', 'completed', 'partial', 'no_write', 'unknown'));
      CREATE UNIQUE INDEX cart_syncs_active_account ON cart_syncs (store_account_id) WHERE status = 'in_progress';
    `,
  },
  {
    version: 4,
    name: 'store account selection and routed cart actors',
    sql: `
      CREATE TABLE store_account_selections (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        store TEXT NOT NULL CHECK (store IN ('shufersal', 'rami-levy')),
        store_account_id TEXT NOT NULL,
        PRIMARY KEY (user_id, store)
      );
      ${STORE_SELECTION_GUARDS.map(({ sql }) => sql + ';').join('\n')}
      ALTER TABLE cart_syncs ADD COLUMN actor_user_id TEXT;
    `,
  },
  {
    version: 5,
    name: 'personal Shufersal login coordination',
    sql: `
      CREATE TABLE personal_shufersal (
        store_account_id TEXT PRIMARY KEY REFERENCES store_accounts(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL UNIQUE REFERENCES users(id),
        generation INTEGER NOT NULL DEFAULT 0,
        disconnect_pending INTEGER NOT NULL DEFAULT 0 CHECK (disconnect_pending IN (0, 1)),
        granted INTEGER NOT NULL DEFAULT 0 CHECK (granted IN (0, 1)),
        attempt_hash TEXT,
        browser_hash TEXT,
        permit_until INTEGER
      );
      ${PERSONAL_SHUFERSAL_GUARDS.map(({ sql }) => sql + ';').join('\n')}
      CREATE TABLE shufersal_login_attempts (
        store_account_id TEXT PRIMARY KEY REFERENCES store_accounts(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL,
        attempt_hash TEXT,
        expires_at INTEGER,
        worker TEXT,
        outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'running', 'connected', 'rejected', 'verification_failed', 'unknown', 'expired', 'disconnected'))
      );
    `,
  },
  {
    version: 6,
    name: 'public account enrollment',
    sql: `
      ALTER TABLE users ADD COLUMN public_registration INTEGER NOT NULL DEFAULT 0 CHECK (public_registration IN (0, 1));
      CREATE TABLE public_registrations (
        email_hash TEXT PRIMARY KEY,
        email_enc TEXT,
        code_hash TEXT UNIQUE,
        browser_hash TEXT UNIQUE,
        provider_subject TEXT NOT NULL UNIQUE,
        requested_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        attempted INTEGER NOT NULL DEFAULT 0 CHECK (attempted IN (0, 1)),
        phase TEXT NOT NULL CHECK (phase IN ('pending', 'provisioning', 'ready'))
      );
      CREATE TABLE registration_mail_attempts (at INTEGER NOT NULL);
      CREATE INDEX registration_mail_at ON registration_mail_attempts (at);
      ${REGISTRATION_GUARDS.map(({ sql }) => sql + ';').join('\n')}
    `,
  },
  {
    version: 7,
    name: 'public registration replay and request limits',
    sql: `
      CREATE TABLE public_registration_limits (scope TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE INDEX public_registration_limits_scope ON public_registration_limits (scope);
      CREATE INDEX public_registration_limits_expiry ON public_registration_limits (expires_at);
      CREATE TABLE public_registration_proofs (digest TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE INDEX public_registration_proofs_expiry ON public_registration_proofs (expires_at);
      ${REGISTRATION_PROTECTION_GUARDS.map(({ sql }) => sql + ';').join('\n')}
    `,
  },
  {
    version: 8,
    name: 'reconcile expired public enrollment attempts',
    sql: `
      ALTER TABLE public_registrations ADD COLUMN cleanup_started_at INTEGER;
      ALTER TABLE public_registrations ADD COLUMN cleanup_checked_at INTEGER;
      ALTER TABLE public_registrations ADD COLUMN first_attempt_expires_at INTEGER;
      CREATE INDEX identities_subject ON identities (subject);

      CREATE INDEX public_registration_cleanup_queue
        ON public_registrations (coalesce(cleanup_checked_at, 0), coalesce(first_attempt_expires_at, expires_at)) WHERE attempted=1;
    `,
  },
  {
    version: 9,
    name: 'enrollment link confirmation and attempt correlation',
    sql: `
      ALTER TABLE public_registrations ADD COLUMN confirmation_link_hash TEXT;
      ALTER TABLE public_registrations ADD COLUMN attempt_id TEXT;
      CREATE UNIQUE INDEX public_registration_link ON public_registrations (confirmation_link_hash) WHERE confirmation_link_hash IS NOT NULL;
    `,
  },
  {
    version: 10,
    name: 'account reconciliation after an uncertain cart replacement',
    sql: `
      ALTER TABLE cart_syncs ADD COLUMN cart_context TEXT;
      CREATE TABLE cart_reconciliations (
        operation_id TEXT PRIMARY KEY NOT NULL REFERENCES cart_syncs(id) ON DELETE CASCADE,
        store_account_id TEXT NOT NULL REFERENCES store_accounts(id) ON DELETE CASCADE,
        resolved_at TEXT
      );
      CREATE INDEX cart_reconciliation_pending ON cart_reconciliations(store_account_id) WHERE resolved_at IS NULL;

      -- An older acknowledgment alone is insufficient. Only a later verified
      -- full write can establish a new baseline for that account.
      WITH latest AS (
        SELECT store_account_id, max(rowid) AS last_unknown FROM cart_syncs WHERE status = 'unknown' GROUP BY store_account_id
      ), later AS (
        SELECT s.store_account_id, CASE WHEN json_valid(s.result)
          THEN json_extract(s.result, '$.response.content[0].text') END AS body
        FROM cart_syncs s JOIN latest l ON l.store_account_id = s.store_account_id
        WHERE s.rowid > l.last_unknown AND s.status = 'completed'
      )
      INSERT INTO cart_reconciliations(operation_id, store_account_id)
      SELECT s.id, s.store_account_id FROM cart_syncs s JOIN latest l ON s.rowid = l.last_unknown
      WHERE NOT EXISTS (
        SELECT 1 FROM later WHERE later.store_account_id = s.store_account_id AND CASE WHEN json_valid(body)
          THEN json_extract(body, '$.verification') = 'verified' AND json_type(body, '$.complete') = 'true' END
      );
      ${CART_RECONCILIATION_GUARDS.map(({ sql }) => sql + ';').join('\n')}
    `,
  },
];
