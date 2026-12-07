// 取り込み後の検証（読み取り専用）
//
//   npm run verify:ingest -- --target prod data/docs
//       本番 Supabase を Secret Key（全件の読み取り）と Publishable Key（未認証の遮断確認）で読む。書き込み・RPC 実行はしない
//   npm run verify:ingest -- --target local --expect-model fake-hash-1536 data/docs
//       Docker のローカル DB（TEST_DATABASE_URL、読み取り専用接続）
//
// 期待値は手元のファイルを dry-run と同じ処理で読んで作る（Embedding API は使わない）。
// 失敗が1件でもあれば終了コード 1。URL・キーなどの認証情報は表示しない。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { env } from "../src/lib/env";
import { prepareDocument, type PreparedDocument } from "../src/lib/ingest/pipeline";
import { formatResults, verifyIngest, type VerifyReader } from "../src/lib/ingest/verify";
import { SupabaseVerifyReader } from "../src/lib/ingest/verify-supabase";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    target: { type: "string" },
    "expect-model": { type: "string" },
  },
});

const paths = positionals.length ? positionals : ["data/docs"];
const files = paths.flatMap((p) =>
  statSync(p).isDirectory() ? readdirSync(p).sort().filter((f) => /\.(pdf|docx)$/i.test(f)).map((f) => join(p, f)) : [p],
);
if (!files.length) {
  console.error("期待値を作るためのファイルがありません");
  process.exit(1);
}

const expected: PreparedDocument[] = [];
for (const f of files) expected.push(await prepareDocument(basename(f), new Uint8Array(readFileSync(f))));

let reader: VerifyReader & { close?: () => Promise<void> };
let expectModel: string;
if (values.target === "local") {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !/@(localhost|127\.0\.0\.1):/.test(url)) {
    console.error("--target local には localhost を指す TEST_DATABASE_URL が必要です");
    process.exit(1);
  }
  const { PgVerifyReader } = await import("./db/pg-verify-reader.mts");
  reader = await PgVerifyReader.connect(url);
  expectModel = values["expect-model"] ?? "fake-hash-1536";
} else if (values.target === "prod") {
  const e = env("supabase");
  reader = SupabaseVerifyReader.fromEnv(e.NEXT_PUBLIC_SUPABASE_URL, e.SUPABASE_SECRET_KEY, e.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY);
  expectModel = values["expect-model"] ?? process.env.EMBEDDING_MODEL ?? "text-embedding-3-small";
} else {
  console.error("--target local|prod を指定してください");
  process.exit(1);
}

try {
  console.log(`対象: ${values.target}（読み取り専用） 期待する文書: ${expected.length}件 / チャンク: ${expected.reduce((n, d) => n + d.chunks.length, 0)}件\n`);
  const { text, failed } = formatResults(await verifyIngest(reader, expected, { expectModel }));
  console.log(text);
  process.exitCode = failed ? 1 : 0;
} finally {
  await reader.close?.();
}
