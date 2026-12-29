/**
 * Lets a World's settings page clear a key it saved. The page stores an empty value for that, which Cortico's
 * `storeSecret` refuses; here the key's lines leave the deployment's `.env`, and the process environment.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { writeSecretFile } from 'cortico/config-file.ts';
import { readTextFile } from 'cortico/core/util.ts';
import type { WorldDefinition, WorldSection } from 'cortico/world.ts';

function clearSecret(envFile: string, name: string): void {
  const text = existsSync(envFile) ? readTextFile(envFile) : '';
  const kept = text.split('\n').filter((line) => line.split('=')[0]!.trim() !== name).join('\n');
  if (kept !== text) writeSecretFile(envFile, kept);
  delete process.env[name];
}

export function withClearableSecrets<S extends WorldSection>(base: WorldDefinition<S>): WorldDefinition<S> {
  return {
    ...base,
    create: (ctx) => base.create({
      ...ctx,
      storeSecret: (name, value) => (value ? ctx.storeSecret(name, value) : clearSecret(join(ctx.botDir, '.env'), name)),
    }),
  };
}
