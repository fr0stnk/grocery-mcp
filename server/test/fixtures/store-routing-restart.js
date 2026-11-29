import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createSentinelPeerDispatcher } from '../../src/cutover.js';
import { openDatabase } from '../../src/db/database.js';
import { createVault } from '../../src/db/vault.js';
import { PriceHistory } from '../../src/history.js';
import { createPiStoreBindings } from '../../src/pi-store-bindings.js';
import { createPiStoreRouter } from '../../src/pi-store-routing.js';
import { fixtureAdapter } from './store-routing-adapter.js';

const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const pi = await openDatabase(input.piFile);
const central = await openDatabase(input.centralFile);
const bindings = createPiStoreBindings({ db: pi, file: input.piFile, stores: [], vault: createVault(input.vault),
  makeStores: env => [fixtureAdapter(env, [])] });
const requestPi = createPiStoreRouter({ bindings, cartExecutor: () => assert.fail('A recovered replay must not call the adapter to write') });
const call = createSentinelPeerDispatcher({ db: central, history: new PriceHistory(undefined, { db: central }), requestPi, accountRouting: true });
const invoke = (userId, name, args) => call({ op: 'call', principal: { userId, role: 'shopper' }, params: { name, arguments: args } });

try {
  const read = async (userId, id) => JSON.parse((await invoke(userId, 'rami_levy_view_cart', { store_account_id: id })).content[0].text);
  const replay = await invoke(input.user, 'add_basket_to_cart', input.lost);
  process.stdout.write(JSON.stringify({ replay, A: await read(input.user, input.A), B: await read(input.other, input.B) }));
} finally {
  await bindings.close();
  central.close();
  pi.close();
}
