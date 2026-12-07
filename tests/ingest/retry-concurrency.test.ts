import { createClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mapWithConcurrency } from "@/lib/concurrency";
import { openAIEmbedder, type EmbeddingsClient } from "@/lib/embedding";
import { SupabaseStore } from "@/lib/ingest/store";
import { BACKOFF_DELAYS_MS, isTransientError, RetryExhaustedError, withRetry } from "@/lib/retry";

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const recorder = () => {
  const delays: number[] = [];
  return { delays, sleep: async (ms: number) => void delays.push(ms) };
};

describe("withRetry（1秒・2秒・4秒）", () => {
  afterEach(() => vi.useRealTimers());

  it("教材どおりの間隔は 1000 / 2000 / 4000 ms", () => {
    expect([...BACKOFF_DELAYS_MS]).toEqual([1000, 2000, 4000]);
  });

  it("一時的な失敗を 1秒→2秒→4秒 待って再試行し、4回目で成功", async () => {
    const r = recorder();
    let calls = 0;
    const v = await withRetry(
      async () => {
        if (++calls < 4) throw httpError(503);
        return "ok";
      },
      { sleep: r.sleep },
    );
    expect(v).toBe("ok");
    expect(calls).toBe(4);
    expect(r.delays).toEqual([1000, 2000, 4000]);
  });

  it("4回失敗したら RetryExhaustedError（試行回数と最後のエラーを保持）", async () => {
    const r = recorder();
    const err = await withRetry(() => Promise.reject(httpError(429)), { sleep: r.sleep }).catch((e) => e);
    expect(err).toBeInstanceOf(RetryExhaustedError);
    expect(err.attempts).toBe(4);
    expect(err.lastError.status).toBe(429);
    expect(r.delays).toEqual([1000, 2000, 4000]);
  });

  it("恒久的な失敗（400 / 401 / 404）は再試行しない", async () => {
    for (const status of [400, 401, 404]) {
      const r = recorder();
      let calls = 0;
      await expect(
        withRetry(
          () => {
            calls++;
            return Promise.reject(httpError(status));
          },
          { sleep: r.sleep },
        ),
      ).rejects.toMatchObject({ status });
      expect(calls).toBe(1);
      expect(r.delays).toEqual([]);
    }
  });

  it("実際のタイマーでも 1秒経つまで再試行しない", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const p = withRetry(async () => {
      if (++calls === 1) throw httpError(500);
      return "ok";
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    await expect(p).resolves.toBe("ok");
  });

  it("一時的な失敗の判定", () => {
    for (const s of [0, 408, 429, 500, 502, 503, 504]) expect(isTransientError(httpError(s))).toBe(true);
    for (const s of [400, 401, 403, 404, 409, 422]) expect(isTransientError(httpError(s))).toBe(false);
    expect(isTransientError(new TypeError("fetch failed"))).toBe(true);
    expect(isTransientError(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(true);
    expect(isTransientError(Object.assign(new Error("x"), { name: "APIConnectionTimeoutError" }))).toBe(true);
    expect(isTransientError(new Error("invalid input syntax"))).toBe(false);
  });
});

describe("mapWithConcurrency（最大5並列）", () => {
  it("同時実行は5を超えず、結果は入力順", async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapWithConcurrency(Array.from({ length: 12 }, (_, i) => i), 5, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5 + ((n * 7) % 11)));
      inFlight--;
      return n * 10;
    });
    expect(peak).toBe(5);
    expect(out).toEqual(Array.from({ length: 12 }, (_, i) => i * 10));
  });

  it("失敗したら新しい処理を始めず、実行中の処理の完了を待ってから最初のエラーを投げる", async () => {
    const started: number[] = [];
    const finished: number[] = [];
    const p = mapWithConcurrency(Array.from({ length: 10 }, (_, i) => i), 3, async (n) => {
      started.push(n);
      if (n === 1) throw new Error("boom-1");
      await new Promise((r) => setTimeout(r, 10));
      finished.push(n);
      return n;
    });
    await expect(p).rejects.toThrow("boom-1");
    expect(started.sort()).toEqual([0, 1, 2]);
    expect(finished.sort()).toEqual([0, 2]); // 実行中だった 0, 2 は完了まで待つ
  });
});

describe("openAIEmbedder の再試行（APIは呼ばない疑似クライアント）", () => {
  const vec = () => Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
  const fakeClient = (failures: unknown[]): EmbeddingsClient & { calls: number } => {
    const c = {
      calls: 0,
      embeddings: {
        create: async ({ input }: { input: string[] }) => {
          const f = failures[c.calls++];
          if (f) throw f;
          return { data: input.map((_, index) => ({ index, embedding: vec() })) };
        },
      },
    };
    return c;
  };

  it("429 → 503 の後に成功（待ち時間 1秒・2秒）", async () => {
    const r = recorder();
    const client = fakeClient([httpError(429), httpError(503)]);
    const out = await openAIEmbedder({ client, retry: { sleep: r.sleep } }).embed(["a", "b"]);
    expect(out).toHaveLength(2);
    expect(client.calls).toBe(3);
    expect(r.delays).toEqual([1000, 2000]);
  });

  it("4回とも失敗すると EMBEDDING_FAILED（試行回数を記録）", async () => {
    const r = recorder();
    const client = fakeClient([httpError(500), httpError(500), httpError(500), httpError(500)]);
    await expect(openAIEmbedder({ client, retry: { sleep: r.sleep } }).embed(["a"])).rejects.toMatchObject({
      code: "EMBEDDING_FAILED",
      message: expect.stringContaining("4回試行"),
    });
    expect(client.calls).toBe(4);
  });

  it("400（入力不正）は再試行せず EMBEDDING_FAILED", async () => {
    const r = recorder();
    const client = fakeClient([httpError(400)]);
    await expect(openAIEmbedder({ client, retry: { sleep: r.sleep } }).embed(["a"])).rejects.toMatchObject({ code: "EMBEDDING_FAILED" });
    expect(client.calls).toBe(1);
    expect(r.delays).toEqual([]);
  });
});

describe("SupabaseStore の再試行（実際の supabase-js に疑似 fetch を渡す。通信なし）", () => {
  const storeWith = (responses: (() => Response | Promise<Response>)[]) => {
    const r = recorder();
    let calls = 0;
    const fetch = async () => {
      const next = responses[Math.min(calls, responses.length - 1)];
      calls++;
      return next();
    };
    const sb = createClient("http://localhost:54321", "test-key", { global: { fetch }, auth: { persistSession: false } });
    return { store: new SupabaseStore(sb, { sleep: r.sleep }), delays: r.delays, calls: () => calls };
  };
  const json = (status: number, body: unknown) => () =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const doc = {
    department_code: "it" as const,
    title: "t",
    source_type: "pdf" as const,
    source_key: "k.pdf",
    source_url: null,
    content_hash: "h",
    source_modified_at: null,
    metadata: {},
  };

  it("503 → 503 → 成功 で replace_document が保存される（待ち時間 1秒・2秒）", async () => {
    const t = storeWith([json(503, { message: "unavailable" }), json(503, { message: "unavailable" }), json(200, "doc-123")]);
    await expect(t.store.replaceDocument(doc, [])).resolves.toBe("doc-123");
    expect(t.calls()).toBe(3);
    expect(t.delays).toEqual([1000, 2000]);
  });

  it("通信失敗（fetch が例外）も再試行する", async () => {
    const t = storeWith([
      () => {
        throw new TypeError("fetch failed");
      },
      json(200, "doc-9"),
    ]);
    await expect(t.store.replaceDocument(doc, [])).resolves.toBe("doc-9");
    expect(t.delays).toEqual([1000]);
  });

  it("400（制約違反など）は再試行しない", async () => {
    const t = storeWith([json(400, { code: "23514", message: "violates check constraint" })]);
    await expect(t.store.replaceDocument(doc, [])).rejects.toMatchObject({ status: 400 });
    expect(t.calls()).toBe(1);
    expect(t.delays).toEqual([]);
  });
});
