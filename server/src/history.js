import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STORE_DEFS } from './config.js';
import { barcodeOf, StoreError } from './normalize.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEEP_DAYS = 400;
const DAY_MS = 86_400_000;
const round = (n) => Math.round(n * 100) / 100;
const publicScopes = new Map(Object.keys(STORE_DEFS).map(store => [store, undefined]));

// The ordinary store key retains existing shared history. Explicit selections use the
// stable binding revision, never a caller-supplied key or a short-lived session digest.
function historyKey(store, scope) {
  if (scope === undefined) return store;
  if (!/^[0-9a-f]{64}$/.test(scope)) throw new Error('Invalid catalog scope');
  return store + '#' + scope;
}

export function historyFile(env = process.env) {
  return env.GROCERY_HISTORY_FILE || path.join(env.GROCERY_DATA_DIR || path.join(repoRoot, '.data'), 'price-history.db');
}

/** Israel's calendar day, so a price seen at 01:00 local time counts for that day. */
export function dayOf(ms) {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
}

/**
 * One row per catalog, product and day for the last observation that day.
 * Live results build history as people search. The daily
 * tracker adds saved preferences. It lives in the server's database (pass
 * `db`) or, for tests and older setups, in its own file. Several processes may
 * share the file, which WAL mode allows.
 */
export class PriceHistory {
  #db = null;
  #pruned = false;

  constructor(file = historyFile(), { now = () => Date.now(), db = null } = {}) {
    this.file = file;
    this.now = now;
    this.#db = db;
    this.ownsDb = !db;
  }

  async #open() {
    if (this.#db) {
      if (!this.#pruned) {
        this.#db.prepare('DELETE FROM prices WHERE day < ?').run(dayOf(this.now() - KEEP_DAYS * DAY_MS));
        this.#pruned = true;
      }
      return this.#db;
    }
    const { DatabaseSync } = await import('node:sqlite');
    if (this.#db) return this.#db;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(this.file);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 3000');
    db.exec(`CREATE TABLE IF NOT EXISTS prices (
      store TEXT NOT NULL, product_id TEXT NOT NULL, day TEXT NOT NULL,
      barcode TEXT, name TEXT NOT NULL, price REAL NOT NULL, regular_price REAL,
      price_basis TEXT, promotion TEXT, seen_at TEXT NOT NULL,
      PRIMARY KEY (store, product_id, day))`);
    db.exec('CREATE INDEX IF NOT EXISTS prices_barcode ON prices (barcode, day)');
    db.prepare('DELETE FROM prices WHERE day < ?').run(dayOf(this.now() - KEEP_DAYS * DAY_MS));
    this.#db = db;
    this.#pruned = true;
    return db;
  }

  /** Record the source observation even if storage completes on a different day. */
  async record(items, { fetchedAt = new Date(this.now()).toISOString(), scope } = {}) {
    const rows = (items ?? []).filter((x) => publicScopes.has(x?.store) && x.productId && Number.isFinite(x.price) && x.price > 0);
    if (!rows.length) return 0;
    const at = Date.parse(fetchedAt);
    if (!Number.isFinite(at) || new Date(at).toISOString() !== fetchedAt) return 0;
    const day = dayOf(at);
    const db = await this.#open();
    const upsert = db.prepare(`INSERT INTO prices (store, product_id, day, barcode, name, price, regular_price, price_basis, promotion, seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (store, product_id, day) DO UPDATE SET barcode = excluded.barcode, name = excluded.name, price = excluded.price,
        regular_price = excluded.regular_price, price_basis = excluded.price_basis, promotion = excluded.promotion, seen_at = excluded.seen_at
      WHERE excluded.seen_at >= prices.seen_at`);
    let changed = 0;
    db.exec('BEGIN');
    try {
      for (const x of rows) {
        const promo = x.promotions?.find((p) => !p.clubOnly && !p.personal)?.text ?? null;
        changed += upsert.run(historyKey(x.store, scope), String(x.productId), day, x.barcode ?? null, x.name ?? '', x.price,
          x.regularPrice ?? null, x.priceBasis ?? null, promo, fetchedAt).changes;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return changed;
  }

  /** Both query forms select the same authorized catalogs and return public store IDs. */
  async rows({ barcode, store, productId, days }, scopes = publicScopes) {
    const keys = new Map();
    for (const [id, scope] of scopes) {
      if (publicScopes.has(id) && (barcode || id === store)) keys.set(historyKey(id, scope), id);
    }
    if (!keys.size) return [];
    const db = await this.#open();
    const since = dayOf(this.now() - days * DAY_MS);
    const column = barcode ? 'barcode' : 'product_id';
    const placeholders = [...keys.keys()].map(() => '?').join(', ');
    const rows = db.prepare(`SELECT * FROM prices WHERE ${column} = ? AND day >= ? AND store IN (${placeholders}) ORDER BY store, day`)
      .all(barcode || productId, since, ...keys.keys());
    return rows.map(row => ({ ...row, store: keys.get(row.store) }));
  }

  /** The latest record of a product seen within `days`, or null. */
  async lastSeen(store, productId, days = 2, scope) {
    if (!publicScopes.has(store)) return null;
    const db = await this.#open();
    const row = db.prepare('SELECT * FROM prices WHERE store = ? AND product_id = ? AND day >= ? ORDER BY day DESC LIMIT 1')
      .get(historyKey(store, scope), String(productId), dayOf(this.now() - days * DAY_MS));
    return row ? { name: row.name, barcode: row.barcode, price: row.price } : null;
  }

  close() {
    if (this.ownsDb) this.#db?.close();
    this.#db = null;
  }
}

/** Summary of one store's product over the period: today against its own past. */
export function summarize(rows, today) {
  if (!rows.length) return null;
  const series = rows.map((r) => ({ day: r.day, price: r.price, ...(r.regular_price ? { regularPrice: r.regular_price } : {}), ...(r.promotion ? { promotion: r.promotion } : {}) }));
  const latest = rows.at(-1);
  const prices = rows.map((r) => r.price);
  const before = rows.filter((r) => r.day < latest.day).map((r) => r.price).sort((a, b) => a - b);
  const middle = Math.floor(before.length / 2);
  // Average the two central prices in agorot and round a half agora up.
  const usual = !before.length ? null : before.length % 2 ? before[middle] :
    Math.round((Math.round(before[middle - 1] * 100) + Math.round(before[middle] * 100)) / 2) / 100;
  const monthAgo = [...rows].reverse().find((r) => r.day <= dayOf(Date.parse(`${latest.day}T12:00:00Z`) - 30 * DAY_MS));
  const low = rows.reduce((a, b) => (b.price < a.price ? b : a));
  const high = rows.reduce((a, b) => (b.price > a.price ? b : a));
  return {
    store: latest.store,
    productId: latest.product_id,
    name: latest.name,
    barcode: latest.barcode,
    priceBasis: latest.price_basis,
    current: { price: latest.price, day: latest.day, ...(latest.day !== today ? { stale: true } : {}), ...(latest.promotion ? { promotion: latest.promotion } : {}) },
    lowest: { price: low.price, day: low.day },
    highest: { price: high.price, day: high.day },
    daysSeen: rows.length,
    usualDays: before.length,
    ...(usual != null ? { usualPrice: usual, vsUsual: round(latest.price - usual), isLowestSeen: latest.price <= Math.min(...prices) } : {}),
    ...(monthAgo ? { change30Days: round(latest.price - monthAgo.price) } : {}),
    series,
  };
}

export const PRICE_HISTORY_TOOL = {
  name: 'price_history',
  title: 'Price history',
  description:
    'Show daily prices, extremes, the median before the latest day and the 30-day change in Shufersal and Rami Levy. ' +
    'A negative vsUsual means the latest price is below the median. Report usualDays and avoid inferring a genuine discount from a short history. ' +
    'Give a barcode (every store), a store and productId, or a saved preference name. ' +
    'History uses live search observations and a daily check of saved preferences. Each selected account has its own history.',
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: 'object',
    properties: {
      barcode: { type: 'string', description: 'Exact product barcode from search results' },
      store: { type: 'string', enum: ['shufersal', 'rami-levy'] },
      productId: { type: 'string', description: 'A product id from search results, with its store' },
      preference: { type: 'string', description: 'A saved household preference name' },
      days: { type: 'integer', minimum: 1, maximum: 365, default: 90 },
    },
    additionalProperties: false,
  },
};

export async function priceHistory(history, args = {}, { preferences = null, findIds = null } = {}) {
  const days = Number.isInteger(args.days) ? Math.min(Math.max(args.days, 1), 365) : 90;
  let barcode = args.barcode ? barcodeOf(args.barcode) : null;
  if (args.barcode && !barcode) throw new StoreError(`${args.barcode} is not a retail barcode`, 'INVALID_ARGUMENT');
  const targets = [];
  if (args.preference) {
    const saved = preferences?.get(args.preference);
    if (!saved) throw new StoreError(`no saved preference named ${JSON.stringify(args.preference)}`, 'NOT_FOUND');
    if (saved.barcode) barcode = saved.barcode;
    else if (findIds) targets.push(...(await findIds(saved.query)));
  }
  let rows = [];
  if (barcode) rows = await history.rows({ barcode, days });
  else if (args.store && args.productId) rows = await history.rows({ store: args.store, productId: String(args.productId), days });
  else if (targets.length) for (const t of targets) rows.push(...(await history.rows({ ...t, days })));
  else throw new StoreError('give a barcode, a store and productId, or a preference', 'INVALID_ARGUMENT');

  const today = dayOf(history.now());
  const groups = new Map();
  for (const r of rows) {
    const key = `${r.store}|${r.product_id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const products = [...groups.values()].map((g) => summarize(g, today));
  return {
    ...(barcode ? { barcode } : {}),
    days,
    products,
    ...(products.length ? {} : { note: 'No prices recorded yet for this product. History starts when it is searched through this server or saved as a preference.' }),
  };
}

/** Searches every saved preference once a day so the products the household buys build a history. */
export function startTracker({ preferences, stores, search, intervalMs = DAY_MS, firstDelayMs = 60_000, log = () => {} }) {
  const run = async () => {
    const queries = [...new Set(preferences.list().map((p) => p.barcode ?? p.query).filter(Boolean))];
    let done = 0;
    for (const q of queries) {
      for (const store of stores) {
        try {
          await search(store, q);
          done += 1;
        } catch (error) {
          log(`price tracker: ${store.id} "${q}": ${error.message}`);
        }
      }
    }
    if (queries.length) log(`price tracker: ${done} searches for ${queries.length} preferences`);
  };
  const first = setTimeout(run, firstDelayMs);
  const timer = setInterval(run, intervalMs);
  first.unref?.();
  timer.unref?.();
  return { run, stop: () => { clearTimeout(first); clearInterval(timer); } };
}
