/** Files an assembled app directory must carry; scripts/pack.ts checks them before and after electron-builder. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Paths relative to the app directory (build/app or the packed resources/app). */
export const REQUIRED_APP_FILES = [
  'package.json',
  'app/main.cjs',
  'app/updater.cjs',
  'app/node-updater.cjs',
  'core/companion.ts',
  'core/web-fetch/definition.ts',
  'core/web-fetch/world.ts',
  'core/web-fetch/tools.ts',
  'core/web-fetch/local.ts',
  'core/web-fetch/html.ts',
  'core/web-fetch/webui/client.ts',
  'build/console/index.html',
  'build/console/index.js',
  'build/cortico/package.json',
  'build/panels/web-fetch/webui.js',
  'build/builtin-packages/index.json',
  'node_modules/cortico-world-desktop-pet/package.json',
  'node_modules/cortico-provider-coo/package.json',
  'node_modules/cortico-bot-coo/package.json',
  'node_modules/htmlparser2/package.json',
  'LICENSE',
  'NOTICE',
] as const;

/** The required files missing under root, plus any payload tarball index.json names but does not ship. */
export function missingPackFiles(root: string): string[] {
  const missing: string[] = REQUIRED_APP_FILES.filter((file) => !existsSync(join(root, file)));
  const indexPath = join(root, 'build', 'builtin-packages', 'index.json');
  if (existsSync(indexPath)) {
    try {
      const index = JSON.parse(readFileSync(indexPath, 'utf8')) as { packages?: Array<{ file?: unknown }> };
      for (const entry of index.packages ?? []) {
        if (typeof entry.file !== 'string') continue;
        const relative = `build/builtin-packages/${entry.file}`;
        if (!existsSync(join(root, relative))) missing.push(relative);
      }
    } catch {
      missing.push('build/builtin-packages/index.json (invalid JSON)');
    }
  }
  return missing;
}
