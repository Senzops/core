import { Request, Response, NextFunction } from 'express';
import { OrgAction, OrgResource } from '../models/Organization';
import { OrgContext, getEffectivePermissions } from './orgAuth';

// ============================================================================
// Organization permissions for the dashboard API
// ----------------------------------------------------------------------------
// Enforced once for the whole router instead of per route, so a new endpoint
// cannot ship unprotected: a write under a path that is not listed here is
// refused inside an organization. Personal workspaces are unaffected.
//
// GET -> read, POST/PUT/PATCH -> write, DELETE -> delete.
// ============================================================================

/** First path segment -> the resource shown in the member permission editor. */
const RESOURCE_BY_SEGMENT: Record<string, OrgResource> = {
  vps: 'servers',
  apm: 'apm',
  rum: 'rum',
  task: 'tasks',
  queue: 'tasks',         // no resource of its own; background jobs
  database: 'databases',
  firebase: 'databases',  // no resource of its own; stores an external credential
  uptime: 'monitors',
  'monitor-board': 'monitors',
  web: 'web',
  logs: 'logs',
  errors: 'errors',
  alerts: 'alerts',
  views: 'views',
  mcp: 'mcp',
  ai: 'mcp',              // labelled "AI / MCP" in the editor
  billing: 'billing',
};

/**
 * Paths whose controllers do their own check, or that are not organization data:
 *  - /org, /data: owner/admin checks in the controller
 *  - /shares: write access on the shared dashboard (controllers/view/share.ts)
 *  - /user: the caller's own account
 *  - /ai/conversations: any member may use the assistant
 */
const SELF_CHECKED = /^\/(org|data|shares|user|ai\/conversations)(\/|$)/;

/**
 * Nested routes that return a different resource than their first segment says,
 * or that hand out a credential on GET.
 */
const EXCEPTIONS: { path: RegExp; resource: OrgResource; action: OrgAction }[] = [
  { path: /^\/(apm|rum|task)\/[^/]+\/(trace|run)\/[^/]+\/logs\/?$/, resource: 'logs', action: 'read' },
  { path: /^\/apm\/[^/]+\/trace\/[^/]+\/errors\/?$/, resource: 'errors', action: 'read' },
  { path: /^\/logs\/key\/?$/, resource: 'logs', action: 'write' }, // creates or reveals an ingest key
];

/** Telemetry a widget or alert condition can query -> the resource that guards it. */
const RESOURCE_BY_TARGET: Record<string, OrgResource> = {
  apm: 'apm', runtime: 'apm', rum: 'rum', logs: 'logs', task: 'tasks', queue: 'tasks',
  vps: 'servers', database: 'databases', firebase: 'databases', uptime: 'monitors',
  errors: 'errors', web: 'web', ai: 'mcp',
};

const isGranted = (orgContext: OrgContext, resource: OrgResource, action: OrgAction): boolean =>
  !!getEffectivePermissions(orgContext.role, orgContext.permissions)[resource]?.includes(action);

/** Permission check for controllers whose resource depends on the request body. */
export const hasOrgPermission = (req: Pick<Request, 'orgContext'>, resource: OrgResource, action: OrgAction): boolean => {
  const orgContext = req.orgContext as OrgContext | undefined;
  return !orgContext || isGranted(orgContext, resource, action);
};

/** Custom queries can read any telemetry, so `views: read` alone is not enough. */
export const canReadTarget = (req: Pick<Request, 'orgContext'>, target: string): boolean => {
  const resource = RESOURCE_BY_TARGET[target];
  // An unknown target reads nothing: the query engine rejects it.
  return !resource || hasOrgPermission(req, resource, 'read');
};

/**
 * MCP tool name prefix -> the resource needed to call it; null is open to every
 * member, as over HTTP.
 */
const RESOURCE_BY_TOOL_PREFIX: Record<string, OrgResource | null> = {
  apm: 'apm', rum: 'rum', task: 'tasks', queue: 'tasks', logs: 'logs', error: 'errors', web: 'web',
  uptime: 'monitors', vps: 'servers', firebase: 'databases', database: 'databases', alerts: 'alerts',
  views: 'views', ai: 'mcp', billing: null, schema: null, platform: null,
};

/** undefined for a prefix that is not listed above. */
export const mcpToolResource = (toolName: string): OrgResource | null | undefined =>
  RESOURCE_BY_TOOL_PREFIX[toolName.split('_')[0]];

/** MCP calls controllers directly, past enforceOrgPermissions. An unlisted prefix is refused. */
export const canUseMcpTool = (caller: Pick<Request, 'orgContext'>, toolName: string): boolean => {
  if (!caller.orgContext) return true;
  const resource = mcpToolResource(toolName);
  return resource === null || (!!resource && hasOrgPermission(caller, resource, 'read'));
};

/** POST endpoints that only read. */
const READ_ONLY_POSTS = [
  /^\/views\/execute\/?$/,
  /^\/alerts\/conditions\/test\/?$/,
  /^\/rum\/[^/]+\/symbolicate\/?$/,
];

export type PermissionRule =
  | { kind: 'allow' }
  | { kind: 'deny' }
  | { kind: 'require'; resource: OrgResource; action: OrgAction };

export const resolvePermissionRule = (method: string, rawPath: string): PermissionRule => {
  // Express matches paths case-insensitively, so this must too.
  const path = rawPath.toLowerCase();
  const isRead = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';

  if (SELF_CHECKED.test(path)) return { kind: 'allow' };

  const exception = EXCEPTIONS.find((entry) => entry.path.test(path));
  if (exception) return { kind: 'require', resource: exception.resource, action: exception.action };

  const resource = RESOURCE_BY_SEGMENT[path.split('/')[1] ?? ''];
  if (!resource) return { kind: isRead ? 'allow' : 'deny' };

  // The organization page shows plan and usage to every member.
  if (resource === 'billing' && isRead) return { kind: 'allow' };

  if (isRead || (method === 'POST' && READ_ONLY_POSTS.some((re) => re.test(path)))) {
    return { kind: 'require', resource, action: 'read' };
  }
  return { kind: 'require', resource, action: method === 'DELETE' ? 'delete' : 'write' };
};

export const enforceOrgPermissions = (req: Request, res: Response, next: NextFunction) => {
  const orgContext = req.orgContext as OrgContext | undefined;
  if (!orgContext) return next();

  const rule = resolvePermissionRule(req.method, req.path);
  if (rule.kind === 'allow') return next();

  if (rule.kind === 'require' && isGranted(orgContext, rule.resource, rule.action)) return next();

  return res.status(403).json({
    error: 'Permission denied.',
    details: rule.kind === 'require'
      ? `Your role '${orgContext.role}' does not have '${rule.action}' permission on '${rule.resource}'.`
      : `Your role '${orgContext.role}' cannot perform this action.`,
    code: 'PERMISSION_DENIED',
  });
};
