import type { DepartmentCode } from "@/lib/departments";

/** 検索の利用者。部署は DB が決める（Web: auth.uid() → profiles、Slack: slack_user_id → profiles） */
export type Actor = { kind: "web"; userId: string } | { kind: "slack"; slackUserId: string };

/** 部署・作成年・客先による絞り込み（部署別 RLS で見える範囲をさらに絞るだけ） */
export type SearchFilters = {
  department?: DepartmentCode;
  createdYear?: string;
  customer?: string;
};

/** 0004 の match_chunks が返す1件 */
export type SearchHit = {
  chunk_id: string;
  document_id: string;
  document_title: string;
  department_code: string;
  section_title: string | null;
  content: string;
  source_key: string;
  source_type: string;
  source_url: string | null;
  page_start: number | null;
  page_end: number | null;
  customer: string | null;
  created_year: string | null;
  confidentiality: string | null;
  similarity: number;
};

export type SearchAndLogResult = { status: "ok" | "access_denied"; logId: number; results: SearchHit[] };

/** 出典（文書名・見出し・ページ番号） */
export type Source = {
  n: number;
  chunkId: string;
  documentTitle: string;
  sectionTitle: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  sourceKey: string;
  sourceUrl: string | null;
};

export type AnswerLogAction = "answer" | "no_answer" | "error";

/** スレッド内の過去のやり取り（同一スレッド・同一利用者のみ。古い順） */
export type ConversationTurn = { role: "user" | "assistant"; content: string };

/** 「根拠がない場合は該当なし」の決まった文言 */
export const NO_ANSWER_MESSAGE = "該当なし（ご質問に該当する社内文書が見つかりませんでした）";
export const ERROR_MESSAGE = "回答を生成できませんでした。時間をおいて再度お試しください。";
export const ACCESS_DENIED_MESSAGE = "利用者の部署が登録されていないため検索できません。管理者に登録を依頼してください。";

export type RateLimit = { perMinute: number; perDay: number };

/** 利用回数の判定結果（DB の consume_query_quota） */
export type QuotaResult = { allowed: true } | { allowed: false; limit: "per_minute" | "per_day"; retryAfterSeconds: number; logId: number };

export function rateLimitMessage(limit: RateLimit, retryAfterSeconds: number): string {
  const wait =
    retryAfterSeconds >= 3600 ? `約${Math.ceil(retryAfterSeconds / 3600)}時間後` : retryAfterSeconds >= 60 ? `約${Math.ceil(retryAfterSeconds / 60)}分後` : `約${retryAfterSeconds}秒後`;
  return `利用回数の上限（1分あたり${limit.perMinute}回・1日あたり${limit.perDay}回）に達しました。${wait}に再度お試しください。`;
}

export function formatPages(s: Pick<Source, "pageStart" | "pageEnd">): string {
  if (s.pageStart === null) return "ページ情報なし";
  return s.pageEnd !== null && s.pageEnd !== s.pageStart ? `p.${s.pageStart}-${s.pageEnd}` : `p.${s.pageStart}`;
}

/** 「文書名 / 見出し / p.1」 */
export function formatSource(s: Source): string {
  return [s.documentTitle, s.sectionTitle, formatPages(s)].filter(Boolean).join(" / ");
}
