// Group chat composer, rebuilt after the Agent Room web composer
// (agent-room apps/web/src/screens/Room.tsx composer + lib/mentions.ts):
// one rounded input, @ opens a member picker, Enter sends, Shift+Enter breaks.
import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { Avatar, type Words } from './GroupThread';
import type { Seat } from './groupClient';
import { insertMentionText, mentionCandidates, mentionQueryAt } from './groupMentions';

const MIN_HEIGHT = 40;
/** About six lines at 14px × 1.5 plus padding; beyond this the text scrolls inside. */
const MAX_HEIGHT = 144;

export function GroupComposer({
  t,
  text,
  write,
  busy,
  people,
  reply,
  cancelReply,
  onSubmit,
  draft,
}: {
  t: Words;
  text: string;
  write: (v: string) => void;
  busy: boolean;
  /** Everyone the viewer can mention (the viewer excluded). */
  people: Seat[];
  reply?: number;
  cancelReply: () => void;
  onSubmit: (e: FormEvent<HTMLFormElement>) => void;
  draft: RefObject<HTMLTextAreaElement>;
}) {
  const [caret, setCaret] = useState(0);
  const [index, setIndex] = useState(0);
  const [focused, setFocused] = useState(false);
  const [dismissed, dismiss] = useState(false);
  // Some IMEs fire the confirming Enter just after compositionend, when
  // isComposing is already false; that Enter must not send or pick.
  const compositionEnd = useRef(0);

  useEffect(() => {
    const el = draft.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(Math.max(el.scrollHeight, MIN_HEIGHT), MAX_HEIGHT) + 'px';
  }, [text, draft]);

  const names = people.map((p) => p.displayName);
  const lookup = mentionQueryAt(text, Math.min(caret, text.length), names);
  const candidates = lookup ? mentionCandidates(people, lookup.query) : [];
  const open = focused && !dismissed && !!lookup && candidates.length > 0;
  const active = Math.min(index, Math.max(candidates.length - 1, 0));

  const track = () => setCaret(draft.current?.selectionStart ?? text.length);
  function pick(person: Seat) {
    if (!lookup) return;
    const next = insertMentionText(text, lookup, person.displayName);
    write(next.text);
    setCaret(next.caret);
    setIndex(0);
    requestAnimationFrame(() => {
      draft.current?.focus();
      draft.current?.setSelectionRange(next.caret, next.caret);
    });
  }
  const label = (p: Seat) =>
    p.kind === 'agent'
      ? p.adapter === 'employee'
        ? t('数字员工', 'Digital employee')
        : p.adapter ?? 'Agent'
      : p.role === 'manager'
        ? t('主持人', 'Host')
        : t('成员', 'Member');

  return (
    <form className="gw-compose" onSubmit={onSubmit}>
      {reply && (
        <button className="gw-link gw-compose-reply" type="button" onClick={cancelReply}>
          {t('取消回复', 'Cancel reply')} #{reply}
        </button>
      )}
      {open && (
        <div className="gw-mention" role="presentation">
          <div className="gw-mention-head">{t('提及', 'Mention')}</div>
          <div id="gw-mention-list" role="listbox" aria-label={t('可提及的成员', 'People to mention')}>
            {candidates.map((p, i) => (
              <button
                key={p.id}
                id={'gw-mention-' + i}
                type="button"
                role="option"
                aria-selected={i === active}
                tabIndex={-1}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(p);
                }}
                onMouseEnter={() => setIndex(i)}
              >
                <Avatar name={p.displayName} />
                <b>@{p.displayName}</b>
                <small>{label(p)}</small>
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="gw-compose-box">
        <button
          type="button"
          className="gw-compose-icon"
          disabled
          aria-label={t('添加附件（即将支持）', 'Attach (coming soon)')}
          title={t('群聊附件即将支持', 'Group chat attachments are coming soon')}
        >
          <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="m16.5 9.5-6.6 6.6a4.2 4.2 0 0 1-6-6l6.9-6.9a2.8 2.8 0 0 1 4 4l-6.9 6.9a1.4 1.4 0 0 1-2-2l6.3-6.3" />
          </svg>
        </button>
        <textarea
          ref={draft}
          rows={1}
          disabled={busy}
          value={text}
          maxLength={32000}
          placeholder={t('输入消息，@ 提及群成员', 'Message the group — @ to mention')}
          aria-label={t('输入消息', 'Message the group')}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls="gw-mention-list"
          aria-activedescendant={open ? 'gw-mention-' + active : undefined}
          onChange={(e) => {
            write(e.target.value);
            setCaret(e.target.selectionStart);
            setIndex(0);
            dismiss(false);
          }}
          onFocus={() => {
            setFocused(true);
            track();
          }}
          onBlur={() => setFocused(false)}
          onSelect={track}
          onCompositionEnd={() => {
            compositionEnd.current = Date.now();
          }}
          onKeyDown={(e) => {
            const composing =
              e.nativeEvent.isComposing || e.keyCode === 229 || Date.now() - compositionEnd.current < 50;
            if (composing) return;
            if (open) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const step = e.key === 'ArrowDown' ? 1 : -1;
                setIndex((active + step + candidates.length) % candidates.length);
                return;
              }
              if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                e.preventDefault();
                pick(candidates[active]!);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                dismiss(true);
                return;
              }
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <button
          className="gw-send"
          disabled={busy || !text.trim()}
          aria-label={t('发送', 'Send')}
          title={t('发送（Enter）', 'Send (Enter)')}
        >
          <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M10 16V4M4.5 9.5 10 4l5.5 5.5" />
          </svg>
        </button>
      </div>
      <p className="gw-compose-hint">
        {t('Enter 发送 · Shift+Enter 换行 · @ 提及成员', 'Enter to send · Shift+Enter for a new line · @ to mention')}
      </p>
    </form>
  );
}
