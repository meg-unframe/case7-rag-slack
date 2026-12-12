import { missingConfig } from "@/lib/config";
import { loadBoilerplatePatterns } from "@/lib/ingest/boilerplate";

/** 取り込みに必要な設定グループ（不足があれば Cron は 503 で何もしない） */
export const CRON_INGEST_REQUIRED_GROUPS = ["supabase", "embedding", "sharepoint"] as const;

/**
 * Cron の取り込みに必要な設定のうち不足しているもの。
 * 定型文の照合パターン（INGEST_BOILERPLATE_PATTERNS）が無い・読めない場合は "boilerplate" とし、取り込みを止める
 * （定型文が検索用チャンクに入ったまま本番に取り込まれるのを防ぐため）。
 */
export function missingCronIngestConfig(): string[] {
  const missing: string[] = missingConfig([...CRON_INGEST_REQUIRED_GROUPS]);
  try {
    if (loadBoilerplatePatterns().length === 0) missing.push("boilerplate");
  } catch {
    missing.push("boilerplate");
  }
  return missing;
}
