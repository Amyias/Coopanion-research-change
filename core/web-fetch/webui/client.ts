/**
 * WebFetch 的「快速配置」页签:DeepSeek 密钥粘贴即写进部署 .env,
 * 页面只拿得到打码后的样子;下面一个测试按钮,用当前密钥搜一次图。
 */
import type { WebUiClientBundle, WebUiPanel, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import type { WebFetchPanelState } from '../config.ts';
import { webFetchText } from '../strings.ts';

const KEY_URL = 'https://platform.deepseek.com/api_keys';

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const setupPanel: WebUiPanel = {
  mount(ctx: WebUiPanelContext) {
    const { ui, root } = ctx;
    const t = webFetchText(ctx.language);

    const keys = ui.sheet({ title: t.keysTitle, desc: t.keysDesc });
    const status = ui.h('div', 'rowbar');
    const input = ui.input({ type: 'password', cls: 'mono grow', onCommit: () => void saveKey() });
    const save = ui.button(t.save, { size: 'sm', variant: 'primary', onClick: () => void saveKey() });
    const clear = ui.button(t.clear, { size: 'sm', variant: 'danger', onClick: () => void clearKey() });
    const link = ui.h('a', '', t.getKey) as HTMLAnchorElement;
    link.href = KEY_URL;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const edit = ui.rowbar();
    edit.append(input, save, clear, link);
    keys.body.append(ui.h('div', 'mono', t.fetchKey), status, edit);
    const testRow = ui.rowbar();
    const test = ui.button(t.test, { size: 'sm', onClick: () => void runTest() });
    const testOut = ui.msgline();
    testOut.hidden = true;
    testRow.append(test);
    keys.body.append(testRow, testOut);
    root.append(keys.el);

    function render({ key }: WebFetchPanelState): void {
      status.replaceChildren(ui.pill(key ? t.keySet : t.keyUnset, key ? 'on' : 'off'));
      if (key) status.append(ui.h('span', 'mono', key));
      clear.disabled = !key;
    }

    async function call(method: string, args: unknown[] = []): Promise<boolean> {
      try {
        render(await ctx.invoke<WebFetchPanelState>(method, args));
        void ctx.refresh();
        return true;
      } catch (err) {
        ui.toast(errText(err), 'bad');
        return false;
      }
    }

    async function saveKey(): Promise<void> {
      const value = input.value.trim();
      if (!value) {
        ui.toast(t.keyEmpty, 'bad');
        return;
      }
      const off = ui.disable(save, input);
      if (await call('setKey', [value])) {
        input.value = '';
        ui.toast(t.keySaved);
      }
      off.dispose();
    }

    async function clearKey(): Promise<void> {
      if (!(await ui.confirm({ title: t.clear, danger: true }))) return;
      if (await call('clearKey')) ui.toast(t.keyCleared);
    }

    async function runTest(): Promise<void> {
      const off = ui.disable(test);
      try {
        const out = await ctx.invoke<{ count: number }>('test', []);
        testOut.textContent = t.testOkShort(out.count);
        testOut.className = 'msgline';
      } catch (err) {
        testOut.textContent = errText(err);
        testOut.className = 'msgline bad';
      }
      testOut.hidden = false;
      off.dispose();
    }

    void call('state');
  },
};

const bundle: WebUiClientBundle = { panels: { setup: setupPanel } };
export default bundle;
