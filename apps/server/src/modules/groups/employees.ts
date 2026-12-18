import type { UserContext } from '@superagent/shared';
import { registryEmployees } from '../room/index.js';
import { workersState, workerMayRun, workerStatus } from '../workers/index.js';
import { isCompanyAdmin } from './access.js';
import type { NewSeat } from './store.js';

/** Same tenant-scoped directory and live Link presence as /room/roster, with the seat ownership rule applied. */
export function groupEmployees(user: UserContext) {
  return registryEmployees().filter(e => !e.retired && (e.ownerUserId === user.userId || isCompanyAdmin(user)));
}

/** Resolve the employee on the server. Never take its owner, device, or permission level from the picker. */
export async function employeeSeats(user: UserContext, ids: unknown[], existingNames: string[]): Promise<NewSeat[] | null> {
  const roster = new Map(groupEmployees(user).map(e => [e.id, e]));
  if (ids.some(id => typeof id !== 'string' || !roster.has(id))) return null;
  const workers = await workersState.registry.list(user.tenantId);
  const names = new Set(existingNames.map(name => name.toLowerCase()));
  const now = workersState.now();
  return ids.map(id => {
    const employee = roster.get(id as string)!;
    const bindings = workers.flatMap(worker => {
      if (worker.revokedAt !== null || worker.kind !== 'link' || worker.createdBy !== employee.ownerUserId) return [];
      return (worker.capabilities.roomAssignments ?? []).flatMap(binding => {
        if (binding.employeeId !== employee.id || !workerMayRun(worker, binding)) return [];
        const project = worker.capabilities.projects?.find(p => p.id === binding.projectId);
        if (worker.capabilities.projects && !project) return [];
        return [{ worker, project }];
      });
    });
    const live = bindings.filter(b => workerStatus(b.worker, now) !== 'offline');
    // Ambiguous or unpaired employees can join without granting a device access.
    const binding = live.length === 1 ? live[0] : bindings.length === 1 ? bindings[0] : undefined;
    const base = employee.name.trim() || employee.id;
    let displayName = base;
    for (let i = 2; names.has(displayName.toLowerCase()); i++) displayName = `${base} (${i})`;
    names.add(displayName.toLowerCase());
    return {
      kind: 'agent', displayName, employeeId: employee.id, ownerUserId: employee.ownerUserId,
      deviceId: binding?.worker.id ?? null, adapter: binding?.project?.agent ?? 'employee',
      workspacePath: binding?.project?.directory ?? null,
    };
  });
}
