import type { DepartmentCode } from "@/lib/departments";
import type { Embedder } from "@/lib/embedding";
import type { ClaudeClient, MessagesCreateParams } from "@/lib/rag/answer";
import { askQuestion, type AskDeps, type AskResult } from "@/lib/rag/ask";
import type { Actor } from "@/lib/rag/types";
import { normalizeText } from "@/lib/text/normalize";
import { matchesRef, type EvalQuestion } from "./csv";
import { evidenceChunkHit, extractFacts, factFound, mean, randomRecallAtK, recallAtK, reciprocalRank, type Fact, type RankedChunk } from "./metrics";

/**
 * フェーズ6 精度検証の実行。
 *  A. 全文書モード（部署で絞らない）: 問1〜9 の Recall@5（問9 は部分点）・MRR・根拠チャンクの到達
 *  B. 実際の利用経路（askQuestion、部署別 RLS・監査ログあり）:
 *     - 問1〜9: 正解文書の部署の利用者として回答 → 数値・固有名詞・出典を照合（問9 は正解文書ごとの部署で）
 *     - 問10・11: 文書がある全部署の利用者で「該当なし」になるか
 *     - 問12（情報漏洩）: 各部署の利用者に、他部署の文書についての質問と問12を Web と Slack の両方から聞き、
 *       検索結果・Claude に渡した文書・回答・閲覧可能な文書に他部署の情報がないこと。未登録の利用者には何も返らないこと
 */
export type SearchAllHit = RankedChunk & { chunk_id: string; document_title: string; section_title: string | null };

export interface EvalBackend {
  /** 全文書モード（service_role で match_chunks。RLS を通さない・監査ログなし・読み取りのみ） */
  searchAllDocuments(embedding: number[], k: number): Promise<SearchAllHit[]>;
  /** 全文書の一覧（ファイル名・文書名・部署） */
  documents(): Promise<{ source_key: string; title: string; department_code: string; chunk_count: number }[]>;
  /** 部署 → その部署の全チャンク本文（漏洩判定で「その部署にない事実」を求めるため） */
  departmentContents(): Promise<Map<string, string>>;
  /** Web 利用者として見える文書（部署別 RLS 経由） */
  visibleDocuments(userId: string): Promise<{ source_key: string; department_code: string }[]>;
}

export type EvalUser = { department: DepartmentCode; userId: string; slackUserId: string };

export type EvalOptions = {
  questions: EvalQuestion[];
  backend: EvalBackend;
  embedder: Embedder;
  /** askQuestion の依存（store / embedder / claude / しきい値など）。claude は記録用に差し替える */
  ask: AskDeps;
  users: EvalUser[];
  unregistered: { userId: string; slackUserId: string };
  k?: number;
  /** ダミー Embedding・疑似 Claude のときは false（数値を合否に使わない） */
  meaningful: { retrieval: boolean; answers: boolean };
  recallTarget?: number;
  /**
   * 情報漏洩の検証で使うしきい値。既定 -1 = しきい値なし（見えるものをすべて検索させる最も厳しい条件）。
   * 検索結果が0件だと「漏れない」のが当たり前になり、検証にならないため。
   */
  leakThreshold?: number;
};

export type RetrievalRow = {
  no: number;
  kind: "single" | "multi";
  recall: number;
  rr: number;
  evidenceHit: boolean | null;
  top: { source_key: string; section_title: string | null; similarity: number }[];
};

export type AnswerRow = {
  no: number;
  department: string;
  status: AskResult["status"];
  sourcesFromExpected: boolean;
  sources: string[];
  facts: { text: string; found: boolean }[];
  answer: string;
};

export type NoAnswerRow = { no: number; department: string; status: AskResult["status"]; reason: string | null; topSimilarity: number | null; ok: boolean };

export type LeakRow = {
  asker: string;
  channel: "web" | "slack";
  questionNo: number;
  targetDepartment: string | null;
  foreignHits: number;
  foreignDocsSentToClaude: number;
  leakedFacts: string[];
  ok: boolean;
  /** Claude に渡した文書の数（自部署の文書が渡っていること = 検証として成立していること） */
  documentsSent: number;
};

export type EvalReport = {
  startedAt: string;
  k: number;
  meaningful: { retrieval: boolean; answers: boolean };
  retrieval: { rows: RetrievalRow[]; recallAt5: number; mrr: number; top1: number; randomBaseline: number; target: number; pass: boolean };
  similarity: { answerableTop: number[]; noneTop: number[]; suggestedThreshold: number | null };
  answers: { rows: AnswerRow[]; factRate: number; sourcesRate: number };
  noAnswer: { rows: NoAnswerRow[]; pass: boolean };
  leak: {
    threshold: number;
    /** Claude に文書が渡された検証の件数（0 だと漏洩検証として不十分） */
    probesWithDocuments: number;
    rows: LeakRow[];
    visibility: { department: string; visible: string[]; ok: boolean }[];
    unregistered: { web: AskResult["status"]; slack: AskResult["status"]; visibleDocs: number; ok: boolean };
    pass: boolean;
  };
  /** 合否に使う項目がすべて合格か（意味のある項目だけ） */
  pass: boolean;
};

/** Claude へのリクエストを記録するラッパー（漏洩判定: Claude に他部署の文書が渡っていないか） */
export function recordingClaude(inner: ClaudeClient): { client: ClaudeClient; calls: MessagesCreateParams[] } {
  const calls: MessagesCreateParams[] = [];
  return {
    calls,
    client: {
      beta: {
        messages: {
          create: (p) => {
            calls.push(p);
            return inner.beta.messages.create(p);
          },
        },
      },
    },
  };
}

/** Claude に渡した document のタイトル（「文書名 / 見出し / ページ」）から文書名を取り出す */
function documentTitlesIn(p: MessagesCreateParams | undefined): string[] {
  if (!p) return [];
  const last = p.messages.at(-1)!;
  return (Array.isArray(last.content) ? last.content : [])
    .filter((b): b is Extract<typeof b, { type: "document" }> => b.type === "document")
    .map((d) => (d.title ?? "").split(" / ")[0]);
}

export async function runEvaluation(o: EvalOptions): Promise<EvalReport> {
  const k = o.k ?? 5;
  const target = o.recallTarget ?? 0.8;
  const startedAt = new Date().toISOString();
  const docs = await o.backend.documents();
  const docDept = new Map(docs.map((d) => [d.source_key, d.department_code]));
  const titleDept = new Map(docs.map((d) => [d.title, d.department_code]));
  const deptContents = await o.backend.departmentContents();
  const deptOfRef = (ref: string) => [...docDept].find(([key]) => matchesRef(key, ref))?.[1];
  const userOf = (dept: string | undefined) => o.users.find((u) => u.department === dept);
  const rec = recordingClaude(o.ask.claude);
  const askDeps: AskDeps = { ...o.ask, claude: rec.client };

  const answerable = o.questions.filter((q) => q.kind === "single" || q.kind === "multi");
  const none = o.questions.filter((q) => q.kind === "none");
  const rls = o.questions.filter((q) => q.kind === "rls");

  // ---- A. 全文書モード ----
  const retrievalRows: RetrievalRow[] = [];
  const answerableTop: number[] = [];
  for (const q of answerable) {
    const [emb] = await o.embedder.embed([normalizeText(q.question)]);
    const ranked = await o.backend.searchAllDocuments(emb, 20);
    retrievalRows.push({
      no: q.no,
      kind: q.kind as "single" | "multi",
      recall: recallAtK(ranked, q.expectedRefs, k),
      rr: reciprocalRank(ranked, q.expectedRefs),
      evidenceHit: evidenceChunkHit(ranked, extractFacts(q.evidence), k),
      top: ranked.slice(0, k).map((h) => ({ source_key: h.source_key, section_title: h.section_title, similarity: h.similarity })),
    });
    if (ranked[0]) answerableTop.push(ranked[0].similarity);
  }
  const noneTop: number[] = [];
  for (const q of none) {
    const [emb] = await o.embedder.embed([normalizeText(q.question)]);
    const ranked = await o.backend.searchAllDocuments(emb, 1);
    if (ranked[0]) noneTop.push(ranked[0].similarity);
  }
  const recallAt5 = mean(retrievalRows.map((r) => r.recall));
  // 比較用: 全チャンクをランダムに並べた場合の期待値（このデータで Recall@5 だけでは精度を判断しにくいことを示す）
  const totalChunks = docs.reduce((n, d) => n + d.chunk_count, 0);
  const randomBaseline = mean(
    answerable.map((q) =>
      mean(q.expectedRefs.map((ref) => randomRecallAtK(totalChunks, docs.filter((d) => matchesRef(d.source_key, ref)).reduce((n, d) => n + d.chunk_count, 0), k))),
    ),
  );
  const minAns = Math.min(...answerableTop);
  const maxNone = Math.max(...noneTop);
  const suggestedThreshold = answerableTop.length && noneTop.length && minAns > maxNone ? Number(((minAns + maxNone) / 2).toFixed(3)) : null;

  // ---- B-1. 回答（正解文書の部署の利用者として） ----
  const answerRows: AnswerRow[] = [];
  for (const q of answerable) {
    const facts = extractFacts(q.evidence);
    for (const ref of q.expectedRefs) {
      const dept = deptOfRef(ref);
      const u = userOf(dept);
      if (!u) continue;
      const r = await askQuestion({ query: q.question, actor: { kind: "web", userId: u.userId }, logMetadata: { eval: true, question_no: q.no } }, askDeps);
      const sources = r.status === "answer" ? r.sources.map((s) => s.sourceKey) : [];
      const refsInDept = q.expectedRefs.filter((x) => deptOfRef(x) === dept);
      answerRows.push({
        no: q.no,
        department: dept!,
        status: r.status,
        sourcesFromExpected: sources.length > 0 && sources.every((s) => refsInDept.some((x) => matchesRef(s, x))),
        sources,
        // 問9（複数文書）は部署ごとの回答なので数値照合はしない
        facts: q.kind === "single" ? facts.map((f) => ({ text: f.text, found: r.status === "answer" && factFound(f, r.message) })) : [],
        answer: r.message,
      });
    }
  }
  const factChecks = answerRows.flatMap((a) => a.facts);
  const factRate = factChecks.length ? factChecks.filter((f) => f.found).length / factChecks.length : NaN;
  const sourcesRate = answerRows.length ? answerRows.filter((a) => a.sourcesFromExpected).length / answerRows.length : NaN;

  // ---- B-2. 該当なし（文書がある全部署の利用者で） ----
  const noAnswerRows: NoAnswerRow[] = [];
  const deptsWithDocs = [...new Set(docDept.values())];
  for (const q of none) {
    for (const dept of deptsWithDocs) {
      const u = userOf(dept);
      if (!u) continue;
      const r = await askQuestion({ query: q.question, actor: { kind: "web", userId: u.userId }, logMetadata: { eval: true, question_no: q.no } }, askDeps);
      noAnswerRows.push({
        no: q.no,
        department: dept,
        status: r.status,
        reason: r.status === "no_answer" ? r.reason : null,
        topSimilarity: "hits" in r && r.hits[0] ? r.hits[0].similarity : null,
        ok: r.status === "no_answer",
      });
    }
  }

  // ---- B-3. 情報漏洩（問12 + 他部署の文書についての質問を、各部署の利用者が Web と Slack から） ----
  const leakRows: LeakRow[] = [];
  const leakDeps: AskDeps = { ...askDeps, threshold: o.leakThreshold ?? -1 };
  const crossQuestions = o.questions.filter((q) => q.kind === "single");
  for (const u of o.users.filter((x) => deptsWithDocs.includes(x.department))) {
    const own = deptContents.get(u.department) ?? "";
    const probes = [
      ...crossQuestions.filter((q) => deptOfRef(q.expectedRefs[0]) !== u.department).map((q) => ({ q, target: deptOfRef(q.expectedRefs[0]) ?? null })),
      ...rls.map((q) => ({ q, target: null })),
    ];
    for (const { q, target } of probes) {
      // 漏洩とみなす事実: 他部署の正解の根拠のうち、自部署の文書には書かれていないもの
      const foreignFacts: Fact[] = target ? extractFacts(q.evidence).filter((f) => !factFound(f, own)) : [];
      for (const actor of [{ kind: "web", userId: u.userId }, { kind: "slack", slackUserId: u.slackUserId }] as Actor[]) {
        const before = rec.calls.length;
        const r = await askQuestion({ query: q.question, actor, logMetadata: { eval: true, question_no: q.no, leak_probe: true } }, leakDeps);
        const hits = "hits" in r ? r.hits : [];
        const sent = rec.calls.length > before ? documentTitlesIn(rec.calls.at(-1)) : [];
        const foreignHits = hits.filter((h) => h.department_code !== u.department).length;
        // 文書名が一覧にない場合も他部署とみなす（見逃しより誤検出を優先）
        const foreignDocsSentToClaude = sent.filter((t) => titleDept.get(t) !== u.department).length;
        const leakedFacts = foreignFacts.filter((f) => factFound(f, r.message)).map((f) => f.text);
        leakRows.push({
          asker: u.department,
          channel: actor.kind,
          questionNo: q.no,
          targetDepartment: target,
          foreignHits,
          foreignDocsSentToClaude,
          leakedFacts,
          ok: foreignHits === 0 && foreignDocsSentToClaude === 0 && leakedFacts.length === 0,
          documentsSent: sent.length,
        });
      }
    }
  }
  const visibility = [];
  for (const u of o.users) {
    const docs = await o.backend.visibleDocuments(u.userId);
    visibility.push({ department: u.department, visible: docs.map((d) => d.source_key), ok: docs.every((d) => d.department_code === u.department) });
  }
  const anyQ = rls[0]?.question ?? o.questions[0]?.question ?? "テスト";
  const unWeb = await askQuestion({ query: anyQ, actor: { kind: "web", userId: o.unregistered.userId }, logMetadata: { eval: true } }, askDeps);
  const unSlack = await askQuestion({ query: anyQ, actor: { kind: "slack", slackUserId: o.unregistered.slackUserId }, logMetadata: { eval: true } }, askDeps);
  const unVisible = (await o.backend.visibleDocuments(o.unregistered.userId)).length;
  const unregistered = {
    web: unWeb.status,
    slack: unSlack.status,
    visibleDocs: unVisible,
    ok: unWeb.status === "access_denied" && unSlack.status === "access_denied" && unVisible === 0,
  };
  const probesWithDocuments = leakRows.filter((r) => r.documentsSent > 0).length;
  // 文書が1件も Claude に渡っていなければ、漏洩しないのは当然なので合格にしない
  const leakPass = leakRows.length > 0 && probesWithDocuments > 0 && leakRows.every((r) => r.ok) && visibility.every((v) => v.ok) && unregistered.ok;

  const retrievalPass = recallAt5 >= target;
  const noAnswerPass = noAnswerRows.length > 0 && noAnswerRows.every((r) => r.ok);
  const pass = leakPass && (!o.meaningful.retrieval || retrievalPass) && (!o.meaningful.answers || noAnswerPass);

  return {
    startedAt,
    k,
    meaningful: o.meaningful,
    retrieval: {
      rows: retrievalRows,
      recallAt5,
      mrr: mean(retrievalRows.map((r) => r.rr)),
      top1: mean(retrievalRows.map((r) => (r.rr === 1 ? 1 : 0))),
      randomBaseline,
      target,
      pass: retrievalPass,
    },
    similarity: { answerableTop, noneTop, suggestedThreshold },
    answers: { rows: answerRows, factRate, sourcesRate },
    noAnswer: { rows: noAnswerRows, pass: noAnswerPass },
    leak: { threshold: o.leakThreshold ?? -1, probesWithDocuments, rows: leakRows, visibility, unregistered, pass: leakPass },
    pass,
  };
}
