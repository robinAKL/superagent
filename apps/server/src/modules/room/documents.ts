/**
 * Command-room documents: files people and digital employees share in a room. People upload and read them on the
 * room page; an employee working a task reads, downloads and uploads them through Link (worker-link routes).
 * Bytes live in Postgres (room_documents, migration 0028) or, without a database, in process memory.
 */
import { createHash, randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { tenantScoped } from '../../tenancy.js';
import type { Queryable } from './pg-room.js';

export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
/** Room documents kept per room; the oldest are not dropped silently, uploads past this are refused. */
export const MAX_DOCUMENTS_PER_ROOM = 500;
/** Characters returned by one read; longer documents are read page by page with offset. */
export const TEXT_PAGE = 60_000;

export type UploaderKind = 'user' | 'employee';

export interface RoomDocument {
  id: string;
  tenantId: string;
  roomId: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  uploaderKind: UploaderKind;
  /** The person's user id, or the digital employee's id. */
  uploadedBy: string;
  uploaderName: string;
  /** The task an employee was working when it uploaded this. */
  taskId: string | null;
  /** The conversation message that shares this file. Null while a person's upload waits to be sent. */
  messageId: string | null;
  createdAt: string;
}

export interface DocumentStore {
  list(tenantId: string, roomId: string): Promise<RoomDocument[]>;
  get(tenantId: string, id: string): Promise<RoomDocument | null>;
  content(tenantId: string, id: string): Promise<Buffer | null>;
  put(doc: RoomDocument, bytes: Buffer): Promise<void>;
  remove(tenantId: string, id: string): Promise<boolean>;
  /** Marks uploads as sent with a message. */
  attach(tenantId: string, ids: string[], messageId: string): Promise<void>;
}

export class MemoryDocumentStore implements DocumentStore {
  private docs = new Map<string, { doc: RoomDocument; bytes: Buffer }>();
  private key(tenantId: string, id: string) { return `${tenantId}\0${id}`; }
  async list(tenantId: string, roomId: string) {
    return [...this.docs.values()].map((row) => row.doc).filter((doc) => doc.tenantId === tenantId && doc.roomId === roomId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async get(tenantId: string, id: string) { return this.docs.get(this.key(tenantId, id))?.doc ?? null; }
  async content(tenantId: string, id: string) { return this.docs.get(this.key(tenantId, id))?.bytes ?? null; }
  async put(doc: RoomDocument, bytes: Buffer) { this.docs.set(this.key(doc.tenantId, doc.id), { doc: { ...doc }, bytes: Buffer.from(bytes) }); }
  async remove(tenantId: string, id: string) { return this.docs.delete(this.key(tenantId, id)); }
  async attach(tenantId: string, ids: string[], messageId: string) {
    for (const id of ids) { const row = this.docs.get(this.key(tenantId, id)); if (row) row.doc.messageId = messageId; }
  }
}

interface DocumentRow {
  id: string; tenant_id: string; room_id: string; name: string; mime_type: string; size: number | string; sha256: string;
  uploader_kind: UploaderKind; uploaded_by: string; uploader_name: string; task_id: string | null; message_id: string | null; created_at: Date | string;
}

const COLUMNS = 'id, tenant_id, room_id, name, mime_type, size, sha256, uploader_kind, uploaded_by, uploader_name, task_id, message_id, created_at';

function fromRow(row: DocumentRow): RoomDocument {
  return {
    id: row.id, tenantId: row.tenant_id, roomId: row.room_id, name: row.name, mimeType: row.mime_type, size: Number(row.size),
    sha256: row.sha256, uploaderKind: row.uploader_kind, uploadedBy: row.uploaded_by, uploaderName: row.uploader_name,
    taskId: row.task_id, messageId: row.message_id, createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
  };
}

export class PgDocumentStore implements DocumentStore {
  constructor(private db: Queryable) {}
  async list(tenantId: string, roomId: string) {
    const { rows } = await this.db.query<DocumentRow>(`SELECT ${COLUMNS} FROM room_documents WHERE tenant_id = $1 AND room_id = $2 ORDER BY created_at DESC, id`, [tenantId, roomId]);
    return rows.map(fromRow);
  }
  async get(tenantId: string, id: string) {
    const { rows } = await this.db.query<DocumentRow>(`SELECT ${COLUMNS} FROM room_documents WHERE tenant_id = $1 AND id = $2`, [tenantId, id]);
    return rows[0] ? fromRow(rows[0]) : null;
  }
  async content(tenantId: string, id: string) {
    const { rows } = await this.db.query<{ content: Buffer }>('SELECT content FROM room_documents WHERE tenant_id = $1 AND id = $2', [tenantId, id]);
    return rows[0]?.content ?? null;
  }
  async put(doc: RoomDocument, bytes: Buffer) {
    await this.db.query(
      `INSERT INTO room_documents (${COLUMNS}, content) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [doc.id, doc.tenantId, doc.roomId, doc.name, doc.mimeType, doc.size, doc.sha256, doc.uploaderKind, doc.uploadedBy, doc.uploaderName, doc.taskId, doc.messageId, doc.createdAt, bytes],
    );
  }
  async attach(tenantId: string, ids: string[], messageId: string) {
    if (ids.length) await this.db.query('UPDATE room_documents SET message_id = $3 WHERE tenant_id = $1 AND id = ANY($2::text[])', [tenantId, ids, messageId]);
  }
  async remove(tenantId: string, id: string) {
    const { rows } = await this.db.query<{ id: string }>('DELETE FROM room_documents WHERE tenant_id = $1 AND id = $2 RETURNING id', [tenantId, id]);
    return rows.length > 0;
  }
}

/** Without a database each company's documents live in this process. */
const memoryStores = tenantScoped(() => new MemoryDocumentStore());
let pgStore: PgDocumentStore | null = null;

export function bindDocumentStore(db: Queryable | null): void {
  pgStore = db ? new PgDocumentStore(db) : null;
}

export function documentStore(): DocumentStore {
  return pgStore ?? memoryStores.current;
}

/** Tests start from an empty memory store. */
export function resetDocuments(): void {
  memoryStores.clear();
}

export class DocumentError extends Error {
  constructor(public code: 'invalid_file' | 'invalid_name' | 'too_large' | 'room_full' | 'document_not_found', public status: number) {
    super(code);
  }
}

/** A file name to keep and show: no folders, no control characters, at most 200 characters. */
export function cleanName(value: unknown): string {
  if (typeof value !== 'string') throw new DocumentError('invalid_name', 400);
  const base = value.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const name = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim().slice(0, 200);
  if (!name || name === '.' || name === '..') throw new DocumentError('invalid_name', 400);
  return name;
}

/** Strict base64: what the page and Link send. */
export function decodeBase64(value: unknown): Buffer {
  if (typeof value !== 'string' || value.length > Math.ceil(MAX_DOCUMENT_BYTES / 3) * 4 + 4) throw new DocumentError('too_large', 413);
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new DocumentError('invalid_file', 400);
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > MAX_DOCUMENT_BYTES) throw new DocumentError('too_large', 413);
  return bytes;
}

const MIME_BY_EXT: Record<string, string> = {
  txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', csv: 'text/csv', tsv: 'text/tab-separated-values',
  json: 'application/json', xml: 'application/xml', html: 'text/html', htm: 'text/html', yaml: 'application/yaml', yml: 'application/yaml',
  log: 'text/plain', sql: 'text/plain', js: 'text/javascript', ts: 'text/plain', py: 'text/plain', css: 'text/css',
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
};

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** The type by extension first (browsers often send nothing useful), then what the uploader said. */
export function mimeFor(name: string, given: unknown): string {
  const byExt = MIME_BY_EXT[extensionOf(name)];
  if (byExt) return byExt;
  if (typeof given === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(given) && given.length <= 100) return given.toLowerCase();
  return 'application/octet-stream';
}

export async function saveDocument(input: {
  tenantId: string; roomId: string; name: unknown; mimeType?: unknown; base64: unknown;
  uploaderKind: UploaderKind; uploadedBy: string; uploaderName: string; taskId?: string | null;
}): Promise<RoomDocument> {
  const name = cleanName(input.name);
  const bytes = decodeBase64(input.base64);
  if (!bytes.length) throw new DocumentError('invalid_file', 400);
  const store = documentStore();
  if ((await store.list(input.tenantId, input.roomId)).length >= MAX_DOCUMENTS_PER_ROOM) throw new DocumentError('room_full', 409);
  const doc: RoomDocument = {
    id: `doc_${randomUUID()}`,
    tenantId: input.tenantId,
    roomId: input.roomId,
    name,
    mimeType: mimeFor(name, input.mimeType),
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    uploaderKind: input.uploaderKind,
    uploadedBy: input.uploadedBy,
    uploaderName: input.uploaderName.slice(0, 120),
    taskId: input.taskId ?? null,
    messageId: null,
    createdAt: new Date().toISOString(),
  };
  await store.put(doc, bytes);
  return doc;
}

export async function findDocument(tenantId: string, roomId: string | null, id: unknown): Promise<RoomDocument> {
  if (typeof id !== 'string' || !/^doc_[0-9a-f-]{36}$/.test(id)) throw new DocumentError('document_not_found', 404);
  const doc = await documentStore().get(tenantId, id);
  if (!doc || (roomId !== null && doc.roomId !== roomId)) throw new DocumentError('document_not_found', 404);
  return doc;
}

export async function documentBytes(doc: RoomDocument): Promise<Buffer> {
  const bytes = await documentStore().content(doc.tenantId, doc.id);
  if (!bytes) throw new DocumentError('document_not_found', 404);
  return bytes;
}

// ---------------------------------------------------------------------------------------------------------------
// Reading: text files as they are; Word, PowerPoint and Excel (OOXML) by their XML. PDF and images are downloaded.

const TEXT_EXT = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'xml', 'html', 'htm', 'yaml', 'yml', 'log', 'sql', 'js', 'ts', 'py', 'css', 'ini', 'toml', 'svg']);

/** UTF-8 (with or without BOM), UTF-16 with BOM, or GB18030 for files saved by Chinese Windows tools. */
export function decodeText(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    try { return new TextDecoder('gb18030').decode(bytes); } catch { return bytes.toString('latin1'); }
  }
}

/** The entries of a zip file (OOXML), read from its central directory. */
export function unzip(bytes: Buffer, want: (name: string) => boolean): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) return out;
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  let total = 0;
  for (let n = 0; n < count && at + 46 <= bytes.length; n++) {
    if (bytes.readUInt32LE(at) !== 0x02014b50) break;
    const method = bytes.readUInt16LE(at + 10);
    const compressed = bytes.readUInt32LE(at + 20);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + extraLength + commentLength;
    if (!want(name) || local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50) continue;
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const data = bytes.subarray(start, start + compressed);
    try {
      const entry = method === 0 ? Buffer.from(data) : method === 8 ? inflateRawSync(data, { maxOutputLength: 64 * 1024 * 1024 }) : null;
      if (!entry) continue;
      total += entry.length;
      if (total > 128 * 1024 * 1024) break;
      out.set(name, entry);
    } catch {
      // A damaged entry is skipped; the rest of the document can still be read.
    }
  }
  return out;
}

function xmlUnescape(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, '&');
}

/** Text runs (<w:t>, <a:t>) of an OOXML part, one line per paragraph. */
function paragraphs(xml: string, paragraphTag: string, textTag: string): string {
  const lines: string[] = [];
  const para = new RegExp(`<${paragraphTag}[\\s>][\\s\\S]*?</${paragraphTag}>`, 'g');
  const run = new RegExp(`<${textTag}(?:\\s[^>]*)?>([\\s\\S]*?)</${textTag}>`, 'g');
  for (const match of xml.matchAll(para)) {
    const body = match[0].replace(/<w:tab\/>/g, '\t').replace(/<w:br\/>/g, '\n');
    const text = [...body.matchAll(run)].map((m) => xmlUnescape(m[1]!)).join('');
    lines.push(text);
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function byNumber(a: string, b: string): number {
  return Number(a.match(/(\d+)\.xml$/)?.[1] ?? 0) - Number(b.match(/(\d+)\.xml$/)?.[1] ?? 0);
}

function columnIndex(ref: string): number {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, '')) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function sheetText(entries: Map<string, Buffer>): string {
  const shared = entries.get('xl/sharedStrings.xml')?.toString('utf8') ?? '';
  const strings = [...shared.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => [...m[1]!.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((t) => xmlUnescape(t[1]!)).join(''));
  const sheets = [...entries.keys()].filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name)).sort(byNumber);
  const parts: string[] = [];
  sheets.forEach((name, index) => {
    const xml = entries.get(name)!.toString('utf8');
    const rows: string[] = [];
    for (const row of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = [];
      for (const cell of row[1]!.matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cell[1]!;
        const inner = cell[2] ?? '';
        const ref = attrs.match(/r="([A-Z]+\d+)"/)?.[1];
        const type = attrs.match(/t="(\w+)"/)?.[1];
        const raw = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        const inline = inner.match(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/)?.[1];
        const value = type === 's' && raw !== undefined ? strings[Number(raw)] ?? '' : type === 'inlineStr' ? xmlUnescape(inline ?? '') : raw !== undefined ? xmlUnescape(raw) : '';
        const at = ref ? columnIndex(ref) : cells.length;
        while (cells.length < at) cells.push('');
        cells[at] = value.replace(/[\t\n]/g, ' ');
      }
      if (cells.some(Boolean)) rows.push(cells.join('\t'));
    }
    parts.push(`# Sheet ${index + 1}\n${rows.join('\n')}`);
  });
  return parts.join('\n\n').trim();
}

export interface DocumentText {
  /** False for a PDF, image or other binary file: download it instead. */
  readable: boolean;
  text: string;
  offset: number;
  /** Characters in the whole text. */
  total: number;
  /** Where the next page starts, or null at the end. */
  nextOffset: number | null;
}

export function extractText(doc: Pick<RoomDocument, 'name' | 'mimeType'>, bytes: Buffer): string | null {
  const ext = extensionOf(doc.name);
  if (TEXT_EXT.has(ext) || doc.mimeType.startsWith('text/') || doc.mimeType === 'application/json') return decodeText(bytes);
  if (ext === 'docx') {
    const entries = unzip(bytes, (name) => name === 'word/document.xml');
    const xml = entries.get('word/document.xml');
    return xml ? paragraphs(xml.toString('utf8'), 'w:p', 'w:t') : null;
  }
  if (ext === 'pptx') {
    const entries = unzip(bytes, (name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    const slides = [...entries.keys()].sort(byNumber);
    if (!slides.length) return null;
    return slides.map((name, i) => `# Slide ${i + 1}\n${paragraphs(entries.get(name)!.toString('utf8'), 'a:p', 'a:t')}`).join('\n\n');
  }
  if (ext === 'xlsx') {
    const entries = unzip(bytes, (name) => name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(name));
    return entries.size ? sheetText(entries) : null;
  }
  return null;
}

export function readPage(doc: Pick<RoomDocument, 'name' | 'mimeType'>, bytes: Buffer, offset = 0, limit = TEXT_PAGE): DocumentText {
  const text = extractText(doc, bytes);
  if (text === null) return { readable: false, text: '', offset: 0, total: 0, nextOffset: null };
  const start = Math.min(Math.max(0, Math.floor(offset)), text.length);
  const end = Math.min(text.length, start + Math.max(1, Math.min(limit, TEXT_PAGE)));
  return { readable: true, text: text.slice(start, end), offset: start, total: text.length, nextOffset: end < text.length ? end : null };
}

/** Content-Disposition for a name in any language (RFC 6266 / 5987). */
export function attachmentHeader(name: string, inline = false): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
