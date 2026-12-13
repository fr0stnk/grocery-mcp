import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { StoreError } from './normalize.js';
import { searchStore } from './search.js';
import { routeError, routingErrors } from './store-routing-contract.js';

export const LOOKUP_VERSION = 1;
export const LOOKUP_HEADER = 'x-grocery-lookup-version';

// Only the cache needs this generation. Never send account or adapter keys in its place.
const salt = randomBytes(32);
export function lookupScope(store) {
  return createHmac('sha256', salt).update(JSON.stringify([store.id, store.storeAccountId, store.cacheKey])).digest('hex');
}

export function peerCacheKey(account) {
  // Without a current generation only reuse results within this request.
  if (!account.lookupScope) return 'peer:' + randomUUID();
  return 'peer:' + lookupScope({ id: account.store, storeAccountId: account.revision ?? account.id, cacheKey: account.lookupScope });
}

/** Existing callers get the original array. Opted-in readers also get the source clock. */
export async function catalogLookup(store, { query, lookupVersion, lookupScope: expected }, options) {
  if (expected !== undefined && expected !== lookupScope(store)) throw routeError('ACCOUNT_UNAVAILABLE', store.storeAccountId);
  const hit = await searchStore(store, query, { ...options, record: false }).catch(() => {
    throw new StoreError('Store catalog unavailable', 'STORE_UNAVAILABLE');
  });
  if (lookupVersion !== LOOKUP_VERSION) return hit.value;
  return { value: hit.value, fetchedAt: hit.fetchedAt, cached: hit.cached, stale: hit.stale === true };
}

/** Only known routing errors have a public message. The store's original error stays local. */
export function remoteSearch(send, accountId) {
  return { maxLimit: 20, remote: true, run: async ({ query }) => {
    try {
      return await send(query);
    } catch (error) {
      if (Object.hasOwn(routingErrors, error?.code)) throw routeError(error.code, accountId);
      throw new StoreError('Store catalog unavailable', 'STORE_UNAVAILABLE');
    }
  } };
}
