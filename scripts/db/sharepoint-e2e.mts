// SharePoint 差分取り込み + Cron の受け口の E2E（ローカルの使い捨て Docker DB・疑似 Graph・ダミー Embedding）。
// Microsoft・OpenAI・本番 DB には接続しない。scripts/db/test-sharepoint-local.sh から実行する。
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { handleCronIngest } from "../../src/lib/cron/ingest";
import { fakeEmbedder } from "../../src/lib/embedding";
import { ingestFiles, prepareDocument } from "../../src/lib/ingest/pipeline";
import { formatResults, verifyIngest } from "../../src/lib/ingest/verify";
import { syncSharePoint } from "../../src/lib/sharepoint/sync";
import { makeDocx } from "../../tests/fixtures/make-docx";
import { FakeGraph } from "../../tests/helpers/fake-graph";
import { PgStore } from "./pg-store.mts";
import { PgVerifyReader } from "./pg-verify-reader.mts";

const URL_ = process.env.TEST_DATABASE_URL!;
const SECRET = "local-cron-secret-0123456789";
const DIR = "data/docs";

if (!existsSync(DIR)) {
  console.log("data/docs が無いためスキップ（配布 PDF はローカル専用）");
  process.exit(0);
}

// 配布 PDF を部署ごとに用意（ファイル名・部署は取り込み結果から決め、コードには書かない）
const pdfs = await Promise.all(
  readdirSync(DIR)
    .filter((f) => /\.pdf$/i.test(f))
    .sort()
    .map(async (f) => {
      const data = new Uint8Array(readFileSync(`${DIR}/${f}`));
      const prepared = await prepareDocument(f, data);
      return { file: f, data, dept: prepared.header.departmentCode, prepared };
    }),
);
const byDept = (d: string) => pdfs.find((p) => p.dept === d)!;
// 架空の Word 文書（配布データではない）。内容の変更・新規ファイルの検証に使う
const fictional = (dept: string, body: string) =>
  makeDocx({ title: "架空の報告書", headerLine: `部署: ${dept} / 客先: 架空社 / 作成: 2026年 / 機密度: 社内限`, sections: [{ heading: "1. 概要", paragraphs: [body] }] });
assert.equal(pdfs.length, 4, "data/docs の PDF が4件ではありません");

const store = await PgStore.connect(URL_);
const admin = new pg.Pool({ connectionString: URL_, max: 1 });
const q = async (sql: string, p: unknown[] = []) => (await admin.query(sql, p)).rows;
const graph = new FakeGraph();

let budgetMs: number | undefined;
const cron = (auth: string | null) =>
  handleCronIngest(auth, {
    cronSecret: SECRET,
    missingConfig: () => [],
    budgetMs,
    run: (deadline) => syncSharePoint({ graph, store, embedder: fakeEmbedder(), trigger: "cron", folderPath: "/取り込み", deadline }),
  });

let passed = 0;
async function step(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`✅ ${name}`);
}

try {
  await step("既存のローカル取り込み（ファイル名の source_key）を先に1件作る（Cron の取り込みと混ざらないことの確認用）", async () => {
    const it = byDept("it");
    const r = await ingestFiles([{ name: it.file, data: it.data }], { store, embedder: fakeEmbedder(), trigger: "cli" });
    assert.equal(r.stats.docs_ingested, 1);
  });

  await step("秘密の値が無い・違う Cron 呼び出しは 401 で、取り込みを実行しない", async () => {
    for (const h of [null, "Bearer wrong-secret-0123456789", SECRET]) assert.equal((await cron(h)).status, 401);
    assert.equal((await q("select count(*)::int n from public.ingestion_runs where source = 'sharepoint'"))[0].n, 0);
  });

  await step("初回: 手元から取り込み済みと同じ内容の1件は二重登録せずスキップし、残り3件を取り込む（source_key・出典 URL・更新日時・実行履歴・監査ログ）", async () => {
    pdfs.forEach((p, i) => graph.put(`item-${i + 1}`, p.file, p.data, { folder: i % 2 ? "/取り込み/sub" : "/取り込み" }));
    graph.put("other", "outside.pdf", pdfs[0].data, { folder: "/対象外" });
    const r = await cron(`Bearer ${SECRET}`);
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.listed, r.body.downloaded, r.body.ingested, r.body.skipped, r.body.failed, r.body.unchanged], [4, 4, 3, 1, 0, 0]);
    const docs = await q("select source_key, source_url, source_modified_at, department_code from public.documents where source_key like 'sharepoint:%' order by source_key");
    assert.equal(docs.length, 3);
    assert.ok(docs.every((d) => d.source_url?.startsWith("https://example.sharepoint.com/") && d.source_modified_at));
    assert.deepEqual(docs.map((d) => d.department_code).sort(), pdfs.map((p) => p.dept).filter((d) => d !== "it").sort());
    assert.equal((await q("select count(*)::int n from public.documents where department_code = 'it'"))[0].n, 1, "IT の文書が二重に登録された");
    assert.equal((await q("select count(*)::int n from public.chunks c join public.documents d on d.id = c.document_id where d.source_key like 'sharepoint:%'"))[0].n, 15);
    const run = (await q("select trigger, source, status, docs_ingested, docs_skipped from public.ingestion_runs where source = 'sharepoint'"))[0];
    assert.deepEqual(run, { trigger: "cron", source: "sharepoint", status: "succeeded", docs_ingested: 3, docs_skipped: 1 });
    assert.equal((await q("select count(*)::int n from public.audit_logs where channel = 'cron' and action = 'ingest'"))[0].n, 3);
    const dup = (await q("select metadata from public.audit_logs where channel = 'cron' and action = 'ingest_skip'"))[0].metadata;
    assert.deepEqual([dup.reason, dup.duplicate_of], ["duplicate_content", byDept("it").file]);
    assert.ok(!graph.downloads.includes("other"), "対象フォルダ外のファイルをダウンロードした");
  });

  await step("verify:ingest（読み取り専用）: local は手元の取り込み分だけ、sharepoint は内容で照合して、どちらも全項目成功", async () => {
    const reader = await PgVerifyReader.connect(URL_);
    try {
      const local = await verifyIngest(reader, [byDept("it").prepared], { expectModel: "fake-hash-1536", source: "local" });
      const sp = await verifyIngest(reader, pdfs.filter((p) => p.dept !== "it").map((p) => p.prepared), { expectModel: "fake-hash-1536", source: "sharepoint" });
      for (const [name, r] of [["local", local], ["sharepoint", sp]] as const) {
        const f = formatResults(r);
        assert.equal(f.failed + f.warned, 0, `${name}:\n${f.text}`);
      }
      assert.ok(sp.some((x) => x.id === "C13") && !local.some((x) => x.id === "C13"));
    } finally {
      await reader.close();
    }
  });

  await step("既存のローカル取り込みの文書はそのまま（Cron の取り込みは触れない）", async () => {
    const rows = await q("select source_key from public.documents where source_key not like 'sharepoint:%'");
    assert.deepEqual(rows.map((r) => r.source_key), [byDept("it").file]);
  });

  await step("部署別 RLS: IT の利用者には IT の文書だけ、未認証（anon）には何も見えない", async () => {
    await q("insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000c1', 'it@example.com')");
    await q("insert into public.profiles (user_id, department_code) values ('00000000-0000-0000-0000-0000000000c1', 'it')");
    const c = await admin.connect();
    try {
      await c.query("begin");
      await c.query("set local role authenticated");
      await c.query("select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000c1', true)");
      const visible = (await c.query("select department_code from public.documents")).rows;
      assert.ok(visible.length === 1 && visible.every((r) => r.department_code === "it"), `IT 以外が見える: ${JSON.stringify(visible)}`);
      const chunks = (await c.query("select distinct department_code from public.chunks")).rows;
      assert.deepEqual(chunks.map((r) => r.department_code), ["it"]);
      await c.query("rollback");
      await c.query("begin");
      await c.query("set local role anon");
      // 未認証にはテーブルの参照権限そのものが無い（RLS より手前で拒否される）
      await assert.rejects(c.query("select count(*) from public.documents"), (e: { code?: string }) => e.code === "42501");
      await c.query("rollback");
    } finally {
      c.release();
    }
  });

  await step("2回目: 変更がなければダウンロードも取り込みもしない", async () => {
    graph.downloads = [];
    const r = await cron(`Bearer ${SECRET}`);
    // 重複としてスキップした1件は DB に更新日時が無いため毎回ダウンロードする（Embedding はしない）
    assert.deepEqual([r.status, r.body.unchanged, r.body.downloaded, r.body.ingested, r.body.skipped], [200, 3, 1, 0, 1]);
    assert.deepEqual(graph.downloads, ["item-3"]);
  });

  await step("更新日時だけ変わり内容が同じなら、ダウンロードするが取り込み直さない", async () => {
    graph.put("item-1", pdfs[0].file, pdfs[0].data, { folder: "/取り込み", modified: "2026-12-10T00:00:00Z" });
    const r = await cron(`Bearer ${SECRET}`);
    assert.deepEqual([r.body.downloaded, r.body.ingested, r.body.skipped], [2, 0, 2]);
  });

  await step("内容が変わったら同じ文書を置き換え、部署もチャンクごと追随する", async () => {
    const before = (await q("select id from public.documents where source_key = 'sharepoint:item-1'"))[0].id;
    const newDept = pdfs[0].dept === "sales" ? "hr" : "sales";
    const label = newDept === "sales" ? "営業" : "人事";
    graph.put("item-1", "renamed.docx", await fictional(label, "内容を差し替えた架空の本文です。三十文字を超えるように説明を書いておきます。"), {
      folder: "/取り込み",
      modified: "2026-12-11T00:00:00Z",
    });
    const r = await cron(`Bearer ${SECRET}`);
    assert.equal(r.body.ingested, 1);
    const doc = (await q("select id, department_code, source_type, source_modified_at from public.documents where source_key = 'sharepoint:item-1'"))[0];
    assert.equal(doc.id, before, "同じ文書が置き換わらず別の文書になった");
    assert.equal(doc.department_code, newDept);
    assert.equal(doc.source_type, "docx");
    assert.equal(new Date(doc.source_modified_at).toISOString(), "2026-12-11T00:00:00.000Z");
    const depts = await q("select distinct department_code from public.chunks where document_id = $1", [before]);
    assert.deepEqual(depts.map((x) => x.department_code), [newDept]);
  });

  await step("SharePoint から消えたファイルは件数だけ報告し、DB からは削除しない", async () => {
    graph.remove("item-2");
    const r = await cron(`Bearer ${SECRET}`);
    assert.equal(r.body.missing_in_source, 1);
    assert.equal((await q("select count(*)::int n from public.documents where source_key = 'sharepoint:item-2'"))[0].n, 1);
  });

  await step("時間の予算を使い切っていたら、新しいファイルは取り込まずに次回に持ち越す", async () => {
    graph.put("item-new", "new.docx", await fictional("IT", "新しく追加した架空の本文です。三十文字を超えるように説明を書いておきます。"), {
      folder: "/取り込み",
      modified: "2026-12-12T00:00:00Z",
    });
    budgetMs = 0;
    const r1 = await cron(`Bearer ${SECRET}`);
    assert.deepEqual([r1.status, r1.body.ingested, r1.body.deferred], [200, 0, 2]); // 新しいファイルと、重複の1件の両方を持ち越し
    assert.equal((await q("select count(*)::int n from public.documents where source_key = 'sharepoint:item-new'"))[0].n, 0);
    budgetMs = undefined;
    const r2 = await cron(`Bearer ${SECRET}`);
    assert.deepEqual([r2.body.ingested, r2.body.skipped], [1, 1]);
  });

  await step("実行履歴: Cron の実行はすべて完了し、実行中のまま残っていない", async () => {
    const rows = await q("select status, count(*)::int n from public.ingestion_runs where source = 'sharepoint' group by status");
    assert.deepEqual(rows, [{ status: "succeeded", n: 7 }]);
  });

  console.log(`ALL SHAREPOINT/CRON E2E TESTS PASSED（${passed}件）`);
} finally {
  await store.close();
  await admin.end();
}
