import { envReport, type EnvGroup } from "@/lib/env";

/**
 * 機能に必要な環境変数のグループが揃っているかを返す（値は返さない）。
 * 外部 AI API のキーを未設定のまま本番をデプロイしても、利用者には「設定未完了」を返し、
 * 外部 AI API の呼び出しや利用回数の消費をしないようにするため。
 */
export const ASK_REQUIRED_GROUPS: EnvGroup[] = ["supabase", "embedding", "claude", "rag"];
export const AI_REQUIRED_GROUPS: EnvGroup[] = ["embedding", "claude", "rag"];

export function missingConfig(groups: EnvGroup[]): EnvGroup[] {
  const report = envReport();
  return groups.filter((g) => report[g] !== "ok");
}

export const NOT_CONFIGURED_MESSAGE = "現在、サーバーの設定が完了していないため回答できません。管理者にお問い合わせください。";
