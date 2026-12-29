/**
 * The key DeepSeek's Search, Fetch and speech APIs share with its chat models. With `companion.shareDeepSeekKey`
 * on, a tool that has no key of its own uses the one saved for a DeepSeek chat endpoint. It is read at each use
 * and never copied, and only an endpoint and a tool address at DeepSeek's own API qualify.
 */
import { join } from 'node:path';
import { getByPath } from 'cortico/core/config-schema.ts';
import { secretReader } from 'cortico/core/secrets.ts';
import type { CoreConfig } from 'cortico/core/types.ts';
import type { WorldDefinition } from 'cortico/world.ts';
import { vendorOf } from 'cortico-provider-coo';
import { WEBSEARCH_DEFAULTS, WEBSEARCH_SECRETS, type WebSearchConfigSection } from 'cortico/worlds/websearch/config.ts';

export const SHARE_KEY = 'companion.shareDeepSeekKey';
export const SHARE_DEFAULT = true;

/** The address is DeepSeek's own API; empty stands for the default, which is. */
export const atDeepSeek = (baseUrl: string): boolean => !baseUrl.trim() || vendorOf(baseUrl)?.id === 'deepseek';

/** The key of a DeepSeek chat endpoint, the active one's first; empty with sharing off or no such key. */
export function deepseekChatKey(config: Pick<CoreConfig, 'providers' | 'activeProvider'>, providersDir: string): string {
  if (getByPath(config as unknown as Record<string, unknown>, SHARE_KEY) === false) return '';
  for (const name of new Set([config.activeProvider, ...Object.keys(config.providers)])) {
    const entry = config.providers[name];
    if (!entry?.secret || vendorOf(entry.baseUrl)?.id !== 'deepseek') continue;
    const key = secretReader(join(providersDir, name, '.env'))(entry.secret);
    if (key) return key;
  }
  return '';
}

/**
 * The `websearch` World searching with DeepSeek on the chat key while the service it is set to has none.
 * Its settings page keeps showing and saving the World's own keys and service.
 */
export function searchWithChatKey(base: WorldDefinition<WebSearchConfigSection>, chatKey: () => string): WorldDefinition<WebSearchConfigSection> {
  return {
    ...base,
    create: (ctx) => {
      const shared = () => {
        const provider = ctx.cfg.provider ?? WEBSEARCH_DEFAULTS.provider;
        if (ctx.secret(WEBSEARCH_SECRETS[provider]).trim() || !atDeepSeek(ctx.cfg.deepseekBaseUrl ?? '')) return '';
        return ctx.secret(WEBSEARCH_SECRETS.deepseek).trim() || chatKey();
      };
      const own = base.create(ctx);
      const world = base.create({
        ...ctx,
        cfg: new Proxy(ctx.cfg, {
          get: (cfg, key, receiver) => (key === 'provider' && shared() ? 'deepseek' : Reflect.get(cfg, key, receiver)),
        }),
        secret: (name) => ctx.secret(name) || (name === WEBSEARCH_SECRETS.deepseek ? shared() : ''),
      });
      const searching = world.webUi!.bind(world);
      world.webUi = (language) => {
        const page = searching(language), ownPage = own.webUi!(language);
        return { ...page, invoke: (panel, method, args) => (method === 'test' ? page : ownPage).invoke!(panel, method, args) };
      };
      return world;
    },
  };
}
