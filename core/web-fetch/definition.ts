/**
 * The `web-fetch` World: `web_fetch` reads a single page as Markdown, `web_search_images` finds pictures and
 * `web_fetch_image` brings one back. Cortico's `websearch` World covers search for pages only.
 *
 * DeepSeek's Fetch and Search APIs (`<base>/v1/tools/`) take the key the `websearch` World's DeepSeek provider
 * uses (`DEEPSEEK_SEARCH_API_KEY` in the deployment `.env`), or `chatKey` without one. A page the API cannot
 * read comes back as the API's own reason (403 refused by its policy, 404 no usable content, 402 the
 * account is out of credit), never as a guess.
 */
import { describeTools, type WorldDefinition, type WorldDescribe } from 'cortico/world.ts';
import { atDeepSeek } from '../deepseek-key.ts';
import { WEB_FETCH_DEFAULTS, type WebFetchConfigSection } from './config.ts';
import { WEB_FETCH_TOOL_DECLS } from './tools.ts';
import { WebFetchWorld } from './world.ts';

const DESCRIBE: WorldDescribe = {
  tools: describeTools(WEB_FETCH_TOOL_DECLS, {
    web_fetch: { zh: '把指定网页的正文按 Markdown 读回来。', en: 'Reads one page as Markdown.' },
    web_fetch_image: { zh: '按 URL 取回一张网图，作为附件交给 Bot。', en: 'Downloads one image from a URL as an attachment.' },
    web_search_images: { zh: '按关键词或按一张图搜图，返回图片直链和所在网页。', en: 'Finds picture URLs, and the pages they are on, for a query or a picture.' },
  }),
  events: [],
};

/** The definition with `chatKey`, the DeepSeek chat endpoint's key while the app shares it. */
export const webFetchDefinition = (chatKey: () => string): WorldDefinition<WebFetchConfigSection> => ({
  id: 'web-fetch',
  label: 'WebFetch',
  defaults: () => ({ ...WEB_FETCH_DEFAULTS }),
  create: (ctx) =>
    new WebFetchWorld({
      cfg: ctx.cfg,
      secret: (name) => ctx.secret(name),
      storeSecret: (name, value) => ctx.storeSecret(name, value),
      chatKey: () => (atDeepSeek(ctx.cfg.baseUrl) ? chatKey() : ''),
    }),
  describe: DESCRIBE,
});

export const WEB_FETCH = webFetchDefinition(() => '');
