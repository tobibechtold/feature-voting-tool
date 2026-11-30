// A small Markdown subset for feedback descriptions and comments.
//
// The parser only produces a data structure; RichText renders it with React
// elements, never with HTML strings, so user input can not inject markup.
// Supported: paragraphs with line breaks, '#' headings, '-'/'*'/'+' and
// numbered lists, ``` code blocks, **bold**, *italic* / _italic_, `code`,
// [text](url) links and bare http(s) URLs. Links are only produced for
// http, https and mailto URLs.

export type RichInline =
  | { type: 'text'; value: string }
  | { type: 'code'; value: string }
  | { type: 'strong'; children: RichInline[] }
  | { type: 'em'; children: RichInline[] }
  | { type: 'link'; href: string; children: RichInline[] };

export type RichBlock =
  | { type: 'paragraph'; lines: RichInline[][] }
  | { type: 'heading'; children: RichInline[] }
  | { type: 'list'; ordered: boolean; start: number; items: RichInline[][] }
  | { type: 'code'; value: string };

const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/** Returns the URL when it is an absolute http, https or mailto URL, otherwise null. */
export function safeHref(raw: string): string | null {
  const candidate = raw.trim();
  if (!/^(https?:\/\/|mailto:)/i.test(candidate)) return null;
  try {
    const url = new URL(candidate);
    return SAFE_PROTOCOLS.has(url.protocol) ? candidate : null;
  } catch {
    return null;
  }
}

const BARE_URL = /^https?:\/\/[^\s<>"'`]+/i;
const MARKDOWN_LINK = /^\[([^\]\n]+)\]\(([^()\s]+)\)/;
const STRONG_STAR = /^\*\*(?=\S)([\s\S]*?\S)\*\*/;
const STRONG_UNDERSCORE = /^__(?=\S)([\s\S]*?\S)__(?![A-Za-z0-9])/;
const EM_STAR = /^\*(?=[^\s*])([^*]*?[^\s*])\*/;
const EM_UNDERSCORE = /^_(?=[^\s_])([^_]*?[^\s_])_(?![A-Za-z0-9])/;
const INLINE_CODE = /^`([^`\n]+)`/;

function trimUrl(url: string): string {
  let result = url.replace(/[.,;:!?]+$/, '');
  // Drop a closing parenthesis that belongs to surrounding prose.
  while (result.endsWith(')') && (result.match(/\(/g)?.length ?? 0) < (result.match(/\)/g)?.length ?? 0)) {
    result = result.slice(0, -1).replace(/[.,;:!?]+$/, '');
  }
  return result;
}

function isWordChar(char: string | undefined): boolean {
  return !!char && /[A-Za-z0-9]/.test(char);
}

export function parseInline(text: string, allowLinks = true): RichInline[] {
  const nodes: RichInline[] = [];
  let buffer = '';
  const flush = () => {
    if (buffer) nodes.push({ type: 'text', value: buffer });
    buffer = '';
  };

  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    const prev = i > 0 ? text[i - 1] : undefined;
    let match: RegExpExecArray | null;

    if ((match = INLINE_CODE.exec(rest))) {
      flush();
      nodes.push({ type: 'code', value: match[1] });
      i += match[0].length;
      continue;
    }

    if ((match = MARKDOWN_LINK.exec(rest))) {
      const href = allowLinks ? safeHref(match[2]) : null;
      flush();
      if (href) {
        nodes.push({ type: 'link', href, children: parseInline(match[1], false) });
      } else {
        // Unsafe or nested link: keep only the label as text.
        nodes.push(...parseInline(match[1], false));
      }
      i += match[0].length;
      continue;
    }

    if (allowLinks && !isWordChar(prev) && (match = BARE_URL.exec(rest))) {
      const url = trimUrl(match[0]);
      const href = safeHref(url);
      if (href && url.length > 'https://'.length) {
        flush();
        nodes.push({ type: 'link', href, children: [{ type: 'text', value: url }] });
        i += url.length;
        continue;
      }
    }

    if (
      (match = STRONG_STAR.exec(rest)) ||
      (!isWordChar(prev) && (match = STRONG_UNDERSCORE.exec(rest)))
    ) {
      flush();
      nodes.push({ type: 'strong', children: parseInline(match[1], allowLinks) });
      i += match[0].length;
      continue;
    }

    if (
      (match = EM_STAR.exec(rest)) ||
      (!isWordChar(prev) && (match = EM_UNDERSCORE.exec(rest)))
    ) {
      flush();
      nodes.push({ type: 'em', children: parseInline(match[1], allowLinks) });
      i += match[0].length;
      continue;
    }

    buffer += text[i];
    i += 1;
  }
  flush();
  return nodes;
}

const FENCE = /^\s*```/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*(\d{1,9})[.)]\s+(.*)$/;

function isBlockStart(line: string): boolean {
  return FENCE.test(line) || HEADING.test(line) || BULLET.test(line) || NUMBERED.test(line);
}

export function parseRichText(text: string): RichBlock[] {
  const lines = (text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks: RichBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === '') {
      i += 1;
      continue;
    }

    if (FENCE.test(line)) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      i += 1; // closing fence (or end of text)
      blocks.push({ type: 'code', value: body.join('\n') });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', children: parseInline(heading[1].replace(/\s+#+\s*$/, '')) });
      i += 1;
      continue;
    }

    if (BULLET.test(line) || NUMBERED.test(line)) {
      const ordered = !BULLET.test(line);
      const pattern = ordered ? NUMBERED : BULLET;
      const start = ordered ? Number(NUMBERED.exec(line)![1]) : 1;
      const items: RichInline[][] = [];
      let item: RegExpExecArray | null;
      while (i < lines.length && (item = pattern.exec(lines[i]))) {
        items.push(parseInline(ordered ? item[2] : item[1]));
        i += 1;
      }
      blocks.push({ type: 'list', ordered, start, items });
      continue;
    }

    const paragraph: RichInline[][] = [];
    while (i < lines.length && lines[i].trim() !== '' && !isBlockStart(lines[i])) {
      paragraph.push(parseInline(lines[i]));
      i += 1;
    }
    blocks.push({ type: 'paragraph', lines: paragraph });
  }

  return blocks;
}

function inlineText(nodes: RichInline[]): string {
  return nodes
    .map((node) => (node.type === 'text' || node.type === 'code' ? node.value : inlineText(node.children)))
    .join('');
}

/** Flattens rich text to one line of plain text, e.g. for card previews. */
export function toPlainText(text: string): string {
  return parseRichText(text)
    .map((block) => {
      switch (block.type) {
        case 'paragraph':
          return block.lines.map(inlineText).join(' ');
        case 'heading':
          return inlineText(block.children);
        case 'list':
          return block.items.map(inlineText).join(' ');
        case 'code':
          return block.value;
      }
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}
