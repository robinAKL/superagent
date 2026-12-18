/**
 * v2 groups HTTP API (/api/v1/groups). Persists every message in PostgreSQL (via the bound GroupStore) and checks
 * company + group membership on every call (see access.ts). The protocol rules (wake routing, modes, board) come
 * from packages/room-protocol as it lands; this module owns storage and authorisation.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { UserContext } from '@superagent/shared';
import { mountGroupMcp } from './mcp.js';
import { employeeSeats, groupEmployees } from './employees.js';
import { groupAccess, holds, isCompanyAdmin, speakingSeat, type GroupAccess } from './access.js';
import { MemoryGroupStore, SeatConflictError, type GroupKind, type GroupMode, type GroupStore, type MessageKind, type NewSeat, type PermissionMode, type SeatRole, type Visibility } from './store.js';

let store: GroupStore = new MemoryGroupStore();
/** Production binds the PostgreSQL store at start-up (src/index.ts); tests may bind their own. */
export function bindGroupStore(next: GroupStore): void { store = next; }
export function groupStore(): GroupStore { return store; }

const KINDS: GroupKind[] = ['project', 'topic', 'direct'];
const MODES: GroupMode[] = ['open', 'sequential', 'deliver'];
const VISIBILITIES: Visibility[] = ['private', 'tenant'];
const ROLES: SeatRole[] = ['manager', 'member', 'guest'];
const PERMISSION_MODES: PermissionMode[] = ['strict', 'standard', 'full'];
const POSTABLE_KINDS: MessageKind[] = ['message', 'status', 'plan'];
const TAG_RE = /^\s*\[(DECISION|TODO|STATUS|RESULT|PLAN|BLOCKER)\]/gm;
const MAX_BODY = 32_000;

/** Minutes tags present in a message body, each once, in order of first appearance. */
export function parseTags(body: string): string[] {
  return [...new Set([...body.matchAll(TAG_RE)].map((m) => m[1]!))];
}

type Body = Record<string, unknown>;
const str = (v: unknown, max = 500) => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : undefined);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[]) => (allowed.includes(v as T) ? (v as T) : undefined);
const bad = (reply: FastifyReply, error: string) => reply.code(400).send({ error });
const forbidden = (reply: FastifyReply) => reply.code(403).send({ error: 'forbidden' });

function userOf(req: FastifyRequest): UserContext {
  if (!req.user) throw new Error('groups module mounted without authentication');
  return req.user;
}

async function readable(req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply): Promise<GroupAccess | null> {
  const access = await groupAccess(store, userOf(req), req.params.id);
  if (!access?.read) { forbidden(reply); return null; }
  return access;
}

export const groupsModule: FastifyPluginAsync = async (app) => {
  // Agents use the same rules through MCP tools (group_send / group_inbox / group_task): POST /api/v1/groups/mcp.
  mountGroupMcp(app, () => store);

  app.get('/', async (req) => {
    const user = userOf(req);
    return { groups: await store.listGroups(user.tenantId, user.userId, isCompanyAdmin(user)) };
  });

  app.get('/employees', async (req) => ({
    employees: groupEmployees(userOf(req)).map(({ id, name, status, duty }) => ({ id, name: name.trim() || id, status, duty })),
  }));

  app.post<{ Body: Body }>('/', async (req, reply) => {
    const user = userOf(req);
    const b = req.body ?? {};
    const displayName = str(b.displayName, 80) ?? user.userId;
    const title = b.name ?? b.topic ?? '';
    if (typeof title !== 'string' || title.trim().length > 120) return bad(reply, 'invalid_name');
    const ids = b.employeeIds;
    if (ids !== undefined && (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length)) {
      return bad(reply, 'invalid_employees');
    }
    const agents = ids ? await employeeSeats(user, ids, [displayName]) : [];
    if (!agents) return forbidden(reply);
    const suggested = agents.slice(0, 3).map(a => a.displayName).join('、');
    const name = title.trim() || suggested.slice(0, 120).replace(/[\uD800-\uDBFF]$/, '').trim();
    if (!name) return bad(reply, 'name_required');
    const kind = b.kind === undefined ? 'project' : oneOf(b.kind, KINDS);
    const mode = b.mode === undefined ? 'open' : oneOf(b.mode, MODES);
    const visibility = b.visibility === undefined ? 'private' : oneOf(b.visibility, VISIBILITIES);
    if (!kind || !mode || !visibility) return bad(reply, 'invalid_field');
    try {
      const created = await store.createGroup(user.tenantId,
        { kind, name, purpose: typeof b.purpose === 'string' ? b.purpose.slice(0, 4000) : '', mode, visibility, createdBy: user.userId },
        { kind: 'human', userId: user.userId, displayName, role: 'manager' }, agents);
      // Preserve 201 for existing name-only API clients.
      return reply.code(ids ? 200 : 201).send(created);
    } catch (e) {
      if (e instanceof SeatConflictError) return reply.code(409).send({ error: e.message });
      throw e;
    }
  });

  app.get<{ Params: { id: string } }>('/:id', async (req, reply) => {
    const access = await readable(req, reply); if (!access) return;
    const authorSeats = await store.listAuthorSeats(userOf(req).tenantId, access.group.id);
    return {
      group: access.group,
      seats: access.seats,
      authorSeats,
      mySeatIds: access.mine.map((s) => s.id),
      canManage: access.administer,
      canModerate: access.manage,
    };
  });

  app.patch<{ Params: { id: string }; Body: Body }>('/:id', async (req, reply) => {
    const access = await readable(req, reply); if (!access) return;
    if (!access.manage) return forbidden(reply);
    const b = req.body ?? {};
    const patch: Record<string, unknown> = {};
    if (b.name !== undefined || b.topic !== undefined) { const n = str(b.name ?? b.topic, 120); if (!n) return bad(reply, 'invalid_name'); patch.name = n; }
    if (b.purpose !== undefined) { if (typeof b.purpose !== 'string') return bad(reply, 'invalid_purpose'); patch.purpose = b.purpose.slice(0, 4000); }
    if (b.mode !== undefined) { const m = oneOf(b.mode, MODES); if (!m) return bad(reply, 'invalid_mode'); patch.mode = m; }
    if (b.visibility !== undefined) { const v = oneOf(b.visibility, VISIBILITIES); if (!v) return bad(reply, 'invalid_visibility'); patch.visibility = v; }
    if (b.retentionDays !== undefined) {
      if (b.retentionDays !== null && !(Number.isInteger(b.retentionDays) && (b.retentionDays as number) > 0)) return bad(reply, 'invalid_retention');
      patch.retentionDays = b.retentionDays;
    }
    if (b.leadSeatId !== undefined) {
      if (b.leadSeatId !== null && !access.seats.some((s) => s.id === b.leadSeatId && s.kind === 'agent')) return bad(reply, 'lead_must_be_agent_seat');
      patch.leadSeatId = b.leadSeatId;
    }
    const group = await store.updateGroup(userOf(req).tenantId, access.group.id, patch);
    if (!group) return reply.code(409).send({ error: 'group_unavailable' });
    return { group };
  });

  app.post<{ Params: { id: string } }>('/:id/archive', async (req, reply) => {
    const access = await readable(req, reply); if (!access) return;
    if (!access.manage) return forbidden(reply);
    return { archived: await store.archiveGroup(userOf(req).tenantId, access.group.id) };
  });

  // Delete: only the creator or a company admin (a manager seat is not enough). Soft delete — the group leaves every list, its old
  // link answers 403, waiting agents stop, and other groups are untouched.
  app.delete<{ Params: { id: string } }>('/:id', async (req, reply) => {
    const access = await readable(req, reply); if (!access) return;
    if (!access.administer) return forbidden(reply);
    return { deleted: await store.deleteGroup(userOf(req).tenantId, access.group.id, userOf(req).userId) };
  });

  app.get<{ Params: { id: string } }>('/:id/seats', async (req, reply) => {
    const access = await readable(req, reply); if (!access) return;
    return { seats: access.seats };
  });

  // Only the creator or a company admin adds people and agents (a manager seat is not enough).
  app.post<{ Params: { id: string }; Body: Body }>('/:id/seats', async (req, reply) => {
    const user = userOf(req);
    const access = await readable(req, reply); if (!access) return;
    if (!access.administer) return forbidden(reply);
    if (access.group.archivedAt) return reply.code(409).send({ error: 'archived' });
    const b = req.body ?? {};
    if (b.employeeId !== undefined) {
      const seats = await employeeSeats(user, [b.employeeId], access.seats.map(s => s.displayName));
      if (!seats) return forbidden(reply);
      try {
        return reply.code(201).send({ seat: await store.addSeat(user.tenantId, access.group.id, seats[0]!) });
      } catch (e) {
        if (e instanceof SeatConflictError) return reply.code(409).send({ error: e.message });
        throw e;
      }
    }
    const kind = oneOf(b.kind, ['human', 'agent'] as const);
    const displayName = str(b.displayName, 80);
    if (!kind || !displayName) return bad(reply, 'kind_and_display_name_required');
    const role = b.role === undefined ? 'member' : oneOf(b.role, ROLES);
    if (!role) return bad(reply, 'invalid_role');
    let seat: NewSeat;
    if (kind === 'human') {
      const userId = str(b.userId, 200);
      if (!userId) return bad(reply, 'user_id_required');
      seat = { kind, userId, displayName, role };
    } else {
      const ownerUserId = str(b.ownerUserId, 200) ?? user.userId;
      const adapter = str(b.adapter, 60);
      if (!adapter) return bad(reply, 'adapter_required');
      const permissionMode = b.permissionMode === undefined ? undefined : oneOf(b.permissionMode, PERMISSION_MODES);
      if (b.permissionMode !== undefined && !permissionMode) return bad(reply, 'invalid_permission_mode');
      // Only company admins seat an agent that belongs to someone else.
      if (ownerUserId !== user.userId && !isCompanyAdmin(user)) return forbidden(reply);
      seat = {
        kind, ownerUserId, adapter, displayName, role: role === 'manager' ? 'member' : role,
        deviceId: str(b.deviceId, 200) ?? null, workspacePath: str(b.workspacePath, 1000) ?? null,
        wakeRules: b.wakeRules && typeof b.wakeRules === 'object' && !Array.isArray(b.wakeRules) ? (b.wakeRules as Record<string, unknown>) : {},
        permissionMode: permissionMode ?? null,
      };
    }
    try {
      return reply.code(201).send({ seat: await store.addSeat(user.tenantId, access.group.id, seat) });
    } catch (e) {
      if (e instanceof SeatConflictError) return reply.code(409).send({ error: e.message });
      throw e;
    }
  });

  app.delete<{ Params: { id: string; seatId: string } }>('/:id/seats/:seatId', async (req, reply) => {
    const user = userOf(req);
    const access = await readable(req, reply); if (!access) return;
    const target = access.seats.find((s) => s.id === req.params.seatId);
    if (!target) return reply.code(404).send({ error: 'seat_not_found' });
    // The creator / a company admin removes anyone (people and agents). Anyone else may only leave: remove their own person seat.
    if (!access.administer && !(target.kind === 'human' && holds(user, target))) return forbidden(reply);
    if (access.group.leadSeatId === target.id) await store.updateGroup(user.tenantId, access.group.id, { leadSeatId: null });
    return { removed: await store.removeSeat(user.tenantId, access.group.id, target.id) };
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string; limit?: string } }>('/:id/messages', async (req, reply) => {
    const access = await readable(req, reply); if (!access) return;
    const after = Math.max(0, Number.parseInt(req.query.after ?? '0', 10) || 0);
    const limit = Math.min(500, Math.max(1, Number.parseInt(req.query.limit ?? '100', 10) || 100));
    return { messages: await store.listMessages(userOf(req).tenantId, access.group.id, after, limit) };
  });

  app.post<{ Params: { id: string }; Body: Body }>('/:id/messages', async (req, reply) => {
    const user = userOf(req);
    const access = await readable(req, reply); if (!access) return;
    const b = req.body ?? {};
    const author = speakingSeat(access, typeof b.seatId === 'string' ? b.seatId : undefined);
    if (!author) return forbidden(reply);
    if (access.group.archivedAt) return reply.code(409).send({ error: 'archived' });
    const body = typeof b.body === 'string' ? b.body : '';
    if (!body.trim() || body.length > MAX_BODY) return bad(reply, 'invalid_body');
    const clientMessageId = str(b.clientMessageId, 128);
    if (!clientMessageId) return bad(reply, 'client_message_id_required');
    const kind = b.kind === undefined ? 'message' : oneOf(b.kind, POSTABLE_KINDS);
    if (!kind) return bad(reply, 'invalid_kind');
    const live = new Set(access.seats.map((s) => s.id));
    const mentions = Array.isArray(b.mentions) ? b.mentions.filter((m): m is string => typeof m === 'string') : [];
    if (mentions.some((m) => !live.has(m))) return bad(reply, 'unknown_mention');
    let replyToSeq: number | null = null;
    if (b.replyToSeq !== undefined && b.replyToSeq !== null) {
      if (!Number.isInteger(b.replyToSeq)) return bad(reply, 'invalid_reply_to');
      const target = await store.getMessage(user.tenantId, access.group.id, b.replyToSeq as number);
      if (!target) return bad(reply, 'reply_target_not_found');
      replyToSeq = target.seq;
      // Replying to someone addresses them (plan §9.2: reply-to = @).
      if (target.authorSeatId && target.authorSeatId !== author.id && live.has(target.authorSeatId)) mentions.push(target.authorSeatId);
    }
    const saved = await store.appendMessage(user.tenantId, access.group.id, {
      authorSeatId: author.id, kind, body, mentions: [...new Set(mentions)], tags: parseTags(body), replyToSeq, clientMessageId,
    });
    if (!saved) return reply.code(409).send({ error: 'archived' });
    return reply.code(saved.duplicate ? 200 : 201).send(saved);
  });
};
