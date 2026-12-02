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
    title: 'Getting started: {n} of 6 done', hide: 'Hide', show: 'Show the steps',
    model: 'Connect a model', company: 'Describe the company and its boundaries', knowledge: 'Add materials to the knowledge base',
    link: 'Install Link on a computer and sign in', employee: 'Create a digital employee on that computer', result: 'Get the first result back',
    go: 'Go', done: 'Done', resultHint: 'Mention an employee below and ask for a piece of work.', next: 'Next: {step}',
  },
  zh: {
    title: '开始使用：已完成 {n} / 6 步', hide: '收起', show: '展开步骤',
    model: '连接模型', company: '填写企业信息与工作边界', knowledge: '往知识库添加资料',
    link: '在电脑上安装 Link 并登录', employee: '在这台电脑上创建数字员工', result: '收到第一份结果',
    go: '去完成', done: '已完成', resultHint: '在下方 @ 一名员工，交给它一件事。', next: '下一步：{step}',
  },
};

const HIDDEN_KEY = 'superagent.gettingStarted.folded';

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

/**
 * `compact` (the command room): one slim line with the next step until the person opens the list, so the conversation
 * keeps the window's height. A choice the person made (open or folded) is remembered either way.
 */
export function GettingStarted({ compact = false }: { compact?: boolean } = {}) {
  const t = useT(TEXT);
  const [state, setState] = useState<Record<StepId, boolean> | null>(null);
  const [folded, setFolded] = useState(() => {
    try { const saved = localStorage.getItem(HIDDEN_KEY); return saved === null ? compact : saved === '1'; } catch { return compact; }
  });
  useEffect(() => {
    let stop = false;
    void readSetupState().then(next => { if (!stop) setState(next); });
    return () => { stop = true; };
  }, []);
  if (!state) return null;
  const done = ORDER.filter(step => state[step]).length;
  if (done === ORDER.length) return null;
  const next = ORDER.find(step => !state[step])!;
  const fold = (value: boolean) => {
    setFolded(value);
    try { localStorage.setItem(HIDDEN_KEY, value ? '1' : '0'); } catch { /* not remembered */ }
  };
  return <section className={`getting-started${compact ? ' is-compact' : ''}`} aria-labelledby="getting-started-title">
    <div className="getting-started-head">
      <h2 id="getting-started-title">{t('title', { n: done })}</h2>
      {folded && compact ? <span className="getting-started-next">
        {t('next', { step: t(next) })}
        {next === 'result' ? null : <a className="getting-started-link" href={HREF[next]}>{t('go')}</a>}
      </span> : null}
      <button type="button" className="btn quiet small" aria-expanded={!folded} aria-controls="getting-started-steps" onClick={() => fold(!folded)}>
        {t(folded ? 'show' : 'hide')}
      </button>
    </div>
    {folded ? null : <ol id="getting-started-steps" className="getting-started-steps">
      {ORDER.map(step => <li key={step} data-step={step} data-done={state[step] ? 'yes' : undefined} aria-current={step === next ? 'step' : undefined}>
        <span className="getting-started-name">{t(step)}</span>
        {state[step] ? <span className="status is-good">{t('done')}</span>
          : step === next ? (step === 'result' ? <span className="helper">{t('resultHint')}</span> : <a className="btn small" href={HREF[step]}>{t('go')}</a>)
          : <a className="getting-started-link" href={HREF[step]}>{t('go')}</a>}
      </li>)}
    </ol>}
  </section>;
}
