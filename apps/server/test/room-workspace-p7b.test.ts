import type { SopGraph, UserContext } from '@superagent/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { runAnalysis } from '../src/modules/analysis/service.js';
import { knowledgeHooks, type Evidence } from '../src/modules/knowledge/domain.js';
import { MemoryKnowledgeRepository } from '../src/modules/knowledge/repository.js';
import { KnowledgeService } from '../src/modules/knowledge/service.js';
import { publishedWorkflows, sopState } from '../src/modules/sop/index.js';
import { SopRuntime } from '../src/modules/sop/sop.js';

/** P7b: a group has its own workflows, and its own ontology drawn from its own knowledge only. */
const tenantId = 'p7b';
const member = (userId: string, roles: UserContext['roles'] = ['employee']): UserContext => ({ tenantId, userId, roles, projectScopes: [] });
const lead = member('lead'), other = member('other'), boss = member('boss', ['owner']);
const saved = { ...knowledgeHooks };
afterEach(() => { Object.assign(knowledgeHooks, saved); });

function groups() {
  knowledgeHooks.roomsOf = (ctx) => (ctx.userId === 'other' ? ['room-1'] : ['room-1', 'room-2']);
  knowledgeHooks.inRoom = (ctx, roomId) => roomId === 'room-2' && ctx.userId !== 'other';
  knowledgeHooks.managesRoom = (ctx, roomId) => roomId === 'room-2' && ctx.userId === 'lead';
}

/** A model that drafts one business object per line it reads ("对象：名称"), and says which quotes it read. */
function model() {
  const read: string[] = [];
  return {
    read,
    async recommend(input: { evidence: Evidence[] }) {
      read.push(...input.evidence.map((e) => e.quote));
      return input.evidence.flatMap((evidence) => [...evidence.quote.matchAll(/对象：(\S+)/g)].map((match) => {
        const start = evidence.start + (match.index ?? 0);
        return { key: `obj-${match[1]}`, kind: 'object', name: match[1]!, description: '业务对象', evidence: [{ ...evidence, start, end: start + match[0].length, quote: match[0] }] };
      }));
    },
  };
}

describe('a group\'s ontology', () => {
  it('is drawn from the group\'s own knowledge only, started by whoever manages the group, and kept apart', async () => {
    groups();
    const repo = new MemoryKnowledgeRepository();
    let queued = '';
    const m = model();
    const service = new KnowledgeService({ repo, model: m, enqueue: async (_ctx, run) => { queued = run; } });
    await service.uploadLocal(boss, { name: 'company.md', text: '对象：客户' });
    await service.uploadLocal(lead, { name: 'site.md', text: '对象：页面', roomId: 'room-2' });

    await expect(service.startAnalysis(other, { roomId: 'room-2' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(service.startAnalysis(lead)).rejects.toMatchObject({ code: 'forbidden' }); // the company's analysis is a manager's
    await service.startAnalysis(lead, { roomId: 'room-2' });
    const run = (await repo.read(lead)).analyses.at(-1)!;
    expect(run).toMatchObject({ roomId: 'room-2', actor: { userId: 'lead', knowledgeRooms: ['room-2'] } });
    // The worker runs it as the run's actor, in another process where no group membership is known.
    knowledgeHooks.roomsOf = () => [];
    await runAnalysis(repo, m, run.actor, queued);
    expect(m.read).toEqual(['对象：页面']);
    groups();
    expect((await repo.read(lead)).recommendations.map((r) => [r.name, r.roomId])).toEqual([['页面', 'room-2']]);

    // The company's own analysis neither reads the group's knowledge nor touches the group's drafts.
    m.read.length = 0;
    await service.startAnalysis(boss);
    await runAnalysis(repo, m, (await repo.read(boss)).analyses.at(-1)!.actor, queued);
    expect(m.read).toEqual(['对象：客户']);
    expect((await repo.read(boss)).recommendations.map((r) => [r.name, r.roomId ?? null]).sort()).toEqual([['客户', null], ['页面', 'room-2']]);
    // Someone outside the group does not see the group's drafts; someone in it does.
    expect((await service.recommendations(other)).recommendations.map((r) => r.name)).not.toContain('页面');
    expect((await service.recommendations(lead)).recommendations.map((r) => r.name)).toContain('页面');
  });

  it('a group with nothing in its knowledge has nothing to analyse', async () => {
    groups();
    const service = new KnowledgeService({ repo: new MemoryKnowledgeRepository(), model: model(), enqueue: async () => undefined });
    await expect(service.startAnalysis(lead, { roomId: 'room-2' })).rejects.toMatchObject({ code: 'no_evidence' });
  });
});

const graph: SopGraph = {
  nodes: [
    { id: 't', kind: 'trigger', label: '收到发票', ref: 'mail:inbox' },
    { id: 'a', kind: 'agent', label: '超级智能体分派' },
    { id: 'e', kind: 'employee', label: '应付专员', ref: 'emp-1' },
    { id: 'r', kind: 'tool', label: '查询采购单', ref: 'erp.lookup' },
    { id: 'h', kind: 'human_review', label: '财务审核' },
    { id: 'w', kind: 'tool', label: '登记付款', ref: 'erp.pay' },
  ],
  edges: [{ from: 't', to: 'a' }, { from: 'a', to: 'e' }, { from: 'e', to: 'r' }, { from: 'r', to: 'h' }, { from: 'h', to: 'w' }],
};
const ctx = { employees: { 'emp-1': { status: 'active' as const } }, tools: { 'erp.lookup': { stage: 'available' as const, effect: 'read' as const }, 'erp.pay': { stage: 'available' as const, effect: 'write' as const } } };

describe('a group\'s workflows', () => {
  it('lists the group\'s own workflows first, then the company-wide ones; the company room only the company-wide', async () => {
    sopState.current = new SopRuntime();
    const publish = (sopId: string, title: string, roomId?: string) => {
      const draft = sopState.current.draft(sopId, { requiredFields: ['invoiceNo', 'amount'], threshold: { field: 'amount', max: 5000 }, employeeStatus: 'active', graph, workflow: { title, completion: '' }, ...(roomId ? { roomId } : {}) });
      expect(sopState.current.validate(draft.id, ctx).status).toBe('passed');
      sopState.current.publish(draft.id, undefined, ctx);
    };
    publish('company-intake', '公司收件');
    publish('site-release', '官网发布', 'room-2');
    publish('other-group', '别的群', 'room-3');
    expect((await publishedWorkflows(tenantId, 'room-2')).map((w) => [w.title, w.roomId])).toEqual([['官网发布', 'room-2'], ['公司收件', null]]);
    expect((await publishedWorkflows(tenantId, 'room-1')).map((w) => w.title)).toEqual(['公司收件']);
    expect((await publishedWorkflows(tenantId)).map((w) => w.title).sort()).toEqual(['公司收件', '别的群', '官网发布'].sort());
  });
});
