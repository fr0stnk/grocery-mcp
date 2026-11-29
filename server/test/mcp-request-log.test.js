import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createGroceryServer } from '../src/app.js';
import { AuthError } from '../src/auth.js';
import { startHttpServer } from '../src/http.js';
import { mcpRequestLogEnabled, validMcpRequestId } from '../src/mcp-request-log.js';
import { createLoggedStdio } from '../src/mcp-stdio-log.js';
import { BUILD } from '../src/version.js';

const secret = 'private-fixture-marker';
const header = 'x-grocery-request-id';
const requestHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const rpc = (method, params) => ({ jsonrpc: '2.0', id: secret, method, params });

async function start(t, options = {}) {
  const lines = [];
  const server = await startHttpServer({
    host: '127.0.0.1', port: 0, makeServer: () => createGroceryServer([]), ...options,
    requestLog: { write: line => lines.push(line), ...options.requestLog },
  });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = 'http://127.0.0.1:' + server.address().port;
  return { server, lines, url, post: (message, headers = {}) => fetch(url + '/mcp?debug=' + secret, {
    method: 'POST', headers: { ...requestHeaders, ...headers }, body: JSON.stringify(message),
  }) };
}

function checkTrace(line, expected) {
  const row = JSON.parse(line);
  assert.equal(row.event, 'mcp_request');
  assert.match(row.at, /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.equal(row.version, BUILD.version);
  assert.equal(row.commit, BUILD.commit);
  assert.ok(validMcpRequestId(row.request_id));
  assert.ok(Number.isFinite(row.elapsed_ms) && row.elapsed_ms >= 0);
  for (const key of ['auth_ms', 'read_parse_ms', 'sdk_ms', 'dispatch_ms']) {
    assert.ok(row[key] === null || (Number.isFinite(row[key]) && row[key] >= 0 && row[key] <= row.elapsed_ms), key);
  }
  for (const [key, value] of Object.entries(expected)) assert.equal(row[key], value, key);
  assert.ok(!line.includes(secret));
  return row;
}

test('MCP request diagnostics are on by default and can be disabled', async t => {
  const original = process.env.GROCERY_MCP_REQUEST_LOG;
  t.after(() => {
    if (original === undefined) delete process.env.GROCERY_MCP_REQUEST_LOG;
    else process.env.GROCERY_MCP_REQUEST_LOG = original;
  });
  for (const [value, enabled] of [[undefined, true], ['1', true], ['0', false]]) {
    if (value === undefined) delete process.env.GROCERY_MCP_REQUEST_LOG;
    else process.env.GROCERY_MCP_REQUEST_LOG = value;
    assert.equal(mcpRequestLogEnabled(), enabled);
    const { post, lines } = await start(t);
    const res = await post(rpc('tools/list'));
    assert.equal(res.status, 200);
    assert.ok((await res.json()).result.tools.length);
    assert.equal(lines.length, Number(enabled));
    assert.equal(res.headers.has(header), enabled);
  }
});

test('HTTP records safe methods and outcomes, including a discover 400, with SDK phase timing', async t => {
  const { post, url, lines } = await start(t, { ingress: 'private' });
  const callerId = '4ea9af4d-1b35-4c64-81d9-6c86930f03a7';
  const validCall = rpc('tools/call', { name: 'server_info', arguments: { marker: secret } });
  const notification = { jsonrpc: '2.0', method: 'notifications/initialized' };
  const cases = [
    [rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: secret, version: '0' } }), {}, 'initialize', 200, 'ok'],
    [rpc('server/discover'), { 'mcp-protocol-version': secret }, 'server/discover', 400, 'rejected'],
    [rpc('tools/list'), {}, 'tools/list', 200, 'ok'],
    [validCall, {}, 'tools/call', 200, 'ok', 'server_info'],
    [rpc('tools/call', { name: secret }), {}, 'tools/call', 200, 'tool_error'],
    [rpc(secret), {}, 'unknown', 200, 'rpc_error'],
    [notification, {}, 'notifications/initialized', 202, 'notified'],
    [[rpc('ping'), { ...validCall, id: 2 }], {}, 'batch', 200, 'ok'],
  ];
  for (const [message, headers, method, status, outcome, tool = null] of cases) {
    const res = await post(message, { [header]: callerId, cookie: secret, ...headers });
    assert.equal(res.status, status);
    await res.text();
    const row = checkTrace(lines.at(-1), { ingress: 'private', transport: 'http', rpc: method, http_status: status, outcome, tool, auth_ms: null });
    assert.equal(row.request_id, res.headers.get(header));
    assert.notEqual(row.request_id, callerId);
    assert.notEqual(row.read_parse_ms, null);
    assert.notEqual(row.sdk_ms, null);
  }
  assert.equal(lines.length, cases.length);
  assert.equal(new Set(lines.map(line => JSON.parse(line).request_id)).size, cases.length);
  const res = await fetch(url + '/mcp', { method: 'POST', headers: requestHeaders, body: '{' + secret });
  assert.equal(res.status, 400);
  await res.text();
  checkTrace(lines.at(-1), { rpc: 'unknown', http_status: 400, outcome: 'invalid_json', sdk_ms: null });
  const health = await fetch(url + '/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers.has(header), false);
  assert.equal(lines.length, cases.length + 1);
});

test('public ingress diagnoses authorization failures and both OAuth metadata routes', async t => {
  const { post, url, lines } = await start(t, { auth: {
    config: { resource: 'https://fixture.test/mcp', issuer: 'https://id.fixture.test', metadataUrl: 'https://fixture.test/.well-known/oauth-protected-resource/mcp' },
    authenticate: async token => {
      if (token === 'forbidden') throw Object.assign(new Error(secret), { code: 'FORBIDDEN' });
      if (token === 'offline') throw new AuthError(secret, 'server_error');
      if (token !== 'accepted') throw new AuthError(secret);
      return { userId: secret };
    },
  } });
  for (const [token, status, outcome] of [[null, 401, 'auth_denied'], [secret, 401, 'auth_denied'],
    ['forbidden', 403, 'auth_denied'], ['offline', 503, 'auth_error'], ['accepted', 200, 'ok']]) {
    const res = await post(rpc('tools/list'), token ? { authorization: 'Bearer ' + token } : {});
    assert.equal(res.status, status);
    await res.text();
    const row = checkTrace(lines.at(-1), { ingress: 'public', outcome, http_status: status });
    assert.notEqual(row.auth_ms, null);
    if (status !== 200) assert.equal(row.read_parse_ms, null);
  }
  for (const suffix of ['', '/mcp']) {
    const metadata = await fetch(url + '/.well-known/oauth-protected-resource' + suffix + '?marker=' + secret);
    assert.equal(metadata.status, 200);
    assert.equal((await metadata.json()).resource, 'https://fixture.test/mcp');
    const row = checkTrace(lines.at(-1), { rpc: 'oauth_metadata', http_status: 200, outcome: 'ok', auth_ms: null, sdk_ms: null });
    assert.equal(row.request_id, metadata.headers.get(header));
    assert.doesNotMatch(lines.at(-1), /fixture\.test|well-known/);
  }
  assert.equal((await fetch(url + '/outside-mcp')).status, 404);
  assert.equal(lines.length, 7);
});

test('an HTTP disconnect during body read emits exactly one aborted request', async t => {
  const { server, lines, url } = await start(t);
  const received = once(server, 'request');
  const req = request(url + '/mcp', { method: 'POST', headers: { ...requestHeaders, 'content-length': 512 } });
  req.on('error', () => {});
  req.write(secret);
  const [, response] = await received;
  const closed = once(response, 'close');
  req.destroy();
  await closed;
  assert.equal(lines.length, 1);
  const row = checkTrace(lines[0], { ingress: 'local', http_status: null, outcome: 'aborted', sdk_ms: null });
  assert.notEqual(row.read_parse_ms, null);
});

test('a client disconnect during SDK processing records work up to the disconnect', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const { post, lines, server } = await start(t, { makeServer: () => {
    const mcp = new Server({ name: 'fixture', version: '0' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => {
      entered.resolve();
      await release.promise;
      return { tools: [] };
    });
    return mcp;
  } });
  const received = once(server, 'request');
  const req = request('http://127.0.0.1:' + server.address().port + '/mcp', { method: 'POST', headers: requestHeaders });
  req.on('error', () => {});
  req.end(JSON.stringify(rpc('tools/list')));
  const [, response] = await received;
  const closed = once(response, 'close');
  await entered.promise;
  req.destroy();
  await closed;
  const row = checkTrace(lines[0], { rpc: 'tools/list', outcome: 'aborted', http_status: null });
  assert.notEqual(row.sdk_ms, null);
  release.resolve();
  assert.equal((await post(rpc('tools/list'))).status, 200);
  assert.equal(lines.length, 2);
});

test('stdio tracks replies, notifications, malformed input and interrupted calls without logging frame contents', async () => {
  const lines = [];
  const input = new PassThrough();
  const output = new PassThrough();
  const server = createGroceryServer([]);
  const transport = createLoggedStdio('stdio', { input, output, requestLog: { enabled: true, write: line => lines.push(line) } });
  await server.connect(transport);
  const write = message => input.write(JSON.stringify(message) + '\n');
  const reply = once(output, 'data');
  write(rpc('tools/call', { name: 'server_info', arguments: { marker: secret } }));
  const [body] = await reply;
  assert.equal(JSON.parse(body).id, secret);
  await new Promise(resolve => setImmediate(resolve));
  checkTrace(lines[0], { rpc: 'tools/call', tool: 'server_info', transport: 'stdio', http_status: null, outcome: 'ok' });
  write({ jsonrpc: '2.0', method: 'notifications/initialized' });
  input.write(secret + '\n');
  write(rpc('tools/list'));
  await server.close();
  assert.equal(lines.length, 4);
  checkTrace(lines[1], { rpc: 'notifications/initialized', outcome: 'notified' });
  checkTrace(lines[2], { rpc: 'unknown', outcome: 'input_error' });
  checkTrace(lines[3], { rpc: 'tools/list', outcome: 'aborted' });
});
