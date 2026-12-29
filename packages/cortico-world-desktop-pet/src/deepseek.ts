/** DeepSeek's tool APIs as this World calls them: their address, and what a refusal says. */
export const DEEPSEEK_TOOLS = 'https://api.deepseek.com/v1/tools';

/** Refusals that hold until the key or the balance changes: a wrong key, an empty balance, no access. */
export const isKeyRefusal = (status: number): boolean => status === 401 || status === 402 || status === 403;

/** `HTTP <status>` with the API's own message behind it, when it gave one. */
export async function refusalText(res: Response): Promise<string> {
  let said = '';
  try {
    const message = (JSON.parse(await res.text()) as { error?: { message?: unknown } }).error?.message;
    if (typeof message === 'string') said = message.slice(0, 200);
  } catch { /* no JSON: the status says it */ }
  return `HTTP ${res.status}${said ? `: ${said}` : ''}`;
}
