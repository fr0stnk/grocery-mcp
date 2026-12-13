import { isDeepStrictEqual } from 'node:util';

/**
 * In-memory cache for store searches. Results younger than `ttlMs` are reused,
 * empty ones only for `emptyTtlMs`: a store under load answers some searches
 * with nothing, and that must not hide its products for long. An empty answer
 * where results were found before keeps the earlier results, marked stale.
 * When a fresh fetch fails, results up to `staleMs` old are returned and
 * marked stale instead of failing. Concurrent loads of one key share a fetch.
 */
export class SearchCache {
  constructor({ ttlMs = 15 * 60_000, emptyTtlMs = 60_000, staleMs = 24 * 60 * 60_000, maxEntries = 2000, now = () => Date.now() } = {}) {
    Object.assign(this, { ttlMs, emptyTtlMs, staleMs, maxEntries, now });
    this.entries = new Map();
    this.pending = new Map();
  }

  /** A remote load supplies its own observation time. Only a local load starts a new clock. */
  async get(key, load, { remote = false } = {}) {
    const entry = this.entries.get(key);
    if (entry && this.#fresh(entry, this.now())) return { ...entry, cached: true };
    const pending = this.pending.get(key);
    if (pending) return { ...await pending, cached: true };
    const loading = this.#load(entry, key, load, remote).finally(() => this.pending.delete(key));
    this.pending.set(key, loading);
    return loading;
  }

  async #load(entry, key, load, remote) {
    try {
      const result = await load();
      const now = this.now();
      const hit = remote ? remoteHit(result, now) : { value: result, fetchedAt: new Date(now).toISOString(), cached: false };
      if (entry && isEmpty(hit.value) && !isEmpty(entry.value) && this.#canKeep(entry, now)) {
        return { ...entry, cached: true, stale: true, error: 'the store returned no results this time' };
      }
      if (remote) {
        if (!hit.fetchedAt) return hit;
        if (this.#canKeep(entry, now) && (entry.fetchedAt > hit.fetchedAt || (entry.stale && entry.fetchedAt === hit.fetchedAt))) {
          return { ...entry, cached: true, stale: true };
        }
        if (!this.#canKeep(hit, now)) throw new Error('Catalog observation expired');
        if (!this.#fresh(hit, now)) Object.assign(hit, { stale: true, cached: true });
      }
      this.entries.delete(key);
      this.entries.set(key, hit);
      while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
      return hit;
    } catch (error) {
      if (!error?.storeAccountId && (!remote || error?.code === 'STORE_UNAVAILABLE') && this.#canKeep(entry, this.now())) {
        return { ...entry, cached: true, stale: true, error: error.message };
      }
      throw error;
    }
  }

  clear() {
    this.entries.clear();
  }

  /** Find the latest observation across queries in the same price context. */
  findFresh(match, prefix) {
    const now = this.now();
    let newest = null;
    const matches = new Set();
    let conflict = false;
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(prefix) || !Array.isArray(entry.value) || !this.#fresh(entry, now)) continue;
      for (const item of entry.value) {
        if (!match(item)) continue;
        matches.add(key);
        if (!newest || entry.fetchedAt > newest.fetchedAt) {
          newest = { item, fetchedAt: entry.fetchedAt };
          conflict = false;
        } else if (entry.fetchedAt === newest.fetchedAt && !isDeepStrictEqual(newest.item, item)) conflict = true;
      }
    }
    if (!conflict) return newest;
    // A follow-up lookup by name or code must actually refetch a conflicting result.
    for (const key of matches) this.entries.delete(key);
    return null;
  }

  #fresh(entry, now) {
    const age = now - Date.parse(entry.fetchedAt);
    const ttl = isEmpty(entry.value) ? Math.min(this.emptyTtlMs, this.ttlMs) : this.ttlMs;
    return !entry.stale && age >= 0 && age < ttl;
  }

  #canKeep(entry, now) {
    const age = now - Date.parse(entry?.fetchedAt);
    return age >= 0 && age < this.staleMs;
  }
}

function remoteHit(result, now) {
  const value = Array.isArray(result) ? result : result?.value;
  if (!Array.isArray(value)) throw new Error('Invalid catalog lookup');
  const { fetchedAt, cached, stale } = result;
  const time = typeof fetchedAt === 'string' ? Date.parse(fetchedAt) : NaN;
  if (!Number.isFinite(time) || time > now || new Date(time).toISOString() !== fetchedAt ||
      typeof cached !== 'boolean' || typeof stale !== 'boolean') {
    return { value, fetchedAt: null, cached: true, stale: true };
  }
  return { value, fetchedAt, cached, ...(stale && { stale: true }) };
}

const isEmpty = (value) => Array.isArray(value) && value.length === 0;

/** Runs at most `limit` tasks at once; tasks are functions returning promises. */
export function createLimiter(limit) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= limit || !queue.length) return;
    active += 1;
    const { task, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(task)
      .then(resolve, reject)
      .finally(() => {
        active -= 1;
        next();
      });
  };
  return (task) =>
    new Promise((resolve, reject) => {
      queue.push({ task, resolve, reject });
      next();
    });
}
