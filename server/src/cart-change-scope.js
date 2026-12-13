import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { StoreError } from './normalize.js';

// Each resident adapter has a private, replaceable generation. bindings.use
// creates wrappers on each call but retains the adapter until it is retired.
const generations = new WeakMap();
const execution = new AsyncLocalStorage();

// Only this local exception proves that the client never dispatched a call.
export class CartDispatchBlocked extends StoreError {}

export function cartGeneration(store) {
  const previous = generations.get(store);
  if (previous && previous.cacheKey === store.cacheKey && previous.client === store.client &&
    previous.account === store.storeAccountId) return previous.id;
  const id = randomBytes(32).toString('hex');
  generations.set(store, { id, cacheKey: store.cacheKey, account: store.storeAccountId, client: store.client });
  return id;
}

export function withCartGeneration(store, generation, run, inTime) {
  if (generation === undefined) return run();
  return execution.run({ store, generation, inTime }, run);
}

// Recheck after connecting, immediately before dispatching each adapter call.
// This also covers an internal set_quantity following an existing cart line.
export function checkCartGeneration(store) {
  const current = execution.getStore();
  if (current && (store !== current.store || current.generation !== cartGeneration(store) || current.inTime?.() === false)) {
    throw new CartDispatchBlocked('The cart connection changed. Prepare a new plan.', 'ACCOUNT_BINDING_MISMATCH');
  }
}
