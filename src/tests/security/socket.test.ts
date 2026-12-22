import { query } from './setup';
import test, { mock, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import admin from 'firebase-admin';
import { initSocketServer } from '../../services/socket';
import * as authSessionCache from '../../services/authSessionCache';
import { OrganizationMember } from '../../models/Organization';
import { Vps } from '../../models/Vps';

const VPS = '64b000000000000000000001';
let member: any = { role: 'member' };
let signedIn = true;
let port = 0;
const http = createServer();
const sockets: any[] = [];

/** The few lines of the Socket.IO protocol these tests need (no client library is installed). */
const connect = (auth: object) => new Promise<any>((resolve, reject) => {
  const ws = new (globalThis as any).WebSocket(`ws://127.0.0.1:${port}/api/socket/?EIO=4&transport=websocket`);
  const events: any[][] = [];
  const client = {
    events,
    emit: (...args: any[]) => ws.send(`42${JSON.stringify(args)}`),
    close: () => ws.close(),
    waitFor: async (name: string) => {
      for (let i = 0; i < 200; i++) {
        const at = events.findIndex((event) => event[0] === name);
        if (at >= 0) return events.splice(at, 1)[0][1];
        await new Promise((done) => setTimeout(done, 10));
      }
      throw new Error(`No ${name} received`);
    },
  };
  sockets.push(client);
  ws.onerror = () => reject(new Error('connection failed'));
  ws.onmessage = ({ data }: any) => {
    if (data[0] === '0') ws.send(`40${JSON.stringify(auth)}`);
    else if (data === '2') ws.send('3');
    else if (data.startsWith('40')) resolve(client);
    else if (data.startsWith('44')) reject(new Error(JSON.parse(data.slice(2)).message));
    else if (data.startsWith('42')) events.push(JSON.parse(data.slice(2)));
  };
});

let io: any;
before(async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  mock.method(Vps, 'findOne', () => query({ apiKey: 'agent-key' }));
  mock.method(Vps, 'exists', (filter: any) => query(filter.ownerId === 'org_o1' ? { _id: VPS } : null));
  mock.method(OrganizationMember, 'findOne', () => query(member));
  // A getter on the SDK, so it cannot be replaced with mock.method.
  Object.defineProperty(admin, 'auth', { configurable: true, value: () => ({ verifyIdToken: async () => ({ uid: 'bob', auth_time: 1 }) }) });
  mock.method(authSessionCache, 'isOtpVerified', async () => signedIn);
  io = initSocketServer(http);
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
  port = (http.address() as AddressInfo).port;
});
after(() => {
  sockets.forEach((socket) => socket.close());
  io?.close();
  mock.timers.reset();
  mock.restoreAll();
});

const agent = () => connect({ type: 'agent', vpsId: VPS, apiKey: 'agent-key' });
const user = () => connect({ type: 'client', token: 't', orgId: 'o1' });

test('hostile payloads neither crash the process nor reach the agent', async () => {
  const [server, demo] = await Promise.all([agent(), connect({ type: 'client', token: 'demo-token' })]);
  for (const payload of [null, 1, 'x', {}, { vpsId: { toString: 1, valueOf: 1 } }, { vpsId: VPS, data: 'id\n' }]) {
    demo.emit('term:input', payload);
    demo.emit('term:resize', payload);
    demo.emit('term:connect', payload);
  }
  demo.emit('term:connect', { vpsId: VPS });
  assert.match(await demo.waitFor('term:error'), /demo/i);
  assert.deepEqual(server.events, []);
  server.close();
});

test('an open terminal closes when its user loses access', async () => {
  member = { role: 'member' };
  const server = await agent();
  const bob = await user();
  bob.emit('term:connect', { vpsId: VPS });
  await server.waitFor('term:spawn');
  bob.emit('term:input', { vpsId: VPS, data: 'ls' });
  assert.equal(await server.waitFor('term:input'), 'ls');

  // Still a member: the periodic check changes nothing.
  mock.timers.tick(30_000);
  bob.emit('term:input', { vpsId: VPS, data: 'pwd' });
  assert.equal(await server.waitFor('term:input'), 'pwd');

  member = null;
  mock.timers.tick(30_000);
  assert.equal(await bob.waitFor('term:error'), 'Access Denied');
  await server.waitFor('term:destroy');
  bob.emit('term:input', { vpsId: VPS, data: 'whoami' });
  bob.emit('term:connect', { vpsId: VPS }); // a reply to this proves the input was handled
  await bob.waitFor('term:error');
  assert.equal(server.events.some((event: any[]) => event[0] === 'term:input'), false);
  server.close();
});

test('signing out everywhere closes an open terminal', async () => {
  member = { role: 'member' };
  const server = await agent();
  const bob = await user();
  bob.emit('term:connect', { vpsId: VPS });
  await server.waitFor('term:spawn');
  signedIn = false;
  mock.timers.tick(30_000);
  assert.match(await bob.waitFor('term:error'), /sign in again/);
  await server.waitFor('term:destroy');
  signedIn = true;
  server.close();
});

test('the shell survives until the last viewer leaves', async () => {
  member = { role: 'member' };
  const server = await agent();
  const [bob, eve] = await Promise.all([user(), user()]);
  for (const client of [bob, eve]) {
    client.emit('term:connect', { vpsId: VPS });
    await server.waitFor('term:spawn');
  }
  bob.close();
  eve.emit('term:input', { vpsId: VPS, data: 'ls' });
  await server.waitFor('term:input');
  assert.equal(server.events.some((event: any[]) => event[0] === 'term:destroy'), false);
  eve.close();
  await server.waitFor('term:destroy');
  server.close();
});

test('a late disconnect does not take a reconnected agent offline', async () => {
  member = { role: 'member' };
  const old = await agent();
  const current = await agent();
  old.close();
  await new Promise((done) => setTimeout(done, 100));
  const bob = await user();
  bob.emit('term:connect', { vpsId: VPS });
  await current.waitFor('term:spawn');
  bob.close();
  current.close();
});
