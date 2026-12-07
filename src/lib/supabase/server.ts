import "server-only";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { env } from "@/lib/env";

/**
 * ログインユーザーとして Supabase を呼ぶクライアント（Publishable Key + セッション cookie）。
 * このクライアントでの検索には部署別 RLS がそのまま効く。リクエストごとに作る。
 */
export async function createSupabaseServerClient() {
  const e = env("supabase");
  const cookieStore = await cookies();
  return createServerClient(e.NEXT_PUBLIC_SUPABASE_URL, e.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
    cookies: {
      getAll: () => cookieStore.getAll(),
      setAll: (toSet) => {
        try {
          for (const { name, value, options } of toSet) cookieStore.set(name, value, options);
        } catch {
          // Server Component からは cookie を書けない。セッション更新は proxy.ts が行う
        }
      },
    },
  });
}
