import { useEffect, useState } from 'react';
import { api } from '../api';
import type { Lang } from '../i18n';
import { memberLabel } from './EmployeeOwner';
import { countLabel, rememberRoom, SEEN_EVENT, unreadCount, type IncomingChat } from './RoomGroups';

/** An incoming chat with how much of it is new in this browser. */
export interface IncomingUnread extends IncomingChat { unread: number }

/** The incoming chats that have something new, with their counts, newest first. */
export function withUnread(incoming: readonly IncomingChat[]): IncomingUnread[] {
  return incoming.map((chat) => ({ ...chat, unread: unreadCount(chat.roomId, chat.others) }))
    .filter((chat) => chat.unread > 0)
    .sort((a, b) => (b.last?.seq ?? 0) - (a.last?.seq ?? 0));
}

/**
 * Chats other people started with a digital employee this person stands for, that have something they have not read
 * (a message to their employee is a message to them). Read from /room/direct every few seconds, and again at once when a
 * conversation is opened (markSeen fires SEEN_EVENT), so the notice goes away as soon as it is read.
 */
export function useIncomingUnread(intervalMs = 10_000): IncomingUnread[] {
  const [incoming, setIncoming] = useState<IncomingChat[]>([]);
  const [, setSeen] = useState(0);
  useEffect(() => {
    let stop = false;
    const load = () => void api<{ incoming?: IncomingChat[] }>('/api/v1/room/direct').then((res) => {
      if (!stop && res.status < 300 && Array.isArray(res.body.incoming)) setIncoming(res.body.incoming);
    }, () => undefined);
    load();
    const tick = window.setInterval(load, intervalMs);
    const seen = () => setSeen((n) => n + 1);
    window.addEventListener(SEEN_EVENT, seen);
    window.addEventListener('storage', seen);
    return () => { stop = true; window.clearInterval(tick); window.removeEventListener(SEEN_EVENT, seen); window.removeEventListener('storage', seen); };
  }, [intervalMs]);
  return withUnread(incoming);
}

/** Opens an incoming chat in the command room. */
export function openIncoming(roomId: string): void {
  rememberRoom(roomId);
  window.location.hash = '#room';
}

const COPY = {
  en: {
    title: 'New messages', one: '{from} wrote to your digital employee {employee}', count: '{n} new', open: 'Open',
    help: 'Talking to your digital employee is talking to you. Open the chat to read it; you answer as yourself.',
  },
  zh: {
    title: '有新消息', one: '{from} 给你的数字员工 {employee} 发了消息', count: '{n} 条新消息', open: '去看看',
    help: '别人找你的数字员工，就是在找你。点开就能看，回复时是你本人在说话。',
  },
} as const;

/** The badge on the top bar's command room link: how many messages to this person's digital employees are unread. */
export function IncomingBadge({ lang }: { lang: Lang }) {
  const unread = useIncomingUnread();
  const total = unread.reduce((sum, chat) => sum + chat.unread, 0);
  if (!total) return null;
  const t = COPY[lang === 'en' ? 'en' : 'zh'];
  return <span className="nav-badge is-flashing" data-incoming-badge aria-label={`${t.title}: ${t.count.replace('{n}', String(total))}`}>{countLabel(total)}</span>;
}

/**
 * On the console: who wrote to one of this person's digital employees and is waiting, flashing until it is read. One
 * click opens that chat in the command room (which marks it read).
 */
export function IncomingNotice({ lang }: { lang: Lang }) {
  const unread = useIncomingUnread();
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const missing = unread.some((chat) => !names.has(chat.fromUserId));
  useEffect(() => {
    if (!missing) return;
    void api<{ members?: Array<{ userId: string; displayName?: string | null; email?: string | null; roles: string[] }> }>('/api/v1/tenancy/members').then((res) => {
      if (res.status < 300 && Array.isArray(res.body.members)) setNames(new Map(res.body.members.map((member) => [member.userId, memberLabel(member)])));
    }, () => undefined);
  }, [missing]);
  if (!unread.length) return null;
  const t = COPY[lang === 'en' ? 'en' : 'zh'];
  return (
    <section className="panel console-section incoming-notice is-flashing" role="status" aria-labelledby="incoming-notice" data-incoming-notice>
      <h2 id="incoming-notice" className="h2">{t.title}</h2>
      <p className="helper">{t.help}</p>
      <ul className="incoming-notice-list">
        {unread.map((chat) => (
          <li key={chat.roomId} data-incoming-notice-chat={chat.roomId}>
            <span className="incoming-notice-text">
              <strong>{t.one.replace('{from}', names.get(chat.fromUserId) ?? chat.fromUserId).replace('{employee}', chat.employee.name)}</strong>
              {chat.last ? <span className="helper">{chat.last.preview}</span> : null}
            </span>
            <span className="room-list-count">{countLabel(chat.unread)}</span>
            <button type="button" className="btn primary" onClick={() => openIncoming(chat.roomId)}>{t.open}</button>
          </li>
        ))}
      </ul>
    </section>
  );
}
