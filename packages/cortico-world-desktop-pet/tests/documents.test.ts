/**
 * A file attached in the typing box, end to end inside the World: `POST /api/document` → the message that names it →
 * `read_document` → one call to a stand-in for DeepSeek's OCR on a local port.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { DESKTOP_PET_DEFAULTS } from '../src/config.ts';
import { DOCUMENT_MAX_BYTES, READ_MAX, withoutMarks } from '../src/documents.ts';
import { DesktopPetWorld } from '../src/world.ts';
import { petText } from '../src/i18n/index.ts';
import { FakeHost } from './helpers/fake-host.ts';
import { FakePage } from './helpers/page.ts';

const t = petText('zh').documents;
let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

interface Call { path: string; auth: string | undefined; purpose: unknown; first: string; file: { name: string; bytes: Buffer } }

async function service(answer: (res: ServerResponse, n: number) => void) {
  const calls: Call[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type']! } }).formData();
    const file = form.get('file') as File;
    calls.push({ path: req.url ?? '', auth: req.headers.authorization, purpose: form.get('purpose'), first: [...form.keys()][0]!, file: { name: file.name, bytes: Buffer.from(await file.arrayBuffer()) } });
    answer(res, calls.length);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  cleanup.push(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/tools`, calls };
}
const pages = (...texts: string[]) => (res: ServerResponse) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.write('\n\n');
  res.end(JSON.stringify({ id: 'x', page_count: texts.length, pages: texts.map((text, index) => ({ index, text, finish_reason: 'stop' })) }));
};

async function setup(deepseekTools = 'http://127.0.0.1:9/none', key = 'chat-key') {
  const cfg = structuredClone(DESKTOP_PET_DEFAULTS);
  Object.assign(cfg, { enabled: true, port: 0 });
  cfg.window.enabled = false;
  cfg.asr.enabled = false;
  const dir = mkdtempSync(join(tmpdir(), 'pet-docs-'));
  const world = new DesktopPetWorld({
    cfg, timezone: 'Asia/Shanghai', persist: () => {}, runtimesRoot: () => join(dir, 'rt'), modelsDir: () => join(dir, 'm'),
    documentsDir: () => join(dir, 'documents'), deepseekKey: () => key, deepseekTools,
  });
  const host = new FakeHost();
  await world.start(host);
  cleanup.push(() => world.stop());
  const origin = world.petUrl.replace(/\/pet$/, '');
  const give = async (name: string, bytes: Uint8Array) => {
    const res = await fetch(`${origin}/api/document?name=${encodeURIComponent(name)}`, { method: 'POST', body: new Uint8Array(bytes) });
    return await res.json() as { id: string; name: string; paid: boolean; error?: string };
  };
  const read = async (args: Record<string, unknown>) => {
    const out = await world.tools().find((x) => x.name === 'read_document')!.handler(args, { role: 'main', log: host.log });
    return typeof out === 'string' ? { text: out, failed: false } : out as { text: string; failed?: boolean };
  };
  return { world, host, origin, dir, give, read };
}
const PDF = Buffer.from('%PDF-1.7\n1 0 obj');

describe('files the person attaches', () => {
  it('reaches the bot by name and id, is recognized once when it is read, and sends no more of its name than the ending', async () => {
    const { url, calls } = await service(pages('<｜ref｜>合同<｜/ref｜><｜box｜>[[1, 2, 3, 4]]<｜/box｜>\n第一条', '第二页的内容'));
    const { host, origin, dir, give, read } = await setup(url);
    const kept = await give('..\\私人\\租房合同.pdf', PDF);
    expect(kept).toMatchObject({ name: '租房合同.pdf', paid: true });
    expect(calls).toHaveLength(0);
    const page = await FakePage.open(origin);
    cleanup.push(() => page.close());
    page.send({ t: 'text', text: '帮我看看', documents: [kept.id, 'doc_00000000', '../x'] });
    await expect.poll(() => host.events.length).toBe(1);
    expect(host.events[0]!.text).toContain(`${kept.id}《租房合同.pdf》`);
    expect(host.events[0]!.text).not.toContain('doc_00000000');
    expect(host.events[0]!.meta).toMatchObject({ text: '帮我看看\n📄 租房合同.pdf' });

    const [a, b] = await Promise.all([read({ id: kept.id }), read({ id: kept.id, page: 2 })]);
    expect(a.text).toMatch(/合同\n第一条[\s\S]*第二页的内容/);
    expect(a.text).not.toMatch(/｜|\[\[/);
    expect(b.text).not.toContain('第一条');
    await read({ id: kept.id });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: '/v1/tools/ocr', auth: 'Bearer chat-key', purpose: 'text_recognition', first: 'purpose', file: { name: 'file.pdf' } });
    expect(calls[0]!.file.bytes.equals(PDF)).toBe(true);
    // the original is not kept once its text is
    expect(readdirSync(join(dir, 'documents', kept.id)).sort()).toEqual(['info.json', 'pages.json']);
  });

  it('reads plain text on this machine in the encoding it is in, part by part', async () => {
    const { give, read } = await setup(undefined, '');
    const long = Array.from({ length: READ_MAX * 2 + 500 }, (_, i) => String.fromCharCode(0x4e00 + i % 5000)).join('');
    const kept = await give('长文.txt', Buffer.from(long));
    expect(kept.paid).toBe(false);
    let got = '', offset = 0;
    for (let i = 0; i < 5; i++) {
      const { text } = await read({ id: kept.id, offset });
      got += text.split('\n\n')[1];
      const next = /offset=(\d+)/.exec(text);
      if (!next) break;
      offset = Number(next[1]);
    }
    expect(got).toBe(long);
    const gbk = await give('旧文件.txt', Buffer.from('c4e3bac3', 'hex'));
    expect((await read({ id: gbk.id })).text).toContain('你好');
  });

  it('starts a page that does not fit in the next reading', async () => {
    const { url } = await service(pages('a'.repeat(READ_MAX - 10), 'b'.repeat(100)));
    const { give, read } = await setup(url);
    const { id } = await give('x.pdf', PDF);
    const first = (await read({ id })).text;
    expect(first).not.toContain('bbb');
    expect(first).toContain('page=2]');
    expect((await read({ id, page: 2 })).text).toContain('b'.repeat(100));
  });

  it('knows a file by its content and says why it does not take one', async () => {
    const { give } = await setup();
    const zip = (...names: string[]) => zipSync(Object.fromEntries(names.map((n) => [n, strToU8('<x/>')])));
    expect((await give('a.docx', zip('[Content_Types].xml', 'word/document.xml'))).paid).toBe(true);
    expect((await give('a.pptx', zip('ppt/presentation.xml'))).paid).toBe(true);
    expect((await give('a.xlsx', zip('xl/workbook.xml'))).error).toBe(t.unsupported);
    expect((await give('a.pdf', Buffer.from([0, 1, 2, 3, 0]))).error).toBe(t.unsupported);
    expect((await give('a.txt', new Uint8Array())).error).toBe(t.empty);
    expect((await give('a.pdf', Buffer.concat([PDF, Buffer.alloc(DOCUMENT_MAX_BYTES)]))).error).toBe(t.tooLarge(50));
    const noKey = await setup(undefined, '');
    expect((await noKey.give('a.pdf', PDF)).error).toBe(t.noKey);
  });

  it('tells the bot what went wrong, an error inside a 200 answer included, and reads it again when asked again', async () => {
    const { url, calls } = await service((res, n) => {
      if (n === 1) { res.writeHead(200); res.end('\n{"error":{"message":"OCR did not finish in time"}}'); } else pages('好了')(res);
    });
    const { give, read } = await setup(url);
    const { id } = await give('x.pdf', PDF);
    const failed = await read({ id });
    expect(failed.failed).toBe(true);
    expect(failed.text).toContain('OCR did not finish in time');
    expect((await read({ id })).text).toContain('好了');
    expect(calls).toHaveLength(2);
    expect((await read({ id, page: 9 })).failed).toBe(true);
    expect((await read({ id: 'doc_ffffffff' })).failed).toBe(true);
  });

  it('keeps the text between the marks of the recognition', () => {
    expect(withoutMarks('<｜ref｜>标题<｜/ref｜><｜box｜>[[52, 40, 948, 96]]<｜/box｜>\n正文 a < b')).toBe('标题\n正文 a < b');
  });
});
