/**
 * A page's markup as Markdown text. The main content comes first and everything else on the page (navigation,
 * sidebars, footers, hidden elements) after it, so a reader that takes the start of a long page gets the content
 * and none of the page is lost. The main content is what the markup says it is: the largest <article> when it
 * holds at least half of <main>, else <main>, else the body.
 */
import { walkMarkup, type Attributes } from './html.ts';

export interface PageText {
  title: string;
  content: string;
  /** Where the main content ends in `content` and the rest of the page begins; the length when there is no rest. */
  mainEnd: number;
}

/** Elements whose text is not shown on the page. */
const SKIPPED = new Set(['title', 'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object']);
const ASIDE = new Set(['nav', 'aside', 'footer']);
const ASIDE_ROLES = new Set(['navigation', 'complementary', 'contentinfo', 'banner', 'search', 'menu', 'menubar']);
/** Elements set apart by a blank line, and those that only start a line. */
const PARAGRAPHS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'pre', 'blockquote', 'table', 'section', 'article', 'main', 'figure', 'ul', 'ol', 'dl']);
const LINES = new Set(['div', 'li', 'tr', 'dt', 'dd', 'header', 'footer', 'nav', 'aside', 'address', 'details', 'summary', 'figcaption', 'form', 'fieldset', 'caption', 'option', 'br', 'body']);
const LISTS = new Set(['ul', 'ol']);
/** List items are indented no further than this many levels. */
const MAX_INDENT = 6;

/** A run of text, verbatim text, a line break of `count` newlines, or a line's opening mark until `unmark`. */
type Piece = { kind: 'text' | 'raw' | 'mark'; value: string; aside: boolean } | { kind: 'break'; count: number; aside: boolean } | { kind: 'unmark'; aside: boolean };

interface Frame {
  name: string;
  aside: boolean;
  /** The first piece this element wrote. */
  start: number;
  /** Characters of text outside aside elements, and how many of them are links. */
  text: number;
  linked: number;
  /** Cells written so far, for a table row. */
  cells: number;
  role: 'plain' | 'skipped' | 'link' | 'pre' | 'header' | 'candidate';
  href: string;
}

interface Range { start: number; end: number; text: number }

const collapse = (text: string): string => text.replace(/\u00ad/g, '').replace(/[ \t\n\f\r\u00a0]+/g, ' ');
const sizeOf = (text: string): number => text.replace(/\s+/g, '').length;
const larger = (best: Range | null, range: Range): Range => (best && best.text >= range.text ? best : range);

/** The address a link names, or null for one that leads nowhere else: a script, a malformed address, a place on this page. */
function linkTarget(href: string, baseUrl: string): string | null {
  if (!href) return null;
  let url: URL;
  try {
    url = new URL(href, baseUrl);
  } catch {
    return null;
  }
  if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) return null;
  const base = new URL(baseUrl);
  if (url.hash && url.origin + url.pathname + url.search === base.origin + base.pathname + base.search) return null;
  return url.href;
}

/** Lays pieces out as lines; a piece `keep` leaves out separates what is around it. */
function layOut(pieces: readonly Piece[], keep: (piece: Piece, index: number) => boolean): string {
  const out: string[] = [];
  let newlines = 0;
  let mark = '';
  let space = false;
  let lineStart = true;
  const flush = (): void => {
    if (newlines > 0 && out.length > 0) out.push('\n'.repeat(newlines));
    if (space && !lineStart) out.push(' ');
    if (mark) out.push(mark);
    newlines = 0;
    mark = '';
    space = false;
    lineStart = false;
  };
  const breakLine = (count: number): void => {
    newlines = Math.max(newlines, count);
    space = false;
    lineStart = true;
  };
  pieces.forEach((piece, index) => {
    if (!keep(piece, index)) {
      breakLine(2);
      mark = '';
      return;
    }
    switch (piece.kind) {
      case 'break': breakLine(piece.count); break;
      case 'mark': breakLine(1); mark += piece.value; break;
      case 'unmark': mark = ''; break;
      case 'raw': flush(); out.push(piece.value); break;
      case 'text': {
        if (piece.value.startsWith(' ')) space = true;
        const words = piece.value.trim();
        if (!words) break;
        flush();
        out.push(words);
        space = piece.value.endsWith(' ');
      }
    }
  });
  return out.join('');
}

/** A fenced block whose fence is longer than any run of backticks inside. */
function fenced(code: string): string {
  const longest = Math.max(2, ...(code.match(/`+/g) ?? []).map((run) => run.length).slice(0, 1000));
  const fence = '`'.repeat(Math.min(longest + 1, 20));
  return `${fence}\n${code.replace(/\r\n?/g, '\n').replace(/^\n|\s+$/g, '')}\n${fence}`;
}

const isAside = (name: string, attributes: Attributes): boolean => ASIDE.has(name)
  || ASIDE_ROLES.has((attributes.role ?? '').toLowerCase()) || 'hidden' in attributes;

export function htmlToText(html: string, baseUrl: string): PageText {
  let title = '';
  let titled = false;
  const pieces: Piece[] = [];
  const root: Frame = { name: '', aside: false, start: 0, text: 0, linked: 0, cells: 0, role: 'plain', href: '' };
  const frames: Frame[] = [root];
  const open = { skipped: 0, link: 0, pre: 0, header: 0, list: 0 };
  let code = '';
  let main: Range | null = null;
  let article: Range | null = null;
  const top = (): Frame => frames[frames.length - 1]!;
  const lineBreak = (name: string): void => {
    if (open.pre > 0) {
      if (LINES.has(name) && code && !code.endsWith('\n')) code += '\n';
      return;
    }
    const count = PARAGRAPHS.has(name) && !(LISTS.has(name) && open.list > 0) ? 2 : LINES.has(name) || LISTS.has(name) ? 1 : 0;
    if (count > 0) pieces.push({ kind: 'break', count, aside: top().aside });
  };
  const write = (text: string): void => {
    const frame = top();
    pieces.push({ kind: 'text', value: text, aside: frame.aside });
    const size = sizeOf(text);
    frame.text += size;
    if (open.link > 0) frame.linked += size;
  };

  walkMarkup(html, {
    open(name, attributes) {
      const parent = top();
      const frame: Frame = {
        name, aside: parent.aside || isAside(name, attributes), start: 0, text: 0, linked: 0, cells: 0, role: 'plain', href: '',
      };
      if (open.skipped > 0 || SKIPPED.has(name)) {
        frame.role = 'skipped';
        open.skipped += 1;
        frames.push(frame);
        return;
      }
      if (name === 'td' || name === 'th') {
        if (parent.cells++ > 0 && open.pre === 0) write(' | ');
      }
      frames.push(frame);
      lineBreak(name);
      frame.start = pieces.length;
      if (open.pre > 0) return;
      if (name === 'img') {
        const alt = collapse(attributes.alt ?? '').trim();
        if (alt) write(open.link > 0 ? ` ${alt} ` : ` [${alt}] `);
      } else if (name === 'pre') {
        frame.role = 'pre';
        open.pre += 1;
        code = '';
      } else if (open.link > 0) {
        // what a link holds becomes its label, on one line
      } else if (name === 'a') {
        frame.role = 'link';
        frame.href = (attributes.href ?? '').trim();
        open.link += 1;
      } else if (name === 'li') {
        pieces.push({ kind: 'mark', value: `${'  '.repeat(Math.min(MAX_INDENT, Math.max(0, open.list - 1)))}- `, aside: frame.aside });
      } else if (/^h[1-6]$/.test(name)) {
        pieces.push({ kind: 'mark', value: `${'#'.repeat(Number(name[1]))} `, aside: frame.aside });
      } else if (name === 'header' && open.header === 0 && !frame.aside) {
        frame.role = 'header';
        open.header += 1;
      } else if ((name === 'article' || name === 'main' || attributes.role === 'main') && !frame.aside) {
        frame.role = 'candidate';
      }
      if (LISTS.has(name)) open.list += 1;
    },
    text(text) {
      if (open.skipped > 0) {
        if (!titled && top().name === 'title' && open.skipped === 1) title += text;
      } else if (open.pre > 0) code += text;
      else write(collapse(text));
    },
    close(name) {
      const frame = frames.pop()!;
      const parent = top();
      if (frame.role === 'skipped') {
        open.skipped -= 1;
        if (name === 'title' && open.skipped === 0) titled = true;
        return;
      }
      if (LISTS.has(name) && open.pre === 0 && open.link === 0) open.list -= 1;
      if (frame.role === 'pre') {
        open.pre -= 1;
        frame.text += sizeOf(code);
        if (code.trim()) pieces.push(open.link > 0 ? { kind: 'text', value: collapse(code), aside: frame.aside } : { kind: 'raw', value: fenced(code), aside: frame.aside });
      } else if (frame.role === 'link') {
        open.link -= 1;
        const label = collapse(pieces.splice(frame.start).map((piece) => (piece.kind === 'text' ? piece.value : ' ')).join('')).trim();
        const target = linkTarget(frame.href, baseUrl);
        if (label) pieces.push({ kind: 'text', value: target ? `[${label}](${target})` : label, aside: frame.aside });
      } else if (frame.role === 'header') {
        open.header -= 1;
        // a header that is mostly links is the site's; an article's own holds its title and author
        if (frame.linked * 2 > frame.text) {
          for (let i = frame.start; i < pieces.length; i++) pieces[i]!.aside = true;
          frame.aside = true;
        }
      } else if (frame.role === 'candidate') {
        const range = { start: frame.start, end: pieces.length, text: frame.text };
        if (name === 'article') article = larger(article, range);
        else main = larger(main, range);
      }
      if ((name === 'li' || /^h[1-6]$/.test(name)) && open.link === 0 && open.pre === 0) pieces.push({ kind: 'unmark', aside: frame.aside });
      if (!frame.aside) {
        parent.text += frame.text;
        parent.linked += frame.linked;
      }
      if (name !== 'br') lineBreak(name);
    },
  });

  const body: Range = { start: 0, end: pieces.length, text: root.text };
  // assigned inside the callbacks, which the compiler does not follow
  const [mainRange, articleRange] = [main as Range | null, article as Range | null];
  const scope = mainRange && mainRange.text > 0 ? mainRange : body;
  const chosen = articleRange && articleRange.text > 0 && articleRange.text * 2 >= scope.text ? articleRange : scope;
  const inMain = (piece: Piece, index: number): boolean => !piece.aside && index >= chosen.start && index < chosen.end;
  const mainText = layOut(pieces, inMain);
  const rest = layOut(pieces, (piece, index) => !inMain(piece, index));
  const lead = mainText && rest ? `${mainText}\n\n` : mainText;
  return { title: collapse(title).trim(), content: lead + rest, mainEnd: lead ? lead.length : rest.length };
}

/** The text of an XML document, a line per element; a feed's entries carry HTML as text, which is read as such. */
export function xmlToText(xml: string, baseUrl: string): PageText {
  const lines: string[] = [];
  const texts: string[] = [''];
  let title = '';
  walkMarkup(xml, {
    open() { texts.push(''); },
    text(text) { texts[texts.length - 1] += text; },
    close(name) {
      const text = texts.pop()!;
      const line = /<[a-z!/]/i.test(text) ? htmlToText(text, baseUrl).content : collapse(text).trim();
      if (!line) return;
      if (!title && name === 'title') title = line;
      lines.push(line);
    },
  }, true);
  const content = lines.join('\n');
  return { title, content, mainEnd: content.length };
}
