import { isIPv4 } from 'node:net';
import { LOOKUP_HEADER, LOOKUP_VERSION } from './catalog-lookup.js';
import { STORE_DEFS } from './config.js';

export const CATALOG_STORES = Object.keys(STORE_DEFS);
export const CATALOG_PATH = '/catalog/v1';
export const MAX_BATCH = 16;
export const MAX_BODY = 16_384;
export const MAX_QUERY = 256;

export function tailnetAddress(value) {
  const octet = Number(value?.split('.')[1]);
  if (!isIPv4(value ?? '') || !value.startsWith('100.') || octet < 64 || octet > 127) {
    throw new Error('Expected a Tailscale IPv4 address');
  }
  return value;
}

export function listenPort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Expected a port between 1024 and 65535');
  return port;
}

export function validBatch(ops) {
  return Array.isArray(ops) && ops.length > 0 && ops.length <= MAX_BATCH && ops.every(op => {
    if (!op || typeof op !== 'object' || Array.isArray(op)) return false;
    const size = Object.keys(op).length;
    if (op.kind === 'health' || op.kind === 'accounts') return size === 1;
    if (!CATALOG_STORES.includes(op.store)) return false;
    if (op.kind === 'delivery') return size === 2;
    return op.kind === 'lookup' && size === 3 && typeof op.query === 'string' && Boolean(op.query.trim()) && op.query.length <= MAX_QUERY;
  });
}

export function createCatalogClient(url, { fetcher = fetch } = {}) {
  let connected = false;
  const pending = [];
  let flushing = 0;
  let timer;
  const unavailable = () => new Error('Pi catalog gateway unavailable');

  async function exchange(ops, timeout) {
    const res = await fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [LOOKUP_HEADER]: String(LOOKUP_VERSION) },
      body: JSON.stringify(ops),
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });
    if (!res.ok) throw unavailable();
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length !== ops.length || !rows.every(row => typeof row?.ok === 'boolean')) throw unavailable();
    return rows;
  }

  function schedule() {
    if (pending.length && flushing < 2) timer ??= setTimeout(flush, 5);
  }

  async function flush() {
    timer = undefined;
    ++flushing;
    const batch = pending.splice(0, MAX_BATCH);
    schedule();
    try {
      const rows = await exchange(batch.map(({ op }) => op), 39_000);
      connected = true;
      rows.forEach((row, i) => {
        if (row.ok) batch[i].resolve(row.value);
        else batch[i].reject(new Error('Store operation unavailable on Pi'));
      });
    } catch {
      connected = false;
      batch.forEach(({ reject }) => reject(unavailable()));
    } finally {
      --flushing;
      schedule();
    }
  }

  return {
    get connected() { return connected; },
    request(op) {
      if (!validBatch([op])) return Promise.reject(new Error('Invalid catalog operation'));
      if (pending.length >= 4 * MAX_BATCH) return Promise.reject(new Error('Pi catalog queue is full'));
      return new Promise((resolve, reject) => {
        pending.push({ op, resolve, reject });
        schedule();
      });
    },
    async health() {
      try {
        const [row] = await exchange([{ kind: 'health' }], 2_500);
        connected = row.ok && row.value?.upstream === true;
        return { reachable: true, ...(row.ok ? row.value : { upstream: false }) };
      } catch {
        connected = false;
        return { reachable: false, upstream: false };
      }
    },
  };
}
