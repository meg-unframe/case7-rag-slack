// 文書取り込み CLI
//
//   npm run ingest:dry -- data/docs                         抽出・チャンキング結果を表示（API・DB なし）
//   npm run ingest -- --target local --fake-embeddings data/docs
//                                                           Docker のローカル DB へ（TEST_DATABASE_URL）
//   npm run ingest -- --target prod --confirm-prod data/docs
//                                                           本番 Supabase へ（実 Embedding。要承認）
//
// オプション:
//   --department <code>  部署を明示指定（文書内の記載と食い違えば停止）
//   --force              内容に変更がなくても再取り込み
//   --concurrency <n>    同時に処理する文書数（既定 5 = 教材の同時5リクエスト、1〜5）
//
// 途中で止まった場合は同じコマンドを再実行すれば、完了済みの文書はスキップされ、残りだけ取り込まれる。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { isDepartmentCode, type DepartmentCode } from "../src/lib/departments";
import { fakeEmbedder, openAIEmbedder } from "../src/lib/embedding";
import { DEFAULT_CONCURRENCY, ingestFiles, prepareDocument, type FileInput } from "../src/lib/ingest/pipeline";
import { SupabaseStore, type IngestStore } from "../src/lib/ingest/store";
import { IngestError } from "../src/lib/ingest/types";
import { supabaseAdmin } from "../src/lib/supabase/admin";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "dry-run": { type: "boolean", default: false },
    target: { type: "string" },
    "confirm-prod": { type: "boolean", default: false },
    "fake-embeddings": { type: "boolean", default: false },
    department: { type: "string" },
    force: { type: "boolean", default: false },
    concurrency: { type: "string" },
    verbose: { type: "boolean", default: false },
  },
});

function listFiles(paths: string[]): string[] {
  const out: string[] = [];
  for (const p of paths) {
    if (statSync(p).isDirectory()) {
      for (const f of readdirSync(p).sort()) if (/\.(pdf|docx?)$/i.test(f)) out.push(join(p, f));
    } else out.push(p);
  }
  return out;
}

const files = listFiles(positionals.length ? positionals : ["data/docs"]);
if (!files.length) {
  console.error("取り込み対象のファイルがありません");
  process.exit(1);
}

let explicitDepartment: DepartmentCode | undefined;
if (values.department) {
  if (!isDepartmentCode(values.department)) {
    console.error(`--department が不正です: ${values.department}`);
    process.exit(1);
  }
  explicitDepartment = values.department;
}

const concurrency = values.concurrency === undefined ? DEFAULT_CONCURRENCY : Number(values.concurrency);
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > DEFAULT_CONCURRENCY) {
  console.error(`--concurrency は 1〜${DEFAULT_CONCURRENCY} の整数で指定してください`);
  process.exit(1);
}

// ---- dry-run: 抽出とチャンキングだけ ----
if (values["dry-run"]) {
  let failed = 0;
  for (const path of files) {
    try {
      const d = await prepareDocument(basename(path), new Uint8Array(readFileSync(path)), { explicitDepartment });
      console.log(`\n■ ${d.sourceKey}`);
      console.log(`  部署=${d.header.departmentCode}(${d.header.departmentLabel}) タイトル=${d.title}`);
      console.log(
        `  客先=${d.header.customer ?? "-"} 作成=${d.header.createdYear ?? "-"} 機密度=${d.header.confidentiality ?? "-"} ページ=${d.pageCount ?? "-"} 定型文除外=${d.excludedBoilerplate}`,
      );
      for (const c of d.chunks) {
        const pages = c.pageStart === null ? "p.-" : c.pageStart === c.pageEnd ? `p.${c.pageStart}` : `p.${c.pageStart}-${c.pageEnd}`;
        console.log(`  [${c.index}] ${pages} ${String(c.content.length).padStart(3)}字 ${c.sectionTitle ?? "(見出しなし)"}`);
        if (values.verbose) console.log(c.content.replace(/^/gm, "      "));
      }
    } catch (e) {
      failed++;
      console.log(`\n✗ ${basename(path)}: ${e instanceof IngestError ? `[${e.code}] ` : ""}${(e as Error).message}`);
    }
  }
  process.exit(failed ? 1 : 0);
}

// ---- 取り込み ----
let store: IngestStore & { close?: () => Promise<void> };
if (values.target === "local") {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !/@(localhost|127\.0\.0\.1):/.test(url)) {
    console.error("--target local には localhost を指す TEST_DATABASE_URL が必要です");
    process.exit(1);
  }
  const { PgStore } = await import("./db/pg-store.mts");
  store = await PgStore.connect(url);
} else if (values.target === "prod") {
  if (!values["confirm-prod"]) {
    console.error("本番への書き込みには --confirm-prod が必要です");
    process.exit(1);
  }
  if (values["fake-embeddings"]) {
    console.error("本番ではダミー Embedding を使えません");
    process.exit(1);
  }
  store = new SupabaseStore(supabaseAdmin());
} else {
  console.error("--dry-run か --target local|prod を指定してください");
  process.exit(1);
}

const embedder = values["fake-embeddings"] ? fakeEmbedder() : openAIEmbedder();
const inputs: FileInput[] = files.map((p) => ({ name: basename(p), data: new Uint8Array(readFileSync(p)) }));

try {
  const { runId, stats, results, staleRunsMarked } = await ingestFiles(inputs, {
    store,
    embedder,
    trigger: "cli",
    force: values.force,
    explicitDepartment,
    concurrency,
    onWarning: (m) => console.warn(`⚠ ${m}`),
  });
  if (staleRunsMarked) console.log(`⚠ 前回の未完了の実行 ${staleRunsMarked} 件を中断として記録しました（完了済みの文書はスキップされます）`);
  for (const r of results) {
    if (r.status === "ingested") console.log(`✓ ${r.name}  部署=${r.department} チャンク=${r.chunks}`);
    else if (r.status === "skipped") console.log(`- ${r.name}  ${r.deferred ? "次回に持ち越し" : "スキップ"}（${r.reason}）`);
    else console.log(`✗ ${r.name}  [${r.code}] ${r.message}`);
  }
  console.log(
    `\nrun=${runId} 対象=${stats.docs_seen} 取り込み=${stats.docs_ingested} スキップ=${stats.docs_skipped} 失敗=${stats.docs_failed} 並列=${concurrency} embedding=${embedder.model}`,
  );
  process.exitCode = stats.docs_failed ? 1 : 0;
} finally {
  await store.close?.();
}
