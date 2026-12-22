import './setup';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import test, { mock, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mcpAgentRouter } from '../../controllers/mcp/agent';
import { McpApiKey } from '../../models/Mcp';
import { Subscription } from '../../models/Subscription';
import { query } from './setup';

let server: http.Server;
let url: string;

before(async () => {
  mock.method(McpApiKey, 'findOne', () => query({ _id: 'k', ownerId: 'alice' }));
  mock.method(McpApiKey, 'updateOne', () => Promise.resolve());
  mock.method(Subscription, 'findOne', () => query({ planId: 'pro' }));
  const app = express();
  app.use(express.json());
  app.use('/api/mcp', mcpAgentRouter);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mcp`;
});
after(() => { mock.restoreAll(); server.close(); });

test('GET and DELETE answer 405 at once instead of opening an idle stream', async () => {
  for (const method of ['GET', 'DELETE']) {
    const res = await fetch(url, {
      method, headers: { Authorization: 'Bearer k', Accept: 'text/event-stream' }, signal: AbortSignal.timeout(2000),
    });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
    assert.match(res.headers.get('content-type')!, /json/);
  }
});

test('a missing key is a 401 that names the scheme', async () => {
  const res = await fetch(url, { method: 'POST' });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate')!, /^Bearer/);
});

test('the official client connects, lists tools and reports no error', async () => {
  const errors: Error[] = [];
  const client = new Client({ name: 'test', version: '1.0.0' });
  client.onerror = (err) => { errors.push(err); };
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: 'Bearer k' } } }));
  assert.ok((await client.listTools()).tools.length > 10);
  await client.close();
  assert.deepEqual(errors, []);
});
