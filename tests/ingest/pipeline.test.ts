import { describe, expect, it } from "vitest";
import { fakeEmbedder, type Embedder } from "@/lib/embedding";
import { ingestFiles } from "@/lib/ingest/pipeline";
import { makeDocx } from "../fixtures/make-docx";
import { MemoryStore } from "../helpers/memory-store";

const docx = (dept: string | null, body = "本文です。三十文字を超えるように説明を書いておきます。") =>
  makeDocx({ title: "テスト", headerLine: dept ? `部署: ${dept}` : undefined, sections: [{ heading: "1. 概要", paragraphs: [body] }] });

describe("ingestFiles", () => {
  it("取り込み → 同一内容はスキップ → force で再取り込み", async () => {
    const store = new MemoryStore();
    const files = [{ name: "a.docx", data: await docx("営業") }];
    const r1 = await ingestFiles(files, { store, embedder: fakeEmbedder(), trigger: "cli" });
    expect(r1.stats).toEqual({ docs_seen: 1, docs_ingested: 1, docs_skipped: 0, docs_failed: 0 });
    const saved = store.docs.get("a.docx")!;
    expect(saved.doc.department_code).toBe("sales");
    expect(saved.chunks[0].embedding).toHaveLength(1536);
    expect(saved.doc.metadata).toMatchObject({ embedding_model: "fake-hash-1536", pipeline_version: 1 });

    const r2 = await ingestFiles(files, { store, embedder: fakeEmbedder(), trigger: "cli" });
    expect(r2.stats.docs_skipped).toBe(1);
    const r3 = await ingestFiles(files, { store, embedder: fakeEmbedder(), trigger: "cli", force: true });
    expect(r3.stats.docs_ingested).toBe(1);
    expect(store.docs.get("a.docx")!.id).toBe(saved.id);
    expect(store.audits.map((a) => a.action)).toEqual(["ingest", "ingest_skip", "ingest"]);
  });

  it("1件失敗しても残りを続行し、失敗を監査ログと実行履歴に残す", async () => {
    const store = new MemoryStore();
    const r = await ingestFiles(
      [
        { name: "no-dept.docx", data: await docx(null) },
        { name: "old.doc", data: new Uint8Array(1) },
        { name: "ok.docx", data: await docx("人事") },
      ],
      { store, embedder: fakeEmbedder(), trigger: "cli" },
    );
    expect(r.stats).toEqual({ docs_seen: 3, docs_ingested: 1, docs_skipped: 0, docs_failed: 2 });
    expect(r.results.map((x) => (x.status === "failed" ? x.code : x.status))).toEqual(["DEPARTMENT_MISSING", "UNSUPPORTED_TYPE", "ingested"]);
    expect(store.docs.has("no-dept.docx")).toBe(false);
    expect(store.audits.filter((a) => a.action === "ingest_error")).toHaveLength(2);
    expect(store.runs.get(r.runId)!.stats).toEqual(r.stats);
  });

  it("Embedding 失敗は文書単位の失敗として記録し、保存しない", async () => {
    const store = new MemoryStore();
    const failing: Embedder = {
      model: "x",
      embed: async () => {
        const { IngestError } = await import("@/lib/ingest/types");
        throw new IngestError("EMBEDDING_FAILED", "HTTP 429");
      },
    };
    const r = await ingestFiles([{ name: "a.docx", data: await docx("IT") }], { store, embedder: failing, trigger: "cli" });
    expect(r.results[0]).toMatchObject({ status: "failed", code: "EMBEDDING_FAILED" });
    expect(store.docs.size).toBe(0);
  });

  it("次元不正は設定誤りとして実行全体を中止し、実行履歴にエラーを残す", async () => {
    const store = new MemoryStore();
    const wrongDim: Embedder = {
      model: "x",
      embed: async (texts) => {
        const { assertEmbeddings } = await import("@/lib/embedding");
        const v = texts.map(() => [0.1, 0.2, 0.3]);
        assertEmbeddings(v, texts.length);
        return v;
      },
    };
    await expect(
      ingestFiles(
        [
          { name: "a.docx", data: await docx("IT") },
          { name: "b.docx", data: await docx("IT") },
        ],
        { store, embedder: wrongDim, trigger: "cli" },
      ),
    ).rejects.toMatchObject({ code: "EMBEDDING_DIMENSION" });
    expect(store.docs.size).toBe(0);
    expect([...store.runs.values()][0].error).toMatch(/1536/);
  });
});
