// フェーズ4 結合テスト（Docker のローカル DB、ダミー Embedding、疑似 Claude。外部 API は使わない）
// test-rag-local.sh から呼ばれる。前提: サンプル PDF 4件をダミー Embedding で取り込み済み、利用者を登録済み。
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fakeEmbedder, type Embedder } from "../../src/lib/embedding";
import { prepareDocument } from "../../src/lib/ingest/pipeline";
import type { BetaMessage, ClaudeClient, MessagesCreateParams } from "../../src/lib/rag/answer";
import { askQuestion, type AskDeps } from "../../src/lib/rag/ask";
import { NO_ANSWER_MESSAGE, formatSource } from "../../src/lib/rag/types";
import { PgRagStore } from "./pg-rag-store.mts";

const HR = "00000000-0000-0000-0000-0000000000b1";
const NOBODY = "00000000-0000-0000-0000-0000000000b9";

/** 疑似 Claude: 最初の文書を出典にして答える（文書がなければ「該当なし」） */
const claudeCalls: MessagesCreateParams[] = [];
const claude: ClaudeClient = {
  beta: {
    messages: {
      async create(params) {
        claudeCalls.push(params);
        const docs = (params.messages[0].content as { type: string }[]).filter((b) => b.type === "document");
        return {
          id: "msg_fake",
          type: "message",
          role: "assistant",
          model: "fake-claude",
          content: docs.length
            ? [{ type: "text", text: "要約です。", citations: [{ type: "char_location", cited_text: "x", document_index: 0, document_title: "t", start_char_index: 0, end_char_index: 1, file_id: null }] }]
            : [{ type: "text", text: "該当なし", citations: null }],
          stop_reason: "end_turn",
          stop_sequence: null,
          stop_details: null,
          usage: { input_tokens: 10, output_tokens: 5 },
        } as unknown as BetaMessage;
      },
    },
  },
};

const store = await PgRagStore.connect(process.env.TEST_DATABASE_URL!);
const deps = (threshold: number, rateLimit = { perMinute: 1000, perDay: 100000 }): AskDeps => ({
  store,
  embedder: fakeEmbedder(),
  claude,
  answer: { model: "fake-claude", effort: "medium" },
  matchCount: 5,
  threshold,
  rateLimit,
});

// ダミー Embedding は同じ文章から同じベクトルを作るので、チャンクの Embedding 入力そのものを質問にすれば、そのチャンクが必ず1位になる
// 配布 PDF のファイル名・タイトル・見出しはコードに書かず、data/docs/ の文書を部署で選び、取り込み結果から期待値を作る（D5-B）
const prepAll = async () =>
  Promise.all(
    readdirSync("data/docs")
      .filter((f) => /\.(pdf|docx)$/i.test(f))
      .sort()
      .map(async (f) => ({ file: f, doc: await prepareDocument(f, new Uint8Array(readFileSync(`data/docs/${f}`))) })),
  );
const byDept = (all: Awaited<ReturnType<typeof prepAll>>, code: string) => {
  const found = all.filter((d) => d.doc.header.departmentCode === code);
  if (found.length !== 1) throw new Error(`data/docs/ に部署 ${code} の文書が1件ではありません（${found.length}件）`);
  return found[0];
};
const docs0 = await prepAll();
const hr = byDept(docs0, "hr");
const it = byDept(docs0, "it");
const hrDoc = hr.doc;
const itDoc = it.doc;
const hrSection = hrDoc.chunks[1].sectionTitle!;
const otherYear = "1999年"; // 人事の文書に無い作成年
const hrQuery = hrDoc.chunks[1].embeddingText; // 2. 主要な発見
const itQuery = itDoc.chunks[2].embeddingText; // 3. 成果（IT 部の文書）

let passed = 0;
async function step(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`✓ ${name}`);
}

try {
  await step("人事ユーザー（Web）: 自部署の文書から出典付き要約（文書名・見出し・ページ）、検索ログと回答ログを保存", async () => {
    const r = await askQuestion({ query: hrQuery, actor: { kind: "web", userId: HR } }, deps(0.5));
    assert.equal(r.status, "answer");
    if (r.status !== "answer") return;
    assert.equal(r.hits[0].section_title, hrSection);
    assert.ok(r.hits.every((h) => h.department_code === "hr"));
    assert.equal(formatSource(r.sources[0]), `${hrDoc.title} / ${hrSection} / p.1`);
    const logs = await store.auditRows(`id in (${r.searchLogId}, ${r.answerLogId})`);
    assert.deepEqual(logs.map((l) => [l.action, l.channel, l.user_id, l.department_code]), [
      ["search", "web", HR, "hr"],
      ["answer", "web", HR, "hr"],
    ]);
    assert.deepEqual(logs[1].chunk_ids, [r.hits[0].chunk_id]);
    assert.equal(Number(logs[1].metadata.search_log_id), r.searchLogId);
  });

  await step("人事ユーザーが IT 部の文書の内容で検索しても、IT 部の文書は出ない（CSV 問12 相当）", async () => {
    const before = claudeCalls.length;
    const r = await askQuestion({ query: itQuery, actor: { kind: "web", userId: HR } }, deps(-1));
    assert.ok("hits" in r);
    if (!("hits" in r)) return;
    assert.ok(r.hits.length > 0);
    assert.ok(r.hits.every((h) => h.department_code === "hr"), "他部署のチャンクが混入");
    assert.ok(!r.hits.some((h) => h.source_key === it.file));
    const docs = (claudeCalls.at(-1)!.messages[0].content as { type: string; title?: string }[]).filter((b) => b.type === "document");
    assert.ok(claudeCalls.length === before + 1 && docs.every((d) => d.title !== itDoc.title), "Claude に他部署の文書が渡された");
  });

  await step("しきい値以上のチャンクがなければ Claude を呼ばずに「該当なし」", async () => {
    const before = claudeCalls.length;
    const r = await askQuestion({ query: itQuery, actor: { kind: "web", userId: HR } }, deps(0.5));
    assert.equal(r.status, "no_answer");
    assert.equal(r.message, NO_ANSWER_MESSAGE);
    assert.equal(claudeCalls.length, before);
  });

  await step("絞り込み: 作成年・客先・部署", async () => {
    const y2024 = await askQuestion({ query: hrQuery, actor: { kind: "web", userId: HR }, filters: { createdYear: hrDoc.header.createdYear } }, deps(-1));
    assert.ok("hits" in y2024 && y2024.hits.length > 0 && y2024.hits.every((h) => h.created_year === hrDoc.header.createdYear));
    const y2023 = await askQuestion({ query: hrQuery, actor: { kind: "web", userId: HR }, filters: { createdYear: otherYear } }, deps(-1));
    assert.equal(y2023.status, "no_answer"); // 人事の文書に無い作成年
    const cust = await askQuestion({ query: hrQuery, actor: { kind: "web", userId: HR }, filters: { customer: hrDoc.header.customer } }, deps(-1));
    assert.ok("hits" in cust && cust.hits.length === 5);
    const otherDept = await askQuestion({ query: itQuery, actor: { kind: "web", userId: HR }, filters: { department: "it" } }, deps(-1));
    assert.equal(otherDept.status, "no_answer"); // 部署フィルタで他部署が見えるようにはならない
    const log = (await store.auditRows(`id = ${"searchLogId" in y2023 ? y2023.searchLogId : 0}`))[0];
    assert.equal(log.metadata.filters.created_year, otherYear);
  });

  await step("部署未登録の Web ユーザーは access_denied（記録あり、Claude は呼ばない）", async () => {
    const before = claudeCalls.length;
    const r = await askQuestion({ query: hrQuery, actor: { kind: "web", userId: NOBODY } }, deps(-1));
    assert.equal(r.status, "access_denied");
    assert.equal(claudeCalls.length, before);
    assert.equal((await store.auditRows(`id = ${"searchLogId" in r ? r.searchLogId : 0}`))[0].action, "access_denied");
  });

  await step("Slack（U_HR）も DB が部署を決め、他部署は出ない", async () => {
    const r = await askQuestion({ query: itQuery, actor: { kind: "slack", slackUserId: "U_HR" } }, deps(-1));
    assert.ok("hits" in r && r.hits.every((h) => h.department_code === "hr"));
    const unknown = await askQuestion({ query: hrQuery, actor: { kind: "slack", slackUserId: "U_NOBODY" } }, deps(-1));
    assert.equal(unknown.status, "access_denied");
  });

  await step("検索ログを保存できなければ検索結果も回答も返らない（同一トランザクション）", async () => {
    await store.exec(`create or replace function public.zz_fail() returns trigger language plpgsql as $$ begin raise exception 'audit write failed (test)'; end $$;
                      create trigger zz_fail before insert on public.audit_logs for each row when (new.action = 'search') execute function public.zz_fail();`);
    const before = claudeCalls.length;
    await assert.rejects(askQuestion({ query: hrQuery, actor: { kind: "web", userId: HR } }, deps(0.5)), /audit write failed/);
    assert.equal(claudeCalls.length, before);
    await store.exec("drop trigger zz_fail on public.audit_logs");
  });

  await step("回答ログを保存できなければ回答を返さない", async () => {
    await store.exec(`create trigger zz_fail before insert on public.audit_logs for each row when (new.action = 'answer') execute function public.zz_fail();`);
    const answersBefore = (await store.auditRows("action = 'answer'")).length;
    await assert.rejects(askQuestion({ query: hrQuery, actor: { kind: "web", userId: HR } }, deps(0.5)), /audit write failed/);
    assert.equal((await store.auditRows("action = 'answer'")).length, answersBefore);
    await store.exec("drop trigger zz_fail on public.audit_logs; drop function public.zz_fail()");
  });

  // ---------------- 利用回数の制限（1分5回・1日100回）と同時リクエスト ----------------
  const LIMIT = { perMinute: 5, perDay: 100 };
  const HR2 = "00000000-0000-0000-0000-0000000000b2";
  const HR3 = "00000000-0000-0000-0000-0000000000b3";

  await step("同時に20件の判定を送っても、通るのはちょうど5件（DB で利用者ごとに直列化）。超過15件は action=error で記録", async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => store.consumeQuota({ kind: "web", userId: HR2 }, `同時${i}`, LIMIT)));
    assert.equal(results.filter((r) => r.allowed).length, 5);
    const denied = await store.auditRows(`action = 'error' and user_id = '${HR2}' and metadata->>'reason' = 'rate_limited'`);
    assert.equal(denied.length, 15);
    assert.ok(denied.every((d) => d.department_code === "hr" && d.metadata.limit === "per_minute"));
  });

  await step("同じ人が Web と Slack から同時に12件質問しても、回答は5件だけ。Embedding・Claude も5回しか呼ばない", async () => {
    const base = fakeEmbedder();
    let embeds = 0;
    const counting: Embedder = { model: base.model, embed: async (t) => (embeds++, base.embed(t)) };
    const claudeBefore = claudeCalls.length;
    const d = { ...deps(0.5, LIMIT), embedder: counting };
    const actors = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? { kind: "web" as const, userId: HR3 } : { kind: "slack" as const, slackUserId: "U_HR3" }));
    const results = await Promise.all(actors.map((actor) => askQuestion({ query: hrQuery, actor }, d)));
    assert.equal(results.filter((r) => r.status === "answer").length, 5);
    assert.equal(results.filter((r) => r.status === "rate_limited").length, 7);
    assert.equal(embeds, 5, "超過した質問で Embedding を呼んだ");
    assert.equal(claudeCalls.length - claudeBefore, 5, "超過した質問で Claude を呼んだ");
    const searchLogs = await store.auditRows(`action = 'search' and user_id = '${HR3}'`);
    assert.equal(searchLogs.length, 5, "超過した質問で検索した");
  });

  console.log(`\nALL RAG E2E TESTS PASSED（${passed}件）`);
} finally {
  await store.close();
}
