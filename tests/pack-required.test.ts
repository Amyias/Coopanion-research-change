import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { REQUIRED_APP_FILES, missingPackFiles } from '../scripts/pack-required.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** A complete app directory, including a payload index naming one tarball. */
function completeApp(): string {
  const root = mkdtempSync(join(tmpdir(), 'pack-required-'));
  roots.push(root);
  for (const file of REQUIRED_APP_FILES) {
    if (file === 'build/builtin-packages/index.json') continue;
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), 'fixture');
  }
  const payload = join(root, 'build', 'builtin-packages');
  mkdirSync(payload, { recursive: true });
  writeFileSync(join(payload, 'coo-1.0.0.tgz'), 'tarball');
  writeFileSync(join(payload, 'index.json'), JSON.stringify({ packages: [{ file: 'coo-1.0.0.tgz' }] }));
  return root;
}

describe('the packed app payload', () => {
  it('accepts a complete app directory', () => {
    expect(missingPackFiles(completeApp())).toEqual([]);
  });

  it('reports the web-fetch panel when it was not copied', () => {
    const root = completeApp();
    unlinkSync(join(root, 'build', 'panels', 'web-fetch', 'webui.js'));
    expect(missingPackFiles(root)).toEqual(['build/panels/web-fetch/webui.js']);
  });

  it('reports a built-in payload tarball the index names but the directory lacks', () => {
    const root = completeApp();
    unlinkSync(join(root, 'build', 'builtin-packages', 'coo-1.0.0.tgz'));
    expect(missingPackFiles(root)).toEqual(['build/builtin-packages/coo-1.0.0.tgz']);
  });

  it('reports a payload index that is not JSON', () => {
    const root = completeApp();
    writeFileSync(join(root, 'build', 'builtin-packages', 'index.json'), 'not json');
    expect(missingPackFiles(root)).toEqual(['build/builtin-packages/index.json (invalid JSON)']);
  });

  it('names the panel bundle among the files every packed app carries', () => {
    expect(REQUIRED_APP_FILES).toContain('build/panels/web-fetch/webui.js');
    expect(REQUIRED_APP_FILES).toContain('app/node-updater.cjs');
    expect(REQUIRED_APP_FILES).toContain('build/builtin-packages/index.json');
  });
});
