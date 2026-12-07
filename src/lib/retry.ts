/**
 * 指数バックオフ付きの再試行（教材 Step 3: 失敗時 1秒 → 2秒 → 4秒）。
 * Embedding API と Supabase への保存の両方で共通に使う。
 *
 * 再試行するのは一時的な失敗（429 / 408 / 5xx / 通信エラー / タイムアウト）のみ。
 * 400 などの恒久的な失敗（入力不正・制約違反・認証エラー）は即座に失敗させる。
 *
 * Retry-After: エラーに Retry-After（秒 / HTTP 日付）または retry-after-ms ヘッダがあり、
 * 1秒・2秒・4秒の待機時間より長い場合は Retry-After を優先する（短い場合は教材の間隔のまま）。
 * ただし MAX_RETRY_AFTER_MS（60秒）を超える指定は待たずに打ち切る（長時間の停止を避けるため）。
 * 試行回数の上限（最大4回）は Retry-After があっても変わらない。
 */
export const BACKOFF_DELAYS_MS = [1000, 2000, 4000] as const;
export const MAX_RETRY_AFTER_MS = 60_000;

export type RetryOptions = {
  delaysMs?: readonly number[];
  isRetryable?: (err: unknown) => boolean;
  /** テスト用に差し替え可能 */
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: { attempt: number; delayMs: number; retryAfterMs?: number; error: unknown }) => void;
  /** Retry-After の上限。これを超える指定があれば待たずに打ち切る */
  maxRetryAfterMs?: number;
  /** HTTP 日付形式の Retry-After の計算用（テストで差し替え） */
  now?: () => number;
};

export class RetryExhaustedError extends Error {
  constructor(
    readonly attempts: number,
    readonly lastError: unknown,
    readonly reason?: string,
  ) {
    super(`${attempts}回試行して失敗しました${reason ? `（${reason}）` : ""}: ${errorMessage(lastError)}`, { cause: lastError });
    this.name = "RetryExhaustedError";
  }
}

export const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);

export function errorStatus(err: unknown): number | undefined {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type HeaderBag = { get(name: string): string | null } | Record<string, string | string[] | undefined>;

function headerValue(headers: HeaderBag | undefined | null, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as { get?: unknown }).get === "function") return (headers as { get(n: string): string | null }).get(name) ?? undefined;
  const rec = headers as Record<string, string | string[] | undefined>;
  const key = Object.keys(rec).find((k) => k.toLowerCase() === name);
  const v = key === undefined ? undefined : rec[key];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * エラーから Retry-After をミリ秒で取り出す。
 * 対応: retry-after-ms（ミリ秒）、retry-after（秒、または HTTP 日付）。
 * OpenAI SDK の APIError は headers（Headers）を持つ。なければ undefined。
 */
export function retryAfterMs(err: unknown, now: () => number = Date.now): number | undefined {
  const headers = (err as { headers?: HeaderBag } | null)?.headers;
  const ms = headerValue(headers, "retry-after-ms");
  if (ms !== undefined && ms.trim() !== "" && Number.isFinite(Number(ms))) return Math.max(0, Number(ms));
  const ra = headerValue(headers, "retry-after")?.trim();
  if (!ra) return undefined;
  if (/^\d+(\.\d+)?$/.test(ra)) return Number(ra) * 1000;
  const at = Date.parse(ra);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now());
}

/** 一時的な失敗かどうか */
export function isTransientError(err: unknown): boolean {
  const status = errorStatus(err);
  if (status !== undefined) return status === 0 || status === 408 || status === 429 || status >= 500;
  const e = err as { name?: string; code?: string; cause?: { code?: string } } | null;
  if (e?.name === "APIConnectionError" || e?.name === "APIConnectionTimeoutError" || e?.name === "AbortError") return true;
  if (NETWORK_CODES.has(e?.code ?? "") || NETWORK_CODES.has(e?.cause?.code ?? "")) return true;
  return /fetch failed|socket hang up|network|timed? ?out/i.test(errorMessage(err));
}

export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const delays = opts.delaysMs ?? BACKOFF_DELAYS_MS;
  const isRetryable = opts.isRetryable ?? isTransientError;
  const sleep = opts.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (!isRetryable(err)) throw err;
      const backoff = delays[attempt - 1];
      if (backoff === undefined) throw new RetryExhaustedError(attempt, err);
      const ra = retryAfterMs(err, opts.now);
      const max = opts.maxRetryAfterMs ?? MAX_RETRY_AFTER_MS;
      if (ra !== undefined && ra > max) {
        throw new RetryExhaustedError(attempt, err, `Retry-After ${Math.ceil(ra / 1000)}秒が上限${max / 1000}秒を超えるため打ち切り`);
      }
      const delayMs = ra !== undefined && ra > backoff ? ra : backoff;
      opts.onRetry?.({ attempt, delayMs, retryAfterMs: ra, error: err });
      await sleep(delayMs);
    }
  }
}
