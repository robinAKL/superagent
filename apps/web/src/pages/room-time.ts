/**
 * The time shown beside a command room message: when it was sent, or when the reply arrived. Today's messages show
 * the time alone; an earlier day adds the date, an earlier year the year. Messages from before times were kept have
 * none, and show nothing.
 */
export function messageTime(at: string | undefined, lang: 'zh' | 'en', now: Date = new Date()): { short: string; full: string } | null {
  if (!at) return null;
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return null;
  const locale = lang === 'zh' ? 'zh-CN' : 'en-NZ';
  const time = when.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
  const sameDay = when.getFullYear() === now.getFullYear() && when.getMonth() === now.getMonth() && when.getDate() === now.getDate();
  const day = sameDay ? '' : when.toLocaleDateString(locale, {
    month: 'short', day: 'numeric', ...(when.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
  return {
    short: day ? `${day} ${time}` : time,
    full: when.toLocaleString(locale, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }),
  };
}
