/** Group shared Markdown documents (Agent Room room_doc → Superagent group_doc). */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { action } from './groupClient';
import type { Words } from './GroupThread';

export type DocMeta = {
  slug: string;
  title: string;
  rev: number;
  bytes: number;
  lines: number;
  frozen: boolean;
  archived: boolean;
  updatedBy?: string | null;
  updatedAt: string;
};

type DocRead = DocMeta & {
  text: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated?: boolean;
};

type Heading = { level: number; text: string; startLine: number; endLine: number };
type Revision = { rev: number; summary: string; author: string | null; createdAt: string; bytes: number };
type FullRead = {
  title: string;
  rev: number;
  text: string;
  complete: boolean;
  bytes?: number;
  lines?: number;
  attempts?: number;
};

const MAX_READ_RETRIES = 5;

type Props = {
  groupId: string;
  seatId?: string;
  /** False for guest seats — hide create/edit. */
  canWrite: boolean;
  canManage: boolean;
  t: Words;
  busy: boolean;
  onBusy: (v: boolean) => void;
  onError: (msg: string) => void;
};

function esc(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Minimal safe Markdown → HTML (headings, lists, code, emphasis, paragraphs). */
function mdHtml(src: string): string {
  const lines = src.split('\n');
  const out: string[] = [];
  let i = 0;
  let inUl = false;
  let inOl = false;
  let inCode = false;
  let code: string[] = [];
  const closeLists = () => {
    if (inUl) {
      out.push('</ul>');
      inUl = false;
    }
    if (inOl) {
      out.push('</ol>');
      inOl = false;
    }
  };
  const inline = (t: string) =>
    esc(t)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>')
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" rel="noopener noreferrer" target="_blank">$1</a>');
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^\s*(```|~~~)/.test(line)) {
      if (inCode) {
        out.push(`<pre class="gw-md-code"><code>${esc(code.join('\n'))}</code></pre>`);
        code = [];
        inCode = false;
      } else {
        closeLists();
        inCode = true;
      }
      i++;
      continue;
    }
    if (inCode) {
      code.push(line);
      i++;
      continue;
    }
    const h = /^(#{1,6})\s+(.+)$/.exec(line);
    if (h) {
      closeLists();
      const lv = h[1]!.length;
      out.push(`<h${lv} id="doc-h-${i + 1}">${inline(h[2]!)}</h${lv}>`);
      i++;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      if (!inUl) {
        closeLists();
        out.push('<ul>');
        inUl = true;
      }
      out.push(`<li>${inline(line.replace(/^\s*[-*]\s+/, ''))}</li>`);
      i++;
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      if (!inOl) {
        closeLists();
        out.push('<ol>');
        inOl = true;
      }
      out.push(`<li>${inline(line.replace(/^\s*\d+\.\s+/, ''))}</li>`);
      i++;
      continue;
    }
    if (/^\s*$/.test(line)) {
      closeLists();
      i++;
      continue;
    }
    closeLists();
    out.push(`<p>${inline(line)}</p>`);
    i++;
  }
  closeLists();
  if (inCode) out.push(`<pre class="gw-md-code"><code>${esc(code.join('\n'))}</code></pre>`);
  return out.join('\n');
}

/**
 * Assemble the whole document across 16 KB read slices.
 * Every page must share the first page's rev; a mismatch discards the stitch and restarts (capped).
 * Incomplete if mid-line truncation or retries exhausted — callers must not overwrite.
 */
async function readFullDoc(
  call: <T>(args: Record<string, unknown>) => Promise<T>,
  slug: string,
): Promise<FullRead> {
  let attempts = 0;
  while (attempts < MAX_READ_RETRIES) {
    attempts++;
    const parts: string[] = [];
    let startLine = 1;
    let title = slug;
    let baseRev: number | null = null;
    let bytes: number | undefined;
    let lines: number | undefined;
    let totalLines = Number.POSITIVE_INFINITY;
    let pageGuard = 0;
    let restart = false;
    while (startLine <= totalLines && pageGuard++ < 64) {
      const res = await call<DocRead>({ action: 'read', slug, startLine });
      if (baseRev === null) baseRev = res.rev;
      else if (res.rev !== baseRev) {
        restart = true;
        break;
      }
      title = res.title;
      bytes = res.bytes;
      lines = res.lines;
      totalLines = res.totalLines;
      parts.push(res.text);
      const more = res.truncated === true || res.endLine < totalLines;
      if (!more) {
        return { title, rev: baseRev, text: parts.join('\n'), complete: true, bytes, lines, attempts };
      }
      if (res.endLine < startLine || (res.truncated === true && res.endLine <= startLine)) {
        return { title, rev: baseRev, text: parts.join('\n'), complete: false, bytes, lines, attempts };
      }
      startLine = res.endLine + 1;
    }
    if (!restart) {
      return {
        title,
        rev: baseRev ?? 0,
        text: parts.join('\n'),
        complete: false,
        bytes,
        lines,
        attempts,
      };
    }
  }
  // Exhausted retries while concurrent writers keep moving the rev.
  const last = await call<DocRead>({ action: 'read', slug, startLine: 1 });
  return {
    title: last.title,
    rev: last.rev,
    text: last.text,
    complete: false,
    bytes: last.bytes,
    lines: last.lines,
    attempts,
  };
}

export function GroupDocs({ groupId, seatId, canWrite, canManage, t, busy, onBusy, onError }: Props) {
  const [docs, setDocs] = useState<DocMeta[]>([]);
  const [selected, select] = useState('');
  const [body, setBody] = useState('');
  const [title, setTitle] = useState('');
  const [rev, setRev] = useState(0);
  const [complete, setComplete] = useState(true);
  const [mode, setMode] = useState<'list' | 'view' | 'edit' | 'create' | 'history'>('list');
  const [draft, setDraft] = useState('');
  const [draftTitle, setDraftTitle] = useState('');
  const [slug, setSlug] = useState('');
  const [conflict, setConflict] = useState('');
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [revisions, setRevisions] = useState<Revision[]>([]);
  const [diffText, setDiffText] = useState('');
  const [showSource, setShowSource] = useState(false);

  const call = useCallback(
    async <T,>(args: Record<string, unknown>) => {
      return action<T>(groupId, 'doc', { ...args, seatId });
    },
    [groupId, seatId],
  );

  const loadList = useCallback(async () => {
    const res = await call<{ documents: DocMeta[] }>({ action: 'list' });
    setDocs(res.documents ?? []);
  }, [call]);

  useEffect(() => {
    void loadList().catch((e) => onError(String(e)));
  }, [loadList, onError]);

  async function openDoc(s: string) {
    onBusy(true);
    onError('');
    setConflict('');
    setDiffText('');
    try {
      const [full, outline] = await Promise.all([
        readFullDoc(call, s),
        call<{ headings: Heading[] }>({ action: 'outline', slug: s }).catch(() => ({ headings: [] as Heading[] })),
      ]);
      select(s);
      setTitle(full.title);
      setBody(full.text);
      setRev(full.rev);
      setComplete(full.complete);
      setHeadings(outline.headings ?? []);
      setMode('view');
      if (!full.complete) {
        onError(
          t(
            `未能读全本文档（已重试 ${full.attempts ?? 0} 次，可能有人同时在改）。已禁止整篇保存，请刷新后再试。`,
            `Could not load a consistent full document (retried ${full.attempts ?? 0} times; someone else may be editing). Full overwrite is blocked — refresh and try again.`,
          ),
        );
      }
    } catch (e) {
      onError(String(e));
    } finally {
      onBusy(false);
    }
  }

  function startCreate() {
    setMode('create');
    setSlug('');
    setDraftTitle('');
    setDraft('# \n\n');
    setConflict('');
    setComplete(true);
    onError('');
  }

  function startEdit() {
    if (!canWrite) return;
    if (!complete) {
      onError(
        t(
          '未读全文，不能整篇保存。请刷新重试，或改用局部修改。',
          'Full text was not loaded; cannot overwrite. Refresh, or use a partial edit.',
        ),
      );
      return;
    }
    setMode('edit');
    setDraft(body);
    setDraftTitle(title);
    setConflict('');
    onError('');
  }

  async function saveCreate(e: FormEvent) {
    e.preventDefault();
    if (busy || !canWrite) return;
    onBusy(true);
    onError('');
    try {
      const res = await call<{ document: DocMeta }>({
        action: 'write',
        slug: slug.trim(),
        title: draftTitle.trim() || undefined,
        content: draft,
        summary: t('新建', 'created'),
        idempotencyKey: crypto.randomUUID(),
      });
      await loadList();
      await openDoc(res.document.slug);
    } catch (err) {
      onError(String(err));
    } finally {
      onBusy(false);
    }
  }

  async function saveEdit(e: FormEvent) {
    e.preventDefault();
    if (busy || !selected || !canWrite) return;
    if (!complete) {
      onError(
        t(
          '未读全文，已阻止整篇覆盖，以免丢掉未加载的尾部。',
          'Full text was not loaded; blocked overwrite so the unloaded tail is not lost.',
        ),
      );
      return;
    }
    onBusy(true);
    onError('');
    setConflict('');
    try {
      const original = body;
      const next = draft;
      let saved: DocMeta | null = null;
      if (original !== next) {
        const origLines = original.split('\n');
        const nextLines = next.split('\n');
        let i = 0;
        while (i < origLines.length && i < nextLines.length && origLines[i] === nextLines[i]) i++;
        let j = 0;
        while (
          j < origLines.length - i &&
          j < nextLines.length - i &&
          origLines[origLines.length - 1 - j] === nextLines[nextLines.length - 1 - j]
        ) {
          j++;
        }
        const onlyHead =
          i === 0 &&
          j > 0 &&
          nextLines.slice(nextLines.length - j).join('\n') === origLines.slice(origLines.length - j).join('\n');
        if (onlyHead && origLines.length === nextLines.length) {
          const find = origLines[0] ?? '';
          const replace = nextLines[0] ?? '';
          if (find && find !== replace && original.split(find).length - 1 === 1) {
            const patched = await call<{ document: DocMeta }>({
              action: 'patch',
              slug: selected,
              find,
              replace,
              expectedRev: rev,
              summary: t('编辑首段', 'edit opening'),
              idempotencyKey: crypto.randomUUID(),
            });
            saved = patched.document;
            // Title is not part of a body patch — update separately when the draft title changed.
            const nextTitle = draftTitle.trim() || title;
            if (nextTitle && nextTitle !== saved.title) {
              const titled = await call<{ document: DocMeta }>({
                action: 'write',
                slug: selected,
                title: nextTitle,
                content: draft,
                expectedRev: saved.rev,
                summary: t('改标题', 'retitle'),
                idempotencyKey: crypto.randomUUID(),
              });
              saved = titled.document;
            }
          }
        }
      }
      if (!saved) {
        const res = await call<{ document: DocMeta }>({
          action: 'write',
          slug: selected,
          title: draftTitle.trim() || title,
          content: draft,
          expectedRev: rev,
          summary: t('编辑', 'edited'),
          idempotencyKey: crypto.randomUUID(),
        });
        saved = res.document;
      }
      setRev(saved.rev);
      setTitle(saved.title);
      setBody(draft);
      setComplete(true);
      setMode('view');
      await loadList();
      await openDoc(selected);
    } catch (err) {
      const msg = String(err);
      if (/conflict|r\d+/i.test(msg)) {
        setConflict(
          t('别人已改过这份文档，本地草稿已保留。请刷新后再编辑。', 'Someone else updated this doc. Your draft is kept — refresh, then edit again.'),
        );
      }
      onError(msg);
    } finally {
      onBusy(false);
    }
  }

  async function freeze(frozen: boolean) {
    if (!selected || busy || !canManage) return;
    onBusy(true);
    try {
      await call({ action: frozen ? 'freeze' : 'unfreeze', slug: selected });
      await openDoc(selected);
      await loadList();
    } catch (e) {
      onError(String(e));
    } finally {
      onBusy(false);
    }
  }

  async function archiveDoc() {
    if (!selected || busy || !canManage) return;
    if (!window.confirm(t('归档后列表默认不再显示，确定？', 'Archive hides this doc from the default list. Continue?'))) return;
    onBusy(true);
    try {
      await call({ action: 'archive', slug: selected });
      select('');
      setMode('list');
      await loadList();
    } catch (e) {
      onError(String(e));
    } finally {
      onBusy(false);
    }
  }

  async function openHistory() {
    if (!selected || busy) return;
    onBusy(true);
    onError('');
    setDiffText('');
    try {
      const res = await call<{ revisions: Revision[] }>({ action: 'history', slug: selected });
      setRevisions(res.revisions ?? []);
      setMode('history');
    } catch (e) {
      onError(String(e));
    } finally {
      onBusy(false);
    }
  }

  async function showDiff(fromRev: number) {
    if (!selected || busy) return;
    onBusy(true);
    try {
      const res = await call<{ diff: string; truncated?: boolean }>({ action: 'diff', slug: selected, fromRev });
      setDiffText(res.diff + (res.truncated ? '\n…' : ''));
    } catch (e) {
      onError(String(e));
    } finally {
      onBusy(false);
    }
  }

  if (mode === 'create') {
    return (
      <form className="gw-docs" onSubmit={saveCreate}>
        <div className="gw-row">
          <b>{t('新建文档', 'New document')}</b>
          <button type="button" className="btn quiet" onClick={() => setMode('list')}>
            {t('返回列表', 'Back')}
          </button>
        </div>
        <input
          required
          pattern="[a-z0-9][a-z0-9-]{0,63}"
          value={slug}
          onChange={(e) => setSlug(e.target.value.toLowerCase())}
          placeholder={t('slug（小写字母数字短横线）', 'slug (lowercase kebab-case)')}
        />
        <input value={draftTitle} onChange={(e) => setDraftTitle(e.target.value)} placeholder={t('标题（可选）', 'Title (optional)')} maxLength={120} />
        <textarea required value={draft} onChange={(e) => setDraft(e.target.value)} rows={16} />
        <button className="btn primary" disabled={busy || !slug.trim()}>
          {t('创建', 'Create')}
        </button>
      </form>
    );
  }

  if (mode === 'edit' && selected) {
    return (
      <form className="gw-docs" onSubmit={saveEdit}>
        <div className="gw-row">
          <b>
            {t('编辑', 'Edit')} {selected} · r{rev}
          </b>
          <button type="button" className="btn quiet" onClick={() => setMode('view')}>
            {t('取消', 'Cancel')}
          </button>
        </div>
        {conflict && <p role="alert">{conflict}</p>}
        <input value={draftTitle} onChange={(e) => setDraftTitle(e.target.value)} maxLength={120} />
        <textarea required value={draft} onChange={(e) => setDraft(e.target.value)} rows={18} />
        <button className="btn primary" disabled={busy}>
          {t('保存', 'Save')}
        </button>
      </form>
    );
  }

  if (mode === 'history' && selected) {
    return (
      <div className="gw-docs">
        <div className="gw-row">
          <b>
            {t('修订历史', 'History')} · {selected}
          </b>
          <button type="button" className="btn quiet" onClick={() => setMode('view')}>
            {t('返回', 'Back')}
          </button>
        </div>
        <ul className="gw-doc-list">
          {revisions.map((r) => (
            <li key={r.rev}>
              <button type="button" className="gw-doc-item" disabled={busy || r.rev >= rev} onClick={() => void showDiff(r.rev)}>
                <b>
                  r{r.rev}
                  {r.rev === rev ? ` · ${t('当前', 'current')}` : ''}
                </b>
                <small>
                  {r.summary || '—'}
                  {r.author ? ` · ${r.author}` : ''} · {r.bytes} B
                </small>
              </button>
            </li>
          ))}
        </ul>
        {diffText && <pre className="gw-doc-diff">{diffText}</pre>}
      </div>
    );
  }

  if (mode === 'view' && selected) {
    const frozen = Boolean(docs.find((d) => d.slug === selected)?.frozen);
    return (
      <div className="gw-docs">
        <div className="gw-row">
          <div>
            <h2>{title}</h2>
            <small>
              {selected} · r{rev}
              {frozen ? ` · ${t('已冻结', 'frozen')}` : ''}
              {!complete ? ` · ${t('未读全', 'incomplete')}` : ''}
            </small>
          </div>
          <button type="button" className="btn quiet" onClick={() => setMode('list')}>
            {t('返回列表', 'Back')}
          </button>
        </div>
        <div className="gw-row">
          {canWrite && (
            <button type="button" className="btn" disabled={busy || !complete || frozen} onClick={startEdit}>
              {t('编辑', 'Edit')}
            </button>
          )}
          <button type="button" className="btn quiet" disabled={busy} onClick={() => void openHistory()}>
            {t('历史', 'History')}
          </button>
          <button type="button" className="btn quiet" disabled={busy} onClick={() => setShowSource((v) => !v)}>
            {showSource ? t('渲染', 'Rendered') : t('源码', 'Source')}
          </button>
          {canManage && (
            <>
              <button type="button" className="btn quiet" disabled={busy} onClick={() => void freeze(!frozen)}>
                {frozen ? t('解冻', 'Unfreeze') : t('冻结', 'Freeze')}
              </button>
              <button type="button" className="btn quiet" disabled={busy} onClick={() => void archiveDoc()}>
                {t('归档', 'Archive')}
              </button>
            </>
          )}
        </div>
        {!complete && (
          <p role="alert">
            {t('未能读全本文档，已禁止整篇覆盖保存。', 'Could not load the full document; full overwrite is blocked.')}
          </p>
        )}
        {headings.length > 0 && (
          <nav className="gw-doc-outline" aria-label={t('目录', 'Outline')}>
            <b>{t('目录', 'Outline')}</b>
            <ul>
              {headings.map((h) => (
                <li key={`${h.startLine}-${h.text}`} style={{ marginLeft: (h.level - 1) * 12 }}>
                  <a href={`#doc-h-${h.startLine}`} onClick={(e) => e.preventDefault()}>
                    {h.text}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        )}
        {showSource ? (
          <pre className="gw-doc-body">{body}</pre>
        ) : (
          <div className="gw-doc-body gw-doc-md" dangerouslySetInnerHTML={{ __html: mdHtml(body) }} />
        )}
      </div>
    );
  }

  return (
    <div className="gw-docs">
      <div className="gw-row">
        <h2>{t('群文档', 'Group docs')}</h2>
        {seatId && canWrite && (
          <button type="button" className="btn primary" onClick={startCreate}>
            {t('＋ 新建', '＋ New')}
          </button>
        )}
      </div>
      <p>
        <small>
          {t(
            '共享 Markdown：成员与 Agent 同改一份文档；保存时带版本号，不会静默覆盖。',
            'Shared Markdown: people and agents edit the same doc; saves use revisions so nothing is silently overwritten.',
          )}
        </small>
      </p>
      {!docs.length && <p className="gw-empty">{t('还没有文档。新建一份规格或 PRD。', 'No documents yet. Create a spec or PRD.')}</p>}
      <ul className="gw-doc-list">
        {docs.map((d) => (
          <li key={d.slug}>
            <button type="button" className="gw-doc-item" onClick={() => void openDoc(d.slug)} disabled={busy}>
              <b>{d.title}</b>
              <small>
                {d.slug} · r{d.rev}
                {d.frozen ? ` · ${t('冻结', 'frozen')}` : ''}
                {d.updatedBy ? ` · ${d.updatedBy}` : ''}
              </small>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
