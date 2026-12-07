// 環境変数の設定状況と、Supabase へのスキーマ適用状況を確認する（値は表示しない）。
//   npm run check:env
import { envReport } from "../src/lib/env";
import { supabaseAdmin } from "../src/lib/supabase/admin";

const report = envReport();
let ok = true;
for (const [group, r] of Object.entries(report)) {
  if (r === "ok") console.log(`✅ ${group}`);
  else {
    console.log(`⚠️  ${group}\n    ${r.join("\n    ")}`);
    if (group === "supabase") ok = false;
  }
}

if (ok) {
  const sb = supabaseAdmin();
  const { data, error } = await sb.from("departments").select("code,name").order("sort_order");
  if (error) {
    console.log(`❌ Supabase 接続/スキーマ: ${error.message}（マイグレーション未適用の可能性）`);
    process.exit(1);
  }
  console.log(`✅ Supabase: departments ${data.length}件 (${data.map((d) => d.name).join("・")})`);
  for (const t of ["profiles", "documents", "chunks", "audit_logs", "slack_events", "ingestion_runs"]) {
    const { count, error: e } = await sb.from(t).select("*", { count: "exact", head: true });
    console.log(e ? `❌ ${t}: ${e.message}` : `✅ ${t}: ${count}件`);
  }
} else {
  process.exit(1);
}
