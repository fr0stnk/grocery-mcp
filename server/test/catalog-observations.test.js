import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { compareBasket } from '../src/basket.js';
import { SearchCache } from '../src/cache.js';
import { LOOKUP_VERSION, lookupScope, peerCacheKey, remoteSearch } from '../src/catalog-lookup.js';
import { createPiPeerDispatcher, createSentinelPeerDispatcher } from '../src/cutover.js';
import { migrate } from '../src/db/database.js';
import { ensureEnvironmentStoreAccount, ensureLocalOwner } from '../src/db/people.js';
import { createStoreSelections } from '../src/db/store-access.js';
import { dayOf, PriceHistory } from '../src/history.js';
import { addBasketToCart } from '../src/order.js';
import { createPiStoreRouter } from '../src/pi-store-routing.js';
import { recordSearchesWith, searchAllStores, searchCache, searchStore, storeSearchPrefix } from '../src/search.js';
import { createSentinelStoreRouter } from '../src/sentinel-store-routing.js';
import { bindingOf, routeError, STORE_ROUTING_VERSION } from '../src/store-routing-contract.js';

const store = 'rami-levy';
const query = '7290004131074';
const start = Date.parse('2026-12-01T21:50:00Z');
const iso = time => new Date(time).toISOString();
const product = price => ({ store, productId: '101', barcode: query, name: 'חלב', price, priceBasis: 'unit', inStock: true });
const match = item => item.productId === '101';
const catalog = (search, cacheKey = 'fixture') => ({ id: store, label: 'Fixture', search, cacheKey });
const observed = (time, fields = {}) => ({ value: [product(10)], fetchedAt: iso(time), cached: false, stale: false, ...fields });

test('a routed catalog keeps the observation across midnight, cache refills and a failed refresh', async t => {
  let now = start;
  const previous = searchCache.now;
  searchCache.now = () => now;
  const history = new PriceHistory(':memory:', { now: () => now });
  const writes = [];
  recordSearchesWith((items, observation) => {
    writes.push(history.record(items, observation));
    return writes.at(-1);
  });
  t.after(() => {
    recordSearchesWith(null);
    history.close();
    searchCache.clear();
    searchCache.now = previous;
  });

  let calls = 0;
  let outage = false;
  const lower = catalog({ maxLimit: 20, run: async () => {
    calls++;
    if (outage) throw new Error('sensitive fixture failure');
    return [product(10)];
  } }, 'fixture-branch');
  const binding = { ...bindingOf({ id: 'fixture', ownerId: 'reader', store }), explicit: false, write: false };
  const request = { op: 'lookup', routingVersion: STORE_ROUTING_VERSION, bindings: [binding], accountId: binding.id,
    principal: { userId: 'reader', role: 'owner' }, store, query };
  const route = createPiStoreRouter({ bindings: { use: (_, fn) => fn({ store: lower, legacy: true }) } });
  const versioned = { ...request, lookupVersion: LOOKUP_VERSION, lookupScope: lookupScope(lower) };
  const upper = catalog(remoteSearch(() => route(versioned)), peerCacheKey({ ...binding, lookupScope: versioned.lookupScope }));
  const cache = new SearchCache({ now: () => now });
  const search = () => searchAllStores([upper], { query }, { cache });

  const [first, concurrent] = await Promise.all([search(), search()]);
  assert.equal(first.stores[store].fetchedAt, iso(start));
  assert.equal(concurrent.stores[store].cached, true);
  assert.deepEqual(await route(request), [product(10)], 'the old reader still gets an array');
  assert.equal(calls, 1);
  assert.equal(writes.length, 1);

  now += 12 * 60_000;
  assert.notEqual(dayOf(now), dayOf(start));
  cache.clear();
  const refill = await search();
  assert.deepEqual(refill.stores[store], { ok: true, count: 1, fetchedAt: iso(start), cached: true });
  assert.equal(calls, 1);

  now += 4 * 60_000;
  outage = true;
  for (let i = 0; i < 2; ++i) {
    const status = (await search()).stores[store];
    assert.equal(status.stale, true);
    assert.equal(status.fetchedAt, iso(start));
    assert.doesNotMatch(JSON.stringify(status), /sensitive/);
    assert.equal(cache.findFresh(match, storeSearchPrefix(upper)), null);
  }
  assert.equal(calls, 3, 'neither cache restarts the TTL or turns stale prices fresh');
  assert.deepEqual(await route(versioned), observed(start, { stale: true, cached: true }));
  assert.equal(writes.length, 1);
  await Promise.all(writes);
  const rows = await history.rows({ store, productId: '101', days: 3 });
  assert.deepEqual(rows.map(row => [row.day, row.seen_at]), [[dayOf(start), iso(start)]]);

  now += 86_400_000;
  const expired = await search();
  assert.equal(expired.stores[store].ok, false);
  assert.doesNotMatch(JSON.stringify(expired), /sensitive/);
  lower.cacheKey = 'replacement-branch';
  assert.notEqual(lookupScope(lower), versioned.lookupScope);
  await assert.rejects(route(versioned), { code: 'ACCOUNT_UNAVAILABLE' });
});

test('unknown or invalid observation times stay stale, with no history or fresh cache entry', async t => {
  const writes = [];
  recordSearchesWith(items => writes.push(items));
  t.after(() => recordSearchesWith(null));
  const cache = new SearchCache({ now: () => start });
  const replies = [
    [product(8)], observed(start, { fetchedAt: undefined }), observed(start, { fetchedAt: 'invalid' }),
    observed(start + 1), observed(start, { cached: undefined }), observed(start, { stale: 'false' }),
  ];
  const upstream = catalog(remoteSearch(() => replies.shift()));
  const count = replies.length;
  for (let n = 0; n < count; ++n) {
    const hit = await searchStore(upstream, query, { cache });
    assert.equal(hit.stale, true);
    assert.equal(hit.fetchedAt, null);
    assert.equal(hit.cached, true);
    assert.equal(cache.findFresh(match, storeSearchPrefix(upstream)), null);
  }
  assert.deepEqual(replies, []);
  assert.deepEqual(writes, []);
  await assert.rejects(searchStore(upstream, query, { cache }), /Invalid catalog lookup/);

  const mixed = catalog(remoteSearch(q => q === query ? [product(8)] : observed(start)));
  const basket = await compareBasket([mixed], { items: [{ barcode: query }, { query: 'חלב' }] }, { cache });
  assert.equal(basket.stores[store].fetchedAt, null);
  assert.equal(basket.stores[store].stale, true);
  assert.ok(basket.notes.some(note => note.includes('time is unknown')));
});

test('a stale source cannot be revived by a cache hit and authorization failure rules out fallback', async () => {
  let now = start;
  const cache = new SearchCache({ now: () => now });
  const replies = [
    observed(start, { stale: true, error: 'sensitive text' }),
    observed(start, { cached: true }),
    observed(start + 1),
  ];
  const upstream = catalog(remoteSearch(() => {
    if (replies.length) return replies.shift();
    throw Object.assign(new Error('private failure'), { code: 'FORBIDDEN', storeAccountId: 'another-account' });
  }, 'current-account'));
  const read = () => searchStore(upstream, query, { cache });
  assert.equal((await read()).stale, true);
  assert.equal((await read()).stale, true);
  now++;
  assert.equal((await read()).stale, undefined);
  upstream.verifySearch = () => { throw routeError('FORBIDDEN'); };
  await assert.rejects(read(), { code: 'FORBIDDEN' });
  delete upstream.verifySearch;
  now += 16 * 60_000;
  await assert.rejects(read(), error => error.code === 'FORBIDDEN' && error.storeAccountId === 'current-account' && !error.message.includes('private'));
});

test('stale and undated catalog fallbacks never authorize an addition in either store', async () => {
  for (const id of ['shufersal', 'rami-levy']) {
    const productId = id === 'shufersal' ? 'P_101' : '101';
    const value = [{ ...product(10), store: id, productId }];
    let now = start;
    const cache = new SearchCache({ now: () => now });
    let writes = 0;
    let fail = false;
    const shop = { id, label: id, search: { maxLimit: 20, run: async () => {
      if (fail) throw new Error('offline');
      return value;
    } }, callTool: async () => { writes++; throw new Error('unexpected write'); } };
    const refused = async () => {
      for (const dry_run of [true, false]) {
        const result = await addBasketToCart([shop], { store: id, items: [{ productId, name: '101' }], dry_run }, { cache });
        assert.equal(result.complete, false);
        assert.equal(result.results[0].code, 'STORE_UNAVAILABLE');
        assert.equal(writes, 0);
      }
    };
    await searchStore(shop, '101', { cache });
    now += 16 * 60_000;
    fail = true;
    await refused();
    for (const reply of [value, observed(now, { value, fetchedAt: 'invalid' }), observed(now, { value, stale: true })]) {
      cache.clear();
      shop.search = remoteSearch(async () => reply);
      await refused();
    }
  }
});

test('revoking a selection while a lookup is in flight prevents disclosure and history writes', async t => {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  const principal = { userId: 'fixture-reader', role: 'viewer' };
  const account = ensureEnvironmentStoreAccount(db, store, ensureLocalOwner(db, {}).id);
  db.prepare('INSERT INTO users (id, idp_sub, created_at) VALUES (?, ?, ?)').run(principal.userId, 'fixture', iso(start));
  db.prepare('INSERT INTO store_access (user_id, store_account_id, role, created_at) VALUES (?, ?, ?, ?)')
    .run(principal.userId, account.id, 'viewer', iso(start));
  createStoreSelections(db).choose(principal.userId, account.id, store);
  const history = new PriceHistory(undefined, { db });
  const writes = [];
  recordSearchesWith(items => writes.push(items));
  t.after(() => {
    recordSearchesWith(null);
    searchCache.clear();
    db.close();
  });
  let lookups = 0;
  const route = createSentinelStoreRouter({ db, history, requestPi: async ({ op, bindings }) => {
    if (op === 'account_bindings') return { routingVersion: STORE_ROUTING_VERSION, legacy: [] };
    if (op === 'list') return { routingVersion: STORE_ROUTING_VERSION, accounts: [{ binding: bindings[0], lookupScope: 'active' }] };
    if (op === 'lookup') {
      lookups++;
      db.prepare('DELETE FROM store_access WHERE user_id=?').run(principal.userId);
      return observed(Date.now());
    }
    throw routeError('ACCOUNT_UNAVAILABLE', account.id);
  } });
  const search = () => route(principal, { name: 'search_all_stores', arguments: { stores: [store], query } });
  await assert.rejects(search(), { code: 'FORBIDDEN' });
  await assert.rejects(search(), { code: 'FORBIDDEN' });
  assert.equal(lookups, 1);
  assert.deepEqual(writes, []);
});

test('legacy catalog routing checks a revoked grant before recording and returning a lookup', async t => {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  const principal = { userId: ensureLocalOwner(db, {}).id, role: 'owner' };
  const account = ensureEnvironmentStoreAccount(db, store, principal.userId);
  const history = new PriceHistory(undefined, { db });
  const writes = [];
  recordSearchesWith(items => writes.push(items));
  t.after(() => {
    recordSearchesWith(null);
    searchCache.clear();
    db.close();
  });
  const shop = { ...catalog({ maxLimit: 20, run: async () => [product(10)] }), tools: [], storeAccountId: account.id };
  const pi = createPiPeerDispatcher({ db, stores: [shop] });
  let lookups = 0;
  const dispatch = createSentinelPeerDispatcher({ db, history, requestPi: async request => {
    const response = await pi(request);
    if (request.op === 'lookup') {
      lookups++;
      db.prepare('DELETE FROM store_access WHERE user_id=?').run(principal.userId);
    }
    return response;
  } });
  const search = () => dispatch({ op: 'call', principal, params: { name: 'search_all_stores', arguments: { stores: [store], query } } });
  await assert.rejects(search(), { code: 'FORBIDDEN' });
  await assert.rejects(search(), { code: 'FORBIDDEN' });
  assert.equal(lookups, 1);
  assert.deepEqual(writes, []);
});

test('preview chooses the newest applicable observation and refetches a tie with conflicting prices', async () => {
  let now = start;
  const cache = new SearchCache({ now: () => now });
  let price = 10;
  const adapter = { maxLimit: 20, run: async () => [product(price)] };
  const shop = catalog(adapter, 'branch-A');
  const other = catalog(adapter, 'branch-B');
  const prefix = storeSearchPrefix(shop);
  const preview = () => addBasketToCart([shop], { store, items: [{ productId: '101', price: 12 }], dry_run: true }, { cache });
  await searchStore(shop, 'חלב', { cache });
  now += 1000;
  price = 12;
  await searchStore(shop, query, { cache });
  const late = catalog(remoteSearch(() => observed(start, { cached: true })), shop.cacheKey);
  await searchStore(late, 'older', { cache });
  price = 15;
  await searchStore(other, query, { cache });
  const line = (await preview()).results[0];
  assert.equal(line.price, 12);
  assert.equal(line.priceChanged, undefined);
  assert.equal(cache.findFresh(match, prefix).fetchedAt, iso(now));

  await searchStore(shop, 'conflict', { cache });
  assert.equal(cache.findFresh(match, prefix), null);
  assert.equal(cache.findFresh(match, prefix), null, 'an older list cannot take the place of a disputed price');
  assert.equal(cache.findFresh(match, storeSearchPrefix(other)).item.price, 15);
  now++;
  price = 14;
  assert.equal((await searchStore(shop, query, { cache })).value[0].price, 14);
});
