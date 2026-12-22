import './setup';
import test, { mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { terminalDenialReason } from '../../services/terminalAccess';
import { OrganizationMember } from '../../models/Organization';
import { Vps } from '../../models/Vps';
import { query } from './setup';

const VPS = '64b000000000000000000001';
const owners: Record<string, string> = { [VPS]: 'alice', '64b000000000000000000002': 'org_o1' };

beforeEach(() => {
  mock.method(Vps, 'exists', (filter: any) => query(owners[filter._id] === filter.ownerId ? { _id: filter._id } : null));
});
afterEach(() => mock.restoreAll());

const asMember = (member: any) => mock.method(OrganizationMember, 'findOne', () => query(member));

test('demo sessions never get a shell', async () => {
  assert.match((await terminalDenialReason({ uid: 'alice', isDemo: true }, VPS))!, /demo/);
});

test('only the owner can open a personal server', async () => {
  assert.equal(await terminalDenialReason({ uid: 'alice' }, VPS), null);
  assert.equal(await terminalDenialReason({ uid: 'mallory' }, VPS), 'Access Denied');
});

test('query operators and malformed ids are refused', async () => {
  for (const id of [{ $ne: null }, undefined, null, '', 'abc', [VPS]]) {
    assert.equal(await terminalDenialReason({ uid: 'alice' }, id), 'Access Denied');
  }
});

test('organization access needs current membership and server write permission', async () => {
  const id = '64b000000000000000000002';
  const client = { uid: 'bob', orgId: 'o1' };
  asMember({ role: 'member' });
  assert.equal(await terminalDenialReason(client, id), null);
  assert.equal(await terminalDenialReason(client, VPS), 'Access Denied');
  asMember({ role: 'viewer' });
  assert.match((await terminalDenialReason(client, id))!, /role/);
  asMember(null);
  assert.equal(await terminalDenialReason(client, id), 'Access Denied');
});
