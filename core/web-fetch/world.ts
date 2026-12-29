/** The `web-fetch` World's class: it mounts the tools and has no environment section of its own. */
import type { Language } from 'cortico/core/language.ts';
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { WEB_FETCH_SECRET, webFetchConfigGroup, type WebFetchPanelState } from './config.ts';
import { searchImages } from './image-search.ts';
import { webFetchText } from './strings.ts';
import { deepseekKey, imageFetchTool, searchImagesTool, webFetchTool, type WebFetchOptions } from './tools.ts';

/** The one page the advanced mode shows for this World. */
const SETUP_PANEL = 'setup';

/** A key as the page shows it: its first six and last four characters. */
function maskKey(key: string): string {
  return key.length <= 12 ? `${key.slice(0, 2)}…` : `${key.slice(0, 6)}…${key.slice(-4)}`;
}

export class WebFetchWorld implements World {
  readonly id = 'web-fetch';
  private readonly opts: WebFetchOptions;
  private host: WorldHost | null = null;

  constructor(opts: WebFetchOptions) {
    this.opts = { attachment: (handle) => this.host?.blob(handle) ?? null, ...opts };
  }

  /** No environment section: the tool's description says when to use it. */
  envPromptVars(): Record<string, string> {
    return {};
  }

  tools(): ToolDef[] {
    return [webFetchTool(this.opts), imageFetchTool(this.opts), searchImagesTool(this.opts)];
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const t = webFetchText(language);
    const deepseek = !!deepseekKey(this.opts).key;
    const searchReady = deepseek || this.opts.cfg.bingFallback !== false;
    const pageReady = deepseek || this.opts.cfg.localFallback !== false;
    return {
      label: t.moduleLabel,
      lamps: [
        { label: t.fetch, state: pageReady ? 'online' : 'offline', hint: deepseek ? t.keySet : pageReady ? t.localReady : t.keyUnset },
        { label: t.search, state: searchReady ? 'online' : 'offline', hint: deepseek ? t.keySet : searchReady ? 'Bing' : t.keyUnset },
      ],
      badges: [
        { label: t.fetchKey, value: deepseek ? t.keySet : t.keyUnsetBadge, tone: deepseek ? 'on' : 'off' },
      ],
      panels: [{ id: SETUP_PANEL, title: t.panelTitle, description: t.panelDescription, getMethods: ['state'] }],
      invoke: (panel, method, args) => this.invoke(panel, method, args, language),
      config: [webFetchConfigGroup(language)],
    };
  }

  /** The page's own key, masked; nothing else about the deployment is shown. */
  private panelState(): WebFetchPanelState {
    const key = this.opts.secret(WEB_FETCH_SECRET).trim();
    return { key: key ? maskKey(key) : null };
  }

  private async invoke(panel: string, method: string, args: unknown[], language: Language): Promise<unknown> {
    const t = webFetchText(language);
    if (panel !== SETUP_PANEL) throw new Error(t.unknownPanel(panel));
    switch (method) {
      case 'state':
        return this.panelState();
      case 'setKey': {
        const key = typeof args[0] === 'string' ? args[0].trim() : '';
        if (!key || /\s/.test(key)) throw new Error(t.keyEmpty);
        this.opts.storeSecret(WEB_FETCH_SECRET, key);
        return this.panelState();
      }
      case 'clearKey':
        this.opts.storeSecret(WEB_FETCH_SECRET, '');
        return this.panelState();
      case 'test': {
        const { key } = deepseekKey(this.opts);
        if (!key) throw new Error(t.noTestKey);
        const { baseUrl, timeoutMs } = this.opts.cfg;
        // A wrong key must fail the test; Bing answering instead would report success.
        const hits = await searchImages(t.testQuery, {
          deepseek: { baseUrl, key, timeoutMs }, maxResults: 1, timeoutMs, bingFallback: false,
        });
        return { ok: true, provider: hits[0]?.provider ?? '', count: hits.length, text: t.testOk(hits.length, hits[0]?.provider ?? '') };
      }
      default:
        throw new Error(t.unknownMethod(method));
    }
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
  }

  async stop(): Promise<void> {
    this.host = null;
  }
}
