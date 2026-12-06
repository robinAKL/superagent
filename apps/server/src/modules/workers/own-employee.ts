import type { UserContext } from '@superagent/shared';

/**
 * A digital employee exists because someone installed Link, signed in and created one on their computer: they answer
 * for it. The knowledge module keeps the company's employees (it holds the organization record), so it fills this in
 * when it is mounted; the workers module only asks for one.
 */
export interface OwnEmployeeInput { name: unknown; duty: unknown }
export interface OwnEmployee { employeeId: string; name: string; duty: string }

export const ownEmployees: {
  create: ((user: UserContext, input: OwnEmployeeInput) => Promise<OwnEmployee>) | null;
  /** The member who answers for an employee, or a manager, gives it another name. */
  rename: ((user: UserContext, employeeId: string, name: unknown) => Promise<{ employeeId: string; name: string }>) | null;
} = { create: null, rename: null };
