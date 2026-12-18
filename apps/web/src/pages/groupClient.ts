// v2 group workspace — company identity and bearer tokens come from the shared API client.
import { api } from '../api';
export type Group = {
  id: string;
  name: string;
  kind: string;
  purpose: string;
  mode: string;
  leadSeatId: string | null;
  planStartedAt: string | null;
  /** Company user id of the person who created the group — used for the「群主」label. */
  createdBy?: string;
};
export type Seat = {
  employeeId?: string | null;
  id: string;
  displayName: string;
  kind: string;
  role: string;
  adapter: string | null;
  userId?: string | null;
};
/** Historical (removed) author — id + displayName only. */
export type AuthorSeatName = { id: string; displayName: string };
export type Info = {
  group: Group;
  seats: Seat[];
  /** Historical (removed) author seats — names only; not shown in People. */
  authorSeats?: AuthorSeatName[];
  mySeatIds: string[];
  canManage: boolean;
  canModerate?: boolean;
};
export type Message = {
  kind?: string;
  tags?: string[];
  id: string;
  seq: number;
  body: string;
  authorSeatId: string;
  authorDisplayName?: string | null;
  createdAt: string;
  action: string;
  replyToSeq?: number;
};
export type Topic = {
  id: string;
  question: string;
  sourceMessageSeq: number;
  stage: string;
  round: number;
  rounds: number;
  participants: string[];
  summarizer: string;
  turns: { round: number; seat: string; text: string | null; absent: boolean }[];
  conclusion: null | { kind: string; by: string; text: string; options?: string[] };
};
export type Task = {
  id: string;
  title: string;
  state: string;
  owner: string;
  verifier: string;
  doneWhen: string;
  evidence?: { fileListing: string; fileExcerpt: string; checks?: string; runOutput?: string };
  verdict?: { note: string };
};
export type Room = Info & { messages: Message[]; discussions: Topic[]; tasks: Task[] };
export type Args = Record<string, unknown>;
export async function groups<T>(path: string, body?: Args, method = body ? 'POST' : 'GET'): Promise<T> {
  const headers: Record<string, string> = { 'x-group-action': '1' };
  const init: RequestInit = { method, headers, cache: 'no-store' };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await api<T & { error?: string; message?: string }>('/api/v1/groups/' + path, init);
  if (res.status >= 400) throw new Error(res.body.message || res.body.error || String(res.status));
  return res.body;
}
export const action = <T>(id: string, op: string, args: Args) => groups<T>(id + '/actions/' + op, args);
export async function roomData(id: string, seatId?: string, previous?: Room): Promise<Room> {
  const info = await groups<Info>(id);
  const seat =
    info.seats.find((s) => info.mySeatIds.includes(s.id) && s.id === seatId) ??
    info.seats.find((s) => s.kind === 'human' && info.mySeatIds.includes(s.id)) ??
    info.seats.find((s) => info.mySeatIds.includes(s.id));
  const list = { action: 'list', seatId: seat?.id };
  const messages = previous?.group.id === id ? [...previous.messages] : [];
  const read = async () => {
    for (;;) {
      const after = messages.at(-1)?.seq ?? 0;
      const batch = await groups<{ messages: Message[] }>(id + '/messages?limit=500&after=' + after);
      messages.push(...batch.messages);
      if (batch.messages.length < 500) return;
    }
  };
  const [topics, board] = await Promise.all([
    seat ? action<{ discussions: Topic[] }>(id, 'discuss', list) : { discussions: [] },
    seat ? action<{ tasks: Task[] }>(id, 'task', list) : { tasks: [] },
    read(),
  ]);
  return { ...info, messages, discussions: topics.discussions, tasks: board.tasks };
}
