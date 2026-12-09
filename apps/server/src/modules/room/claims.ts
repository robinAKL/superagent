import type { Queryable } from './pg-room.js';

/**
 * Claims: who has what, decided by one write (migration 0038). An employee's work starts only once its claim stands,
 * so the same message delivered twice, or two employees about to change the same thing, never both go ahead.
 */
export interface Claim {
  tenantId: string;
  roomId: string;
  key: string;
  taskId: string;
  employeeId: string;
}

export interface ClaimStore {
  /**
   * Takes the key for this task, or says which task has it. `over` is the task the caller found to be finished: the
   * claim passes on only if that task still holds it at the moment of writing.
   */
  claim(claim: Claim, over?: string): Promise<{ granted: boolean; holder: string }>;
  /** The objects claimed in a room, by the task that claimed them. */
  objects(tenantId: string, roomId: string): Promise<Map<string, string[]>>;
}

const OBJECT = 'object:';

/** One message is work for one employee once. The sender's message id stays the same however often it is delivered. */
export const deliveryKey = (clientMessageId: string, employeeId: string): string => `delivery:${clientMessageId}:${employeeId}`;

/** The same thing written two ways is one object: case, slashes, spaces, a trailing slash and a web address's scheme. */
export function objectKey(name: string): string | null {
  const text = name.normalize('NFKC').trim().toLowerCase().replaceAll('\\', '/').replace(/\s+/g, ' ');
  // A web address: without its scheme, www and #fragment.
  const web = /^https?:\/\/(?:www\.)?([^#]+)/.exec(text)?.[1];
  const clean = (web ?? text).replace(/^\.\//, '').replace(/\/+$/, '').trim();
  return clean ? OBJECT + clean.slice(0, 300) : null;
}

/** In memory one call runs to its end before the next: taking a key is a single step here too. */
export class MemoryClaimStore implements ClaimStore {
  private readonly rows = new Map<string, Claim>();

  async claim(claim: Claim, over?: string): Promise<{ granted: boolean; holder: string }> {
    const id = JSON.stringify([claim.tenantId, claim.roomId, claim.key]);
    const held = this.rows.get(id);
    if (held && held.taskId !== claim.taskId && held.taskId !== over) return { granted: false, holder: held.taskId };
    this.rows.set(id, { ...claim });
    return { granted: true, holder: claim.taskId };
  }

  async objects(tenantId: string, roomId: string): Promise<Map<string, string[]>> {
    return byTask([...this.rows.values()].filter((row) => row.tenantId === tenantId && row.roomId === roomId && row.key.startsWith(OBJECT))
      .map((row) => ({ key: row.key, task_id: row.taskId })));
  }
}

export const CLAIM_SQL = `
INSERT INTO room_claims (tenant_id, room_id, key, task_id, employee_id)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (tenant_id, room_id, key) DO UPDATE
  SET task_id = EXCLUDED.task_id, employee_id = EXCLUDED.employee_id, claimed_at = now()
  WHERE room_claims.task_id = EXCLUDED.task_id OR room_claims.task_id = $6
RETURNING task_id
`.trim();

const HOLDER_SQL = 'SELECT task_id FROM room_claims WHERE tenant_id = $1 AND room_id = $2 AND key = $3';
const OBJECTS_SQL = `SELECT key, task_id FROM room_claims WHERE tenant_id = $1 AND room_id = $2 AND key LIKE 'object:%' ORDER BY claimed_at`;

export class PgClaimStore implements ClaimStore {
  constructor(private readonly db: Queryable) {}

  async claim(claim: Claim, over?: string): Promise<{ granted: boolean; holder: string }> {
    const { rows } = await this.db.query<{ task_id: string }>(CLAIM_SQL, [claim.tenantId, claim.roomId, claim.key, claim.taskId, claim.employeeId, over ?? null]);
    if (rows[0]) return { granted: true, holder: claim.taskId };
    const held = await this.db.query<{ task_id: string }>(HOLDER_SQL, [claim.tenantId, claim.roomId, claim.key]);
    return { granted: false, holder: held.rows[0]?.task_id ?? '' };
  }

  async objects(tenantId: string, roomId: string): Promise<Map<string, string[]>> {
    return byTask((await this.db.query<{ key: string; task_id: string }>(OBJECTS_SQL, [tenantId, roomId])).rows);
  }
}

function byTask(rows: { key: string; task_id: string }[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const row of rows) found.set(row.task_id, [...(found.get(row.task_id) ?? []), row.key.slice(OBJECT.length)]);
  return found;
}

let store: ClaimStore = new MemoryClaimStore();
export const claimStore = (): ClaimStore => store;
export function bindClaimStore(db: Queryable | null): void {
  store = db ? new PgClaimStore(db) : new MemoryClaimStore();
}
