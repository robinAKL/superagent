import { Fragment, type ReactNode } from 'react';

/**
 * Light Markdown for what is said in the command room, as Agent Room shows it: headings, fenced code, bullet and
 * numbered lists, quotes, tables, rules, `inline code`, **bold**, *italic*, ~~strike~~, [links](https://…) and bare
 * https:// links. Line breaks inside a paragraph are kept. Everything becomes React elements, so text can never inject
 * HTML, and only http(s) and mailto links are made.
 */
export function RichText({ text, className }: { text: string; className?: string }) {
  return <div className={className ? `rich-text ${className}` : 'rich-text'}>{blocks(unescapeWhitespace(text))}</div>;
}

/**
 * Some agents send a multi-line body with its line breaks escaped ("第一行\n第二行" as two characters). A body with no
 * real line break but literal "\n" sequences is read as the lines it meant; well-formed text is left as it is.
 */
export function unescapeWhitespace(text: string): string {
  if (/\r|\n/.test(text) || !/\\n/.test(text)) return text;
  return text.replace(/\\r\\n|\\n/g, '\n').replace(/\\t/g, '\t');
}

const BULLET = /^\s*[-*•+]\s+(.*)$/;
// "1. ", "1) " or "1、": a date ("2026.12.03") or a figure ("1.5 倍") is not a list.
const NUMBERED = /^\s*(\d{1,3})(?:[.)]\s+|、\s*)(.*)$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE = /^\s*>\s?(.*)$/;

function blocks(text: string): ReactNode[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: ReactNode[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; start: number; items: string[] } | null = null;
  const flushParagraph = () => {
    if (paragraph.length) out.push(<p key={out.length}>{inline(paragraph.join('\n'))}</p>);
    paragraph = [];
  };
  const flushList = () => {
    if (!list) return;
    const items = list.items.map((item, index) => <li key={index}>{inline(item)}</li>);
    out.push(list.ordered ? <ol key={out.length} start={list.start === 1 ? undefined : list.start}>{items}</ol> : <ul key={out.length}>{items}</ul>);
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      flushParagraph(); flushList();
      const code: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]!); i++) code.push(lines[i]!);
      out.push(<pre key={out.length}><code>{code.join('\n')}</code></pre>);
      continue;
    }
    // A table: a row of cells, then a |---| separator row, then body rows.
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? '')) {
      flushParagraph(); flushList();
      const cells = (row: string) => row.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
      const head = cells(line);
      const body: string[][] = [];
      for (i += 2; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]!); i++) body.push(cells(lines[i]!));
      i--;
      out.push(<div className="rich-table" key={out.length}><table>
        <thead><tr>{head.map((cell, c) => <th key={c}>{inline(cell)}</th>)}</tr></thead>
        <tbody>{body.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c}>{inline(cell)}</td>)}</tr>)}</tbody>
      </table></div>);
      continue;
    }
    const heading = /^\s*(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph(); flushList();
      const level = Math.min(heading[1]!.length + 2, 6);
      const Tag = `h${level}` as 'h3' | 'h4' | 'h5' | 'h6';
      out.push(<Tag key={out.length}>{inline(heading[2]!.replace(/\s+#+\s*$/, ''))}</Tag>);
      continue;
    }
    if (RULE.test(line)) {
      flushParagraph(); flushList();
      out.push(<hr key={out.length} />);
      continue;
    }
    if (QUOTE.test(line)) {
      flushParagraph(); flushList();
      const quoted: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i]!); i++) quoted.push(QUOTE.exec(lines[i]!)![1]!);
      i--;
      out.push(<blockquote key={out.length}>{blocks(quoted.join('\n'))}</blockquote>);
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet || numbered?.[2]!.trim()) {
      flushParagraph();
      const ordered = !bullet;
      if (list && list.ordered !== ordered) flushList();
      list ??= { ordered, start: numbered ? Number(numbered[1]) : 1, items: [] };
      list.items.push(bullet ? bullet[1]! : numbered![2]!);
      continue;
    }
    if (!line.trim()) { flushParagraph(); flushList(); continue; }
    // An indented line right after a list item continues that item.
    if (list && /^\s{2,}\S/.test(line)) {
      list.items[list.items.length - 1] += `\n${line.trim()}`;
      continue;
    }
    flushList();
    paragraph.push(line);
  }
  flushParagraph(); flushList();
  return out;
}

const INLINE = /`([^`\n]+)`|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|~~([^~\n]+?)~~|\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)|(?<![\p{L}\p{N}*])\*([^*\s][^*\n]*?)\*(?![\p{L}\p{N}*])|(https?:\/\/[^\s<>()（）　-〿！-／：-＠]+)/gu;

export function inline(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let last = 0;
  const push = (node: ReactNode) => parts.push(<Fragment key={parts.length}>{node}</Fragment>);
  for (const match of text.matchAll(INLINE)) {
    const at = match.index!;
    if (at > last) push(text.slice(last, at));
    const [whole, code, bold, bold2, strike, label, href, italic, url] = match;
    if (code !== undefined) push(<code>{code}</code>);
    else if (bold !== undefined || bold2 !== undefined) push(<strong>{inline(bold ?? bold2!)}</strong>);
    else if (strike !== undefined) push(<del>{inline(strike)}</del>);
    else if (label !== undefined && href !== undefined) push(<a href={href} target="_blank" rel="noreferrer noopener">{inline(label)}</a>);
    else if (italic !== undefined) push(<em>{inline(italic)}</em>);
    else if (url !== undefined) {
      // Punctuation that ends a sentence is not part of the link.
      const trailing = /[.,;:!?'"\]]+$/.exec(url)?.[0] ?? '';
      const link = trailing ? url.slice(0, -trailing.length) : url;
      push(<a href={link} target="_blank" rel="noreferrer noopener">{link}</a>);
      if (trailing) push(trailing);
    } else push(whole);
    last = at + whole.length;
  }
  if (last < text.length) push(text.slice(last));
  return parts;
}
