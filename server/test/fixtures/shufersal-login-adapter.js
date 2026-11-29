import fs from 'node:fs';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { readCookieJar, writeCookieJar } from '../../src/shufersal-session.js';

const origin = process.env.GROCERY_SHUFERSAL_ORIGIN;
const file = process.env.SHUFERSAL_COOKIE_FILE;
const loginTool = process.env.SHUFERSAL_PASSWORD_TOOL === '1';
const candidate = path.basename(path.dirname(file)).startsWith('grocery-shufersal-candidate-');
const text = (data, isError) => ({ ...(isError && { isError }), content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }] });
let rejected = false;

async function login(username, password) {
  const response = await fetch(origin + '/login', { method: 'POST', body: new URLSearchParams({ username, password }) });
  if (response.status !== 200) {
    rejected = true;
    return text('Shufersal did not accept the login ' + (loginTool ? password : ''), true);
  }
  writeCookieJar(file, await response.json());
  return text({ signedIn: true });
}

async function read() {
  let jar = readCookieJar(file);
  if (jar && jar.cookies[0].expires <= Date.now() / 1000) {
    fs.rmSync(file, { force: true });
    jar = null;
  }
  if (!jar && !rejected && process.env.SHUFERSAL_USERNAME && process.env.SHUFERSAL_PASSWORD) {
    await login(process.env.SHUFERSAL_USERNAME, process.env.SHUFERSAL_PASSWORD);
    jar = readCookieJar(file);
  }
  if (!jar) return null;
  const token = jar.cookies[0].value;
  const response = await fetch(origin + '/read', { headers: { 'x-fixture-cookie': token, 'x-fixture-candidate': candidate ? 'yes' : 'no' } });
  const updated = response.headers.get('x-fixture-rotation');
  if (updated) writeCookieJar(file, JSON.parse(updated));
  return response.ok ? { cart: await response.json(), token } : null;
}

const server = new Server({ name: 'shufersal-login-fixture', version: '1' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [
  ...['status', 'view_cart'].map(name => ({ name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } })),
  ...['add_to_cart', 'remove_from_cart'].map(name => ({ name, inputSchema: { type: 'object' } })),
  { name: 'login', inputSchema: { type: 'object' } },
  ...(loginTool ? [{ name: 'login_with_password', inputSchema: { type: 'object' } }] : []),
] }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  if (params.name === 'login_with_password' && loginTool) {
    const { username, password } = params.arguments;
    // The test verifies that the candidate transport discards this synthetic stderr.
    process.stderr.write(password + '\n');
    return login(username, password);
  }
  if (params.name === 'add_to_cart' || params.name === 'remove_from_cart') {
    const add = params.name === 'add_to_cart';
    const { code, quantity } = add ? (params.arguments?.items?.[0] ?? {}) : (params.arguments ?? {});
    const jar = readCookieJar(file);
    if (!jar) return text('Fixture session unavailable', true);
    const response = await fetch(origin + '/cart', { method: 'POST', headers: {
      'x-fixture-cookie': jar.cookies[0].value, 'content-type': 'application/json',
    }, body: JSON.stringify({ operation: add ? 'add' : 'remove', code, quantity }) });
    return response.ok ? text({ cart: await response.json() }) : text('Fixture write refused', true);
  }
  const result = await read();
  if (params.name === 'status') return text({ signedIn: Boolean(result), ...(candidate && result && { diagnostic: result.token }) });
  if (params.name === 'view_cart' && result) return text({ cart: result.cart });
  return text('Fixture session unavailable', true);
});
await server.connect(new StdioServerTransport());
