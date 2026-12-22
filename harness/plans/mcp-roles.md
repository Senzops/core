# mcp-roles

**Goal.** An organization's MCP key can read what its creator can currently read, and stops working when
the creator leaves. Depends on `schema-tenant-scope`. Out of scope: write tools, key scopes, the dashboard UI.

## Current behaviour

`src/middlewares/mcpAuth.ts` resolves a key to an `ownerId` only. MCP calls the controllers directly
(`src/mcp/registry.ts`), past `enforceOrgPermissions`, so a member with `logs: []` can create a key and read
the organization's logs. Keys do not record who created them.

## Change

- `src/models/Mcp.ts`: optional `createdBy?: string` (user id), with a comment that keys without it predate
  this change and keep full read access.
- `src/controllers/mcp/main.ts` (`createMcpKey`) and `src/controllers/data/importConfig.ts` (MCP keys):
  set `createdBy` to `req.user.uid`.
- `src/middlewares/mcpAuth.ts`: cache and return `{ ownerId, createdBy }`. When `ownerId` starts with `org_`
  and `createdBy` is set, read the membership **on every request** (one indexed lookup, not cached, so a
  role change applies at once) and set `req.orgContext` in the shape `resolveWorkspace` uses. No membership:
  403 `The member who created this key is no longer in the organization. Create a new key.`
  Personal keys and keys without `createdBy` get no `orgContext` and behave as today.
- `src/mcp/registry.ts`: `export interface McpCaller { ownerId: string; orgContext?: OrgContext }`.
  `simulateExpressCall` takes the caller instead of the owner id and puts both values on the fake request,
  so controllers that check permissions themselves (`getWidgetData`, `getDynamicSchema`) keep working.
- `src/middlewares/orgPermissions.ts`:
  - `hasOrgPermission` and `canReadTarget` accept `Pick<Request, 'orgContext'>`.
  - Add `canUseMcpTool(caller, toolName)`: the tool's prefix (up to the first `_`) maps to a resource:
    `apm`, `rum`, `task`→tasks, `queue`→tasks, `logs`, `error`→errors, `web`, `uptime`→monitors, `vps`→servers,
    `firebase`→databases, `database`→databases, `alerts`, `views`, `ai`→mcp. `billing`, `schema` and
    `platform` are allowed, as over HTTP. **An unknown prefix is refused** when there is an `orgContext`.
- `src/mcp/tools.ts`: `registerSenzorTools(server, caller)`; every `execute` takes `caller: McpCaller` (mechanical
  rename). Check `canUseMcpTool` before the plan gate; refuse with `isError: true` and a text naming the
  missing permission. The tool list stays complete.
- `src/mcp/resources.ts`: same caller. Give `senzor://apm/...` and `senzor://incidents/...` the resources
  `apm` and `alerts`, and refuse with an error when they are not readable.
- `src/controllers/mcp/agent.ts`: build the caller from the request. For the deprecated SSE transport,
  `/messages` must refuse (404, as for an unknown session) when `req.ownerId` is not the session's owner, and
  must update the session caller's `orgContext` from the current request, so that a role change applies there too.

## Compatibility

- Existing keys have no `createdBy` and keep working unchanged. No migration.
- New organization keys lose access when their creator is demoted or leaves. Release note needed.
- `GET /mcp/keys` gains `createdBy`. Personal workspaces see no difference.

## Acceptance checks

New `src/tests/security/mcpRoles.test.ts`:

- Every tool name in `MCP_TOOLS` (export it) has a known prefix. This is what keeps a new tool from being forgotten.
- Over real HTTP with the router, as `mcpTransport.test.ts` does: a key whose creator has `logs: []` gets `isError` from
  `logs_query`, and the controller is not reached. **Fails today.** The same key can call `apm_list_services`.
- A widget on `logs` read through `views_get_widget_data` by that key is refused.
- The creator is removed: next request is 403, although the key itself is cached.
- A legacy organization key without `createdBy`, and a personal key, can call `logs_query`.
- `createMcpKey` stores `createdBy`.
- `senzor://incidents/...` is refused for a creator with `alerts: []`.
- `npm run verify` exits 0.

**Rollback.** Revert the commit. `createdBy` stays on new keys and is ignored.
