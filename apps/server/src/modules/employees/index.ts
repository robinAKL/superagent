import type { FastifyPluginAsync } from 'fastify';
import { liveCurrent, tenantScoped } from '../../tenancy.js';
import { EmployeeService } from './employees.js';

/** One employee registry per company, shared with the executor's call-time authorisation. */
export const employeesState = tenantScoped(() => new EmployeeService());

/** Digital employee routes (T-42). */
export const employeesModule: FastifyPluginAsync<{ service?: EmployeeService }> = async (app, opts) => {
  const svc = opts.service ?? liveCurrent(employeesState);
  const view = (id: string) => {
    const e = svc.get(id);
    return { id: e.id, name: e.name, duty: e.duty, status: e.status, source: e.source, owner: e.owner, promptVersion: svc.currentPrompt(id).version, modelTier: e.modelTier,
      ...(e.retired ? { retired: e.retired } : {}) };
  };
  app.get('/', async () => svc.list().map((e) => view(e.id)));
  // ownerUserId names the person who answers for this employee (sees and reports its work in the command room).
  // Only admins and owners reach this module, so only they can put an employee in someone else's hands.
  app.post<{ Body: { name: string; duty: string; prompt: string; source?: 'recommended' | 'manual'; ownerUserId?: string } }>('/', async (req) => {
    const { ownerUserId, ...input } = req.body;
    return view(svc.create({ ...input, owner: typeof ownerUserId === 'string' && ownerUserId ? ownerUserId : req.user!.userId }).id);
  });
  app.put<{ Params: { id: string }; Body: { prompt: string } }>('/:id/prompt', async (req) => (svc.updatePrompt(req.params.id, req.body.prompt, req.user!.userId), view(req.params.id)));
  app.post<{ Params: { id: string } }>('/:id/pause', async (req) => (svc.pause(req.params.id), view(req.params.id)));
  app.post<{ Params: { id: string } }>('/:id/resume', async (req) => (svc.resume(req.params.id), view(req.params.id)));
  app.delete<{ Params: { id: string } }>('/:id', async (req, reply) => {
    try {
      svc.remove(req.params.id);
      return { deleted: true };
    } catch (e) {
      return reply.code(409).send({ error: 'has_active_work', message: (e as Error).message });
    }
  });
};
