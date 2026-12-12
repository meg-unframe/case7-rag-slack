import "server-only";
import type { CronIngestDeps } from "@/lib/cron/ingest";
import { missingCronIngestConfig } from "@/lib/cron/config";
import { openAIEmbedder } from "@/lib/embedding";
import { env } from "@/lib/env";
import { SupabaseStore } from "@/lib/ingest/store";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { createGraphClient } from "./graph";
import { syncSharePoint } from "./sync";

/** 本番の Cron 取り込みの依存関係。設定の読み込みは実行時まで遅らせる（未設定でもビルド・受け口は動く） */
export function productionCronIngestDeps(log: (m: string) => void): CronIngestDeps {
  const secret = process.env.CRON_SECRET;
  return {
    // 16文字未満は未設定と同じ扱い（推測されやすい値で受け口を開けない）
    cronSecret: secret && secret.length >= 16 ? secret : undefined,
    missingConfig: missingCronIngestConfig,
    log,
    run: async (deadline) => {
      const sp = env("sharepoint");
      return syncSharePoint({
        graph: createGraphClient({ tenantId: sp.MS_TENANT_ID, clientId: sp.MS_CLIENT_ID, clientSecret: sp.MS_CLIENT_SECRET, driveId: sp.SHAREPOINT_DRIVE_ID }),
        store: new SupabaseStore(supabaseAdmin()),
        embedder: openAIEmbedder(),
        trigger: "cron",
        folderPath: sp.SHAREPOINT_FOLDER_PATH || undefined,
        deadline,
        onWarning: log,
      });
    },
  };
}
