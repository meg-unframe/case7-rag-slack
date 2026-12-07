import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fakeEmbedder } from "@/lib/embedding";
import { matchesRef, parseCsv, parseQuestions } from "@/lib/eval/csv";
import { echoClaude } from "@/lib/eval/echo-claude";
import { evidenceChunkHit, extractFacts, factFound, mean, randomRecallAtK, recallAtK, reciprocalRank, type RankedChunk } from "@/lib/eval/metrics";
import { renderMarkdown } from "@/lib/eval/report";
import { runEvaluation, type EvalBackend } from "@/lib/eval/run";
import type { SearchHit } from "@/lib/rag/types";
import { MemoryRagStore } from "../helpers/fake-rag";

// 配布データではなく、形式だけを合わせた架空の CSV
const CSV = `﻿番号,質問,正解文書,正解の根拠,種別
1,架空Aの削減額は？,fx-doc1-alpha,"月100万円→70万円(30%削減)",該当あり(戦略)
2,架空Bの施策は？,fx-doc2-beta,施策X・施策Y・定着プログラム,該当あり(人事)
3,"削減効果の案件は？",fx-doc1 / fx-doc2,複数文書に記載,該当あり(複数文書)
4,宇宙開発の提案は？,（記載なし）,存在しない,該当なし(ハルシネーション検証)
5,人事は営業の文書を見られる？,（RLS検証）,他部署は見えない想定,RLS権限検証
`;

describe("CSV の読み込みと分類", () => {
  it("種別（single / multi / none / rls）と正解文書の参照を取り出す", () => {
    const qs = parseQuestions(CSV);
    expect(qs.map((q) => [q.no, q.kind, q.expectedRefs])).toEqual([
      [1, "single", ["fx-doc1-alpha"]],
      [2, "single", ["fx-doc2-beta"]],
      [3, "multi", ["fx-doc1", "fx-doc2"]],
      [4, "none", []],
      [5, "rls", []],
    ]);
  });
  it("引用符・改行入りの値", () => {
    expect(parseCsv('a,"b,c","d\n""e"""\n')).toEqual([["a", "b,c", 'd\n"e"']]);
  });
  it("必要な列がなければエラー", () => {
    expect(() => parseQuestions("番号,質問\n1,x\n")).toThrow(/必要な列/);
  });
  it("参照とファイル名の対応（拡張子なしの完全一致、または「参照-」で始まる）", () => {
    expect(matchesRef("fx-doc1-alpha.pdf", "fx-doc1")).toBe(true);
    expect(matchesRef("fx-doc1-alpha.pdf", "fx-doc1-alpha")).toBe(true);
    expect(matchesRef("fx-doc10-x.pdf", "fx-doc1")).toBe(false);
  });
  it.skipIf(!existsSync("data/case7-test-questions.csv"))("配布 CSV: 12問（単一8・複数1・該当なし2・RLS 1）", () => {
    const qs = parseQuestions(readFileSync("data/case7-test-questions.csv", "utf8"));
    const count = (k: string) => qs.filter((q) => q.kind === k).length;
    expect([qs.length, count("single"), count("multi"), count("none"), count("rls")]).toEqual([12, 8, 1, 2, 1]);
  });
});

const chunk = (key: string, content = "", dept = "x"): RankedChunk => ({ source_key: `${key}.pdf`, department_code: dept, content, similarity: 0.5 });

describe("指標", () => {
  const ranked = ["d2-b", "d1-a", "d3-c", "d2-b", "d2-b", "d4-d"].map((k) => chunk(k));
  it("Recall@5（単一・複数文書の部分点）と逆順位", () => {
    expect(recallAtK(ranked, ["d1"])).toBe(1);
    expect(recallAtK(ranked, ["d4"])).toBe(0); // 6位なので圏外
    expect(recallAtK(ranked, ["d1", "d3", "d4"])).toBeCloseTo(2 / 3);
    expect(reciprocalRank(ranked, ["d1"])).toBe(0.5);
    expect(reciprocalRank(ranked, ["d9"])).toBe(0);
    expect(mean([1, 0.5, NaN])).toBe(0.75);
  });
  it("ランダムに並べた場合の期待値（20チャンク中5チャンクが正解、k=5 → 約80.6%）", () => {
    expect(randomRecallAtK(20, 5, 5)).toBeCloseTo(1 - 3003 / 15504, 6);
    expect(randomRecallAtK(20, 0, 5)).toBe(0);
  });
  it("根拠から事実を取り出す（数値+単位・英字の語・列挙された語句）", () => {
    expect(extractFacts("月260万円→190万円(27%削減)").map((f) => f.text)).toEqual(["260万円", "190万円", "27%"]);
    expect(extractFacts("在庫DBは Nimbus Engine").map((f) => f.text)).toEqual(["Nimbus", "Engine"]); // 2文字の語（DB）は一般的すぎるため対象外
    expect(extractFacts("受付queue12分→6分").map((f) => f.text)).toEqual(["12分", "6分", "queue"]);
    expect(extractFacts("面談1on1制度化").map((f) => [f.text, f.kind])).toContainEqual(["1on1", "word"]);
    expect(extractFacts("勤続2〜4年目の層").map((f) => f.text)).toEqual(["2~4年目"]);
    expect(extractFacts("施策X・定着プログラム・講習の就業時間内組込み").filter((f) => f.kind === "phrase").map((f) => f.text)).toEqual([
      "施策X",
      "定着プログラム",
      "講習の就業時間内組込み",
    ]);
  });
  it("数値は境界で一致（5% は 35% や 2.5% に一致しない）、波線の表記揺れは許容", () => {
    const five = { text: "5%", kind: "number" as const };
    expect(factFound(five, "客単価 5%向上")).toBe(true);
    expect(factFound(five, "35%削減")).toBe(false);
    expect(factFound(five, "2.5%")).toBe(false);
    expect(factFound({ text: "2~4年目", kind: "number" }, "勤続2〜4年目")).toBe(true);
  });
  it("英字の語は単語の境界で一致（空白で区切られた語がつながらない）", () => {
    expect(factFound({ text: "Nimbus", kind: "word" }, "在庫DBは Nimbus Engine へ")).toBe(true);
    expect(factFound({ text: "Engine", kind: "word" }, "Nimbus Engine")).toBe(true);
    expect(factFound({ text: "ROI", kind: "word" }, "施策ROIの算定")).toBe(true);
    expect(factFound({ text: "ROI", kind: "word" }, "HEROIC")).toBe(false);
  });
  it("語句は表記揺れ（助詞・送り仮名）を許容し、無関係な文には一致しない", () => {
    const p = (t: string) => ({ text: t, kind: "phrase" as const });
    expect(factFound(p("評価基準可視化"), "評価基準の可視化（部門別）")).toBe(true);
    expect(factFound(p("講習の就業時間内組込み"), "講習を就業時間内に組み込む")).toBe(true);
    expect(factFound(p("再購入フェア"), "再購入促進フェア")).toBe(true);
    expect(factFound(p("評価基準可視化"), "架空システムの移行結果")).toBe(false);
  });
  it("根拠チャンクの到達（事実がなければ判定対象外）", () => {
    const r = [chunk("d1", "前置き"), chunk("d1", "コストは月260万円から190万円へ")];
    expect(evidenceChunkHit(r, extractFacts("260万円→190万円"))).toBe(true);
    expect(evidenceChunkHit(r, extractFacts("99万円"))).toBe(false);
    expect(evidenceChunkHit(r, extractFacts("複数文書に記載"))).toBeNull();
  });
});

/** メモリ上の検証用バックエンド（2部署・2文書）。leaky=true で他部署のチャンクを返す不具合を再現 */
function memoryEval(leaky = false) {
  const docs = [
    { source_key: "fx-doc1-alpha.pdf", title: "文書A", department_code: "strategy", chunk_count: 1, content: "架空Aは月100万円→70万円(30%削減)" },
    { source_key: "fx-doc2-beta.pdf", title: "文書B", department_code: "hr", chunk_count: 1, content: "施策X・施策Y・定着プログラム" },
  ];
  const hitOf = (d: (typeof docs)[number], i: number): SearchHit => ({
    chunk_id: `c${i}`,
    document_id: `d${i}`,
    document_title: d.title,
    department_code: d.department_code,
    section_title: "1. 概要",
    content: d.content,
    source_key: d.source_key,
    source_type: "pdf",
    source_url: null,
    page_start: 1,
    page_end: 1,
    customer: null,
    created_year: null,
    confidentiality: null,
    similarity: 0.9 - i * 0.1,
  });
  const allHits = docs.map(hitOf);
  const users = [
    { department: "strategy" as const, userId: "u-s", slackUserId: "U_S" },
    { department: "hr" as const, userId: "u-h", slackUserId: "U_H" },
  ];
  const deptOf = (actorKey: string) => users.find((u) => u.userId === actorKey || u.slackUserId === actorKey)?.department;
  // 利用者の部署のチャンクだけ返す MemoryRagStore（leaky なら全部署を返す）
  const store = new MemoryRagStore();
  store.searchAndLog = async (actor, p) => {
    const dept = deptOf(actor.kind === "web" ? actor.userId : actor.slackUserId);
    if (!dept) return { status: "access_denied", logId: 1, results: [] };
    const results = allHits.filter((h) => (leaky || h.department_code === dept) && h.similarity >= p.threshold);
    store.logs.push({ id: store.logs.length + 1, kind: "search", data: { chunkIds: results.map((h) => h.chunk_id) } });
    return { status: "ok", logId: store.logs.length, results };
  };
  const backend: EvalBackend = {
    searchAllDocuments: async () => allHits.map((h) => ({ ...h })),
    documents: async () => docs.map((d) => ({ source_key: d.source_key, title: d.title, department_code: d.department_code, chunk_count: d.chunk_count })),
    departmentContents: async () => new Map(docs.map((d) => [d.department_code, d.content])),
    visibleDocuments: async (userId) => docs.filter((d) => leaky || d.department_code === deptOf(userId)),
  };
  return { backend, store, users };
}

describe("runEvaluation（メモリ上、外部 API なし）", () => {
  const run = async (leaky: boolean) => {
    const m = memoryEval(leaky);
    const embedder = fakeEmbedder();
    return runEvaluation({
      questions: parseQuestions(CSV),
      backend: m.backend,
      embedder,
      ask: { store: m.store, embedder, claude: echoClaude(), answer: { model: "echo", effort: "medium" }, matchCount: 5, threshold: -1, rateLimit: { perMinute: 1000, perDay: 100000 } },
      users: m.users,
      unregistered: { userId: "nobody", slackUserId: "U_NOBODY" },
      meaningful: { retrieval: true, answers: false },
    });
  };

  it("正しいアクセス制御: Recall・回答の照合・漏洩なし・閲覧範囲・未登録をすべて満たす", async () => {
    const r = await run(false);
    expect(r.retrieval.recallAt5).toBe(1);
    expect(r.answers.rows.find((a) => a.no === 1)?.facts.every((f) => f.found)).toBe(true);
    expect(r.answers.sourcesRate).toBe(1);
    expect(r.leak.rows.length).toBeGreaterThan(0);
    expect(r.leak.probesWithDocuments).toBe(r.leak.rows.length);
    expect(r.leak.pass).toBe(true);
    expect(r.pass).toBe(true);
    const md = renderMarkdown(r, { target: "memory", embedder: "fake", claude: "echo" });
    expect(md).toContain("Recall@5 = 100.0%");
    expect(md).toContain("漏洩 0 件");
  });

  it("他部署のチャンクを返す不具合があれば、情報漏洩として不合格にする", async () => {
    const r = await run(true);
    expect(r.leak.pass).toBe(false);
    expect(r.pass).toBe(false);
    const bad = r.leak.rows.filter((x) => !x.ok);
    expect(bad.some((x) => x.foreignHits > 0 && x.foreignDocsSentToClaude > 0)).toBe(true);
    expect(bad.some((x) => x.leakedFacts.length > 0)).toBe(true); // 回答に他部署の事実が含まれた
    expect(r.leak.visibility.some((v) => !v.ok)).toBe(true);
  });
});
