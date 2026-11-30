import { describe, expect, it } from 'vitest';
import { parseInline, parseRichText, safeHref, toPlainText } from './richText';

describe('safeHref', () => {
  it('allows only absolute http, https and mailto URLs', () => {
    expect(safeHref('https://docs.getintake.de/hilfe')).toBe('https://docs.getintake.de/hilfe');
    expect(safeHref('http://example.com')).toBe('http://example.com');
    expect(safeHref('mailto:support@example.com')).toBe('mailto:support@example.com');
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'data:text/html,<b>x</b>', 'vbscript:x', '/relative', '//evil.example', 'ftp://x']) {
      expect(safeHref(bad)).toBeNull();
    }
  });
});

describe('parseInline', () => {
  it('links bare URLs and leaves trailing punctuation outside', () => {
    expect(parseInline('See https://docs.getintake.de/a/b. Thanks')).toEqual([
      { type: 'text', value: 'See ' },
      { type: 'link', href: 'https://docs.getintake.de/a/b', children: [{ type: 'text', value: 'https://docs.getintake.de/a/b' }] },
      { type: 'text', value: '. Thanks' },
    ]);
    expect(parseInline('(https://example.com/x)')[1]).toMatchObject({ href: 'https://example.com/x' });
    expect(parseInline('https://en.wikipedia.org/wiki/Foo_(bar)')[0]).toMatchObject({ href: 'https://en.wikipedia.org/wiki/Foo_(bar)' });
  });

  it('parses bold, italic, inline code and markdown links', () => {
    expect(parseInline('**bold** *it* _also_ `x < y` [docs](https://a.example/p)')).toEqual([
      { type: 'strong', children: [{ type: 'text', value: 'bold' }] },
      { type: 'text', value: ' ' },
      { type: 'em', children: [{ type: 'text', value: 'it' }] },
      { type: 'text', value: ' ' },
      { type: 'em', children: [{ type: 'text', value: 'also' }] },
      { type: 'text', value: ' ' },
      { type: 'code', value: 'x < y' },
      { type: 'text', value: ' ' },
      { type: 'link', href: 'https://a.example/p', children: [{ type: 'text', value: 'docs' }] },
    ]);
  });

  it('does not italicize snake_case or arithmetic', () => {
    expect(parseInline('notify_on_updates and 2 * 3 * 4')).toEqual([
      { type: 'text', value: 'notify_on_updates and 2 * 3 * 4' },
    ]);
  });

  it('keeps only the label of a link with an unsafe URL', () => {
    expect(parseInline('[click](javascript:alert)')).toEqual([{ type: 'text', value: 'click' }]);
    const nodes = parseInline('[click](javascript:alert(1)) javascript:alert(1)');
    expect(nodes.some((node) => node.type === 'link')).toBe(false);
  });
});

describe('parseRichText', () => {
  it('splits paragraphs, keeps line breaks, and parses lists, headings and code blocks', () => {
    const blocks = parseRichText('## Steps\r\n1. Open\n2. Tap\n\nLine one\nLine two\n\n- a\n* b\n\n```\n<b>raw</b>\n```');
    expect(blocks.map((b) => b.type)).toEqual(['heading', 'list', 'paragraph', 'list', 'code']);
    expect(blocks[1]).toMatchObject({ ordered: true, start: 1, items: [[{ value: 'Open' }], [{ value: 'Tap' }]] });
    expect(blocks[2]).toMatchObject({ lines: [[{ value: 'Line one' }], [{ value: 'Line two' }]] });
    expect(blocks[3]).toMatchObject({ ordered: false });
    expect(blocks[4]).toEqual({ type: 'code', value: '<b>raw</b>' });
  });
});

describe('toPlainText', () => {
  it('drops markdown syntax for one-line previews', () => {
    expect(toPlainText('**Bold** and [docs](https://a.example)\n\n- one\n- two')).toBe('Bold and docs one two');
  });
});
