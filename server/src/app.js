// The low-level Server forwards the adapters' JSON Schemas directly.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ACCOUNT_TOOL, AccountMonitor } from './accounts.js';
import { BASKET_TOOL, CATALOG_BASKET_TOOL, compareBasket } from './basket.js';
import { ADD_BASKET_TOOL, addBasketToCart, parseCartRequest } from './order.js';
import { KEY_SCHEMA, RAMI_ADDS, RAMI_CART_WRITES, normalizeRamiArgs, requestKey } from './cart-args.js';
import { SENTINEL_ADD_BASKET_TOOL, validateCartRpc } from './cart-rpc.js';
import { cartErrorResult, cartJournalUnavailable } from './db/cart-syncs.js';
import { cartJson, executeRamiCart, ramiCartLocation } from './rami-cart.js';
import { PREFERENCE_TOOLS, runPreferenceTool } from './preferences.js';
import { PRICE_HISTORY_TOOL, priceHistory } from './history.js';
import { SEARCH_TOOL, searchAllStores, searchStore } from './search.js';
import { auditCall, cartChange, toolBody } from './tool-outcomes.js';
import { BUILD, FULL_VERSION } from './version.js';

const FORWARD_TIMEOUT_MS = 110_000;

const catalogAdvice = 'For delivery, prefer deliveryPlan when its status is available. If optimal is false a cheaper plan may exist. ' +
  'For any other status, explain the limitation. If deliveryPlan is absent, check each store’s minimum order and delivery fee before quoting totalWithDelivery or overall.withDelivery.';
const language = 'Users may write in Hebrew, Russian or English. Both catalogs are in Hebrew. Search with Hebrew terms, translating Russian or English first ' +
  '(молоко / milk → חלב, яйца / eggs → ביצים). Retry with shorter terms if needed. Answer in the user\'s language and give Hebrew product names, translations and prices in ₪.';
const guidance = 'Never request credentials in chat. Grocery cannot place orders or take payment. Keep the selected account unless the user explicitly chooses another.';

export function buildInstructions(stores, options = {}) {
  const { dynamic, readOnly, catalogOnly, remoteCart } = options;
  if (dynamic) return [
    'Use tools/list before acting and refresh it after an account or access change. Use only the currently listed actions and stores.',
    readOnly && 'This session is read-only.',
    'When listed, use account_status to check access and follow the next step for the selected store. A saved connection alone does not confirm access.',
    'When basket comparison is available, compare the full list together. ' + catalogAdvice, language, guidance,
  ].filter(Boolean).join('\n\n');
  const available = ownTools(stores, options.preferences, options.monitor, options);
  const add = available.has(ADD_BASKET_TOOL.name);
  const labels = stores.map(s => s.id === 'shufersal' ? 'Shufersal' : s.id === 'rami-levy' ? 'Rami Levy' : null).filter(Boolean);
  return [
    'Use server_info to check the running version.',
    labels.length && 'Configured catalogs include ' + labels.join(' and ') + '.',
    available.has(SEARCH_TOOL.name) && 'Use search_all_stores for one product type. Check sameProduct for shared barcodes. Compare other products by name, size and unit price.',
    available.has(BASKET_TOOL.name) && 'Use compare_basket for the full list. Explain missing items and differences between products. ' + catalogAdvice,
    available.has('list_preferences') && 'Use list_preferences to look up saved products.',
    available.has('save_preference') && 'With the user’s permission, save a product for next time with save_preference and its barcode.',
    add && (remoteCart ? 'The only change available is add_basket_to_cart for Rami Levy. Confirm the items first. Use idempotency_key and reuse the same key and arguments to recover an interrupted reply.' :
      'Show the chosen list and ask for confirmation before using add_basket_to_cart for one store.'),
    (readOnly || catalogOnly) && !remoteCart && 'This server is read-only. Use only the listed read tools.',
    'When accountWarnings are present, mention them briefly and offer account_status to check the connection.',
    language, guidance,
  ].filter(Boolean).join('\n\n');
}

/** Store tools as clients see them: prefixed name, store label, merged annotations. */
/** Adapter tools only this server may call; a model must never be offered them (they take passwords). */
export const HOST_ONLY_TOOLS = new Set(['login_with_password']);
const textResult = (body) => ({ content: [{ type: 'text', text: JSON.stringify(body, null, 2) }] });
const SYNC_NOTE = ' Separate cart verification is required for complete:true. unverified or CART_SYNC_UNKNOWN means the change may have applied. ' +
  'Reload the retailer checkout to inspect it. Retry only rows marked safeToRetry. Reuse the original key and arguments to recover a lost reply. ' +
  'CART_RECONCILIATION_REQUIRED blocks new changes until the operator reconciles this account.';
const RAMI_WRITE_DESCRIPTION = /Returns cartTotal \(local estimate\)[\s\S]*$/;

export function forwardedTools(stores, { readOnly, catalogOnly, remoteCart }) {
  const routes = new Map();
  if (catalogOnly || remoteCart) return routes;
  for (const store of stores) {
    for (const tool of store.tools ?? []) {
      if (HOST_ONLY_TOOLS.has(tool.name) || store.hiddenTools?.has(tool.name)) continue;
      const annotations = { ...tool.annotations, ...store.annotations?.[tool.name] };
      if (cartChange(store.exposedName(tool.name))) annotations.readOnlyHint = false;
      if (readOnly && annotations.readOnlyHint !== true) continue;
      const mutation = store.id === 'rami-levy' && RAMI_CART_WRITES.has(tool.name);
      const keyed = mutation && RAMI_ADDS.has(tool.name);
      const originalDescription = store.descriptions?.[tool.name] ?? tool.description ?? '';
      const description = mutation
        ? originalDescription.replace(RAMI_WRITE_DESCRIPTION, '').replace('ok:false with a transport reason means nothing changed. ', '')
        : originalDescription;
      routes.set(store.exposedName(tool.name), {
        store,
        tool,
        listed: {
          ...tool,
          name: store.exposedName(tool.name),
          description: `[${store.label}] ${description}${mutation ? SYNC_NOTE : ''}${keyed ? ` ${KEY_SCHEMA.description}` : ''}`.trim(),
          ...(keyed ? { inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema?.properties, idempotency_key: KEY_SCHEMA } } } : {}),
          ...(Object.keys(annotations).length ? { annotations } : {}),
        },
      });
    }
  }
  return routes;
}

const STARTED_AT = new Date();

export const SERVER_INFO_TOOL = {
  name: 'server_info',
  title: 'Server version and build',
  description:
    'Report what is running: version, git commit, build time, image tag, the pinned store adapter commits, uptime, ' +
    'read-only mode and each store\'s connection. Use it when the user asks which version or commit is deployed.',
  annotations: { readOnlyHint: true },
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

export function serverInfo(stores, { readOnly }) {
  return {
    name: 'grocery-mcp',
    ...BUILD,
    fullVersion: FULL_VERSION,
    startedAt: STARTED_AT.toISOString(),
    uptimeSeconds: Math.round((Date.now() - STARTED_AT.getTime()) / 1000),
    readOnly,
    stores: Object.fromEntries(stores.map((s) => [s.id, { connected: Boolean(s.client), tools: s.tools?.length ?? 0 }])),
  };
}

/** Each store's top search result for a query, for history of a preference saved without a barcode. */
async function topIds(stores, query) {
  const found = await Promise.allSettled(stores.map((s) => searchStore(s, query)));
  return found.flatMap((f, i) => (f.status === 'fulfilled' && f.value.value[0] ? [{ store: stores[i].id, productId: f.value.value[0].productId }] : []));
}

/** The server's own tools with their handlers; write tools are left out in read-only mode. */
function ownTools(stores, preferences, monitor, { readOnly, history, delivery, catalogOnly, remoteCart }) {
  const restricted = Boolean(readOnly || catalogOnly || remoteCart);
  const tools = [
    [SERVER_INFO_TOOL, () => serverInfo(stores, { readOnly: restricted && !remoteCart })],
    [ACCOUNT_TOOL, () => monitor.status(stores)],
    [SEARCH_TOOL, (args) => searchAllStores(stores, args)],
    [catalogOnly ? CATALOG_BASKET_TOOL : BASKET_TOOL, (args) => compareBasket(stores, args, { preferences, delivery, catalogOnly })],
    [ADD_BASKET_TOOL, (args) => addBasketToCart(stores, args, { history })],
    ...(preferences ? PREFERENCE_TOOLS.map((tool) => [tool, (args) => runPreferenceTool(preferences, tool.name, args)]) : []),
    ...(history ? [[PRICE_HISTORY_TOOL, (args) => priceHistory(history, args, { preferences, findIds: (q) => topIds(stores, q) })]] : []),
  ];
  const visible = new Map(tools.filter(([tool]) => !restricted || tool.annotations?.readOnlyHint === true).map(([tool, run]) => [tool.name, { tool, run }]));
  if (!stores.length) for (const name of [SEARCH_TOOL.name, BASKET_TOOL.name, ADD_BASKET_TOOL.name]) visible.delete(name);
  if (remoteCart) visible.set(ADD_BASKET_TOOL.name, { tool: SENTINEL_ADD_BASKET_TOOL });
  return visible;
}

/** Feeds search and basket outcomes to the monitor and attaches its warnings to the result. */
function withAccountWarnings(name, result, monitor) {
  if (name !== SEARCH_TOOL.name && name !== BASKET_TOOL.name) return result;
  for (const [store, status] of Object.entries(result.stores ?? {})) {
    if (!status.ok) monitor.observe(store, false, status.error);
    // Shufersal search needs the login; Rami Levy's catalog search does not.
    else if (store === 'shufersal' && !status.cached) monitor.observe(store, true);
  }
  const warnings = monitor.warnings();
  return warnings.length ? { ...result, accountWarnings: warnings } : result;
}

export function createGroceryToolHandlers(stores, {
  readOnly = false, log = () => {}, preferences = null, monitor = new AccountMonitor(), history = null, audit = () => {}, delivery = null,
  cartJournal = null, userId = null, cartExecutor = executeRamiCart, catalogOnly = false, remoteCart = null, toolsChanged = async () => {},
} = {}) {
  const runCart = (store, operation, key, args, run) => {
    if (!cartJournal || !store?.storeAccountId) throw cartJournalUnavailable();
    return cartJournal.run({ accountId: store.storeAccountId, userId, operation, key, args, cart: ramiCartLocation(store) }, (observeSync) =>
      run((name, input, preparation) => cartExecutor(store, name, input,
        (items, send, observation) => observeSync(items, send, observation, preparation))));
  };

  async function callOwn(name, args, own) {
    if (name === ADD_BASKET_TOOL.name && remoteCart) {
      validateCartRpc(args);
      return remoteCart(args);
    }
    if (name === ADD_BASKET_TOOL.name && args.store === 'rami-levy' && !args.dry_run) {
      const key = requestKey(args, true);
      const normalized = { store: args.store, dry_run: false, items: parseCartRequest(args) };
      const store = stores.find((s) => s.id === args.store);
      return runCart(store, name, key, normalized, async (callRamiCart) =>
        textResult(await addBasketToCart(stores, normalized, { history, callRamiCart })));
    }
    return textResult(withAccountWarnings(name, await own.run(args), monitor));
  }

  async function refreshMissingTools() {
    const missing = stores.filter((s) => !s.tools && s.client);
    if (!missing.length) return;
    await Promise.allSettled(missing.map((s) => s.listTools()));
    await toolsChanged().catch(() => {});
  }

  const mode = { readOnly, catalogOnly, remoteCart };
  const tools = ownTools(stores, preferences, monitor, { ...mode, history, delivery });
  const list = async () => ({
    tools: [...[...tools.values()].map(t => t.tool), ...[...forwardedTools(stores, mode).values()].map(r => r.listed)],
  });

  async function execute(name, args, route) {
    const own = tools.get(name);
    if (own) {
      try {
        const response = await callOwn(name, args, own);
        if (!response.isError && !remoteCart && !cartJson(response)?.error) void refreshMissingTools();
        return response;
      } catch (error) {
        return cartErrorResult(error);
      }
    }
    if (!route) {
      const hidden = (readOnly || catalogOnly || remoteCart) && (forwardedTools(stores, { readOnly: false }).has(name) || ownTools(stores, preferences, monitor, { readOnly: false, history, delivery }).has(name));
      const text = hidden
        ? `${name} changes data and ${remoteCart ? 'this server only allows Rami Levy additions' : 'this server is read-only'}.`
        : `Unknown tool: ${name}`;
      if (cartChange(name)) return cartErrorResult({ code: 'FORBIDDEN', message: text });
      return { isError: true, content: [{ type: 'text', text }] };
    }
    const mutation = route.store.id === 'rami-levy' && RAMI_CART_WRITES.has(route.tool.name);
    try {
      const key = requestKey(args, mutation && RAMI_ADDS.has(route.tool.name));
      let result;
      if (mutation) {
        const input = normalizeRamiArgs(route.tool.name, args);
        result = await runCart(route.store, route.tool.name, key, input, (call) => call(route.tool.name, input));
      } else {
        result = await route.store.callTool(route.tool.name, args, FORWARD_TIMEOUT_MS);
      }
      const body = (result.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      if (result.isError || toolBody(result)?.ok === false) monitor.observe(route.store.id, false, body);
      return result;
    } catch (error) {
      monitor.observe(route.store.id, false, error.message);
      if (mutation || error.code === 'INVALID_ARGUMENT') return cartErrorResult(error);
      return { isError: true, content: [{ type: 'text', text: `${route.store.label}: ${error.message}` }] };
    }
  }
  const call = params => {
    const { name, arguments: args = {} } = params;
    const route = tools.has(name) ? null : forwardedTools(stores, mode).get(name);
    const id = route?.store.id ?? stores.find(s => s.id === args?.store)?.id;
    const store = ['shufersal', 'rami-levy'].includes(id) ? id : undefined;
    return auditCall(params, async entry => {
      try { await audit({ ...entry, store }); } catch { log('audit not recorded'); }
    }, () => execute(name, args, route));
  };
  return { list, call };
}

export function createGroceryServer(stores, options = {}) {
  const server = new Server(
    { name: 'grocery-mcp', version: FULL_VERSION },
    { capabilities: { tools: { listChanged: true } }, instructions: buildInstructions(stores, options) },
  );
  const handlers = createGroceryToolHandlers(stores, { ...options, toolsChanged: () => server.sendToolListChanged() });
  server.setRequestHandler(ListToolsRequestSchema, handlers.list);
  server.setRequestHandler(CallToolRequestSchema, request => handlers.call(request.params));
  return server;
}
