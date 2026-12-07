import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "@/lib/env";

/**
 * secret key（service_role 相当）のサーバー専用クライアント。RLS をバイパスする。
 * 用途: 取り込み・監査ログ書き込み・Slack 用検索 RPC（match_chunks_for_slack_user）。
 * 利用者に見せるデータの検索には、部署を DB 側で決める RPC だけを使うこと。
 * ブラウザに渡るコードから import しないこと（Next.js では呼び出し側で "server-only" を import）。
 */
let client: SupabaseClient | undefined;

export function supabaseAdmin(): SupabaseClient {
  if (!client) {
    const e = env("supabase");
    client = createClient(e.NEXT_PUBLIC_SUPABASE_URL, e.SUPABASE_SECRET_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return client;
}
