import type { UserContext } from '@superagent/shared';

/**
 * A digital employee exists because someone installed Link, signed in and created one on their computer: they answer
 * for it. The knowledge module keeps the company's employees (it holds the organization record), so it fills this in
 * when it is mounted; the workers module only asks for one.
 */
export interface OwnEmployeeInput { name: unknown; duty: unknown; takeOver?: unknown }
export interface OwnEmployee { employeeId: string; name: string; duty: string; takenOver?: string[] }

/**
 * Who else keeps things by employee: when a new employee takes over a retired one, each moves what it keeps (groups,
 * schedules, unfinished tasks, mail accounts, credentials) and says how many it moved.
 */
export type TakeOverHook = (tenantId: string, from: string, to: string, ownerUserId: string) => Promise<Record<string, number>>;
export const takeOverHooks = new Map<string, TakeOverHook>();

export const ownEmployees: {
  create: ((user: UserContext, input: OwnEmployeeInput) => Promise<OwnEmployee>) | null;
  /** The member who answers for an employee, or a manager, gives it another name. */
  rename: ((user: UserContext, employeeId: string, name: unknown) => Promise<{ employeeId: string; name: string }>) | null;
  /** Marks the employees of a removed computer retired; returns those newly marked. */
  retire?: ((user: UserContext, employeeIds: string[], from: string, clients?: Record<string, string>) => Promise<string[]>) | null;
} = { create: null, rename: null, retire: null };
