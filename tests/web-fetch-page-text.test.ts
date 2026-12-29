/**
 * What a page reads as when this machine reads it: which part counts as the main content, that the rest follows
 * it, how code and links come out, and that a page built to be slow is not.
 */
import { describe, expect, it } from 'vitest';
import { extractPageImages } from '../core/web-fetch/page-images.ts';
import { htmlToText, xmlToText } from '../core/web-fetch/page-text.ts';

const BASE = 'https://example.com/post';
const parts = (html: string) => {
  const { content, mainEnd } = htmlToText(html, BASE);
  return { main: content.slice(0, mainEnd).trim(), rest: content.slice(mainEnd) };
};

describe('the main content of a page', () => {
  it('comes first, and the navigation, sidebar and footer follow it', () => {
    const { main, rest } = parts('<nav><a href="/n">Nav</a></nav><main><h1>Title</h1><p>Words.</p><aside>Related</aside></main><footer>Foot</footer>');
    expect(main).toBe('# Title\n\nWords.');
    expect(rest).toBe('[Nav](https://example.com/n)\n\nRelated\n\nFoot');
  });

  it('is the article when that holds at least half of <main>, else all of <main>', () => {
    const page = (article: string, beside: string) => parts(`<main><div>${beside}</div><article>${article}</article></main>`);
    expect(page('a long article body', 'files')).toEqual({ main: 'a long article body', rest: 'files' });
    expect(page('short', 'a much longer listing beside it').rest).toBe('');
  });

  it('keeps a header that holds the title and author, and sets aside one that is mostly links', () => {
    const { main, rest } = parts('<header><a href="/">Home</a><a href="/in">Sign in</a></header><header><h1>Title</h1>By Ann</header><p>Words.</p>');
    expect(main).toBe('# Title\n\nBy Ann\n\nWords.');
    expect(rest).toContain('Sign in');
  });

  it('is the whole page when the markup sets nothing apart, or holds nothing but navigation', () => {
    expect(parts('<p>one</p><p>two</p>')).toEqual({ main: 'one\n\ntwo', rest: '' });
    expect(parts('<nav>only links</nav>')).toEqual({ main: 'only links', rest: '' });
  });
});

describe('the text of a page', () => {
  it('keeps the indentation of a code block, inside a fence', () => {
    const code = 'def f():\n    if x:\n        return "`"';
    expect(parts(`<pre><code>${code}\n</code></pre>`).main).toBe(`\`\`\`\n${code}\n\`\`\``);
    expect(parts('<pre>```\nx</pre>').main).toBe('````\n```\nx\n````');
  });

  it('takes the address of a link from href alone', () => {
    expect(parts('<a data-href="/track" href="/real">text</a>').main).toBe('[text](https://example.com/real)');
  });

  it('leaves out the address of a link to a place on the same page, or to a script', () => {
    expect(parts('<a href="#part">part</a> <a href="javascript:x()">run</a>').main).toBe('part run');
  });

  it('indents nested lists and writes no mark for an empty item', () => {
    expect(parts('<ul><li>a<ul><li>b</li></ul></li><li></li><li>c</li></ul>').main).toBe('- a\n  - b\n- c');
  });

  it('leaves out scripts, styles and comments, and reads a page whose tags are not closed', () => {
    const page = htmlToText('<head><title>A &amp; B</title><style>.x{}</style><body><script>if (a < b) {}</script><!-- no --><p>one<p>two &lt;b&gt;', BASE);
    expect(page.title).toBe('A & B');
    expect(page.content).toBe('one\n\ntwo <b>');
  });

  it('reads the entries of a feed, HTML inside them included', () => {
    const feed = '<?xml version="1.0"?><rss><channel><title>Feed</title><item><title>Post</title><link>https://example.com/1</link><description><![CDATA[<p>Hello <b>there</b></p>]]></description></item></channel></rss>';
    expect(xmlToText(feed, BASE)).toMatchObject({ title: 'Feed', content: 'Feed\nPost\nhttps://example.com/1\nHello there' });
  });
});

describe('a page built to be slow', () => {
  const SIZE = 2 * 1024 * 1024;
  const fill = (unit: string) => unit.repeat(Math.floor(SIZE / unit.length));

  it.each(['<', '<a>', '<!--', '<img ', '<script>', '<td>x', '<ul><li>x</ul>'])('of %s reads in seconds at the size limit', (unit) => {
    const page = fill(unit);
    const start = performance.now();
    htmlToText(page, BASE);
    extractPageImages(page, BASE, 12);
    // a pattern matched against such a page takes minutes; the parser takes well under a second
    expect(performance.now() - start).toBeLessThan(10_000);
  });

  it('is refused when it nests without end', () => {
    expect(() => htmlToText(fill('<div>'), BASE)).toThrow('elements deep');
  });
});
