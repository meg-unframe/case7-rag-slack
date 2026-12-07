import { describe, expect, it } from "vitest";
import { fakeEmbedder, type Embedder } from "@/lib/embedding";
import { ingestFiles } from "@/lib/ingest/pipeline";
import { STALE_RUN_ERROR } from "@/lib/ingest/store";
import { makeDocx } from "../fixtures/make-docx";
import { MemoryStore } from "../helpers/memory-store";

const DEPTS = ["戦略", "業務", "IT", "人事", "営業", "管理"];
const files = async (n: number) =>
  Promise.all(
    Array.from({ length: n }, async (_, i) => ({
      name: `doc${String(i + 1).padStart(2, "0")}.docx`,
      data: await makeDocx({
        title: `文書${i + 1}`,
        headerLine: `部署: ${DEPTS[i % DEPTS.length]}`,
        sections: [{ heading: "1. 概要", paragraphs: [`文書${i + 1}の本文です。三十文字を超えるように説明を書いておきます。`] }],
      }),
    })),
  );

/** 同時に実行中の embed 呼び出し数を計測する Embedder */
function countingEmbedder(delayMs = 15) {
  const base = fakeEmbedder();
  const c = { inFlight: 0, peak: 0, calls: 0 };
  const embedder: Embedder = {
    model: base.model,
    async embed(texts) {
      c.calls++;
      c.inFlight++;
      c.peak = Math.max(c.peak, c.inFlight);
      await new Promise((r) => setTimeout(r, delayMs));
      c.inFlight--;
      return base.embed(texts);
    },
  };
  return { embedder, c };
}

describe("並列取り込み（最大5）", () => {
  it("12文書でも同時の Embedding リクエストは最大5、結果は入力順", async () => {
    const store = new MemoryStore();
    const { embedder, c } = countingEmbedder();
    const input = await files(12);
    const r = await ingestFiles(input, { store, embedder, trigger: "cli" });
    expect(c.peak).toBe(5);
    expect(c.calls).toBe(12);
    expect(r.results.map((x) => x.name)).toEqual(input.map((f) => f.name));
    expect(r.stats).toEqual({ docs_seen: 12, docs_ingested: 12, docs_skipped: 0, docs_failed: 0 });
  });

  it("concurrency を指定すると、その数を超えない", async () => {
    const { embedder, c } = countingEmbedder();
    await ingestFiles(await files(6), { store: new MemoryStore(), embedder, trigger: "cli", concurrency: 2 });
    expect(c.peak).toBe(2);
  });
});

describe("進捗の記録", () => {
  it("開始時と1件ごとに件数を記録し、件数は単調に増える", async () => {
    const store = new MemoryStore();
    const r = await ingestFiles(await files(7), { store, embedder: countingEmbedder(5).embedder, trigger: "cli" });
    const p = store.runs.get(r.runId)!.progress;
    expect(p).toHaveLength(1 + 7); // 開始時 + 7件
    expect(p[0]).toEqual({ docs_seen: 7, docs_ingested: 0, docs_skipped: 0, docs_failed: 0 });
    const done = p.map((s) => s.docs_ingested + s.docs_skipped + s.docs_failed);
    expect(done).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(store.runs.get(r.runId)!.status).toBe("succeeded");
  });

  it("進捗の記録に失敗しても取り込みは続け、警告を出す", async () => {
    const store = new MemoryStore();
    store.updateRunProgress = async () => {
      throw new Error("db down");
    };
    const warnings: string[] = [];
    const r = await ingestFiles(await files(2), { store, embedder: fakeEmbedder(), trigger: "cli", onWarning: (m) => warnings.push(m) });
    expect(r.stats.docs_ingested).toBe(2);
    expect(warnings.length).toBe(3);
  });
});

describe("途中からの再開（案A: content_hash によるスキップ + 中断した実行の検出）", () => {
  it("途中で異常終了 → 再実行で未完了の文書だけ Embedding を作る", async () => {
    const store = new MemoryStore();
    const input = await files(8);
    store.crashOn.add("doc06.docx"); // 6件目の処理中にプロセスが落ちた想定
    const first = countingEmbedder(5);
    await expect(ingestFiles(input, { store, embedder: first.embedder, trigger: "cli", concurrency: 1 })).rejects.toThrow(
      "simulated crash",
    );
    expect(store.docs.size).toBe(5); // 1〜5件目は保存済み
    const crashedRun = [...store.runs.values()][0];
    expect(crashedRun.status).toBe("failed");
    expect(crashedRun.stats).toMatchObject({ docs_ingested: 5 }); // どこまで進んだかが残る

    store.crashOn.clear();
    const second = countingEmbedder(5);
    const r = await ingestFiles(input, { store, embedder: second.embedder, trigger: "cli" });
    expect(r.stats).toEqual({ docs_seen: 8, docs_ingested: 3, docs_skipped: 5, docs_failed: 0 });
    expect(second.c.calls).toBe(3); // 完了済みの5件は Embedding を作らない（費用ゼロ）
    expect(store.docs.size).toBe(8);
  });

  it("「実行中」のまま残った古い実行を、次の開始時に中断として記録する", async () => {
    const store = new MemoryStore();
    const abandoned = store.simulateAbandonedRun("local", 2 * 60 * 60 * 1000); // 2時間前に開始して終わっていない
    const recent = store.simulateAbandonedRun("local", 60 * 1000); // 1分前（実行中の可能性あり）
    const otherSource = store.simulateAbandonedRun("sharepoint", 2 * 60 * 60 * 1000);
    const r = await ingestFiles(await files(1), { store, embedder: fakeEmbedder(), trigger: "cli" });
    expect(r.staleRunsMarked).toBe(1);
    expect(store.runs.get(abandoned)).toMatchObject({ status: "failed", error: STALE_RUN_ERROR });
    expect(store.runs.get(recent)!.status).toBe("running");
    expect(store.runs.get(otherSource)!.status).toBe("running");
  });

  it("次元不正で全体を中止した場合も、実行中だった他の文書の完了を待ってから記録する", async () => {
    const store = new MemoryStore();
    let n = 0;
    const embedder: Embedder = {
      model: "x",
      async embed(texts) {
        const i = ++n;
        await new Promise((r) => setTimeout(r, i === 1 ? 5 : 20));
        if (i === 1) {
          const { assertEmbeddings } = await import("@/lib/embedding");
          assertEmbeddings([[0.1]], 1);
        }
        return fakeEmbedder().embed(texts);
      },
    };
    await expect(ingestFiles(await files(8), { store, embedder, trigger: "cli" })).rejects.toMatchObject({ code: "EMBEDDING_DIMENSION" });
    const run = [...store.runs.values()][0];
    expect(run.status).toBe("failed");
    expect(n).toBe(5); // 6件目以降は開始しない
    expect(run.stats!.docs_ingested).toBe(4); // 実行中だった4件は保存まで完了
    expect(store.docs.size).toBe(4);
  });
});
