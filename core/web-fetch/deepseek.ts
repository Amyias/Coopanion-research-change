/** DeepSeek's tool APIs under `<base>/v1/tools/`: one JSON POST, retried when the refusal is a passing one. */
import { WEB_FETCH_DEFAULTS } from './config.ts';

const RETRY_DELAYS_MS = [1000, 3000];

export class DeepSeekError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export interface DeepSeekCall {
  /** Empty means the public API. */
  baseUrl: string;
  key: string;
  timeoutMs: number;
}

const retryable = (status: number): boolean => status === 408 || status === 429 || status >= 500;

const statedReason = (body: string): string => {
  try {
    const value = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message;
    return typeof value === 'string' ? value.slice(0, 200) : '';
  } catch {
    return '';
  }
};

/** The answer of `POST <base>/v1/tools/<api>`; `label` names the API in an error. */
export async function callDeepSeek(call: DeepSeekCall, api: string, label: string, request: object): Promise<Record<string, unknown>> {
  const base = (call.baseUrl.trim() || WEB_FETCH_DEFAULTS.baseUrl).replace(/\/+$/, '');
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await new Promise((done) => setTimeout(done, RETRY_DELAYS_MS[attempt - 1]));
    try {
      const res = await fetch(`${base}/v1/tools/${api}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${call.key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(call.timeoutMs),
      });
      const body = await res.text();
      if (res.ok) return JSON.parse(body) as Record<string, unknown>;
      const detail = statedReason(body);
      throw new DeepSeekError(`DeepSeek ${label} API ${res.status}${detail ? `: ${detail}` : ''}`, res.status);
    } catch (error) {
      if (error instanceof DeepSeekError && !retryable(error.status)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}
