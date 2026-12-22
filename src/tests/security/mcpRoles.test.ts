import { query } from './setup';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import test, { mock, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mcpAgentRouter } from '../../controllers/mcp/agent';
import { createMcpKey } from '../../controllers/mcp/main';
import { MCP_TOOLS } from '../../mcp/tools';
import { canUseMcpTool } from '../../middlewares/orgPermissions';
import { AlertIncident } from '../../models/Alert';
import { ApmService } from '../../models/Apm';
import { LogEvent } from '../../models/Log';
import { McpApiKey, McpUsage } from '../../models/Mcp';
import { OrganizationMember } from '../../models/Organization';
import { Subscription } from '../../models/Subscription';
import { ViewWidget } from '../../models/View';
import { hashApiKey } from '../../utils/hashApiKey';

const ORG = 'org_64b000000000000000000001';
const KEYS: Record<string, { ownerId: string; createdBy?: string }> = {
  restricted: { ownerId: ORG, createdBy: 'rita' },
  leaver: { ownerId: ORG, createdBy: 'leo' },
  legacy: { ownerId: ORG },
  personal: { ownerId: 'pat', createdBy: 'pat' },
};
const member = (id: string, permissions: Record<string, string[]>) => ({ _id: id, role: 'member', permissions });

let server: http.Server;
let url: string;
let members: Map<string, any>;
let logReads = 0;

before(async () => {
  mock.method(McpApiKey, 'findOne', (filter: any) => {
    const name = Object.keys(KEYS).find((key) => hashApiKey(key) === filter.keyHash);
    return query(name ? { _id: name, ...KEYS[name] } : null);
  });
  mock.method(McpApiKey, 'updateOne', () => Promise.resolve());
  mock.method(McpUsage, 'updateOne', () => Promise.resolve());
  mock.method(OrganizationMember, 'findOne', (filter: any) => query(members.get(filter.userId) ?? null));
  mock.method(Subscription, 'findOne', () => query({ planId: 'pro' }));
  mock.method(ApmService, 'find', () => query([]));
  mock.method(ViewWidget, 'findOne', () => query({ target: 'logs', query: {} }));
  mock.method(LogEvent, 'aggregate', async () => { logReads++; return []; });
  mock.method(LogEvent, 'countDocuments', async () => 0);
  mock.method(LogEvent, 'find', () => {
    const chain = query([]);
    for (const name of ['skip', 'populate']) chain[name] = () => chain;
    return chain;
  });

  const app = express();
  app.use(express.json());
  app.use('/api/mcp', mcpAgentRouter);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mcp`;
});
after(() => { mock.restoreAll(); server.closeAllConnections(); server.close(); });
beforeEach(() => {
  members = new Map([['rita', member('rita', { logs: [], alerts: [] })], ['leo', member('leo', {})]]);
  logReads = 0;
});

const withClient = async <T>(key: string, run: (client: Client) => Promise<T>): Promise<T> => {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  try {
    return await run(client);
  } finally {
    await client.close();
  }
};
const callTool = (key: string, name: string, args: Record<string, unknown> = {}) =>
  withClient(key, (client) => client.callTool({ name, arguments: args })) as Promise<any>;

test('every tool has a known prefix', () => {
  const owner = { orgContext: { orgId: 'o', role: 'owner' as const, permissions: {}, memberId: 'm' } };
  assert.ok(MCP_TOOLS.length > 10);
  assert.deepEqual(MCP_TOOLS.filter((tool) => !canUseMcpTool(owner, tool.name)).map((tool) => tool.name), []);
  assert.equal(canUseMcpTool(owner, 'mystery_read'), false);
});

test('a key is limited to what its creator may read', async () => {
  const refused = await callTool('restricted', 'logs_query');
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /'read' permission on 'logs'/);
  assert.equal(logReads, 0);
  assert.ok(!(await callTool('restricted', 'apm_list_services')).isError);
});

test('a widget does not give access to the telemetry it queries', async () => {
  const refused = await callTool('restricted', 'views_get_widget_data', { id: 'w' });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /403/);
  assert.equal(logReads, 0);
});

test('incidents are refused without access to alerts', async () => {
  const lookup = mock.method(AlertIncident, 'findOne', () => query(null));
  await assert.rejects(withClient('restricted', (client) => client.readResource({ uri: 'senzor://incidents/i1' })), /'alerts'/);
  assert.equal(lookup.mock.callCount(), 0);
});

test('the key stops working when its creator leaves, even while cached', async () => {
  assert.ok(!(await callTool('leaver', 'apm_list_services')).isError);
  members.delete('leo');
  const res = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer leaver' } });
  assert.equal(res.status, 403);
  assert.match((await res.json() as any).error, /no longer in the organization/);
});

test('keys without a creator and personal keys keep full read access', async () => {
  for (const key of ['legacy', 'personal']) {
    logReads = 0;
    assert.ok(!(await callTool(key, 'logs_query')).isError, key);
    assert.ok(logReads > 0, key);
  }
});

test('an SSE session belongs to the member that opened it and follows their role', async () => {
  const abort = new AbortController();
  const stream = await fetch(`${url}/sse`, { headers: { Authorization: 'Bearer leaver' }, signal: abort.signal });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  const sessionId = (await reader.read()).value!.match(/sessionId=([\w-]+)/)![1];
  const post = async (key: string) => (await fetch(`${url}/messages?sessionId=${sessionId}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'logs_query', arguments: {} } }),
  })).status;

  // Another owner, another member, and a key without a member.
  for (const key of ['personal', 'restricted', 'legacy']) assert.equal(await post(key), 404, key);
  assert.equal(logReads, 0);

  members.set('leo', member('leo', { logs: [] }));
  assert.equal(await post('leaver'), 202);
  assert.match((await reader.read()).value!, /Permission denied/);
  assert.equal(logReads, 0);
  abort.abort();
});

test('a new key records who created it', async () => {
  const create = mock.method(McpApiKey, 'create', async (doc: any) => doc);
  await new Promise((resolve, reject) => {
    const res: any = { status: () => res, json: (body: any) => { resolve(body); return res; } };
    createMcpKey({ ownerId: ORG, user: { uid: 'rita' }, body: { name: 'ide' } } as any, res, reject);
  });
  assert.equal((create.mock.calls[0].arguments[0] as any).createdBy, 'rita');
});
