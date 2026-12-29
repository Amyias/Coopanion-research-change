/** The clear button of the two search pages: the key leaves the file and the process, and nothing else does. */
import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secretReader } from 'cortico/core/secrets.ts';
import { WEBSEARCH } from 'cortico/worlds/websearch/definition.ts';
import { withClearableSecrets } from '../core/clear-secret.ts';
import { WEB_FETCH } from '../core/web-fetch/index.ts';

const KEY = 'DEEPSEEK_SEARCH_API_KEY';
const before = process.env[KEY];
afterEach(() => { if (before === undefined) delete process.env[KEY]; else process.env[KEY] = before; });

it.each([[WEB_FETCH, []], [WEBSEARCH, ['deepseek']]] as const)('clears a saved key', async (definition, args) => {
  const botDir = mkdtempSync(join(tmpdir(), 'coo-clear-'));
  const file = join(botDir, '.env');
  writeFileSync(file, `OTHER=1\r\n${KEY}=old\r\nX_${KEY}=2\r\n`);
  process.env[KEY] = 'old';
  const world = withClearableSecrets(definition as typeof WEB_FETCH).create({
    botDir, cfg: definition.defaults(), secret: secretReader(file), storeSecret: () => { throw new Error('refused'); },
  } as never);
  await world.webUi!('en').invoke!('setup', 'clearKey', [...args]);
  expect(readFileSync(file, 'utf8')).toBe(`OTHER=1\r\nX_${KEY}=2\r\n`);
  expect(secretReader(file)(KEY)).toBe('');
});
