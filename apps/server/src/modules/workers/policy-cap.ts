import type { PermissionMode } from './registry.js';

/**
 * The company's limit on how much a digital employee may do on a computer without asking (P4). People set their own
 * employees' mode on their own computers, up to this limit; a lower limit also lowers what is already set when Link
 * reads it. "full" (the default) means no limit beyond each person's own choice.
 */
export const MODE_RANK: Record<PermissionMode, number> = { strict: 0, standard: 1, full: 2 };

export function withinCap(mode: PermissionMode, cap: PermissionMode): boolean {
  return MODE_RANK[mode] <= MODE_RANK[cap];
}

/** The mode in effect: the one chosen, or the company's limit when that is lower. */
export function capped(mode: PermissionMode, cap: PermissionMode): PermissionMode {
  return withinCap(mode, cap) ? mode : cap;
}

export interface PolicyCap { maxMode: PermissionMode; updatedBy: string | null; updatedAt: string | null }

export interface PolicyCapStore {
  get(tenantId: string): Promise<PolicyCap>;
  set(tenantId: string, maxMode: PermissionMode, userId: string, at: string): Promise<PolicyCap>;
}

const NONE: PolicyCap = { maxMode: 'full', updatedBy: null, updatedAt: null };

export class MemoryPolicyCapStore implements PolicyCapStore {
  private readonly rows = new Map<string, PolicyCap>();
  async get(tenantId: string) { return { ...(this.rows.get(tenantId) ?? NONE) }; }
  async set(tenantId: string, maxMode: PermissionMode, userId: string, at: string) {
    const row = { maxMode, updatedBy: userId, updatedAt: at };
    this.rows.set(tenantId, row);
    return { ...row };
  }
}

interface Queryable { query<T>(sql: string, params: readonly unknown[]): Promise<{ rows: T[] }> }

export class PgPolicyCapStore implements PolicyCapStore {
  constructor(private readonly db: Queryable) {}
  async get(tenantId: string): Promise<PolicyCap> {
    const { rows } = await this.db.query<{ max_mode: PermissionMode; updated_by: string; updated_at: Date | string }>(
      'SELECT max_mode, updated_by, updated_at FROM worker_policy_caps WHERE tenant_id = $1', [tenantId]);
    const row = rows[0];
    return row ? { maxMode: row.max_mode, updatedBy: row.updated_by, updatedAt: new Date(row.updated_at).toISOString() } : { ...NONE };
  }
  async set(tenantId: string, maxMode: PermissionMode, userId: string, at: string): Promise<PolicyCap> {
    await this.db.query(
      `INSERT INTO worker_policy_caps (tenant_id, max_mode, updated_by, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id) DO UPDATE SET max_mode = EXCLUDED.max_mode, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
      [tenantId, maxMode, userId, at]);
    return { maxMode, updatedBy: userId, updatedAt: at };
  }
}
