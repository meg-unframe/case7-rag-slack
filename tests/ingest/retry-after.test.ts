import { describe, expect, it } from "vitest";
import { openAIEmbedder, type EmbeddingsClient } from "@/lib/embedding";
import { MAX_RETRY_AFTER_MS, RetryExhaustedError, retryAfterMs, withRetry } from "@/lib/retry";

const recorder = () => {
  const delays: number[] = [];
  return { delays, sleep: async (ms: number) => void delays.push(ms) };
};
/** OpenAI SDK の APIError と同じく status と headers（Headers）を持つエラー */
const rateLimited = (headers: Record<string, string>, status = 429) => Object.assign(new Error(`HTTP ${status}`), { status, headers: new Headers(headers) });

describe("retryAfterMs（ヘッダの解釈）", () => {
  it("秒数・小数秒・retry-after-ms・HTTP 日付・プレーンオブジェクトに対応", () => {
    expect(retryAfterMs(rateLimited({ "retry-after": "3" }))).toBe(3000);
    expect(retryAfterMs(rateLimited({ "retry-after": "1.5" }))).toBe(1500);
    expect(retryAfterMs(rateLimited({ "retry-after-ms": "2500", "retry-after": "9" }))).toBe(2500); // ms を優先
    const now = Date.parse("2026-12-04T00:00:00Z");
    expect(retryAfterMs(rateLimited({ "retry-after": "Fri, 04 Dec 2026 00:00:07 GMT" }), () => now)).toBe(7000);
    expect(retryAfterMs({ status: 429, headers: { "Retry-After": "4" } })).toBe(4000);
  });
  it("ヘッダがない・解釈できない場合は undefined", () => {
    expect(retryAfterMs(new Error("x"))).toBeUndefined();
    expect(retryAfterMs(rateLimited({}))).toBeUndefined();
    expect(retryAfterMs(rateLimited({ "retry-after": "soon" }))).toBeUndefined();
  });
});

describe("withRetry: Retry-After が長い場合は優先", () => {
  it("1回目 Retry-After 3秒（> 1秒）→ 3秒待つ。2回目以降ヘッダなし → 2秒・4秒", async () => {
    const r = recorder();
    let n = 0;
    const errs = [rateLimited({ "retry-after": "3" }), rateLimited({}, 503), rateLimited({}, 503)];
    await withRetry(
      async () => {
        if (n < errs.length) throw errs[n++];
        return "ok";
      },
      { sleep: r.sleep },
    );
    expect(r.delays).toEqual([3000, 2000, 4000]);
  });

  it("Retry-After が教材の間隔より短い場合は教材の間隔（0.5秒 → 1秒、1秒 → 2秒）", async () => {
    const r = recorder();
    let n = 0;
    await withRetry(
      async () => {
        if (n === 0) {
          n++;
          throw rateLimited({ "retry-after-ms": "500" });
        }
        if (n === 1) {
          n++;
          throw rateLimited({ "retry-after": "1" });
        }
        return "ok";
      },
      { sleep: r.sleep },
    );
    expect(r.delays).toEqual([1000, 2000]);
  });

  it("Retry-After があっても試行は最大4回", async () => {
    const r = recorder();
    const err = await withRetry(() => Promise.reject(rateLimited({ "retry-after": "5" })), { sleep: r.sleep }).catch((e) => e);
    expect(err).toBeInstanceOf(RetryExhaustedError);
    expect(err.attempts).toBe(4);
    expect(r.delays).toEqual([5000, 5000, 5000]);
  });

  it(`上限（${MAX_RETRY_AFTER_MS / 1000}秒）を超える Retry-After は待たずに打ち切る`, async () => {
    const r = recorder();
    let calls = 0;
    const err = await withRetry(
      () => {
        calls++;
        return Promise.reject(rateLimited({ "retry-after": "120" }));
      },
      { sleep: r.sleep },
    ).catch((e) => e);
    expect(err).toBeInstanceOf(RetryExhaustedError);
    expect(err.reason).toContain("Retry-After 120秒");
    expect(calls).toBe(1);
    expect(r.delays).toEqual([]);
  });

  it("上限ちょうど（60秒）は待つ", async () => {
    const r = recorder();
    let n = 0;
    await withRetry(
      async () => {
        if (n++ === 0) throw rateLimited({ "retry-after": "60" });
        return "ok";
      },
      { sleep: r.sleep },
    );
    expect(r.delays).toEqual([60_000]);
  });

  it("恒久的な失敗（400）は Retry-After があっても再試行しない", async () => {
    const r = recorder();
    await expect(withRetry(() => Promise.reject(rateLimited({ "retry-after": "2" }, 400)), { sleep: r.sleep })).rejects.toMatchObject({ status: 400 });
    expect(r.delays).toEqual([]);
  });
});

describe("openAIEmbedder: 429 + Retry-After（API は呼ばない疑似クライアント）", () => {
  it("Retry-After 6秒を守ってから再試行し成功", async () => {
    const r = recorder();
    let calls = 0;
    const client: EmbeddingsClient = {
      embeddings: {
        create: async ({ input }) => {
          if (calls++ === 0) throw rateLimited({ "retry-after": "6" });
          return { data: input.map((_, index) => ({ index, embedding: Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)) })) };
        },
      },
    };
    await openAIEmbedder({ client, retry: { sleep: r.sleep } }).embed(["a"]);
    expect(r.delays).toEqual([6000]);
  });

  it("上限超えの Retry-After は EMBEDDING_FAILED として理由を残す", async () => {
    const client: EmbeddingsClient = { embeddings: { create: async () => Promise.reject(rateLimited({ "retry-after": "300" })) } };
    await expect(openAIEmbedder({ client, retry: { sleep: async () => {} } }).embed(["a"])).rejects.toMatchObject({
      code: "EMBEDDING_FAILED",
      cause: expect.objectContaining({ reason: expect.stringContaining("Retry-After 300秒") }),
    });
  });
});
