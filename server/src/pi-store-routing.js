import { ACCOUNT_TOOL } from './accounts.js';
import { createGroceryToolHandlers, forwardedTools } from './app.js';
import { catalogLookup, lookupScope } from './catalog-lookup.js';
import { MAX_QUERY } from './catalog-rpc.js';
import { cartGeneration, withCartGeneration } from './cart-change-scope.js';
import { APPROVED_CART_OPERATION } from './cart-change-checks.js';
import { executeApprovedCart, validateApprovedCart } from './approved-cart.js';
import { REGISTERED_ROLE, ROLES } from './db/identities.js';
import { ADD_BASKET_TOOL } from './order.js';
import { ACCOUNT_STATUS_OPERATION } from './store-account-status.js';
import { checkBinding, checkExpectedAccount, isRecord, requireRoutingVersion, routeError, routedOwnerOnly, routedRead, routingErrors,
  STORE_ROUTING_VERSION, validAccountId } from './store-routing-contract.js';

const invalid = () => routeError('INVALID_ARGUMENT');

function authorizedScope(request, readOnly) {
  const { principal, bindings: scope } = request;
  if (!isRecord(principal) || !validAccountId(principal.userId) || !ROLES.includes(principal.role) ||
      !Array.isArray(scope) || scope.length > 2) throw invalid();
  const accounts = scope.map(row => {
    const binding = checkBinding(row);
    if (typeof row.write !== 'boolean' || typeof row.explicit !== 'boolean') throw invalid();
    if (principal.role === REGISTERED_ROLE && !row.explicit) throw routeError('FORBIDDEN', binding.id);
    return { ...binding, explicit: row.explicit, write: row.write && !readOnly && principal.role !== 'viewer' && principal.readOnly !== true };
  });
  if (new Set(accounts.map(a => a.store)).size !== accounts.length || new Set(accounts.map(a => a.id)).size !== accounts.length) throw invalid();
  return accounts;
}

async function ready(store, id) {
  try {
    if (!store.client || !store.tools?.length) await store.listTools();
    if (!store.tools?.length) throw new Error('catalog unavailable');
  } catch {
    throw routeError('ACCOUNT_UNAVAILABLE', id);
  }
}

function exposed(store, binding, userId) {
  const tools = [...forwardedTools([store], { readOnly: !binding.write }).values()].map(route => route.listed)
    .filter(tool => !routedOwnerOnly(tool.name) || binding.ownerId === userId);
  if (binding.write) tools.push(ADD_BASKET_TOOL);
  return tools;
}

export function createPiStoreRouter({ bindings, readOnly = false, cartExecutor, history, now = Date.now }) {
  async function describe(binding, userId, adapters) {
    try {
      return await bindings.use(binding, async ({ store, legacy }) => {
        if (binding.explicit) adapters?.set(binding.id, store);
        try { await ready(store, binding.id); } catch (error) {
          if (legacy) return { binding, error: error.code, catalog: true, lookupScope: lookupScope(store) };
          throw error;
        }
        return { binding, tools: exposed(store, binding, userId), lookupScope: lookupScope(store) };
      });
    } catch (error) {
      return { binding, error: Object.hasOwn(routingErrors, error.code) ? error.code : 'ACCOUNT_UNAVAILABLE' };
    }
  }

  return async request => {
    if (!isRecord(request)) throw invalid();
    requireRoutingVersion(request.routingVersion, request.accountId ?? request.binding?.id);
    if (request.op === 'account_bindings') return { routingVersion: STORE_ROUTING_VERSION, legacy: bindings.legacy };
    if (request.op === 'bind_account') return { routingVersion: STORE_ROUTING_VERSION, ...await bindings.bind(request.binding) };
    const scope = authorizedScope(request, readOnly);
    const { userId } = request.principal;
    if (request.op === 'list') {
      const adapters = request.cartChangeVersion === 1 ? new Map() : null;
      const accounts = await Promise.all(scope.map(binding => describe(binding, userId, adapters)));
      for (const entry of accounts) {
        const store = adapters?.get(entry.binding.id);
        if (store && !entry.error) {
          entry.cartGeneration = cartGeneration(store);
          entry.lookupScope ??= entry.cartGeneration;
        }
      }
      return { routingVersion: STORE_ROUTING_VERSION, accounts };
    }
    if (!validAccountId(request.accountId)) throw invalid();
    const binding = scope.find(a => a.id === request.accountId);
    if (!binding || (request.store !== undefined && request.store !== binding.store)) throw routeError('FORBIDDEN', request.accountId);

    if (request.op === ACCOUNT_STATUS_OPERATION) {
      if (typeof request.live !== 'boolean') throw invalid();
      return { storeAccountId: binding.id, ...await bindings.status(binding, request.live),
        cartWrites: !readOnly && request.principal.role !== 'viewer' && !request.principal.readOnly };
    }
    if (request.op === 'lookup' || request.op === 'delivery') {
      if (request.op === 'lookup' && (typeof request.query !== 'string' || !request.query.trim() || request.query.length > MAX_QUERY)) throw invalid();
      return bindings.use(binding, async ({ store, delivery, legacy }) => {
        if (!legacy) await ready(store, binding.id);
        return request.op === 'delivery' ? delivery(store.id) : catalogLookup(store, request);
      });
    }
    const { params } = request;
    const approved = request.op === APPROVED_CART_OPERATION;
    if ((!approved && request.op !== 'call') || !isRecord(params) || typeof params.name !== 'string' || !isRecord(params.arguments ?? {})) throw invalid();
    const args = params.arguments ?? {};
    if (approved) {
      if (scope.length !== 1 || !binding.explicit || !binding.write || binding.store !== 'shufersal') throw routeError('FORBIDDEN');
      validateApprovedCart(request);
    } else if (params.approval !== undefined || (params.cartGeneration !== undefined &&
      (params.name === ADD_BASKET_TOOL.name ? args.dry_run !== true : !routedRead(binding.store, params.name)))) throw invalid();
    if (params.name === ADD_BASKET_TOOL.name && args.store !== binding.store) throw routeError('FORBIDDEN', binding.id);
    const status = params.name === ACCOUNT_TOOL.name;
    const writes = !status && !routedRead(binding.store, params.name);
    if ((writes && !binding.write) || (routedOwnerOnly(params.name) && binding.ownerId !== userId)) throw routeError('FORBIDDEN', binding.id);
    checkExpectedAccount(binding, request.expectedAccountId, writes && binding.explicit);

    return bindings.use(binding, async ({ store, cartJournal, delivery, monitor }) => {
      await ready(store, binding.id);
      if (params.cartGeneration !== undefined && (!binding.explicit || store.storeAccountId !== binding.id ||
          params.cartGeneration !== cartGeneration(store))) throw routeError('CART_CHANGE_NOT_SENT', binding.id);
      const tools = exposed(store, binding, userId);
      const tool = tools.find(entry => entry.name === params.name);
      if (!status && (!tool || (tool.annotations?.readOnlyHint !== true && !binding.write))) throw routeError('FORBIDDEN', binding.id);
      if (tool && tool.annotations?.readOnlyHint !== true) checkExpectedAccount(binding, request.expectedAccountId, binding.explicit);
      if (approved) {
        return withCartGeneration(store, params.cartGeneration, () => executeApprovedCart(store, params, tools, now),
          () => now() < params.approval.expires);
      }
      const handlers = createGroceryToolHandlers([store], {
        readOnly: !binding.write, userId, cartJournal, cartExecutor, delivery, monitor,
        history: history && binding.explicit ? {
          lastSeen: (id, productId, days) => history.lastSeen(id, productId, days, binding.revision),
        } : history,
      });
      return withCartGeneration(store, params.cartGeneration, () => handlers.call({ ...params, arguments: args }));
    });
  };
}
