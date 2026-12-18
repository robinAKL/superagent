// v2 group workspace — scoped discussion and task actions.
import type { FormEvent } from 'react';
import type { Args, Seat, Topic, Task } from './groupClient';
export type Words = (zh: string, en: string) => string;
export type Run = (op: string, args: Args, done?: () => void) => void;
export function Avatar({ name }: { name: string }) {
  const hue = ['tool', 'process', 'employee', 'object'][name.codePointAt(0)! % 4];
  return (
    <span className="gw-avatar" style={{ color: 'var(--color-type-' + hue + ')' }} aria-hidden>
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}
type Props = { t: Words; me?: Seat; run: Run };
export function Thread({ topic: d, t, me, run }: Props & { topic: Topic }) {
  const speaking =
    d.stage === 'discussing' &&
    d.turns.some((x) => x.round === d.round && !x.absent && !x.text && x.seat === me?.displayName);
  const summary = d.stage === 'summing' && d.summarizer === me?.displayName;
  const c = d.conclusion;
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    run('discuss', {
      id: d.id,
      action: summary ? 'summarize' : 'speak',
      text: new FormData(e.currentTarget).get('text'),
    });
  }
  return (
    <section className="gw-thread">
      <div className="gw-row">
        <small>{d.id}</small>
        <strong>{d.question}</strong>
      </div>
      {Array.from({ length: d.rounds }, (_, i) => i + 1).map((r) => {
        const turns = d.turns.filter((x) => x.round === r);
        return (
          turns.length > 0 && (
            <div key={r}>
              <div className="gw-divider">{t('第 ' + r + ' 轮', 'Round ' + r)}</div>
              {turns.map((x) => (
                <div className="gw-post" key={x.seat}>
                  <Avatar name={x.seat} />
                  <div>
                    <b>{x.seat}</b>
                    <p>
                      {x.text || (
                        <small>{x.absent ? t('缺席', 'Absent') : t('等待发言', 'Waiting for a response')}</small>
                      )}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )
        );
      })}
      {c?.kind === 'conclusion' && (
        <div className="gw-result">
          <b>{t('讨论结论', 'Conclusion')}</b> <small>{c.by}</small>
          <p>{c.text}</p>
        </div>
      )}
      {c?.kind === 'options' && (
        <div>
          <b>{t('等待群主裁决', 'Waiting for the host')}</b>
          {c.options?.map((v, i) => (
            <p key={i}>
              {v}{' '}
              {me?.role === 'manager' && me.kind === 'human' && (
                <button className="btn" onClick={() => run('discuss', { id: d.id, action: 'decide', option: i + 1 })}>
                  {t('选定', 'Choose')}
                </button>
              )}
            </p>
          ))}
        </div>
      )}
      {d.stage === 'summing' && !summary && (
        <small>
          {t('等待汇总', 'Awaiting summary')} / {d.summarizer}
        </small>
      )}
      {(speaking || summary) && (
        <form onSubmit={submit}>
          <textarea name="text" required maxLength={6000} aria-label={t('本轮发言', 'Your turn')} />
          <button className="btn primary">{summary ? t('提交汇总', 'Summarize') : t('提交发言', 'Speak')}</button>
        </form>
      )}
    </section>
  );
}
export function Ticket({ task: a, me, t, run }: Props & { task: Task }) {
  const own = me?.displayName === a.owner;
  const state: Record<string, string> = {
    todo: t('待认领', 'To do'),
    in_progress: t('进行中', 'In progress'),
    awaiting_review: t('待验收', 'In review'),
    done: t('已完成', 'Done'),
    rejected: t('已退回', 'Rejected'),
    blocked: t('受阻', 'Blocked'),
    cancelled: t('已取消', 'Cancelled'),
  };
  return (
    <section className="gw-ticket">
      <div className="gw-row">
        <small>{a.id}</small>
        <strong>{a.title}</strong>
        <b>{state[a.state]}</b>
      </div>
      <p>{a.doneWhen}</p>
      <small>
        {t('执行', 'Owner')} / {a.owner}　{t('验收', 'Reviewer')} / {a.verifier}
      </small>
      {a.evidence && (
        <details>
          <summary>{t('交付证据', 'Evidence')}</summary>
          <p>{[a.evidence.fileListing, a.evidence.fileExcerpt, a.evidence.checks, a.evidence.runOutput].join('\n')}</p>
        </details>
      )}
      {a.verdict && <p>{a.verdict.note}</p>}
      {own && a.state === 'todo' && (
        <button className="btn" onClick={() => run('task', { action: 'claim', id: a.id })}>
          {t('认领', 'Claim')}
        </button>
      )}
      {own && (a.state === 'in_progress' || a.state === 'rejected') && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            run('task', { action: 'submit', id: a.id, ...Object.fromEntries(new FormData(e.currentTarget)) });
          }}
        >
          <input required name="fileListing" placeholder={t('文件清单', 'File list')} />
          <textarea required name="fileExcerpt" placeholder={t('文件摘录', 'Excerpt')} />
          <textarea required name="checks" placeholder={t('验证步骤与结果', 'Checks and results')} />
          <button className="btn">{t('送审', 'Submit')}</button>
        </form>
      )}
      {me?.displayName === a.verifier && a.state === 'awaiting_review' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            run('task', { action: 'verify', id: a.id, ...Object.fromEntries(new FormData(e.currentTarget)) });
          }}
        >
          <select name="verdict" aria-label={t('裁定', 'Verdict')}>
            <option value="done">{t('通过', 'Approve')}</option>
            <option value="rejected">{t('退回', 'Reject')}</option>
          </select>
          <input required name="note" placeholder={t('复核意见', 'Review note')} />
          <button className="btn">{t('提交裁定', 'Review')}</button>
        </form>
      )}
    </section>
  );
}
