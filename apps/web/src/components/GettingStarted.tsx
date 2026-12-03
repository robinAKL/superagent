import { useEffect, useState } from 'react';
import { api } from '../api';
import { useT } from '../i18n';

/**
 * The setup path in order (UX plan, main flow). Shown to an owner or admin until every step is done; each step's
 * state is read from the API that owns it, nothing is assumed. It waits for every answer before it renders, so it
 * never flashes a wrong state, and it stays away when an answer cannot be read.
 */
type StepId = 'model' | 'company' | 'knowledge' | 'link' | 'employee' | 'result';
const ORDER: StepId[] = ['model', 'company', 'knowledge', 'link', 'employee', 'result'];
const HREF: Record<StepId, string> = {
  model: '#settings?section=model', company: '#settings?section=company', knowledge: '#knowledge', link: '#connect', employee: '#connect', result: '#room',
};

const TEXT = {
  en: {
    title: 'Setup checklist ({n}/{total})',
    model: 'Connect a model', company: 'Describe the company and its boundaries', knowledge: 'Add materials to the knowledge base',
    link: 'Install Link on a computer and sign in', employee: 'Create a digital employee on that computer', result: 'Get the first result back',
    go: 'Go', done: 'Done', resultHint: 'Mention a digital employee in the command room to assign a task.',
  },
  zh: {
    title: '配置清单（{n}/{total}）',
    model: '连接模型', company: '填写企业信息与工作边界', knowledge: '往知识库添加资料',
    link: '在电脑上安装 Link 并登录', employee: '在这台电脑上创建数字员工', result: '收到第一份结果',
    go: '去完成', done: '已完成', resultHint: '在指挥室 @ 一名数字员工，给它分配任务。',
  },
};

async function json<T>(path: string): Promise<T | null> {
  try {
    const response = await api<T>(path);
    return response.status === 200 ? response.body : null;
  } catch { return null; }
}

export async function readSetupState(): Promise<Record<StepId, boolean> | null> {
  const [llm, company, overview, workers, tasks] = await Promise.all([
    json<{ status?: string }>('/api/v1/setup/llm'),
    json<{ context?: { name?: string } | null }>('/api/v1/sop/company-context'),
    json<{ items?: { confirmed: boolean }[] }>('/api/v1/knowledge/overview'),
    json<{ workers?: { kind?: string; revokedAt: number | null; capabilities?: { roomAssignments?: unknown[] } }[] }>('/api/v1/workers'),
    json<{ tasks?: { status: string }[] }>('/api/v1/room/tasks'),
  ]);
  if (!llm || !company || !overview || !workers || !tasks) return null;
  const computers = (workers.workers ?? []).filter(worker => worker.revokedAt === null && (worker.kind ?? 'link') === 'link');
  return {
    model: llm.status === 'configured',
    company: !!company.context?.name,
    knowledge: !!overview.items?.some(item => item.confirmed),
    // A digital employee exists once someone installed Link, signed in and created one there (P6).
    link: computers.length > 0,
    employee: computers.some(worker => (worker.capabilities?.roomAssignments?.length ?? 0) > 0),
    result: !!tasks.tasks?.some(task => task.status === 'completed' || task.status === 'reviewed'),
  };
}

export function GettingStarted() {
  const t = useT(TEXT);
  const [state, setState] = useState<Record<StepId, boolean> | null>(null);
  useEffect(() => {
    let stop = false;
    void readSetupState().then(next => { if (!stop) setState(next); });
    return () => { stop = true; };
  }, []);
  if (!state) return null;
  const done = ORDER.filter(step => state[step]).length;
  if (done === ORDER.length) return null;
  const next = ORDER.find(step => !state[step])!;
  return <details className="getting-started">
    <summary>{t('title', { n: done, total: ORDER.length })}</summary>
    <ol className="getting-started-steps">
      {ORDER.map(step => <li key={step} data-step={step} data-done={state[step] ? 'yes' : undefined} aria-current={step === next ? 'step' : undefined}>
        <span className="getting-started-name">{t(step)}</span>
        {state[step] ? <span className="status is-good">{t('done')}</span>
          : step === next ? (step === 'result' ? <a className="getting-started-link" href={HREF.result}>{t('resultHint')}</a> : <a className="btn small" href={HREF[step]}>{t('go')}</a>)
          : <a className="getting-started-link" href={HREF[step]}>{t('go')}</a>}
      </li>)}
    </ol>
  </details>;
}
