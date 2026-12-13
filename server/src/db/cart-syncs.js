import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { recordCartRequestOutcome } from '../mcp-request-log.js';
import { StoreError } from '../normalize.js';
import { describeRamiWrite } from '../rami-cart-confirmation.js';

const now = () => new Date().toISOString();
export const cartJournalUnavailable = () => new StoreError(
  'The Rami Levy cart journal is unavailable. Try again when it is available.', 'CART_SYNC_UNAVAILABLE', { retryable: true });
const inProgress = () => new StoreError('A Rami Levy cart change is still running. Retry the same operation with the same key, if supplied.', 'CART_SYNC_IN_PROGRESS', { retryable: true });
const unknown = () => new StoreError('Rami Levy may have applied this change. Inspect the cart in the store before making a new change. This request will not be sent again with the same key.', 'CART_SYNC_UNKNOWN');

export function cartErrorResult(error) {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: {
    code: error.code ?? 'INTERNAL_ERROR', message: error.message, retryable: Boolean(error.retryable),
      ...(error.storeAccountId && { storeAccountId: error.storeAccountId }),
  } }) }] };
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
}

function requestHash(operation, args) {
  return crypto.createHash('sha256').update(JSON.stringify(stable([operation, args]))).digest('hex');
}

function acquire(file, accountId) {
  const digest = crypto.createHash('sha256').update(accountId).digest('hex');
  const dir = `${fs.realpathSync(file)}.cart-locks`;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'linux') {
    const fd = fs.openSync(path.join(dir, `${digest}.lock`), 'a', 0o600);
    try {
      // flock(2) locks the open file description shared with fd 3. The
      // combined process retains that lock after the helper exits.
      const lock = spawnSync('flock', ['-n', '-x', '-E', '75', '3'], {
        stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 3000,
      });
      if (lock.status === 75) throw inProgress();
      if (lock.status !== 0) throw cartJournalUnavailable();
      return () => fs.closeSync(fd);
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }
  const gate = new DatabaseSync(path.join(dir, `${digest}.db`));
  try {
    // Hold an exclusive transaction on this empty gate database. The cart
    // journal lives in a separate database and commits each update immediately.
    gate.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
    return () => gate.close();
  } catch (error) {
    gate.close();
    if ([5, 6].includes(error.errcode)) throw inProgress();
    throw error;
  }
}

function possiblyApplied(upstream) {
  if (upstream?.ok === true) return false;
  const explicitlyRefused = upstream && ['auth_expired', 'not_found', 'rejected'].includes(upstream.reason) &&
    [400, 401, 403, 404, 422].includes(upstream.status);
  return !explicitlyRefused;
}

const withBody = (result, body) => ({ ...result, content: [{ type: 'text', text: JSON.stringify(body) }] });
function unknownResult(operation, args, preparation, sent) {
  const result = cartErrorResult(unknown());
  const basket = operation === 'add_basket_to_cart';
  const body = JSON.parse(result.content[0].text);
  const results = basket ? preparation ?? args.items.map(({ productId, quantity }) => ({ productId, quantity })) : undefined;
  return withBody(result, describeRamiWrite({ ...body, ...(results && { requested: results.length, results }) }, operation, args, { sent }));
}

export function createCartJournal(db, file) {
  function cached(row, hash, operation, args, started) {
    if (!row) return null;
    if (row.request_hash !== hash) throw new StoreError('The idempotency key was already used for a different Rami Levy cart request.', 'IDEMPOTENCY_KEY_CONFLICT');
    if (row.status === 'in_progress') return null;
    const { response, accepted = [], evidence = {} } = storage(() => JSON.parse(row.result));
    const body = response && storage(() => JSON.parse(response.content[0].text));
    const legacySuccess = !body?.verification && (row.status === 'completed' || row.status === 'partial' || (row.status === 'legacy' && !response?.isError));
    const result = (row.status === 'unknown' && !body?.verification) || !response ? unknownResult(operation, args) :
      legacySuccess ? withBody(response, describeRamiWrite(body, operation, args, {
      legacy: true, acknowledged: new Set(accepted.map(line => line.productId)),
    })) : response;
    recordCartRequestOutcome({ ...evidence, operation, args, operationId: row.id, duration: performance.now() - started, replay: true,
      outcome: legacySuccess ? 'legacy_unverified' : row.status === 'unknown' ? 'unknown' : body?.verification ?? row.status,
      body: result === response ? body : JSON.parse(result.content[0].text) });
    return result;
  }

  function storage(fn) {
    try {
      return fn();
    } catch {
      throw cartJournalUnavailable();
    }
  }
  const find = (accountId, key) => key === null ? null : storage(() =>
    db.prepare('SELECT * FROM cart_syncs WHERE store_account_id = ? AND idempotency_key = ?').get(accountId, key));

  return {
    async run({ accountId, userId, operation, key, args }, execute) {
      const started = performance.now();
      if (!accountId) throw cartJournalUnavailable();
      const hash = key === null ? null : requestHash(operation, args);
      const replay = cached(find(accountId, key), hash, operation, args, started);
      if (replay) return replay;
      let release;
      try {
        release = acquire(file, accountId);
      } catch (error) {
        if (error.code !== 'CART_SYNC_IN_PROGRESS') throw cartJournalUnavailable();
        const completed = cached(find(accountId, key), hash, operation, args, started);
        if (completed) return completed;
        throw error;
      }
      try {
        const id = crypto.randomUUID();
        storage(() => db.prepare(`UPDATE cart_syncs SET status = 'unknown', finished_at = ?, error = 'CART_SYNC_UNKNOWN'
          WHERE store_account_id = ? AND status = 'in_progress'`).run(now(), accountId));
        const recovered = cached(find(accountId, key), hash, operation, args, started);
        if (recovered) return recovered;
        storage(() => db.prepare(`INSERT INTO cart_syncs (id, store_account_id, user_id, actor_user_id, at, operation, idempotency_key, request_hash, result, status)
          VALUES (?, ?, (SELECT id FROM users WHERE id = ?), ?, ?, ?, ?, ?, '{}', 'in_progress')`)
          .run(id, accountId, userId ?? null, userId ?? null, now(), operation, key, hash));

        let attempted = false;
        let upstream;
        let sent;
        let serialized;
        let confirmation;
        let preparation;
        const accepted = [];
        const rejected = [];
        const observeSync = async (items, send, observation, checked) => {
          attempted = true;
          sent = new Map(Object.entries(items).map(([id, qty]) => [id, Number(qty)]));
          serialized = new Map(Object.entries(items).map(([id, qty]) => [id, String(qty)]));
          confirmation = observation;
          preparation = checked;
          upstream = await send();
          if (upstream?.ok) {
            const ids = new Set(upstream.acceptedIds);
            for (const [productId, quantity] of Object.entries(items)) {
              (ids.has(productId) ? accepted : rejected).push({ productId, quantity: Number(quantity) });
            }
          }
          return upstream;
        };

        let response;
        let status;
        let errorCode;
        let serverTotal;
        try {
          response = await execute(observeSync);
          const body = JSON.parse(response.content[0].text);
          if (attempted && (possiblyApplied(upstream) || body.reason === 'network_error' || body.reason === 'internal_error')) {
            throw unknown();
          }
          const verified = upstream?.ok ? describeRamiWrite(body, operation, args, {
            sent, ...confirmation, writeSubtotal: upstream.serverTotal, acknowledged: new Set(upstream.acceptedIds),
          }) : body;
          if (upstream?.ok) response = withBody(response, verified);
          status = verified.verification === 'partial' ? 'partial' : upstream?.ok ? 'completed' : 'no_write';
          errorCode = verified.verificationCode ?? body.error?.code ?? body.reason ?? null;
          serverTotal = verified.serverTotal ?? null;
        } catch (error) {
          const uncertain = attempted && (upstream?.ok || possiblyApplied(upstream));
          const safe = uncertain ? unknown() : new StoreError('Rami Levy did not apply this cart request.', error.code ?? 'CART_SYNC_NOT_SENT');
          response = uncertain ? unknownResult(operation, args, preparation, sent) : cartErrorResult(safe);
          status = uncertain ? 'unknown' : 'no_write';
          errorCode = safe.code;
          serverTotal = null;
        }
        const resultBody = JSON.parse(response.content[0].text);
        const writeOutcome = status === 'unknown' ? 'unconfirmed' : upstream?.ok ? 'acknowledged' : 'not_applied';
        const evidence = { writeOutcome, upstream: { status: upstream?.status, reason: upstream?.reason },
          serialized: Object.fromEntries((resultBody.results ?? []).slice(0, 100).filter(line => /^[0-9]{1,20}$/.test(line.productId) &&
            /^\d{1,12}(?:\.\d{1,2})?$/.test(serialized?.get(line.productId) ?? ''))
            .map(line => [line.productId, serialized.get(line.productId)])) };
        try {
          const updated = db.prepare(`UPDATE cart_syncs SET result = ?, finished_at = ?, status = ?, server_total = ?, error = ? WHERE id = ?`)
            .run(JSON.stringify({ response, accepted, rejected, evidence }), now(), status, serverTotal, errorCode, id);
          if (updated.changes !== 1) throw cartJournalUnavailable();
        } catch {
          // Leave the original row reserved if the database cannot record the outcome.
          throw attempted ? unknown() : cartJournalUnavailable();
        }
        recordCartRequestOutcome({ ...evidence, operation, args, operationId: id, duration: performance.now() - started, replay: false,
          outcome: status === 'unknown' ? status : resultBody.verification ?? status, body: resultBody });
        return response;
      } finally {
        release();
      }
    },
  };
}
