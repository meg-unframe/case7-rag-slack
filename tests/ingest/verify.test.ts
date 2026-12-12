import { describe, expect, it } from "vitest";
import { fakeEmbedder } from "@/lib/embedding";
import { prepareDocument, type PreparedDocument } from "@/lib/ingest/pipeline";
import { formatResults, verifyIngest, type AuditRow, type ChunkRow, type DocRow, type RunRow, type VerifyReader } from "@/lib/ingest/verify";
import { makeDocx } from "../fixtures/make-docx";

const NOW = Date.parse("2026-12-04T12:00:00Z");

async function fixture() {
  const specs = [
    { name: "a.docx", dept: "業務", customer: "架空社A" },
    { name: "b.docx", dept: "人事", customer: "架空社B" },
  ];
  const expected: PreparedDocument[] = [];
  for (const s of specs) {
    const data = await makeDocx({
      title: `文書${s.name}`,
      headerLine: `部署: ${s.dept} / 客先: ${s.customer} / 作成: 2025年 / 機密度: 社内限`,
      sections: [
        { heading: "1. 概要", paragraphs: [`${s.name} の概要です。三十文字を超えるように説明を書いておきます。`] },
        { heading: "2. 詳細", paragraphs: [`${s.name} の詳細です。こちらも三十文字を超えるように説明を書きます。`] },
      ],
    });
    expected.push(await prepareDocument(s.name, data));
  }
  const emb = fakeEmbedder();
  const docs: DocRow[] = [];
  const chunks: ChunkRow[] = [];
  for (const [i, e] of expected.entries()) {
    const id = `doc-${i}`;
    docs.push({
      id,
      source_key: e.sourceKey,
      department_code: e.header.departmentCode,
      title: e.title,
      source_type: e.sourceType,
      chunk_count: e.chunks.length,
      content_hash: e.contentHash,
      metadata: {
        confidentiality: e.header.confidentiality,
        customer: e.header.customer,
        created_year: e.header.createdYear,
        embedding_model: emb.model,
        pipeline_version: 1,
      },
    });
    const vecs = await emb.embed(e.chunks.map((c) => c.embeddingText));
    e.chunks.forEach((c, j) =>
      chunks.push({
        document_id: id,
        department_code: e.header.departmentCode,
        chunk_index: c.index,
        section_title: c.sectionTitle,
        content: c.content,
        page_start: c.pageStart,
        page_end: c.pageEnd,
        embedding: vecs[j],
      }),
    );
  }
  const runs: RunRow[] = [
    { id: "run-2", status: "succeeded", started_at: "2026-12-04T11:00:00Z", docs_seen: 2, docs_ingested: 2, docs_skipped: 0, docs_failed: 0, error: null },
  ];
  const audits: AuditRow[] = docs.map((d) => ({ action: "ingest", document_ids: [d.id], metadata: { run_id: "run-2" } }));
  return { expected, docs, chunks, runs, audits, anon: [] as string[] };
}

type Fx = Awaited<ReturnType<typeof fixture>>;
const readerOf = (f: Fx): VerifyReader => ({
  documents: async () => f.docs,
  chunks: async () => f.chunks,
  runs: async () => f.runs,
  ingestAudits: async () => f.audits,
  anonReadableTables: async () => f.anon,
});
const run = async (f: Fx) => verifyIngest(readerOf(f), f.expected, { expectModel: "fake-hash-1536", now: () => NOW });
const failedIds = async (f: Fx) => (await run(f)).filter((r) => r.level === "fail").map((r) => r.id);

describe("verifyIngest", () => {
  it("正しく取り込まれていれば全12項目が成功", async () => {
    const results = await run(await fixture());
    expect(results).toHaveLength(12);
    expect(results.every((r) => r.level === "pass")).toBe(true);
    expect(formatResults(results).text).toContain("成功 12 / 失敗 0 / 警告 0");
  });

  const cases: [string, (f: Fx) => void, string[]][] = [
    ["文書が欠けている → C01 のみ", (f) => void f.docs.pop(), ["C01"]],
    ["部署が違う → C03", (f) => void (f.docs[0].department_code = "it"), ["C03"]],
    ["チャンクが欠けている → C04", (f) => void f.chunks.pop(), ["C04"]],
    ["別の版で取り込まれている → C05", (f) => void (f.docs[0].content_hash = "old"), ["C05"]],
    ["本文が違う → C05", (f) => void (f.chunks[0].content += "x"), ["C05"]],
    ["ページ番号が捏造されている（Word なのに 1） → C06", (f) => void Object.assign(f.chunks[0], { page_start: 1, page_end: 1 }), ["C06"]],
    ["800文字超・定型文 → C07", (f) => void (f.chunks[0].content = "あ".repeat(801)), ["C05", "C07"]],
    ["機密度がない → C08", (f) => void delete f.docs[0].metadata.confidentiality, ["C08"]],
    ["モデルが違う → C08", (f) => void (f.docs[1].metadata.embedding_model = "other"), ["C08"]],
    ["次元が違う → C09", (f) => void (f.chunks[0].embedding = f.chunks[0].embedding.slice(0, 1000)), ["C09"]],
    ["ベクトルが同一 → C09", (f) => void (f.chunks[1].embedding = f.chunks[0].embedding), ["C09"]],
    ["最新の実行が失敗 → C10", (f) => void (f.runs[0].status = "failed"), ["C10"]],
    [
      "30分以上 running のまま → C10",
      (f) => void f.runs.push({ ...f.runs[0], id: "run-1", status: "running", started_at: "2026-12-04T10:00:00Z" }),
      ["C10"],
    ],
    ["取り込みの監査ログがない → C11", (f) => void f.audits.pop(), ["C11"]],
    ["最新の実行にエラーの監査ログ → C11", (f) => void f.audits.push({ action: "ingest_error", document_ids: [], metadata: { run_id: "run-2", code: "X" } }), ["C11"]],
    ["未認証で読めるテーブルがある → C12", (f) => void f.anon.push("documents"), ["C12"]],
  ];
  for (const [title, mutate, ids] of cases) {
    it(title, async () => {
      const f = await fixture();
      mutate(f);
      expect(await failedIds(f)).toEqual(ids);
    });
  }

  it("対象外の文書は失敗ではなく警告（C02）", async () => {
    const f = await fixture();
    f.docs.push({ ...f.docs[0], id: "x", source_key: "extra.pdf" });
    const r = await run(f);
    expect(r.find((x) => x.id === "C02")!.level).toBe("warn");
    expect(r.filter((x) => x.level === "fail")).toHaveLength(0);
  });
});

describe("verifyIngest の取り込み元（--source）", () => {
  /** 手元から取り込んだ2件に加えて、a.docx と同じ内容を SharePoint から取り込んだ1件と、Cron の実行履歴を混ぜる */
  async function mixed() {
    const f = await fixture();
    const a = f.docs[0];
    const sp: DocRow = { ...a, id: "sp-0", source_key: "sharepoint:item-0", source_url: "https://example.sharepoint.com/a.docx", source_modified_at: "2026-12-01T00:00:00Z" };
    f.docs.push(sp);
    f.chunks.push(...f.chunks.filter((c) => c.document_id === a.id).map((c) => ({ ...c, document_id: sp.id })));
    // 最新の実行は SharePoint（失敗）。手元の確認には影響させない
    f.runs.unshift({ id: "run-sp", source: "sharepoint", status: "failed", started_at: "2026-12-04T11:30:00Z", docs_seen: 1, docs_ingested: 1, docs_skipped: 0, docs_failed: 1, error: null });
    f.runs[1].source = "local";
    f.audits.push({ action: "ingest", document_ids: [sp.id], metadata: { run_id: "run-sp", source_key: sp.source_key } });
    return f;
  }
  const runAs = (f: Fx, source: "local" | "sharepoint", expected = f.expected) =>
    verifyIngest(readerOf(f), expected, { expectModel: "fake-hash-1536", now: () => NOW, source });

  it("local（既定）: SharePoint の文書・実行履歴は対象外。従来どおり全項目が成功し、警告も出ない", async () => {
    const f = await mixed();
    const r = await runAs(f, "local");
    expect(r.filter((x) => x.level !== "pass").map((x) => x.id)).toEqual([]);
    expect(r.map((x) => x.id)).not.toContain("C13");
    // 既定値（source 省略）も同じ
    expect((await run(f)).filter((x) => x.level !== "pass")).toEqual([]);
  });

  it("sharepoint: 手元のファイルと内容（content_hash）で照合し、SharePoint の実行履歴だけを見る", async () => {
    const f = await mixed();
    const r = await runAs(f, "sharepoint", [f.expected[0]]);
    const byId = Object.fromEntries(r.map((x) => [x.id, x]));
    expect(byId.C01.level).toBe("pass"); // ファイル名（a.docx）と source_key（sharepoint:item-0）が違っても内容で一致
    expect(byId.C05.level).toBe("pass");
    expect(byId.C13.level).toBe("pass");
    expect(byId.C10.level).toBe("fail"); // SharePoint の最新の実行が失敗している
    expect(byId.C10.title).toContain("sharepoint");
  });

  it("sharepoint: 手元に無い文書は構造の確認だけ（C02 は警告）。出典 URL・更新日時が無ければ C13 が失敗", async () => {
    const f = await mixed();
    f.runs[0] = { ...f.runs[0], status: "succeeded", docs_failed: 0 };
    f.docs.find((d) => d.id === "sp-0")!.source_url = null;
    const r = await runAs(f, "sharepoint", []);
    const level = Object.fromEntries(r.map((x) => [x.id, x.level]));
    expect(level).toMatchObject({ C01: "pass", C02: "warn", C07: "pass", C09: "pass", C10: "pass", C13: "fail" });
  });

  it("sharepoint: 手元に無い文書でも、チャンクの部署が文書と食い違えば C03 が失敗", async () => {
    const f = await mixed();
    f.chunks.find((c) => c.document_id === "sp-0")!.department_code = "sales";
    const r = await runAs(f, "sharepoint", []);
    expect(r.find((x) => x.id === "C03")!.level).toBe("fail");
  });
});
