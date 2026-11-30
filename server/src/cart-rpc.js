import { requestKey } from './cart-args.js';
import { StoreError } from './normalize.js';
import { ADD_BASKET_TOOL, parseCartRequest } from './order.js';

export const CART_PATH = '/cart/v1';
export const MAX_CART_BODY = 64 * 1024;

export const SENTINEL_ADD_BASKET_TOOL = {
  ...ADD_BASKET_TOOL,
  title: 'Add a basket to Rami Levy through Pi',
  description: 'Add items to the real Rami Levy cart through Pi. Pass productId and quantity for each offer, and include the offer name to help Pi verify it. ' +
    'A real addition requires idempotency_key. Retry an interrupted request with exactly the same arguments and key. ' +
    'A write without separate cart verification is unverified. Use a new key for an intentional addition or the rows marked safeToRetry. ' +
    'Use dry_run: true to preview. Confirm the items with the user. No order or payment is submitted.',
  inputSchema: {
    ...ADD_BASKET_TOOL.inputSchema,
    properties: {
      ...ADD_BASKET_TOOL.inputSchema.properties,
      store: { type: 'string', enum: ['rami-levy'] },
    },
    if: { required: ['dry_run'], properties: { dry_run: { const: true } } },
    else: { required: ['idempotency_key'] },
  },
};

const validObject = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => Object.hasOwn(keys, key));
const invalid = (message) => new StoreError(message, 'INVALID_ARGUMENT');

export function validateCartRpc(args) {
  const { properties } = SENTINEL_ADD_BASKET_TOOL.inputSchema;
  if (!validObject(args, properties) || args.store !== 'rami-levy') throw invalid('This cart endpoint only accepts Rami Levy additions');
  if (Object.hasOwn(args, 'dry_run') && typeof args.dry_run !== 'boolean') throw invalid('dry_run must be a boolean');
  if (!requestKey(args, true) && !args.dry_run) throw invalid('idempotency_key is required for a real addition through Sentinel');
  const items = parseCartRequest(args);
  if (!args.items.every((item, i) => (
    validObject(item, properties.items.items.properties) && items[i].productId.length <= 64 &&
    (!Object.hasOwn(item, 'quantity') || typeof item.quantity === 'number') &&
    (!Object.hasOwn(item, 'name') || typeof item.name === 'string') &&
    (!Object.hasOwn(item, 'price') || (Number.isFinite(item.price) && item.price >= 0))
  ))) throw invalid('Invalid cart item');
}

export function isCartToolResult(result) {
  if (!Array.isArray(result?.content) || result.content.length !== 1) return false;
  const [entry] = result.content;
  if (entry?.type !== 'text' || typeof entry.text !== 'string') return false;
  try {
    const body = JSON.parse(entry.text);
    return result.isError ? typeof body?.error?.code === 'string' : body?.store === 'rami-levy' && Array.isArray(body.results);
  } catch {
    return false;
  }
}

export function createCartClient(url, { fetcher = fetch } = {}) {
  return async function addThroughPi(args) {
    validateCartRpc(args);
    const body = JSON.stringify(args);
    if (Buffer.byteLength(body) > MAX_CART_BODY) throw invalid('Cart payload is too large');
    let response;
    try {
      response = await fetcher(url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
        redirect: 'error', signal: AbortSignal.timeout(120_000),
      });
      if (response.ok) {
        const result = await response.json();
        if (isCartToolResult(result)) return result;
      }
    } catch {
      // Either hop can lose the reply after Pi commits the journal entry.
    }
    if (response?.status === 404 || response?.status === 403) {
      throw new StoreError('The Pi cart route is disabled or denied.', 'CART_GATEWAY_UNAVAILABLE');
    }
    if (response?.status === 429) throw new StoreError('The Pi gateway is busy. Retry using the same arguments and key.', 'CART_GATEWAY_BUSY', { retryable: true });
    if (args.dry_run) throw new StoreError('The Pi cart preview is unavailable.', 'CART_GATEWAY_UNAVAILABLE', { retryable: true });
    throw new StoreError('The cart result could not be received from Pi. Retry with the exact same arguments and idempotency_key.', 'CART_SYNC_UNCONFIRMED', { retryable: true });
  };
}
