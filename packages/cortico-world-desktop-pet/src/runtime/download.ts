/** Streams one URL to a file, reporting progress; the caller owns the partial-file protocol. */
import { createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface DownloadOptions {
  fetchImpl?: typeof fetch;
  onProgress?: (done: number, total: number | null) => void;
  signal?: AbortSignal;
  /** Goes on after what `dest` already holds; a server that sends the whole file again starts it over. */
  resume?: boolean;
}

export async function downloadFile(url: string, dest: string, options: DownloadOptions = {}): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const held = options.resume && existsSync(dest) ? statSync(dest).size : 0;
  const res = await fetchImpl(url, { signal: options.signal, redirect: 'follow', ...(held ? { headers: { range: `bytes=${held}-` } } : {}) });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const append = held > 0 && res.status === 206;
  if (append && !res.headers.get('content-range')?.startsWith(`bytes ${held}-`)) throw new Error(`content-range ${res.headers.get('content-range')}`);
  let done = append ? held : 0;
  const length = Number(res.headers.get('content-length'));
  const total = Number.isFinite(length) && length > 0 ? done + length : null;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      done += chunk.length;
      options.onProgress?.(done, total);
      callback(null, chunk);
    },
  });
  mkdirSync(dirname(dest), { recursive: true });
  await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), counter, createWriteStream(dest, { flags: append ? 'a' : 'w' }));
}
