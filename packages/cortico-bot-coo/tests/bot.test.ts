import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createBot, type BotDefinition } from 'cortico/bot.ts';
import type { CoreConfig } from 'cortico/core/types.ts';
import { dryMountBot } from 'cortico/extensions/dry-mount.ts';
import { withWorlds } from 'cortico/world.ts';
import { ScriptedModel, triggerWorld } from '../../cortico-world-desktop-pet/tests/helpers/harness.ts';
import definition from '../src/index.ts';
import { CUT_NOTE } from '../src/persona.ts';

const packageDir = resolve(import.meta.dirname, '..');
let scratchDir: string;
beforeEach(() => { scratchDir = mkdtempSync(join(tmpdir(), 'coo-bot-')); });
afterEach(() => rmSync(scratchDir, { recursive: true, force: true }));

describe('Coo’s bot definition', () => {
  it('builds in an empty deployment with its default config, as Cortico’s extension loader requires', () => {
    const report = dryMountBot(definition as unknown as BotDefinition<CoreConfig>, { scratchDir, packageDir });
    expect(report.failures).toEqual([]);
  });

  it('gets one turn to report after the round cap cut a task short, and stops there', async () => {
    const seen: string[] = [];
    const model = new ScriptedModel((turn) => {
      seen.push(JSON.stringify(turn.records.at(-1)));
      return { calls: [{ name: 'list_files' }] };
    });
    const coo = definition as unknown as BotDefinition<CoreConfig>;
    const bot = withWorlds({
      ...coo, build: (loaded, worlds) => ({ ...coo.build(loaded, worlds), llm: model, console: { enabled: false } }),
    }, [triggerWorld('do a long task')]);
    const config = {
      ...bot.defaults(),
      rounds: { soft: 2, hard: 3 },
      providers: { scripted: { kind: 'openai-responses-compat', baseUrl: 'https://model.test', spec: { model: 'scripted', thinking: false } } },
      activeProvider: 'scripted',
      worlds: { e2e: { enabled: true } },
    } as unknown as CoreConfig;
    const running = createBot({ config, secret: () => 'k', rootDir: scratchDir, memoryDir: join(scratchDir, 'memory'), dataDir: join(scratchDir, 'data') }, bot);
    await running.start();
    try {
      await vi.waitFor(() => expect(model.turns).toHaveLength(6), 10_000);
      expect(seen[2]).toContain('stops after 1 more');
      expect(seen[3]).toContain(CUT_NOTE);
      // the second cut wakes nothing: Coo waits for the person
      await new Promise((done) => setTimeout(done, 300));
      expect(model.turns).toHaveLength(6);
    } finally {
      await running.stop();
    }
  });
});
