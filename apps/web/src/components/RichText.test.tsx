import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RichText, unescapeWhitespace } from './RichText';
import { previewKind } from '../pages/RoomFiles';

const html = (text: string) => renderToStaticMarkup(<RichText text={text} />);

describe('RichText', () => {
  it('keeps line breaks inside a paragraph and formats lists, quotes and rules', () => {
    const out = html('第一行\n第二行\n\n- 一\n- 二\n\n1、准备\n2、上线\n\n> 引用\n\n---');
    expect(out).toContain('<p>第一行\n第二行</p>');
    expect(out).toContain('<ul><li>一</li><li>二</li></ul>');
    expect(out).toContain('<ol><li>准备</li><li>上线</li></ol>');
    expect(out).toContain('<blockquote><p>引用</p></blockquote>');
    expect(out).toContain('<hr/>');
  });

  it('does not take a date or a figure for a list', () => {
    expect(html('2026.12.03 上线')).toBe('<div class="rich-text"><p>2026.12.03 上线</p></div>');
    expect(html('1.5 倍')).toBe('<div class="rich-text"><p>1.5 倍</p></div>');
  });

  it('formats inline marks and makes only http(s) links', () => {
    const out = html('**粗** *斜* ~~删~~ `code` [文档](https://example.com/a) 见 https://example.com/b。 [坏](javascript:alert(1))');
    expect(out).toContain('<strong>粗</strong>');
    expect(out).toContain('<em>斜</em>');
    expect(out).toContain('<del>删</del>');
    expect(out).toContain('<code>code</code>');
    expect(out).toContain('<a href="https://example.com/a" target="_blank" rel="noreferrer noopener">文档</a>');
    expect(out).toContain('<a href="https://example.com/b" target="_blank" rel="noreferrer noopener">https://example.com/b</a>。');
    expect(out).not.toContain('href="javascript');
  });

  it('reads a body whose line breaks came escaped', () => {
    expect(unescapeWhitespace('一\\n二')).toBe('一\n二');
    // Real line breaks: a literal \n is someone writing about it, left alone.
    expect(unescapeWhitespace('路径 C:\\new\n下一行')).toBe('路径 C:\\new\n下一行');
    expect(html('- 一\\n- 二')).toContain('<ul><li>一</li><li>二</li></ul>');
  });

  it('never renders HTML from the text', () => {
    expect(html('<img src=x onerror=alert(1)>')).toContain('&lt;img');
  });
});

describe('previewKind', () => {
  it('shows pictures in the conversation, also when the uploader did not say they are pictures', () => {
    expect(previewKind({ mimeType: 'image/png', name: 'a.png' })).toBe('image');
    expect(previewKind({ mimeType: 'application/octet-stream', name: 'SuperAgent-柔和黑金指挥室.png' })).toBe('image');
    expect(previewKind({ mimeType: 'application/octet-stream', name: 'a.bin' })).toBe('text');
    expect(previewKind({ mimeType: 'application/pdf', name: 'a.pdf' })).toBe('pdf');
  });
});
