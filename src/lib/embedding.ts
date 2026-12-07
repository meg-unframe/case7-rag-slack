import OpenAI from "openai";
import { EMBEDDING_DIMENSIONS, env } from "@/lib/env";
import { IngestError } from "@/lib/ingest/types";
import { errorStatus, RetryExhaustedError, withRetry, type RetryOptions } from "@/lib/retry";

export type Embedder = {
  model: string;
  embed(texts: string[]): Promise<number[][]>;
};

const BATCH_SIZE = 100;

/** テストで差し替えるための最小インターフェース（OpenAI SDK の embeddings.create と同形） */
export type EmbeddingsClient = {
  embeddings: {
    create(params: { model: string; input: string[]; dimensions: number }): Promise<{ data: { index: number; embedding: number[] }[] }>;
  };
};

/**
 * OpenAI text-embedding-3-small（1536次元）。
 * 一時的な失敗は src/lib/retry.ts の 1秒・2秒・4秒 で再試行する（SDK 側の再試行は無効化）。
 */
export function openAIEmbedder(opts: { client?: EmbeddingsClient; model?: string; retry?: RetryOptions } = {}): Embedder {
  let model = opts.model;
  let client = opts.client;
  if (!client) {
    const e = env("embedding");
    model ??= e.EMBEDDING_MODEL;
    client = new OpenAI({ apiKey: e.OPENAI_API_KEY, maxRetries: 0, timeout: 60_000 }) as unknown as EmbeddingsClient;
  }
  const m = model ?? "text-embedding-3-small";
  const c = client;
  return {
    model: m,
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH_SIZE) {
        const batch = texts.slice(i, i + BATCH_SIZE);
        let res;
        try {
          res = await withRetry(() => c.embeddings.create({ model: m, input: batch, dimensions: EMBEDDING_DIMENSIONS }), opts.retry);
        } catch (err) {
          const last = err instanceof RetryExhaustedError ? err.lastError : err;
          const status = errorStatus(last);
          const tries = err instanceof RetryExhaustedError ? `、${err.attempts}回試行` : "";
          throw new IngestError("EMBEDDING_FAILED", `Embedding API エラー${status ? `（HTTP ${status}${tries}）` : tries ? `（${tries.slice(1)}）` : ""}`, {
            cause: err,
          });
        }
        const vectors = [...res.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
        out.push(...vectors);
      }
      assertEmbeddings(out, texts.length);
      return out;
    },
  };
}

export function assertEmbeddings(vectors: number[][], expected: number): void {
  if (vectors.length !== expected) {
    throw new IngestError("EMBEDDING_FAILED", `Embedding の件数が一致しません（期待 ${expected} / 実際 ${vectors.length}）`);
  }
  const bad = vectors.find((v) => v.length !== EMBEDDING_DIMENSIONS || !v.every(Number.isFinite));
  if (bad) {
    throw new IngestError("EMBEDDING_DIMENSION", `Embedding の次元が ${EMBEDDING_DIMENSIONS} ではありません（${bad.length}）`);
  }
}

/**
 * テスト用: API を呼ばず、テキストのハッシュから決定的な単位ベクトルを作る（費用ゼロ）。
 * 意味的な類似度は持たないので、検索精度の評価には使わないこと。
 */
export function fakeEmbedder(): Embedder {
  return {
    model: "fake-hash-1536",
    async embed(texts) {
      const out = texts.map((t) => {
        let h = 2166136261;
        for (const ch of t) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619) >>> 0;
        const v = Array.from({ length: EMBEDDING_DIMENSIONS }, () => {
          h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
          return (h / 2 ** 32) * 2 - 1;
        });
        const n = Math.hypot(...v);
        return v.map((x) => x / n);
      });
      assertEmbeddings(out, texts.length);
      return out;
    },
  };
}
