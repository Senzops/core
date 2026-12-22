import assert from 'node:assert/strict';
import net from 'node:net';
import { after, afterEach, before, test } from 'node:test';
import axios from 'axios';
import http from 'node:http';
import { getAdapter as databaseAdapter } from '../../worker/database/adapters';
import { getAdapter as queueAdapter } from '../../worker/queue/adapters';
import { customerHttpOptions, forCustomer } from '../../utils/customerConnections';

let connections = 0;
let port: number;
// Accepts and hangs up, so that drivers that do connect fail quickly
const listener = net.createServer((socket) => { connections += 1; socket.on('error', () => {}); socket.destroy(); });

before(() => new Promise<void>((resolve) => { listener.listen(0, () => { port = (listener.address() as net.AddressInfo).port; resolve(); }); }));
after(() => { listener.close(); });
afterEach(() => { delete process.env.BLOCK_PRIVATE_MONITOR_TARGETS; connections = 0; });

const clients: Record<string, (host: string) => Promise<unknown>> = {
  mongodb: (host) => databaseAdapter('mongodb').probe(`mongodb://user:pass@${host}:${port}/?serverSelectionTimeoutMS=500`),
  postgresql: (host) => databaseAdapter('postgresql').probe(`postgresql://user:pass@${host}:${port}/db`),
  mysql: (host) => databaseAdapter('mysql').probe(`mysql://user:pass@${host}:${port}/db`),
  redis: (host) => databaseAdapter('redis').probe(`redis://${host}:${port}`),
  'redis with TLS': (host) => databaseAdapter('redis').probe(`rediss://${host}:${port}`),
  bullmq: (host) => queueAdapter('bullmq').testConnection({ uri: `redis://${host}:${port}` }),
  rabbitmq: (host) => queueAdapter('rabbitmq').testConnection({ apiUrl: `http://${host}:${port}`, username: 'u', password: 'p' }),
  kafka: (host) => queueAdapter('kafka').testConnection({ brokers: [`${host}:${port}`] }),
  'kafka with TLS': (host) => queueAdapter('kafka').testConnection({ brokers: [`${host}:${port}`], ssl: true }),
  http: (host) => forCustomer(() => axios.get(`http://${host}:${port}`, customerHttpOptions())),
  https: (host) => forCustomer(() => axios.get(`https://${host}:${port}`, customerHttpOptions())),
};

for (const [name, connect] of Object.entries(clients)) {
  test(`${name}: a private address is reached only when it is allowed`, async () => {
    await assert.rejects(connect('127.0.0.1'));
    assert.ok(connections > 0, 'connects by default');

    process.env.BLOCK_PRIVATE_MONITOR_TARGETS = 'true';
    for (const host of ['127.0.0.1', 'localhost']) {
      connections = 0;
      await assert.rejects(connect(host));
      assert.equal(connections, 0, host);
    }
  });
}

test('neither a proxy nor an open socket gets around the check', async () => {
  const server = http.createServer((_, res) => { res.end('private'); });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`;
  try {
    assert.equal((await axios.get(url)).data, 'private'); // Leaves a socket open in the shared agent
    process.env.BLOCK_PRIVATE_MONITOR_TARGETS = 'true';
    await assert.rejects(forCustomer(() => axios.get(url, customerHttpOptions())), /private/);

    // A proxy that is allowed, asked for an address that is not
    process.env.HTTP_PROXY = url;
    assert.equal((await axios.get('http://10.0.0.1/')).data, 'private', 'axios uses the proxy');
    const { proxy } = customerHttpOptions();
    assert.equal(proxy, false);
    await assert.rejects(forCustomer(() => axios.get('http://10.0.0.1/', customerHttpOptions())), /private/);
  } finally {
    delete process.env.HTTP_PROXY;
    server.close();
    server.closeAllConnections();
  }
});

test('unix sockets are blocked, public names and our own connections are not', async () => {
  process.env.BLOCK_PRIVATE_MONITOR_TARGETS = 'true';
  const open = (options: any) => new Promise<string>((resolve) => {
    const socket = net.connect(options, () => { socket.destroy(); resolve('connected'); });
    socket.on('error', (error) => resolve(error.message));
  });
  assert.equal(await forCustomer(() => open({ path: '/var/run/docker.sock' })), 'The address is private');
  assert.match(await forCustomer(() => open({ host: 'localhost', port })), /resolves to a private address/);
  assert.equal(await open({ host: 'localhost', port }), 'connected');
  // A reconnect from a timer still belongs to the customer
  const later = await forCustomer(() => new Promise((resolve) => { setTimeout(() => resolve(open({ host: '127.0.0.1', port })), 5); }));
  assert.equal(later, 'The address is private');
});
