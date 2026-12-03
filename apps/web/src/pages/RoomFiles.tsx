import { useEffect, useState } from 'react';
import { authHeaders } from '../api';
import { useLang, type Lang } from '../i18n';
import { Icon } from '../components/Icon';
import { roomText } from './command-room-copy';

/**
 * Files in the command room, the way Agent Room shares them: a file is sent with a message and shows in the
 * conversation as a card everyone in the room can open and download. The room's file list is every file shared in
 * the conversation. Digital employees read them through Link and post their own files the same way.
 */

/** What a message carries for each file. */
export interface FileRef {
  id: string;
  name: string;
  size: number;
  mimeType: string;
}

/** A file in the room's list (GET /room/documents). */
export interface RoomFile extends FileRef {
  roomId: string;
  uploaderKind: 'user' | 'employee';
  uploadedBy: string;
  uploaderName: string;
  taskId: string | null;
  messageId: string | null;
  createdAt: string;
}

/** A file in the composer: uploading, ready to send, or refused. */
export interface PendingFile {
  key: string;
  name: string;
  size: number;
  state: 'uploading' | 'ready' | 'failed';
  file?: FileRef;
  reason?: string;
}

export const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
export const MAX_FILES_PER_MESSAGE = 10;

export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A short type tag for the file card: PDF, DOCX, XLSX, PNG … */
export function fileTag(file: Pick<FileRef, 'name' | 'mimeType'>): string {
  const dot = file.name.lastIndexOf('.');
  const ext = dot > 0 ? file.name.slice(dot + 1) : '';
  if (ext && ext.length <= 5) return ext.toUpperCase();
  if (file.mimeType.startsWith('image/')) return 'IMG';
  return 'FILE';
}

export function uploaderLabel(file: Pick<RoomFile, 'uploaderKind' | 'uploadedBy' | 'uploaderName'>, viewerId: string | null, lang: Lang = 'zh'): string {
  if (file.uploaderKind === 'employee') return `@${file.uploaderName}`;
  return roomText(viewerId && file.uploadedBy === viewerId ? '我' : '同事', lang);
}

/** What the preview can show in the page: text (incl. Word, Excel, PowerPoint), images and PDF. */
export function previewKind(file: Pick<FileRef, 'mimeType'> & { name?: string }): 'text' | 'image' | 'pdf' {
  if (/^image\/(png|jpeg|gif|webp)$/.test(file.mimeType)) return 'image';
  // A picture an agent uploaded without saying what it is (application/octet-stream) is still a picture.
  if ((!file.mimeType || file.mimeType === 'application/octet-stream') && /\.(png|jpe?g|gif|webp)$/i.test(file.name ?? '')) return 'image';
  if (file.mimeType === 'application/pdf') return 'pdf';
  return 'text';
}

/** Dragged content that holds files (not text or a link). */
export function carriesFiles(types: readonly string[] | DOMStringList | undefined): boolean {
  return !!types && [...(types as readonly string[])].includes('Files');
}

export function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.readAsDataURL(file);
  });
}

/** Uploads one file to the room. It is not shared until a message is sent with it. */
export async function uploadRoomFile(roomId: string, file: File): Promise<FileRef> {
  const base64 = await readBase64(file);
  const res = await fetch('/api/v1/room/documents', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ roomId, name: file.name, mimeType: file.type, base64 }),
  });
  if (!res.ok) throw new Error(String(res.status));
  const { document } = (await res.json()) as { document: FileRef };
  return { id: document.id, name: document.name, size: document.size, mimeType: document.mimeType };
}

/** Removes an upload that was not sent. */
export async function discardRoomFile(id: string): Promise<void> {
  await fetch(`/api/v1/room/documents/${encodeURIComponent(id)}`, { method: 'DELETE', headers: await authHeaders() }).catch(() => undefined);
}

async function fetchBlob(file: FileRef, inline: boolean): Promise<Blob> {
  const res = await fetch(`/api/v1/room/documents/${encodeURIComponent(file.id)}/content${inline ? '?inline=1' : ''}`, { headers: await authHeaders() });
  if (!res.ok) throw new Error(String(res.status));
  return res.blob();
}

/** Saves the file to the person's computer (with sign-in headers, so not a plain link). */
export async function downloadRoomFile(file: FileRef): Promise<boolean> {
  try {
    const url = URL.createObjectURL(await fetchBlob(file, false));
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    return true;
  } catch {
    return false;
  }
}

/** The files sent with one message, as cards: open to preview, or download. */
export function MessageFiles({ files, onOpen }: { files: readonly FileRef[]; onOpen: (file: FileRef) => void }) {
  const [lang] = useLang();
  const t = (copy: string) => roomText(copy, lang);
  return <div className="room-files" data-message-files>
    {files.map((file) => previewKind(file) === 'image' ? <ImageCard key={file.id} file={file} onOpen={onOpen} /> : (
      <div key={file.id} className="room-file-card" data-file={file.id}>
        <button type="button" className="room-file-open" onClick={() => onOpen(file)} title={t('查看')}>
          <span className="room-file-tag" data-kind={previewKind(file)}>{fileTag(file)}</span>
          <span className="room-file-text"><strong>{file.name}</strong><small>{sizeLabel(file.size)}</small></span>
        </button>
        <button type="button" className="room-icon-btn" data-file-download={file.id} aria-label={`${t('下载')} ${file.name}`}
          onClick={() => void downloadRoomFile(file)}><Icon name="download" size={16} /></button>
      </div>
    ))}
  </div>;
}

/**
 * Thumbnails already read in this page, by file id. A file never changes once uploaded, so the conversation re-drawing
 * (new messages, polling) shows the same picture without reading it again.
 */
const thumbnails = new Map<string, Promise<string>>();

function thumbnail(file: FileRef): Promise<string> {
  let url = thumbnails.get(file.id);
  if (!url) {
    url = fetchBlob(file, true).then((blob) => URL.createObjectURL(blob));
    url.catch(() => thumbnails.delete(file.id));
    thumbnails.set(file.id, url);
  }
  return url;
}

/** An image sent with a message, shown in the conversation (as Agent Room does): click to see it large, or download. */
function ImageCard({ file, onOpen }: { file: FileRef; onOpen: (file: FileRef) => void }) {
  const [lang] = useLang();
  const t = (copy: string) => roomText(copy, lang);
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    thumbnail(file).then((url) => { if (live) setSrc(url); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [file.id]); // eslint-disable-line react-hooks/exhaustive-deps
  return <div className="room-file-card room-image-card" data-file={file.id} data-image>
    <button type="button" className="room-image-shot" onClick={() => onOpen(file)} title={t('查看')} aria-label={`${t('查看')} ${file.name}`}>
      {src ? <img src={src} alt={file.name} loading="lazy" /> : <span>{failed ? t('读取失败，请下载后查看。') : t('正在读取…')}</span>}
    </button>
    <div className="room-image-foot">
      <button type="button" className="room-file-open" onClick={() => onOpen(file)} title={t('查看')}>
        <span className="room-file-text"><strong>{file.name}</strong><small>{fileTag(file)} · {sizeLabel(file.size)}</small></span>
      </button>
      <button type="button" className="room-icon-btn" data-file-download={file.id} aria-label={`${t('下载')} ${file.name}`}
        onClick={() => void downloadRoomFile(file)}><Icon name="download" size={16} /></button>
    </div>
  </div>;
}

/** Files waiting in the composer, each removable before sending. */
export function PendingFiles({ files, onRemove }: { files: readonly PendingFile[]; onRemove: (key: string) => void }) {
  const [lang] = useLang();
  const t = (copy: string) => roomText(copy, lang);
  if (!files.length) return null;
  return <div className="room-pending-files" aria-label={t('待发送的文件')}>
    {files.map((file) => (
      <span key={file.key} className="room-pending-file" data-state={file.state} data-pending-file={file.name}>
        <Icon name="file" size={14} />
        <span className="room-pending-name">{file.name}</span>
        <small>{file.state === 'uploading' ? t('上传中…') : file.state === 'failed' ? (file.reason ?? t('上传失败')) : sizeLabel(file.size)}</small>
        <button type="button" aria-label={`${t('移除')} ${file.name}`} onClick={() => onRemove(file.key)}><Icon name="close" size={12} /></button>
      </span>
    ))}
  </div>;
}

/** The room's file list beside the conversation: newest first, open, download, or jump to the message that sent it. */
export function RoomFilesList({ files, viewerId, owner, onOpen, onJump, onRemoved }: {
  files: readonly RoomFile[] | null;
  viewerId: string | null;
  owner: boolean;
  onOpen: (file: RoomFile) => void;
  onJump: (messageId: string) => void;
  onRemoved: () => void;
}) {
  const [lang] = useLang();
  const t = (copy: string) => roomText(copy, lang);
  const when = (iso: string) => new Date(iso).toLocaleString(lang === 'en' ? 'en-NZ' : 'zh-CN', { dateStyle: 'short', timeStyle: 'short' });
  async function remove(file: RoomFile) {
    if (!window.confirm(`${t('删除文件')}「${file.name}」？`)) return;
    await discardRoomFile(file.id);
    onRemoved();
  }
  if (files === null) return <p className="exec-empty">{t('正在读取文件…')}</p>;
  if (!files.length) {
    return <div className="room-tasks-empty">
      <Icon name="file" size={22} />
      <strong>{t('还没有文件')}</strong>
      <p className="exec-empty">{t('把文件拖进指挥室，或点输入框下方的「文件」，文件会随消息发到对话里，大家都能查看和下载。')}</p>
    </div>;
  }
  return <ul className="room-file-list exec-scroll">
    {files.map((file) => (
      <li key={file.id} data-room-file={file.id}>
        <button type="button" className="room-file-open" onClick={() => onOpen(file)} title={t('查看')}>
          <span className="room-file-tag" data-kind={previewKind(file)}>{fileTag(file)}</span>
          <span className="room-file-text"><strong>{file.name}</strong>
            <small>{sizeLabel(file.size)} · {uploaderLabel(file, viewerId, lang)} · {when(file.createdAt)}</small></span>
        </button>
        <span className="room-file-actions">
          {file.messageId ? <button type="button" className="room-icon-btn" aria-label={t('在对话里看')} title={t('在对话里看')} onClick={() => onJump(file.messageId!)}><Icon name="room" size={15} /></button> : null}
          <button type="button" className="room-icon-btn" aria-label={`${t('下载')} ${file.name}`} onClick={() => void downloadRoomFile(file)}><Icon name="download" size={15} /></button>
          {owner || (file.uploaderKind === 'user' && file.uploadedBy === viewerId)
            ? <button type="button" className="room-icon-btn" aria-label={`${t('删除')} ${file.name}`} onClick={() => void remove(file)}><Icon name="close" size={13} /></button>
            : null}
        </span>
      </li>
    ))}
  </ul>;
}

interface PreviewState {
  state: 'loading' | 'text' | 'image' | 'pdf' | 'binary' | 'error';
  text?: string;
  nextOffset?: number | null;
  url?: string;
}

/** A file opened from the conversation or the list: text, image or PDF in the page, anything else to download. */
export function FilePreview({ file, onClose }: { file: FileRef; onClose: () => void }) {
  const [lang] = useLang();
  const t = (copy: string) => roomText(copy, lang);
  const [view, setView] = useState<PreviewState>({ state: 'loading' });

  async function load(offset: number) {
    try {
      const kind = previewKind(file);
      if (kind !== 'text') {
        const url = URL.createObjectURL(await fetchBlob(file, true));
        setView({ state: kind, url });
        return;
      }
      const res = await fetch(`/api/v1/room/documents/${encodeURIComponent(file.id)}/text?offset=${offset}`, { headers: await authHeaders() });
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { readable: boolean; text: string; nextOffset: number | null };
      if (!body.readable) { setView({ state: 'binary' }); return; }
      setView((current) => ({ state: 'text', nextOffset: body.nextOffset, text: offset > 0 ? (current.text ?? '') + body.text : body.text }));
    } catch {
      setView({ state: 'error' });
    }
  }

  useEffect(() => { setView({ state: 'loading' }); void load(0); }, [file.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { if (view.url) URL.revokeObjectURL(view.url); }, [view.url]);

  return <div className="room-sheet-backdrop room-preview-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="room-file-preview" role="dialog" aria-modal="true" aria-label={file.name} data-preview={file.id}
      onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}>
      <header>
        <span className="room-file-tag" data-kind={previewKind(file)}>{fileTag(file)}</span>
        <strong>{file.name}</strong>
        <small>{sizeLabel(file.size)}</small>
        <button type="button" className="btn small" onClick={() => void downloadRoomFile(file)}><Icon name="download" size={14} />{t('下载')}</button>
        <button type="button" autoFocus className="room-icon-btn" aria-label={t('关闭')} onClick={onClose}><Icon name="close" size={16} /></button>
      </header>
      <div className="room-file-preview-body">
        {view.state === 'loading' ? <p className="exec-empty">{t('正在读取…')}</p> : null}
        {view.state === 'error' ? <p className="exec-empty">{t('读取失败，请下载后查看。')}</p> : null}
        {view.state === 'binary' ? <p className="exec-empty">{t('这种文件不能在这里预览，请下载后查看。')}</p> : null}
        {view.state === 'image' && view.url ? <img src={view.url} alt={file.name} /> : null}
        {view.state === 'pdf' && view.url ? <iframe src={view.url} title={file.name} /> : null}
        {view.state === 'text' ? <>
          <pre data-preview-text>{view.text}</pre>
          {view.nextOffset ? <button type="button" className="exec-link" onClick={() => void load(view.nextOffset!)}>{t('继续读取')}</button> : null}
        </> : null}
      </div>
    </section>
  </div>;
}
