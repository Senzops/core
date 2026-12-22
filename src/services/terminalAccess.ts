import { Vps } from '../models/Vps';
import { OrganizationMember } from '../models/Organization';
import { getEffectivePermissions } from '../middlewares/orgAuth';

export interface TerminalClient {
  uid: string;
  orgId?: string;
  isDemo?: boolean;
}

/**
 * Decides whether a dashboard session may open a shell on a server. Returns the
 * reason for a refusal, or null when access is granted.
 *
 * A terminal is root on the customer's host, so this is evaluated on every
 * connect rather than once per socket: a member who has been removed or
 * demoted loses access without having to reconnect.
 */
export const terminalDenialReason = async (client: TerminalClient, vpsId: unknown): Promise<string | null> => {
  if (client.isDemo) return 'The terminal is not available in demo mode';
  // The id arrives in a socket payload; an object here would be a query operator.
  if (typeof vpsId !== 'string' || !/^[0-9a-f]{24}$/i.test(vpsId)) return 'Access Denied';

  let ownerId = client.uid;
  if (client.orgId) {
    const member = await OrganizationMember.findOne({ orgId: client.orgId, userId: client.uid }).lean();
    if (!member) return 'Access Denied';
    const permissions = getEffectivePermissions(member.role, member.permissions || {});
    if (!permissions.servers?.includes('write')) return 'Your role does not allow terminal access';
    ownerId = `org_${client.orgId}`;
  }

  const vps = await Vps.exists({ _id: vpsId, ownerId });
  return vps ? null : 'Access Denied';
};
