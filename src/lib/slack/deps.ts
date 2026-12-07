import "server-only";
import { AI_REQUIRED_GROUPS, missingConfig } from "@/lib/config";
import { env } from "@/lib/env";
import { productionAskDeps } from "@/lib/rag/deps";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { SlackWebClient } from "./client";
import type { ProcessDeps } from "./process";
import { SupabaseSlackStore } from "./store";

/** 本番用の依存関係（Slack Web API / Supabase / OpenAI / Anthropic）。サーバー専用 */
export function productionSlackDeps(): { signingSecret: string; store: SupabaseSlackStore; process: ProcessDeps } {
  const s = env("slack");
  const store = new SupabaseSlackStore(supabaseAdmin());
  return {
    signingSecret: s.SLACK_SIGNING_SECRET,
    store,
    process: {
      slack: new SlackWebClient(s.SLACK_BOT_TOKEN),
      store,
      ask: () => productionAskDeps(),
      aiConfigured: () => missingConfig(AI_REQUIRED_GROUPS).length === 0,
      log: (m) => console.error("[slack]", m),
    },
  };
}
