import './setup';
import fs from 'node:fs';
import path from 'node:path';
import test, { mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { authenticateUser } from '../../middlewares';
import { resolveWorkspace } from '../../middlewares/orgAuth';
import { enforceOrgPermissions, resolvePermissionRule } from '../../middlewares/orgPermissions';
import { OrganizationMember, OrgRole } from '../../models/Organization';
import { findExcessGrant } from '../../controllers/organization/main';
import { query } from './setup';

afterEach(() => mock.restoreAll());

const run = async (middleware: any, req: any) => {
  let status = 0; let body: any; let passed = false;
  const res: any = { status: (code: number) => { status = code; return res; }, json: (value: any) => { body = value; return res; } };
  await middleware(req, res, () => { passed = true; });
  return { passed, status, body };
};

test('demo mode cannot read an organization it does not belong to', async () => {
  const lookup = mock.method(OrganizationMember, 'findOne', () => query(null));
  const req: any = { method: 'GET', headers: { 'x-demo-mode': 'true', 'x-org-id': '64b000000000000000000001' } };
  assert.equal((await run(authenticateUser, req)).passed, true);
  const result = await run(resolveWorkspace, req);
  assert.equal(result.passed, false);
  assert.equal(result.status, 403);
  assert.equal(req.ownerId, undefined);
  assert.equal((lookup.mock.calls[0].arguments[0] as any).userId, req.user.uid);
});

test('demo mode is a viewer in a seeded organization, whatever its stored role', async () => {
  mock.method(OrganizationMember, 'findOne', () => query({ _id: 'm1', role: 'owner', permissions: { servers: ['delete'] } }));
  const req: any = { method: 'GET', user: { uid: 'demo', isDemo: true }, headers: { 'x-org-id': '64b000000000000000000001' } };
  assert.equal((await run(resolveWorkspace, req)).passed, true);
  assert.equal(req.orgContext.role, 'viewer');
  assert.deepEqual(req.orgContext.permissions, {});
});

const attempt = async (role: OrgRole, method: string, url: string, permissions: any = {}) =>
  (await run(enforceOrgPermissions, { method, path: url, orgContext: { orgId: 'o', role, permissions, memberId: 'm' } })).passed;

test('roles match the matrix shown in the member editor', async () => {
  for (const url of ['/vps/1', '/queue/1', '/firebase/1', '/ai/observability/1', '/alerts/policies/1', '/views/widgets/1', '/logs/keys/1']) {
    assert.deepEqual(
      [await attempt('viewer', 'GET', url), await attempt('viewer', 'PUT', url), await attempt('viewer', 'DELETE', url)], [true, false, false], url);
    assert.deepEqual(
      [await attempt('member', 'GET', url), await attempt('member', 'PUT', url), await attempt('member', 'DELETE', url)], [true, true, false], url);
    assert.equal(await attempt('admin', 'DELETE', url), true, url);
  }
  assert.equal(await attempt('viewer', 'DELETE', '/VPS/1'), false, 'Express paths are case-insensitive');
  assert.equal(await attempt('admin', 'POST', '/billing/cancel'), false);
  assert.equal(await attempt('owner', 'POST', '/billing/cancel'), true);
  assert.equal(await attempt('viewer', 'GET', '/billing/subscription'), true);
  assert.equal(await attempt('viewer', 'POST', '/views/execute'), true);
  assert.equal(await attempt('viewer', 'POST', '/ai/conversations'), true);
});

test('per-member overrides replace the role default', async () => {
  assert.equal(await attempt('viewer', 'PUT', '/vps/1', { servers: ['read', 'write'] }), true);
  assert.equal(await attempt('member', 'GET', '/logs', { logs: [] }), false);
});

test('personal workspaces are unrestricted', async () => {
  assert.equal((await run(enforceOrgPermissions, { method: 'DELETE', path: '/vps/1' })).passed, true);
});

test('every dashboard route has a permission rule', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../server/index.ts'), 'utf8');
  const routes = [...source.matchAll(/^apiRouter\.(get|post|put|patch|delete)\('([^']+)'/gm)];
  assert.ok(routes.length > 150, `only found ${routes.length} routes`);
  const denied = routes.filter(([, method, url]) => resolvePermissionRule(method.toUpperCase(), url).kind === 'deny');
  assert.deepEqual(denied.map(([, method, url]) => `${method} ${url}`), []);
  assert.match(source, /apiRouter\.use\(resolveWorkspace\);\s+apiRouter\.use\(enforceOrgPermissions\);/);
});

test('nested routes are guarded by the resource they return', async () => {
  for (const url of ['/apm/1/trace/2/logs', '/rum/1/trace/2/logs', '/task/1/run/2/logs']) {
    assert.equal(await attempt('member', 'GET', url, { logs: [] }), false, url);
    assert.equal(await attempt('viewer', 'GET', url), true, url);
  }
  assert.equal(await attempt('member', 'GET', '/apm/1/trace/2/errors', { errors: [] }), false);
  assert.equal(await attempt('viewer', 'GET', '/logs/key'), false, 'this GET creates a key');
  assert.equal(await attempt('viewer', 'GET', '/logs/keys'), true);
});

test('nobody can grant a permission they do not hold', () => {
  const admin = { role: 'admin' as const };
  assert.equal(findExcessGrant(admin, { role: 'member' }), null);
  assert.equal(findExcessGrant(admin, { role: 'member', permissions: { billing: ['write'] } }), 'billing:write');
  assert.equal(findExcessGrant({ role: 'owner' }, { role: 'member', permissions: { billing: ['write'] } }), null);
  assert.equal(findExcessGrant({ role: 'admin', permissions: { logs: [] } }, { role: 'viewer' }), 'logs:read');
  // Rights the owner granted earlier survive an admin's edit.
  const existing = { role: 'member' as const, permissions: { billing: ['read' as const] } };
  assert.equal(findExcessGrant(admin, { role: 'viewer', permissions: { billing: ['read'] } }, existing), null);
});
