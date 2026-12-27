import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from 'cortico/core/types.ts';
import { WebUiAssets } from 'cortico/web/webui-pages.ts';
import { appWebUiAsset, bundledWebUiAssets } from '../core/bundled-panels.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const log = { error: (msg: string) => { throw new Error(msg); } } as unknown as Logger;

describe('bundled panels', () => {
  // needs the panel bundle that `pnpm run build:cortico` builds
  it('the WebUI server has a bundle for the desktop pet page and Coo Pet Provider\'s, and serves its files', () => {
    const table = bundledWebUiAssets([
      { kind: 'world', id: 'desktop-pet', packageName: 'cortico-world-desktop-pet' },
      { kind: 'llm', id: 'coo', packageName: 'cortico-provider-coo' },
    ]);
    expect(table.map((a) => a.pageId)).toEqual(['world:desktop-pet', 'llm:coo']);
    expect(existsSync(table[0].jsFile) && existsSync(table[0].cssFile!)).toBe(true);
    // the server sends these bytes, never the file on disk
    expect(table[0].jsBytes.equals(readFileSync(table[0].jsFile))).toBe(true);
    expect(table[0].cssBytes?.equals(readFileSync(table[0].cssFile!))).toBe(true);
    const assets = new WebUiAssets(join(tmpdir(), 'no-web-dist'), log, () => table);
    // package version plus a content hash, so a rebuilt bundle gets a new URL
    expect(table[0].version).toMatch(/^\d+\.\d+\.\d+-[0-9a-f]{10}$/);
    expect(assets.forPage('world:desktop-pet')).toEqual({
      js: expect.stringMatching(/^\/assets\/extensions\/cortico-world-desktop-pet\/.+\.js$/),
      css: expect.stringMatching(/\.css$/),
    });
  });

  it('registers the WebFetch panel bundle built from core/, and nothing when it is missing', () => {
    const built = appWebUiAsset('web-fetch', join(ROOT, 'build', 'panels', 'web-fetch'), '0.2.27');
    expect(built.map((asset) => asset.pageId)).toEqual(['world:web-fetch']);
    expect(existsSync(built[0].jsFile)).toBe(true);
    expect(built[0].version).toMatch(/^0\.2\.27-[0-9a-f]{10}$/);
    expect(appWebUiAsset('web-fetch', join(ROOT, 'build', 'panels', 'absent'), '0.2.27')).toEqual([]);
  });
});
