/**
 * Credentials a person hands a digital employee in the command room: an account and password, an API key or token,
 * a one-time verification code.
 *
 * The value is typed into a dedicated sealed field in the room, never into the conversation. It goes straight into
 * the secret store (Azure Key Vault in production) and is never written to a message, a log, the database or any
 * response a person reads. The conversation only shows a sealed card ("🔒 GitHub 密码 ••••••").
 *
 * Only the employee it was given to reads it back, and only through the Link computer that is working one of its
 * tasks right now (worker-link /room-documents/secret-*). Its browser tool can type it into a page without the
 * value ever reaching the model.
 *
 * The employee asks while working: its message in the chat carries an input card with the fields it needs (account
 * and password, a key, a code). The person who gave the work fills it in and confirms; the employee's wait returns.
 */
import { randomUUID } from 'node:crypto';
import { tenantScoped } from '../../tenancy.js';
import { InMemorySecretStore, type SecretStore, type SecretVersion } from '../setup/secrets.js';
import type { Queryable } from './pg-room.js';

export const SECRET_KINDS = ['login', 'password', 'token', 'code', 'other'] as const;
export type SecretKind = typeof SECRET_KINDS[number];
export type StoredSecretStatus = 'requested' | 'provided' | 'revoked';
export type SecretStatus = StoredSecretStatus | 'expired';

/** An unanswered request, and a verification code once given, are good for half an hour. */
export const REQUEST_TTL_MS = 30 * 60_000;
export const CODE_TTL_MS = 30 * 60_000;
/** An account, password or key stays usable by its employee for 30 days unless taken back sooner. */
export const SECRET_TTL_MS = 30 * 24 * 60 * 60_000;
export const MAX_VALUE = 8_192;
export const MAX_LABEL = 80;
export const MAX_NOTE = 300;
/** Unanswered requests one employee may have open at once. */
const MAX_OPEN_REQUESTS = 10;

export interface RoomSecret {
  id: string;
  tenantId: string;
  roomId: string;
  employeeId: string;
  /** The task the employee was working when it asked. */
  taskId: string | null;
  label: string;
  kind: SecretKind;
  note: string | null;
  requestedBy: 'employee' | 'person';
  /** The person who sent it, or who filled in the employee's request. */
  providedBy: string | null;
  providedAt: string | null;
  /** The account name, partly hidden ("eb***@gmail.com"), when one was given. */
  usernameHint: string | null;
  /** Where the value lives in the secret store. Never leaves the server. */
  ref: SecretVersion | null;
  /** The conversation message that shows this card. */
  messageId: string | null;
  status: StoredSecretStatus;
  expiresAt: string;
  createdAt: string;
}

export interface SecretValue {
  username?: string;
  value: string;
}

export function secretStatus(secret: RoomSecret, now: number): SecretStatus {
  if (secret.status === 'revoked') return 'revoked';
  return now >= Date.parse(secret.expiresAt) ? 'expired' : secret.status;
}

/** "ebin198351@gmail.com" → "eb***@gmail.com"; "octocat" → "oc***". */
export function maskUsername(username: string): string {
  const at = username.indexOf('@');
  const name = at > 0 ? username.slice(0, at) : username;
  const shown = name.length <= 2 ? name.slice(0, 1) : name.slice(0, 2);
  return `${shown}***${at > 0 ? username.slice(at) : ''}`;
}

export function isKind(value: unknown): value is SecretKind {
  return typeof value === 'string' && (SECRET_KINDS as readonly string[]).includes(value);
}

/** A short single-line label, or null. */
export function cleanLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const label = value.replace(/\s+/g, ' ').trim();
  return label && label.length <= MAX_LABEL ? label : null;
}

export function cleanNote(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const note = value.replace(/\s+/g, ' ').trim();
  return note ? note.slice(0, MAX_NOTE) : null;
}

/** The value as typed, or null when it is empty or too long. Leading and trailing spaces of a code are dropped. */
export function cleanValue(value: unknown, kind: SecretKind): string | null {
  if (typeof value !== 'string') return null;
  const text = kind === 'code' ? value.trim() : value;
  return text && text.length <= MAX_VALUE && !/[\r\n]/.test(text) ? text : null;
}

export function cleanUsername(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name && name.length <= 200 && !/[\r\n]/.test(name) ? name : null;
}

export interface RoomSecretStore {
  create(secret: RoomSecret): Promise<void>;
  get(tenantId: string, id: string): Promise<RoomSecret | null>;
  /** Newest first, at most 200. */
  listRoom(tenantId: string, roomId: string): Promise<RoomSecret[]>;
  /** Newest first, at most 200. */
  listEmployee(tenantId: string, employeeId: string): Promise<RoomSecret[]>;
  update(secret: RoomSecret): Promise<void>;
  /** A new employee took over a retired one: the credentials given to the old one are the new one's. Returns how many. */
  moveEmployee(tenantId: string, from: string, to: string): Promise<number>;
}

export class MemoryRoomSecretStore implements RoomSecretStore {
  private rows = new Map<string, RoomSecret>();
  private key(tenantId: string, id: string) { return `${tenantId}\0${id}`; }
  async create(secret: RoomSecret) { this.rows.set(this.key(secret.tenantId, secret.id), structuredClone(secret)); }
  async get(tenantId: string, id: string) {
    const row = this.rows.get(this.key(tenantId, id));
    return row ? structuredClone(row) : null;
  }
  private list(filter: (row: RoomSecret) => boolean) {
    return [...this.rows.values()].filter(filter).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 200).map((row) => structuredClone(row));
  }
  async listRoom(tenantId: string, roomId: string) { return this.list((row) => row.tenantId === tenantId && row.roomId === roomId); }
  async listEmployee(tenantId: string, employeeId: string) { return this.list((row) => row.tenantId === tenantId && row.employeeId === employeeId); }
  async update(secret: RoomSecret) { this.rows.set(this.key(secret.tenantId, secret.id), structuredClone(secret)); }
  async moveEmployee(tenantId: string, from: string, to: string) {
    let moved = 0;
    for (const row of this.rows.values()) if (row.tenantId === tenantId && row.employeeId === from) { row.employeeId = to; moved++; }
    return moved;
  }
}

interface SecretRow {
  id: string; tenant_id: string; room_id: string; employee_id: string; task_id: string | null; label: string; kind: SecretKind;
  note: string | null; requested_by: 'employee' | 'person'; provided_by: string | null; provided_at: Date | string | null;
  username_hint: string | null; ref: SecretVersion | null; message_id: string | null; status: StoredSecretStatus;
  expires_at: Date | string; created_at: Date | string;
}

const COLUMNS = 'id, tenant_id, room_id, employee_id, task_id, label, kind, note, requested_by, provided_by, provided_at, username_hint, ref, message_id, status, expires_at, created_at';
const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();

function fromRow(row: SecretRow): RoomSecret {
  return {
    id: row.id, tenantId: row.tenant_id, roomId: row.room_id, employeeId: row.employee_id, taskId: row.task_id, label: row.label,
    kind: row.kind, note: row.note, requestedBy: row.requested_by, providedBy: row.provided_by,
    providedAt: row.provided_at === null ? null : iso(row.provided_at), usernameHint: row.username_hint, ref: row.ref ?? null,
    messageId: row.message_id, status: row.status, expiresAt: iso(row.expires_at), createdAt: iso(row.created_at),
  };
}

export class PgRoomSecretStore implements RoomSecretStore {
  constructor(private db: Queryable) {}
  async create(s: RoomSecret) {
    await this.db.query(
      `INSERT INTO room_secrets (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16, $17)`,
      [s.id, s.tenantId, s.roomId, s.employeeId, s.taskId, s.label, s.kind, s.note, s.requestedBy, s.providedBy, s.providedAt,
        s.usernameHint, s.ref ? JSON.stringify(s.ref) : null, s.messageId, s.status, s.expiresAt, s.createdAt],
    );
  }
  async get(tenantId: string, id: string) {
    const { rows } = await this.db.query<SecretRow>(`SELECT ${COLUMNS} FROM room_secrets WHERE tenant_id = $1 AND id = $2`, [tenantId, id]);
    return rows[0] ? fromRow(rows[0]) : null;
  }
  async listRoom(tenantId: string, roomId: string) {
    const { rows } = await this.db.query<SecretRow>(`SELECT ${COLUMNS} FROM room_secrets WHERE tenant_id = $1 AND room_id = $2 ORDER BY created_at DESC, id LIMIT 200`, [tenantId, roomId]);
    return rows.map(fromRow);
  }
  async listEmployee(tenantId: string, employeeId: string) {
    const { rows } = await this.db.query<SecretRow>(`SELECT ${COLUMNS} FROM room_secrets WHERE tenant_id = $1 AND employee_id = $2 ORDER BY created_at DESC, id LIMIT 200`, [tenantId, employeeId]);
    return rows.map(fromRow);
  }
  async moveEmployee(tenantId: string, from: string, to: string) {
    const result = await this.db.query('UPDATE room_secrets SET employee_id = $3 WHERE tenant_id = $1 AND employee_id = $2 RETURNING id', [tenantId, from, to]);
    return result.rows.length;
  }
  async update(s: RoomSecret) {
    await this.db.query(
      `UPDATE room_secrets SET provided_by = $3, provided_at = $4, username_hint = $5, ref = $6::jsonb, message_id = $7, status = $8, expires_at = $9
       WHERE tenant_id = $1 AND id = $2`,
      [s.tenantId, s.id, s.providedBy, s.providedAt, s.usernameHint, s.ref ? JSON.stringify(s.ref) : null, s.messageId, s.status, s.expiresAt],
    );
  }
}

const memoryStores = tenantScoped(() => new MemoryRoomSecretStore());
let pgStore: PgRoomSecretStore | null = null;
/** Where the values are kept. Tests and local runs without Key Vault keep them in this process. */
let values: SecretStore = new InMemorySecretStore();

export function bindSecretStore(db: Queryable | null): void {
  pgStore = db ? new PgRoomSecretStore(db) : null;
}

export function bindSecretValues(store: SecretStore): void {
  values = store;
}

export function secretStore(): RoomSecretStore {
  return pgStore ?? memoryStores.current;
}

/** Tests start from empty stores. */
export function resetSecrets(): void {
  pgStore = null;
  memoryStores.clear();
  values = new InMemorySecretStore();
}

export class SecretError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}

export function newSecret(input: Pick<RoomSecret, 'tenantId' | 'roomId' | 'employeeId' | 'taskId' | 'label' | 'kind' | 'note' | 'requestedBy'>, now: number): RoomSecret {
  return {
    ...input, id: randomUUID(), providedBy: null, providedAt: null, usernameHint: null, ref: null, messageId: null, status: 'requested',
    expiresAt: new Date(now + REQUEST_TTL_MS).toISOString(), createdAt: new Date(now).toISOString(),
  };
}

export async function countOpenRequests(tenantId: string, employeeId: string, now: number): Promise<number> {
  return (await secretStore().listEmployee(tenantId, employeeId)).filter((s) => secretStatus(s, now) === 'requested').length;
}
export { MAX_OPEN_REQUESTS };

/** Seals the value into the secret store and marks the card as given. The value itself is never kept on the record. */
export async function seal(secret: RoomSecret, value: SecretValue, by: string, now: number): Promise<RoomSecret> {
  const ref = await values.put(`room-secret-${secret.id}`, JSON.stringify(value));
  const sealed: RoomSecret = {
    ...secret, ref, status: 'provided', providedBy: by, providedAt: new Date(now).toISOString(),
    usernameHint: value.username ? maskUsername(value.username) : null,
    expiresAt: new Date(now + (secret.kind === 'code' ? CODE_TTL_MS : SECRET_TTL_MS)).toISOString(),
  };
  await secretStore().update(sealed);
  return sealed;
}

/** Takes a secret back: its value is disabled in the store and the employee can no longer read it. */
export async function revoke(secret: RoomSecret): Promise<RoomSecret> {
  if (secret.ref) await values.disable(secret.ref).catch(() => undefined);
  const revoked: RoomSecret = { ...secret, status: 'revoked' };
  await secretStore().update(revoked);
  return revoked;
}

/** The value, for the employee's computer only. Null when it is not (or no longer) usable. */
export async function unseal(secret: RoomSecret, now: number): Promise<SecretValue | null> {
  if (secretStatus(secret, now) !== 'provided' || !secret.ref) return null;
  try {
    const parsed = JSON.parse(await values.get(secret.ref)) as SecretValue;
    return typeof parsed?.value === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Hides the employee's own usable secrets if they show up in what it reports, so a value it read for a command line
 * never lands in the conversation. Short values (under 4 characters) are left alone to avoid hiding ordinary words.
 */
export async function redactFor(tenantId: string, employeeId: string, text: string, now: number): Promise<string> {
  const secrets = (await secretStore().listEmployee(tenantId, employeeId)).filter((s) => secretStatus(s, now) === 'provided');
  let out = text;
  for (const secret of secrets) {
    const value = await unseal(secret, now);
    if (value && value.value.length >= 4) out = out.split(value.value).join('••••••');
  }
  return out;
}

/** What a person in the room sees of a card. Never the value or where it is kept. */
export function personView(secret: RoomSecret, now: number, may: { provide: boolean; revoke: boolean }) {
  return {
    id: secret.id, roomId: secret.roomId, employeeId: secret.employeeId, taskId: secret.taskId, label: secret.label, kind: secret.kind,
    note: secret.note, requestedBy: secret.requestedBy, status: secretStatus(secret, now), usernameHint: secret.usernameHint,
    providedBy: secret.providedBy, providedAt: secret.providedAt, messageId: secret.messageId, expiresAt: secret.expiresAt,
    createdAt: secret.createdAt, canProvide: may.provide, canRevoke: may.revoke,
  };
}

/** What the employee sees in its list: enough to pick one and use it by id. */
export function employeeView(secret: RoomSecret, now: number) {
  return {
    secretId: secret.id, label: secret.label, kind: secret.kind, status: secretStatus(secret, now),
    ...(secret.usernameHint ? { username: secret.usernameHint, hasUsername: true } : {}),
    ...(secret.note ? { note: secret.note } : {}), expiresAt: secret.expiresAt,
  };
}
