// フェーズ6 精度検証
//
//   段階A（外部 API なし）: npm run eval:local
//       Docker のローカル DB・ダミー Embedding・疑似 Claude。Recall@5 / 該当なしの数値は参考（合否に使わない）。
//       情報漏洩（問12）は Embedding に依存しないため合否判定する。
//   段階B（要承認・外部 API 利用）: --embedder openai / --claude real と --confirm-api を指定（ローカル DB のまま）
//
// レポートは reports/（Git 管理外）に Markdown と JSON で保存。認証情報は出力しない。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import type { DepartmentCode } from "../src/lib/departments";
import { fakeEmbedder, openAIEmbedder, type Embedder } from "../src/lib/embedding";
import { env } from "../src/lib/env";
import { parseQuestions } from "../src/lib/eval/csv";
import { echoClaude } from "../src/lib/eval/echo-claude";
import { renderMarkdown } from "../src/lib/eval/report";
import { runEvaluation, type EvalUser } from "../src/lib/eval/run";
import type { ClaudeClient } from "../src/lib/rag/answer";
import { PgEvalBackend } from "./db/pg-eval-backend.mts";
import { PgRagStore } from "./db/pg-rag-store.mts";

const { values } = parseArgs({
  options: {
    target: { type: "string", default: "local" },
    embedder: { type: "string", default: "fake" },
    claude: { type: "string", default: "echo" },
    "confirm-api": { type: "boolean", default: false },
    csv: { type: "string", default: "data/case7-test-questions.csv" },
    threshold: { type: "string" },
    out: { type: "string", default: "reports" },
  },
});

if (values.target !== "local") {
  console.error("現在は --target local のみ対応（本番での検証は段階B5 で承認後に追加）");
  process.exit(1);
}
const usesApi = values.embedder === "openai" || values.claude === "real";
if (usesApi && !values["confirm-api"]) {
  console.error("外部 API（OpenAI / Anthropic）を使うには --confirm-api が必要です");
  process.exit(1);
}
const url = process.env.TEST_DATABASE_URL;
if (!url || !/@(localhost|127\.0\.0\.1):/.test(url)) {
  console.error("localhost を指す TEST_DATABASE_URL が必要です");
  process.exit(1);
}

// eval-local.sh で登録する部署別のテスト利用者（架空）
const users: EvalUser[] = (["strategy", "operations", "it", "hr", "sales", "administration"] as DepartmentCode[]).map((department, i) => ({
  department,
  userId: `00000000-0000-0000-0000-0000000e000${i + 1}`,
  slackUserId: `U_EVAL_${department.toUpperCase()}`,
}));

const embedder: Embedder = values.embedder === "openai" ? openAIEmbedder() : fakeEmbedder();
const claude: ClaudeClient = values.claude === "real" ? (new Anthropic({ apiKey: env("claude").ANTHROPIC_API_KEY }) as unknown as ClaudeClient) : echoClaude();
const threshold = values.threshold !== undefined ? Number(values.threshold) : env("rag").RAG_MATCH_THRESHOLD;

const store = await PgRagStore.connect(url);
const backend = await PgEvalBackend.connect(url);
try {
  const questions = parseQuestions(readFileSync(values.csv, "utf8"));
  const report = await runEvaluation({
    questions,
    backend,
    embedder,
    ask: {
      store,
      embedder,
      claude,
      // 疑似 Claude のときは Anthropic の設定（API キー）を要求しない
      answer: values.claude === "real" ? { model: env("claude").CLAUDE_MODEL, effort: env("claude").RAG_CLAUDE_EFFORT } : { model: "echo-claude", effort: "medium" },
      matchCount: 5,
      threshold,
      // 評価は1人で多数の質問を流すため、利用回数の制限は実質無効にする（ローカル DB のみ）
      rateLimit: { perMinute: 1_000_000, perDay: 1_000_000 },
    },
    users,
    unregistered: { userId: "00000000-0000-0000-0000-0000000e0099", slackUserId: "U_EVAL_UNREGISTERED" },
    meaningful: { retrieval: values.embedder === "openai", answers: values.embedder === "openai" && values.claude === "real" },
  });
  const meta = { target: values.target!, embedder: embedder.model, claude: values.claude! };
  const md = renderMarkdown(report, meta);
  mkdirSync(values.out!, { recursive: true });
  const stamp = report.startedAt.replace(/[:.]/g, "-");
  writeFileSync(`${values.out}/eval-${stamp}.md`, md);
  writeFileSync(`${values.out}/eval-${stamp}.json`, JSON.stringify({ meta, ...report }, null, 2));

  console.log(`Recall@5（全文書）: ${(report.retrieval.recallAt5 * 100).toFixed(1)}%${report.meaningful.retrieval ? "" : "（参考）"}`);
  console.log(`該当なし: ${report.noAnswer.rows.filter((r) => r.ok).length}/${report.noAnswer.rows.length}${report.meaningful.answers ? "" : "（参考）"}`);
  console.log(`情報漏洩: ${report.leak.rows.filter((r) => !r.ok).length} 件 / ${report.leak.rows.length} 件、閲覧範囲 ${report.leak.visibility.every((v) => v.ok) ? "OK" : "NG"}、未登録 ${report.leak.unregistered.ok ? "OK" : "NG"}`);
  console.log(`総合判定: ${report.pass ? "合格" : "不合格"}`);
  console.log(`レポート: ${values.out}/eval-${stamp}.md`);
  process.exitCode = report.pass ? 0 : 1;
} finally {
  await Promise.all([store.close(), backend.close()]);
}
