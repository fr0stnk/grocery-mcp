import { DatabaseSync } from 'node:sqlite';
import { STORE_DEFS } from '../../src/config.js';
import { transaction } from '../../src/db/database.js';

export const rami = 'rami-levy';
export const shuf = 'shufersal';
export const products = {
  X: { productId: '990000001', name: 'חלב', price: 6 },
  Y: { productId: '990000004', name: 'לחם', price: 5 },
};
export const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

function cartState(db) {
  return {
    cart: Object.fromEntries(db.prepare('SELECT id, qty FROM fixture_cart ORDER BY id').all().map(({ id, qty }) => [id, qty])),
    writes: db.prepare('SELECT writes FROM fixture_count').get().writes,
  };
}

export function seedCart(file, sku, qty) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS fixture_cart (id TEXT PRIMARY KEY, qty INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS fixture_count (writes INTEGER NOT NULL);`);
    if (!db.prepare('SELECT 1 FROM fixture_count').get()) {
      db.prepare('INSERT INTO fixture_count VALUES (0)').run();
      db.prepare('INSERT INTO fixture_cart VALUES (?, ?)').run(sku, qty);
    }
  } finally { db.close(); }
}

export function snapshot(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return cartState(db); } finally { db.close(); }
}

export function fixtureAdapter(env, events, { priceDelta = 0 } = {}) {
  const id = env.GROCERY_STORES;
  const def = STORE_DEFS[id];
  const ram = id === rami;
  const toolNames = ram ? ['rami_levy_view_cart', 'rami_levy_check_status', 'rami_levy_remove_item', 'rami_levy_add_item'] :
    ['status', 'view_cart', 'get_order', 'list_orders', 'add_to_cart', 'login_with_password'];
  const tools = toolNames.map(name => ({ name, inputSchema: { type: 'object', additionalProperties: false },
    ...(!ram && ['status', 'view_cart', 'get_order', 'list_orders'].includes(name) && { annotations: { readOnlyHint: true } }) }));
  const store = { id, label: def.label, env, annotations: def.annotations,
    exposedName: name => name.startsWith(def.toolPrefix) ? name : def.toolPrefix + name,
    client: null, tools: null,
    async listTools() {
      events.push([store.storeAccountId, 'list']);
      store.client = true;
      store.tools = tools;
      return tools;
    },
    async close() { store.client = null; store.tools = null; events.push([store.storeAccountId, 'close']); },
    search: { maxLimit: 20, async run({ query }) {
      events.push([store.storeAccountId, 'search']);
      if (!ram && env.SHUFERSAL_PASSWORD) events.push([store.storeAccountId, 'legacy-password-fallback']);
      const items = ram ? Object.values(products) : [{ ...products.X, productId: 'P_990000001', brand: 'Fixture' }];
      return items.filter(item => item.name === query || item.productId === query)
        .map(item => ({ ...item, price: item.price + priceDelta, store: id, inStock: true, priceBasis: 'unit' }));
    } },
    async callTool(name) {
      events.push([store.storeAccountId, name]);
      if (ram && name === 'rami_levy_view_cart') return text(snapshot(env.RAMI_LEVY_DB_PATH));
      if (name === 'get_order') return text({ order: { code: 'fixture' }, items: [{ name: products.X.name, code: 'P_990000001', quantity: 1 }] });
      if (name === 'list_orders') return text({ orders: [{ code: 'fixture' }] });
      if (!ram && name === 'view_cart') return text({ cart: { 'SHUF-FIXTURE': 4 } });
      return text(ram ? { ok: true } : { signedIn: Boolean(env.SHUFERSAL_PASSWORD) });
    },
  };
  return store;
}

export async function cartExecutor(store, operation, args, observeSync) {
  const db = new DatabaseSync(store.env.RAMI_LEVY_DB_PATH);
  try {
    const desired = cartState(db).cart;
    if (operation === 'rami_levy_remove_item') delete desired[args.productId];
    else for (const { productId, qty } of args.items ?? [args]) desired[productId] = (desired[productId] ?? 0) + qty;
    return text(await observeSync(desired, async () => {
      transaction(db, () => {
        db.exec('UPDATE fixture_count SET writes=writes+1; DELETE FROM fixture_cart');
        const insert = db.prepare('INSERT INTO fixture_cart VALUES (?, ?)');
        for (const [id, qty] of Object.entries(desired)) insert.run(id, qty);
      });
      return { ok: true, acceptedIds: Object.keys(desired), serverTotal: Object.values(desired).reduce((sum, qty) => sum + qty, 0) * 6 };
    }));
  } finally { db.close(); }
}
