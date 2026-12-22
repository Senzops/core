import { Request, Response, NextFunction } from 'express';
import { OrganizationMember, OrgResource, ROLE_DEFAULT_PERMISSIONS, OrgPermissions, OrgRole } from '../models/Organization';
import { logger } from '../utils/logger';

export interface OrgContext {
  orgId: string;
  role: OrgRole;
  permissions: OrgPermissions;
  memberId: string;
}

declare global {
  namespace Express {
    interface Request {
      ownerId?: string;
      orgContext?: OrgContext;
    }
  }
}

/**
 * Resolves the workspace context for every authenticated request.
 * If x-org-id header is present, validates membership and sets ownerId to "org_<orgId>".
 * Otherwise, falls back to the personal account (ownerId = user.uid).
 */
export const resolveWorkspace = async (req: Request, res: Response, next: NextFunction) => {
  const user = (req as any).user;
  if (!user?.uid) {
    return res.status(401).json({ error: 'Unauthorized: Missing user context.' });
  }

  const orgId = req.headers['x-org-id'] as string;

  if (!orgId) {
    (req as any).ownerId = user.uid;
    return next();
  }

  try {
    // Demo sessions take the same path: x-demo-mode is an unauthenticated header,
    // so skipping this lookup would let anyone read any organization.
    const member = await OrganizationMember.findOne({ orgId, userId: user.uid }).lean();

    if (!member) {
      return res.status(403).json({ error: 'Access denied: You are not a member of this organization.' });
    }

    (req as any).ownerId = `org_${orgId}`;
    (req as any).orgContext = {
      orgId,
      role: user.isDemo ? 'viewer' : member.role,
      permissions: user.isDemo ? {} : member.permissions || {},
      memberId: member._id.toString(),
    };

    next();
  } catch (error: any) {
    logger.error(`[OrgAuth] Failed to resolve workspace: ${error.message}`);
    return res.status(500).json({ error: 'Failed to resolve organization context.' });
  }
};

/**
 * Returns effective permissions for a member by merging role defaults with explicit overrides.
 * Explicit permissions fully replace the role default for that resource.
 */
export function getEffectivePermissions(role: OrgRole, overrides: OrgPermissions): OrgPermissions {
  const defaults = ROLE_DEFAULT_PERMISSIONS[role];
  const effective: OrgPermissions = { ...defaults };

  for (const [resource, actions] of Object.entries(overrides)) {
    if (Array.isArray(actions)) {
      effective[resource as OrgResource] = actions;
    }
  }

  return effective;
}
