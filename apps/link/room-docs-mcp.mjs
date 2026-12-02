#!/usr/bin/env node
/**
 * The command room's shared documents as an MCP server (`superagent_room`) Link gives the employee's client for one
 * task: list the room's documents, read one as text, download one into the project folder, upload a file from it.
 *
 * Nothing here holds the worker token. SUPERAGENT_ROOM_DOCS_FILE names a private file with the loopback address of
 * the Link that started this task and the task's own secret; Link forwards each call to Super Agent for that task.
 * Files are read from and written to the project folder (SUPERAGENT_ROOM_DOCS_DIR) only.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

export const TOOLS = [
  {
    name: 'room_documents_list',
    description: 'List the documents shared in the command room of the current task (uploaded by people or other digital employees): id, name, type, size, who uploaded it and when.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'room_document_read',
    description: 'Read a command-room document as text (plain text, Markdown, CSV, JSON, Word .docx, Excel .xlsx, PowerPoint .pptx). Long documents come in pages: call again with the returned nextOffset. For PDF, images and other files use room_document_download and open the saved file.',
    inputSchema: {
      type: 'object', required: ['documentId'],
      properties: { documentId: { type: 'string', description: 'The id from room_documents_list.' }, offset: { type: 'number', description: 'Character offset to continue from.' } },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'room_document_download',
    description: 'Download a command-room document into the project folder and return the saved path. Existing files are not overwritten: a new name is chosen.',
    inputSchema: {
      type: 'object', required: ['documentId'],
      properties: {
        documentId: { type: 'string', description: 'The id from room_documents_list.' },
        saveAs: { type: 'string', description: 'Optional path relative to the project folder, for example inputs/brief.docx. Defaults to room-documents/<name>.' },
      },
    },
  },
  {
    name: 'knowledge_search',
    description: 'Search the knowledge base you may read for this task: your owner\'s own knowledge, the knowledge of the group this task is in, and company sources open to your owner. Returns passages with their document id, version, title and where in the document they are. Use it before asking a person for background.',
    inputSchema: {
      type: 'object', required: ['query'],
      properties: { query: { type: 'string', description: 'Words to look for (at most 200 characters), for example a product name or a policy.' } },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'knowledge_read',
    description: 'Read a whole knowledge-base document found with knowledge_search, as text.',
    inputSchema: {
      type: 'object', required: ['documentId', 'version'],
      properties: { documentId: { type: 'string', description: 'The id from knowledge_search.' }, version: { type: 'string', description: 'The version from knowledge_search.' } },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'room_document_upload',
    description: 'Upload a file from the project folder to the command room: it appears in the room conversation as your message, where the people and other employees can open and download it (for example the deliverable of this task). At most 20 MB.',
    inputSchema: {
      type: 'object', required: ['path'],
      properties: {
        path: { type: 'string', description: 'Path of the file, relative to the project folder (or absolute inside it).' },
        name: { type: 'string', description: 'Optional name to show in the room; defaults to the file name.' },
      },
    },
  },
];

// A Windows drive path (`C:/x`, `C:x`) or one rooted with a backslash (`\\server\share`, `\Windows`). On Windows the
// path module already resolves these as Windows paths; on Linux/macOS they would be relative names inside the folder
// (a folder called `C:`), while the agent meant a Windows path outside it, so they are refused there.
const WINDOWS_ROOTED = /^(?:[A-Za-z]:|\\)/;

/** A path inside the project folder, or null. Links that lead outside it are refused too. */
export function insideFolder(folder, path, { mustExist = false } = {}) {
  if (typeof path !== 'string' || !path.trim() || !folder) return null;
  if (sep === '/' && WINDOWS_ROOTED.test(path.trim())) return null;
  const root = realpathSync(folder);
  const target = resolve(root, path.trim());
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  if (mustExist) {
    if (!existsSync(target)) return null;
    const real = realpathSync(target);
    const realRel = relative(root, real);
    if (realRel.startsWith('..') || isAbsolute(realRel)) return null;
    return real;
  }
  // The nearest existing parent must also be inside (a link to another folder is not followed out).
  let parent = dirname(target);
  while (!existsSync(parent)) parent = dirname(parent);
  const parentRel = relative(root, realpathSync(parent));
  if (parentRel.startsWith('..') || isAbsolute(parentRel)) return null;
  return target;
}

/** A free name next to the wanted one: report.docx, report (1).docx, … */
export function freePath(target, exists = existsSync) {
  if (!exists(target)) return target;
  const ext = extname(target);
  const stem = target.slice(0, target.length - ext.length);
  for (let n = 1; n < 1000; n++) {
    const next = `${stem} (${n})${ext}`;
    if (!exists(next)) return next;
  }
  throw new Error('No free file name.');
}

export function safeName(name) {
  // eslint-disable-next-line no-control-regex
  return (String(name ?? '').split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f<>:"|?*\\/]/g, '_').trim().slice(0, 200) || 'document';
}

function bridge(env = process.env) {
  try {
    const { url, secret } = JSON.parse(readFileSync(env.SUPERAGENT_ROOM_DOCS_FILE ?? '', 'utf8'));
    if (typeof url === 'string' && /^http:\/\/127\.0\.0\.1:\d+\/room-docs$/.test(url) && typeof secret === 'string' && secret) return { url, secret };
  } catch { /* not started by Link */ }
  return null;
}

async function call(op, body, env, fetcher) {
  const link = bridge(env);
  if (!link) throw new Error('SuperAgent Link is not available for room documents.');
  const response = await fetcher(`${link.url}/${op}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + link.secret }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = { knowledge_unavailable: 'The knowledge base is not available right now.', missing_query: 'query is required.', task_not_found: 'This task can no longer use the room documents.', document_not_found: 'No such document in this room.', too_large: 'The file is larger than 20 MB.', room_full: 'The room has too many documents.', invalid_name: 'The file name is not valid.', invalid_file: 'The file is empty or could not be read.' }[data?.error];
    throw new Error(reason ?? `Room documents request failed (HTTP ${response.status}).`);
  }
  return data;
}

function brief(doc) {
  return { id: doc.id, name: doc.name, mimeType: doc.mimeType, size: doc.size, uploadedBy: doc.uploaderKind === 'employee' ? `@${doc.uploaderName}` : 'a person in the room', createdAt: doc.createdAt };
}

/** One tool call. Returns MCP content; throws for an error result. */
export async function runTool(name, args = {}, { env = process.env, fetcher = fetch } = {}) {
  const folder = env.SUPERAGENT_ROOM_DOCS_DIR ?? '';
  if (name === 'room_documents_list') {
    const { documents, attachedToTask } = await call('list', {}, env, fetcher);
    const mine = new Set(Array.isArray(attachedToTask) ? attachedToTask : []);
    return { documents: (documents ?? []).map((doc) => ({ ...brief(doc), ...(mine.has(doc.id) ? { attachedToThisTask: true } : {}) })) };
  }
  if (name === 'room_document_read') {
    if (typeof args.documentId !== 'string') throw new Error('documentId is required.');
    const page = await call('read', { documentId: args.documentId, offset: typeof args.offset === 'number' ? args.offset : 0 }, env, fetcher);
    if (!page.readable) return { document: brief(page.document), readable: false, note: 'This file cannot be read as text. Use room_document_download and open the saved file.' };
    return { document: brief(page.document), text: page.text, offset: page.offset, total: page.total, nextOffset: page.nextOffset };
  }
  if (name === 'room_document_download') {
    if (typeof args.documentId !== 'string') throw new Error('documentId is required.');
    const { document, base64 } = await call('download', { documentId: args.documentId }, env, fetcher);
    const wanted = typeof args.saveAs === 'string' && args.saveAs.trim() ? args.saveAs : join('room-documents', safeName(document.name));
    const target = insideFolder(folder, wanted);
    if (!target) throw new Error('saveAs must be a path inside the project folder.');
    const path = freePath(target);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from(base64, 'base64'));
    return { document: brief(document), savedTo: path, relativePath: relative(realpathSync(folder), path) };
  }
  if (name === 'knowledge_search') {
    if (typeof args.query !== 'string' || !args.query.trim()) throw new Error('query is required.');
    const { results } = await call('knowledge-search', { query: args.query.trim().slice(0, 200) }, env, fetcher);
    const found = Array.isArray(results) ? results : [];
    return found.length
      ? { results: found.map(({ id, version, title, quote, locator, scope }) => ({ documentId: id, version, title, passage: quote, where: locator, from: scope === 'personal' ? 'your owner\'s own knowledge' : scope === 'group' ? 'this group\'s knowledge' : 'company knowledge' })) }
      : { results: [], note: 'Nothing found. Try other words, or ask in the room.' };
  }
  if (name === 'knowledge_read') {
    if (typeof args.documentId !== 'string' || typeof args.version !== 'string') throw new Error('documentId and version are required.');
    return call('knowledge-read', { documentId: args.documentId, version: args.version }, env, fetcher);
  }
  if (name === 'room_document_upload') {
    const path = insideFolder(folder, args.path, { mustExist: true });
    if (!path || !statSync(path).isFile()) throw new Error('path must be an existing file inside the project folder.');
    const size = statSync(path).size;
    if (size > MAX_UPLOAD_BYTES) throw new Error('The file is larger than 20 MB.');
    if (size === 0) throw new Error('The file is empty.');
    const { document } = await call('upload', { name: safeName(typeof args.name === 'string' && args.name.trim() ? args.name : basename(path)), base64: readFileSync(path).toString('base64') }, env, fetcher);
    return { uploaded: brief(document), note: 'The document is now in the command room; mention its name in your report.' };
  }
  throw new Error('Unknown tool');
}

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

async function handle(message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    return send({ id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'superagent-room', version: '1.0.0' } } });
  }
  if (method === 'ping') return send({ id, result: {} });
  if (method === 'tools/list') return send({ id, result: { tools: TOOLS } });
  if (method === 'tools/call') {
    if (!TOOLS.some((tool) => tool.name === params?.name)) return send({ id, error: { code: -32602, message: 'Unknown tool' } });
    try {
      const data = await runTool(params.name, params.arguments ?? {});
      return send({ id, result: { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] } });
    } catch (error) {
      return send({ id, result: { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] } });
    }
  }
  if (id !== undefined) send({ id, error: { code: -32601, message: 'Method not found' } });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createInterface({ input: process.stdin }).on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message && typeof message === 'object') void handle(message);
  });
}
