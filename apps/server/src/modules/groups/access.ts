/**
 * Who may do what in a v2 group (refactor plan §2.4): access comes from the verified company (tenant) and the
 * group's seats, never from a room code or the request body.
 *   read    company admin/owner, the group's creator, anyone holding a seat (a person, or the owner of an agent seat), or any member of
 *           the company when the group is tenant-visible
 *   speak   only through a seat the caller holds
 *   administer  company admin/owner or the group's creator — nobody else. Deleting the group and adding / removing
 *           people and agents need this; a seat role (even manager) never grants it, so it cannot be delegated or kept
 *           across leave / re-join.
 *   manage  administer, or a person seat with role manager: renaming, archiving, document freeze, plan-start.
 * A group outside the caller's company is indistinguishable from one they may not see: both answer 403.
 */
import type { UserContext } from '@superagent/shared';
import type { Group, GroupStore, Seat } from './store.js';

export interface GroupAccess {
  group: Group;
  seats: Seat[];
  mine: Seat[];
  read: boolean;
  manage: boolean;
  administer: boolean;
}

export const isCompanyAdmin = (user: UserContext) => user.roles.includes('admin') || user.roles.includes('owner');

export const holds = (user: UserContext, seat: Seat) => (seat.kind === 'human' ? seat.userId === user.userId : seat.ownerUserId === user.userId);

export async function groupAccess(store: GroupStore, user: UserContext, groupId: string): Promise<GroupAccess | null> {
  const group = await store.getGroup(user.tenantId, groupId);
  if (!group) return null;
  const seats = await store.listSeats(user.tenantId, groupId);
  const mine = seats.filter((s) => holds(user, s));
  const admin = isCompanyAdmin(user);
  const creator = group.createdBy === user.userId;
  return {
    group, seats, mine,
    read: admin || creator || mine.length > 0 || group.visibility === 'tenant',
    manage: admin || creator || mine.some((s) => s.kind === 'human' && s.role === 'manager'),
    administer: admin || creator,
  };
}

/** The seat the caller speaks through: the one named (must be theirs), else their own person seat. */
export function speakingSeat(access: GroupAccess, seatId?: string): Seat | null {
  if (seatId) return access.mine.find((s) => s.id === seatId) ?? null;
  return access.mine.find((s) => s.kind === 'human') ?? null;
}
