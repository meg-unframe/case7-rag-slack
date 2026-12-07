-- =====================================================================
-- 0002: RLS 用ヘルパー関数の実行権限を絞る
--
-- 背景:
--   Postgres は新規関数に PUBLIC の EXECUTE を付与し、Supabase は既定権限で
--   anon / authenticated / service_role にも EXECUTE を付与する。
--   そのため 0001 の current_department() / is_admin() が Publishable Key（未認証）
--   から RPC 実行できた（返り値は null / false で情報漏えいはなし）。
--
-- 影響範囲:
--   - 両関数は documents / chunks / audit_logs の「to authenticated」ポリシーからのみ使用。
--     ポリシー内の関数は問い合わせロールの権限で評価されるため authenticated の EXECUTE は残す。
--   - anon はテーブル権限自体を持たない（0001 で revoke 済み）ため、anon から外しても影響なし。
--   - Slack 用 match_chunks_for_slack_user は両関数を使わない。
--
-- 冪等: 何度実行しても同じ状態になる。
-- =====================================================================

revoke execute on function public.current_department() from public, anon;
revoke execute on function public.is_admin()           from public, anon;

grant execute on function public.current_department() to authenticated, service_role;
grant execute on function public.is_admin()           to authenticated, service_role;
