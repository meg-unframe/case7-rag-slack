// フェーズ5 結合テスト（Docker のローカル DB、疑似 Slack、疑似 Claude、ダミー Embedding。外部 API は使わない）
// 署名付きリクエスト → ACK → 応答後の処理 → 0004/0005 の RPC → 監査ログ・会話履歴 までを通す。
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { fakeEmbedder } from "../../src/lib/embedding";
import { prepareDocument } from "../../src/lib/ingest/pipeline";
import type { BetaMessage, ClaudeClient } from "../../src/lib/rag/answer";
import type { AskDeps } from "../../src/lib/rag/ask";
import { CHANNEL_DONE, INTERRUPTED_MESSAGE } from "../../src/lib/slack/format";
import { handleSlackRequest } from "../../src/lib/slack/handle";
import { processSlackEvent } from "../../src/lib/slack/process";
import { signSlackRequest } from "../../src/lib/slack/verify";
import { FakeSlack } from "../../tests/helpers/fake-slack";
import { PgRagStore } from "./pg-rag-store.mts";
import { PgSlackStore } from "./pg-slack-store.mts";

const URL_ = process.env.TEST_DATABASE_URL!;
const SECRET = "local-test-signing-secret";

const claude: ClaudeClient = {
  beta: {
    messages: {
      async create(params) {
        const docs = (params.messages.at(-1)!.content as { type: string }[]).filter((b) => b.type === "document");
        return {
          id: "m",
          type: "message",
          role: "assistant",
          model: "fake-claude",
          content: docs.length
            ? [{ type: "text", text: "要約です。", citations: [{ type: "char_location", cited_text: "x", document_index: 0, document_title: "t", start_char_index: 0, end_char_index: 1, file_id: null }] }]
            : [{ type: "text", text: "該当なし", citations: null }],
          stop_reason: "end_turn",
          stop_sequence: null,
          stop_details: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        } as unknown as BetaMessage;
      },
    },
  },
};

const rag = await PgRagStore.connect(URL_);
const store = await PgSlackStore.connect(URL_);
const admin = new pg.Pool({ connectionString: URL_, max: 1 });
const slack = new FakeSlack();
const askDeps = (threshold: number): AskDeps => ({
  store: rag,
  embedder: fakeEmbedder(),
  claude,
  answer: { model: "fake-claude", effort: "medium" },
  matchCount: 5,
  threshold,
  rateLimit: { perMinute: 1000, perDay: 100000 }, // このテストでは制限に掛からない値（制限自体は rag-e2e で検証）
});
let threshold = 0.5;

const pending: Promise<unknown>[] = [];
async function send(body: unknown, opts: { secret?: string } = {}) {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const headers = new Headers({ "x-slack-request-timestamp": ts, "x-slack-signature": signSlackRequest(opts.secret ?? SECRET, ts, raw) });
  const started = performance.now();
  const r = await handleSlackRequest(
    { rawBody: raw, headers },
    {
      signingSecret: SECRET,
      store,
      schedule: (t) => void pending.push(t()), // after() の代わり: 応答後に実行
      process: async (e) => void (await processSlackEvent(e, { slack, store, ask: () => askDeps(threshold) })),
    },
  );
  const ackMs = performance.now() - started;
  await Promise.all(pending.splice(0));
  return { ...r, ackMs };
}

const evt = (id: string, e: Record<string, unknown>) => ({ type: "event_callback", event_id: id, authorizations: [{ user_id: "UBOT" }], event: e });
const dm = (id: string, user: string, ts: string, text: string, thread_ts?: string) => evt(id, { type: "message", channel_type: "im", channel: `D-${user}`, user, ts, text, thread_ts });
const mention = (id: string, user: string, channel: string, ts: string, text: string, thread_ts?: string) =>
  evt(id, { type: "app_mention", channel, user, ts, text: `<@UBOT> ${text}`, thread_ts });
const q = async (sql: string, p: unknown[] = []) => (await admin.query(sql, p)).rows;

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
const hrDoc = byDept(docs0, "hr").doc;
const hrSection = hrDoc.chunks[1].sectionTitle!;
const hrQ = hrDoc.chunks[1].embeddingText;
const itQ = byDept(docs0, "it").doc.chunks[2].embeddingText;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

let passed = 0;
async function step(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`✓ ${name}`);
}

try {
  await step("DM: 3秒以内に ACK、進捗 → 出典付き回答に書き換え、監査ログ（イベント ID 付き）・会話履歴を保存", async () => {
    const r = await send(dm("EvA", "U_HR", "1000.1", hrQ));
    assert.equal(r.status, 200);
    assert.ok(r.ackMs < 3000, `ACK ${r.ackMs}ms`);
    const shown = slack.visibleIn("D-U_HR");
    assert.match(shown[0], /要約です。\[1\]/);
    assert.match(shown[0], new RegExp(escapeRe(`${hrDoc.title} / ${hrSection} / p.1`)));
    const ev = (await q("select * from public.slack_events where event_id = 'EvA'"))[0];
    assert.equal(ev.status, "done");
    const logs = await q("select action, slack_user_id, department_code, metadata from public.audit_logs where metadata->>'event_id' = 'EvA' order by id");
    assert.deepEqual(logs.map((l) => [l.action, l.slack_user_id, l.department_code]), [
      ["search", "U_HR", "hr"],
      ["answer", "U_HR", "hr"],
    ]);
    assert.equal((await q("select count(*)::int n from public.slack_thread_messages where thread_ts = '1000.1'"))[0].n, 2);
  });

  await step("イベント記録に本文を保存しない（slack_events のどの列にも質問文がない）", async () => {
    const rows = await q("select to_jsonb(e)::text t from public.slack_events e");
    assert.ok(rows.length > 0 && rows.every((r) => !r.t.includes(hrSection) && !r.t.includes(hrDoc.title)));
    assert.ok((await q("select payload from public.slack_events")).every((r) => JSON.stringify(r.payload) === "{}"));
  });

  await step("Slack の再送（同じ event_id）は処理しない（監査ログ・投稿が増えない）", async () => {
    const before = (await q("select count(*)::int n from public.audit_logs"))[0].n;
    const posts = slack.posts.length;
    const r = await send(dm("EvA", "U_HR", "1000.1", hrQ));
    assert.equal(r.body, "duplicate");
    assert.equal((await q("select count(*)::int n from public.audit_logs"))[0].n, before);
    assert.equal(slack.posts.length, posts);
  });

  await step("チャンネルのメンション: チャンネルには進捗のみ、回答は DM。IT の内容で聞いても人事の文書しか使わない", async () => {
    threshold = -1;
    await send(mention("EvB", "U_HR", "C-ALL", "2000.1", itQ));
    assert.deepEqual(slack.visibleIn("C-ALL"), [CHANNEL_DONE]);
    const ans = (await q("select chunk_ids::text[] c from public.audit_logs where action = 'answer' and metadata->>'event_id' = 'EvB'"))[0];
    const depts = await q("select distinct department_code from public.chunks where id = any($1::uuid[])", [ans.c]);
    assert.deepEqual(depts.map((d) => d.department_code), ["hr"]);
    const search = (await q("select chunk_ids::text[] c from public.audit_logs where action = 'search' and metadata->>'event_id' = 'EvB'"))[0];
    assert.equal((await q("select count(*)::int n from public.chunks where id = any($1::uuid[]) and department_code <> 'hr'", [search.c]))[0].n, 0);
  });

  await step("スレッドの追加質問は直前の質問と結合して検索し、記録には今回の質問を残す", async () => {
    await send(mention("EvC", "U_HR", "C-ALL", "2001.1", "コストは？", "2000.1"));
    const log = (await q("select query, metadata from public.audit_logs where action = 'search' and metadata->>'event_id' = 'EvC'"))[0];
    assert.equal(log.query, "コストは?");
    assert.ok(String(log.metadata.retrieval_query).endsWith("\nコストは?"));
    assert.equal((await q("select count(*)::int n from public.slack_thread_messages where channel_id = 'C-ALL' and thread_ts = '2000.1' and slack_user_id = 'U_HR'"))[0].n, 4);
  });

  await step("未登録の Slack ユーザーは DM で登録依頼（access_denied を記録）", async () => {
    await send(dm("EvD", "U_NEW", "3000.1", "質問"));
    assert.match(slack.visibleIn("D-U_NEW")[0], /部署が登録されていない/);
    assert.equal((await q("select action from public.audit_logs where metadata->>'event_id' = 'EvD'"))[0].action, "access_denied");
  });

  await step("署名が不正なリクエストは 401（記録しない）", async () => {
    const r = await send(dm("EvBad", "U_HR", "4000.1", "x"), { secret: "wrong" });
    assert.equal(r.status, 401);
    assert.equal((await q("select count(*)::int n from public.slack_events where event_id = 'EvBad'"))[0].n, 0);
  });

  await step("回答ログを保存できなければ回答を送らず、イベントは error", async () => {
    threshold = 0.5;
    await q(`create or replace function public.zz_fail() returns trigger language plpgsql as $$ begin raise exception 'audit write failed (test)'; end $$;
             create trigger zz_fail before insert on public.audit_logs for each row when (new.action = 'answer') execute function public.zz_fail();`);
    await send(dm("EvE", "U_HR", "5000.1", hrQ));
    const shown = slack.visibleIn("D-U_HR").at(-1)!;
    assert.doesNotMatch(shown, /要約です/);
    assert.match(shown, /回答を生成できませんでした/);
    assert.equal((await q("select status from public.slack_events where event_id = 'EvE'"))[0].status, "error");
    await q("drop trigger zz_fail on public.audit_logs; drop function public.zz_fail()");
  });

  await step("異常終了で止まったイベントは次の処理時に error にし、利用者へ DM で再質問を依頼", async () => {
    await q(`insert into public.slack_events (event_id, event_type, channel_id, channel_type, message_ts, thread_ts, slack_user_id, status, updated_at)
             values ('EvStuck', 'app_mention', 'C-ALL', 'channel', '6000.1', '6000.1', 'U_IT', 'processing', now() - interval '30 minutes')`);
    await send(dm("EvF", "U_HR", "7000.1", hrQ));
    const ev = (await q("select status, notified_at from public.slack_events where event_id = 'EvStuck'"))[0];
    assert.equal(ev.status, "error");
    assert.ok(ev.notified_at);
    assert.deepEqual(slack.visibleIn("D-U_IT"), [INTERRUPTED_MESSAGE]);
  });

  console.log(`\nALL SLACK E2E TESTS PASSED（${passed}件）`);
} finally {
  await Promise.all([rag.close(), store.close(), admin.end()]);
}
