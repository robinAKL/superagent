import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { Lang } from '../i18n';
import { readBase64 } from './RoomFiles';

/**
 * Knowledge beside the conversation: this group's knowledge (everyone and every digital employee in the group reads
 * it) and my own (I, the digital employees I answer for and Super Agent read it). Other people's employees reach my
 * material only when my employee shares it in a group or I put it here. Lists and rules come from /knowledge/library.
 */
export interface LibraryItem { id: string; title: string; version: string; addedBy: string | null; addedAt: string | null; chunks: number; canRemove: boolean }
interface Library { scope: 'personal' | 'room'; roomId: string | null; items: LibraryItem[]; parsing: Array<{ id: string; name: string; status: string }> }

const ACCEPT = '.txt,.md,.markdown,.csv,.json,.pdf,.docx,.xlsx,.xlsm,.pptx';
const MAX_BYTES = 20 * 1024 * 1024;

const COPY = {
  en: {
    group: 'Group knowledge', groupHelp: 'Everyone in this group and its digital employees can search it. Super Agent uses it to explain work.',
    companyGroup: 'Company knowledge', companyHelp: 'Everyone in the company and every digital employee can search it. Only managers add to it.',
    mine: 'My knowledge', mineHelp: 'Only you, the digital employees you are responsible for, and Super Agent can search it. To give it to others, share it in a group.',
    add: 'Add a file', adding: 'Adding…', remove: 'Remove', empty: 'Nothing here yet.', parsing: 'Reading…', failed: 'Could not add the file.',
    tooBig: 'The file is larger than 20 MB.', unsupported: 'This kind of file cannot be read here yet. Try TXT, Markdown or CSV.', removeAsk: 'Remove “{name}” from the knowledge base?',
    by: 'added by {who}', you: 'you',
    sources: 'Data sources (MCP)', sourcesHelp: 'Super Agent in this group looks things up in these for anyone here, read-only, through the connection of whoever shared it.',
    noSources: 'No data source is shared with this group.', share: 'Share {name}', unshare: 'Stop sharing', sharedByMe: 'shared by you', sharedBy: 'shared by {who}',
    ontology: 'This group\'s ontology', ontologyHelp: 'Business objects, relations and workflows analysis drew from this group\'s knowledge only.',
    noOntology: 'Nothing analysed for this group yet.', analyse: 'Analyse this group\'s knowledge', analysing: 'Analysis started; the results appear here when it is done.',
    ontologyCount: '{objects} objects, {relations} relations, {sops} workflows', openGraph: 'Open the graph',
  },
  zh: {
    group: '群知识库', groupHelp: '群里的人和群里的数字员工都能检索；Super Agent 派活时用它给员工讲需求。',
    companyGroup: '公司知识库', companyHelp: '全公司的人和数字员工都能检索；只有管理员可以添加。',
    mine: '我的知识库', mineHelp: '只有你、你负责的数字员工和 Super Agent 能检索。想给别人看，请在群里分享或传到群知识库。',
    add: '添加文件', adding: '添加中…', remove: '删除', empty: '还没有资料。', parsing: '正在读取…', failed: '没有添加成功。',
    tooBig: '文件超过 20 MB。', unsupported: '这种文件暂时不能在这里读取，请用 TXT、Markdown 或 CSV。', removeAsk: '把「{name}」从知识库删除？',
    by: '{who} 添加', you: '我',
    sources: '数据源（MCP）', sourcesHelp: '这个群的 Super Agent 会替群里的人在这些数据源里查数据（只读，用共享者自己的连接）。',
    noSources: '还没有人把数据源共享到这个群。', share: '共享「{name}」', unshare: '取消共享', sharedByMe: '我共享的', sharedBy: '{who} 共享',
    ontology: '本群本体', ontologyHelp: '只用本群知识库分析出的业务对象、关系和流程。',
    noOntology: '这个群还没有分析结果。', analyse: '分析本群资料', analysing: '已开始分析，完成后结果会出现在这里。',
    ontologyCount: '{objects} 个业务对象、{relations} 条关系、{sops} 个流程', openGraph: '打开关系图',
  },
} as const;

function copyFor(lang: Lang) { return COPY[lang === 'en' ? 'en' : 'zh']; }

function errorText(code: string | undefined, t: ReturnType<typeof copyFor>): string {
  if (code === 'unsupported_file' || code === 'parser_unavailable' || code === 'unreadable_file') return t.unsupported;
  return t.failed;
}

function Shelf({ title, help, roomId, canAdd, viewerId, lang }: { title: string; help: string; roomId: string | null; canAdd: boolean; viewerId: string | null; lang: Lang }) {
  const t = copyFor(lang);
  const [library, setLibrary] = useState<Library | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement | null>(null);
  const query = roomId ? `?roomId=${encodeURIComponent(roomId)}` : '';

  const load = useCallback(async () => {
    const res = await api<Library & { error?: string }>(`/api/v1/knowledge/library${query}`).catch(() => null);
    setLibrary(res && res.status < 300 ? res.body : { scope: roomId ? 'room' : 'personal', roomId, items: [], parsing: [] });
  }, [query, roomId]);
  useEffect(() => { void load(); }, [load]);

  async function add(files: FileList | null) {
    const file = files?.[0];
    if (!file) return;
    if (file.size > MAX_BYTES) { setError(t.tooBig); return; }
    setBusy(true);
    setError(null);
    try {
      const base64 = await readBase64(file);
      const res = await api<{ error?: string }>('/api/v1/knowledge/local-materials', {
        method: 'POST', body: JSON.stringify({ name: file.name, base64, ...(roomId ? { roomId } : {}) }),
      });
      if (res.status >= 300) setError(errorText(res.body.error, t));
      await load();
    } catch {
      setError(t.failed);
    } finally {
      setBusy(false);
      if (picker.current) picker.current.value = '';
    }
  }

  async function remove(item: LibraryItem) {
    if (!window.confirm(t.removeAsk.replace('{name}', item.title))) return;
    const res = await api<{ error?: string }>(`/api/v1/knowledge/library/${encodeURIComponent(item.id)}`, { method: 'DELETE' }).catch(() => null);
    if (!res || res.status >= 300) setError(t.failed);
    await load();
  }

  return (
    <section className="room-kb-shelf" data-kb={roomId ? 'room' : 'personal'}>
      <header>
        <h3>{title}</h3>
        {canAdd ? (
          <>
            <input ref={picker} type="file" accept={ACCEPT} hidden onChange={(event) => void add(event.target.files)} />
            <button type="button" className="btn" disabled={busy} onClick={() => picker.current?.click()}>{busy ? t.adding : t.add}</button>
          </>
        ) : null}
      </header>
      <p className="helper">{help}</p>
      {error ? <p className="warn" role="alert">{error}</p> : null}
      {library === null ? <p className="helper">…</p> : library.items.length === 0 && library.parsing.length === 0 ? <p className="room-kb-empty">{t.empty}</p> : (
        <ul className="room-kb-list">
          {library.parsing.map((job) => <li key={job.id} className="is-parsing"><span>{job.name}</span><small>{t.parsing}</small></li>)}
          {library.items.map((item) => (
            <li key={item.id}>
              <span className="room-kb-title">{item.title}</span>
              <small>{roomId && item.addedBy ? t.by.replace('{who}', item.addedBy === viewerId ? t.you : item.addedBy) : null}</small>
              {item.canRemove ? <button type="button" className="exec-link" onClick={() => void remove(item)}>{t.remove}</button> : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The knowledge tab: the group's shelf (the company room's for everyone, added to by managers), then mine. */
export function RoomKnowledge({ roomId, isCompanyRoom, owner, viewerId, lang }: { roomId: string; isCompanyRoom: boolean; owner: boolean; viewerId: string | null; lang: Lang }) {
  const t = copyFor(lang);
  return (
    <div className="room-kb">
      <Shelf key={`room-${roomId}`} title={isCompanyRoom ? t.companyGroup : t.group} help={isCompanyRoom ? t.companyHelp : t.groupHelp}
        roomId={roomId} canAdd={!isCompanyRoom || owner} viewerId={viewerId} lang={lang} />
      <Shelf key="personal" title={t.mine} help={t.mineHelp} roomId={null} canAdd viewerId={viewerId} lang={lang} />
      {isCompanyRoom ? null : <GroupOntology key={`onto-${roomId}`} roomId={roomId} lang={lang} />}
      {isCompanyRoom ? null : <GroupSources key={`mcp-${roomId}`} roomId={roomId} lang={lang} />}
    </div>
  );
}

interface Share { ownerUserId: string; sourceId: string; name: string; mine: boolean }
interface Draft { id: string; kind: string; name: string; roomId?: string; stale?: boolean }

/**
 * What analysis drew from this group's own knowledge: its business objects, their relations and its workflows. Whoever
 * manages the group starts the analysis; the full graph opens on Super Agent's ontology page, filtered to the group.
 */
function GroupOntology({ roomId, lang }: { roomId: string; lang: Lang }) {
  const t = copyFor(lang);
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const room = encodeURIComponent(roomId);
  const load = useCallback(async () => {
    const [recs, info] = await Promise.all([
      api<{ recommendations?: Draft[] }>('/api/v1/knowledge/recommendations').catch(() => null),
      api<{ room?: { canManage: boolean } }>(`/api/v1/room/rooms/${room}`).catch(() => null),
    ]);
    setDrafts((recs?.body.recommendations ?? []).filter((draft) => draft.roomId === roomId && !draft.stale && ['object', 'relation', 'sop'].includes(draft.kind)));
    setCanManage(info?.body.room?.canManage === true);
  }, [room, roomId]);
  useEffect(() => { void load(); }, [load]);
  async function analyse() {
    setBusy(true);
    const res = await api<{ error?: string; message?: string }>('/api/v1/knowledge/analyses', { method: 'POST', body: JSON.stringify({ roomId }) }).catch(() => null);
    setBusy(false);
    setNote(!res ? t.failed : res.status < 300 ? t.analysing : res.body.message ?? t.failed);
  }
  const count = (kind: string) => (drafts ?? []).filter((draft) => draft.kind === kind).length;
  return (
    <section className="room-kb-shelf" data-kb="ontology">
      <header>
        <h3>{t.ontology}</h3>
        {canManage ? <button type="button" className="btn" disabled={busy} onClick={() => void analyse()}>{t.analyse}</button> : null}
      </header>
      <p className="helper">{t.ontologyHelp}</p>
      {note ? <p className="helper" role="status">{note}</p> : null}
      {drafts === null ? <p className="helper">…</p> : drafts.length === 0 ? <p className="room-kb-empty">{t.noOntology}</p> : <>
        <p className="helper">{t.ontologyCount.replace('{objects}', String(count('object'))).replace('{relations}', String(count('relation'))).replace('{sops}', String(count('sop')))}</p>
        <ul className="room-kb-list">
          {drafts.filter((draft) => draft.kind === 'object').slice(0, 12).map((draft) => <li key={draft.id}><span className="room-kb-title">{draft.name}</span></li>)}
        </ul>
        <a className="btn" href={`#brain?tab=ontology&room=${room}`}>{t.openGraph}</a>
      </>}
    </section>
  );
}

/**
 * Data sources (MCP) shared with the group: this group's Super Agent looks things up in them for anyone in the
 * group, read-only, through the connection of the person who shared it. People share their own and take them back.
 */
function GroupSources({ roomId, lang }: { roomId: string; lang: Lang }) {
  const t = copyFor(lang);
  const [data, setData] = useState<{ shared: Share[]; mine: Array<{ id: string; name: string }> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const room = encodeURIComponent(roomId);
  const load = useCallback(async () => {
    const res = await api<{ shared: Share[]; mine: Array<{ id: string; name: string }> }>(`/api/v1/room/rooms/${room}/mcp`).catch(() => null);
    setData(res && res.status < 300 ? res.body : { shared: [], mine: [] });
  }, [room]);
  useEffect(() => { void load(); }, [load]);
  async function run(call: Promise<{ status: number }>) {
    const res = await call.catch(() => null);
    setError(!res || res.status >= 300 ? t.failed : null);
    await load();
  }
  const unshared = (data?.mine ?? []).filter((source) => !data?.shared.some((share) => share.mine && share.sourceId === source.id));
  return (
    <section className="room-kb-shelf" data-kb="mcp">
      <header><h3>{t.sources}</h3></header>
      <p className="helper">{t.sourcesHelp}</p>
      {error ? <p className="warn" role="alert">{error}</p> : null}
      {data === null ? <p className="helper">…</p> : data.shared.length === 0 ? <p className="room-kb-empty">{t.noSources}</p> : (
        <ul className="room-kb-list">
          {data.shared.map((share) => (
            <li key={`${share.ownerUserId}:${share.sourceId}`}>
              <span className="room-kb-title">{share.name}</span>
              <small>{share.mine ? t.sharedByMe : t.sharedBy.replace('{who}', share.ownerUserId)}</small>
              {share.mine ? <button type="button" className="exec-link"
                onClick={() => void run(api(`/api/v1/room/rooms/${room}/mcp/${encodeURIComponent(share.ownerUserId)}/${encodeURIComponent(share.sourceId)}`, { method: 'DELETE' }))}>{t.unshare}</button> : null}
            </li>
          ))}
        </ul>
      )}
      {unshared.length ? (
        <div className="room-kb-share">
          {unshared.map((source) => (
            <button key={source.id} type="button" className="btn"
              onClick={() => void run(api(`/api/v1/room/rooms/${room}/mcp`, { method: 'POST', body: JSON.stringify({ sourceId: source.id }) }))}>
              {t.share.replace('{name}', source.name)}
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
