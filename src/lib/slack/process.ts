import { askQuestion, AskInputError, type AskDeps, type AskResult } from "@/lib/rag/ask";
import { NO_ANSWER_MESSAGE } from "@/lib/rag/types";
import type { SlackClient } from "./client";
import type { SlackQuestionEvent } from "./events";
import { CHANNEL_DONE, CHANNEL_FAILED, formatDmReply, INTERRUPTED_MESSAGE, PROGRESS_CHANNEL, PROGRESS_DM } from "./format";
import type { SlackStore } from "./store";

/**
 * ACK 後の非同期処理（Web と共通の askQuestion を利用）。
 *
 *  0. 異常終了の検出: received / processing のまま staleSeconds を過ぎたイベントを error にし、利用者に DM で知らせる
 *  1. 進捗通知: 質問した場所（チャンネルのスレッド / DM のスレッド）に「検索しています」を投稿
 *  2. 会話履歴: 同一スレッド・同一利用者の直近 historyTurns 往復。追加質問は「直前の質問 + 今回の質問」で検索
 *  3. askQuestion: 検索と検索ログ（同一トランザクション）→ Claude → 回答ログ。ログを保存できなければ例外 = 回答しない
 *  4. 回答は DM のみ。DM で聞かれたら進捗メッセージを回答に書き換え、チャンネルで聞かれたら DM に送り、チャンネルの進捗は「DM で送りました」に
 *  5. 会話履歴を保存し、保存期間（retentionDays）を過ぎた履歴を削除
 *  6. 処理状態を done / error に。どの段階で失敗しても例外を外に出さない（after() で実行されるため）
 */
export type ProcessDeps = {
  slack: SlackClient;
  store: SlackStore;
  /** 遅延生成（Slack の URL 確認時など、Claude の設定がなくても受け口が動くように） */
  ask: () => AskDeps;
  /** 外部 AI API の設定が揃っているか。false なら AI を呼ばず・利用回数も消費せずに「設定未完了」を DM で案内する */
  aiConfigured?: () => boolean;
  historyTurns?: number;
  retentionDays?: number;
  staleSeconds?: number;
  log?: (message: string) => void;
};

export const DEFAULT_HISTORY_TURNS = 3;
export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_STALE_SECONDS = 600;

export type ProcessOutcome = "answered" | "no_answer" | "access_denied" | "rate_limited" | "error" | "fatal" | "not_configured";

export async function processSlackEvent(e: SlackQuestionEvent, deps: ProcessDeps): Promise<ProcessOutcome> {
  const log = deps.log ?? (() => {});
  const safe = async <T>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      log(`${label}: ${(err as Error).message}`);
      return undefined;
    }
  };

  await safe("中断イベントの通知", () => notifyStaleEvents(deps));
  await safe("状態の更新(processing)", () => deps.store.markProcessing(e.eventId));

  const isDm = e.channelType === "im";
  const progress = await safe("進捗の投稿", () =>
    deps.slack.postMessage({ channel: e.channelId, text: isDm ? PROGRESS_DM : PROGRESS_CHANNEL, threadTs: e.threadTs }),
  );

  // 会話履歴（同一スレッド・同一利用者のみ）と、追加質問の検索用テキスト
  const history = (await safe("会話履歴の読み込み", () => deps.store.loadHistory(e.channelId, e.threadTs, e.slackUserId, deps.historyTurns ?? DEFAULT_HISTORY_TURNS))) ?? [];
  const previousQuestion = [...history].reverse().find((t) => t.role === "user")?.content;
  const retrievalQuery = previousQuestion ? `${previousQuestion}\n${e.text}` : undefined;

  let result: AskResult | { status: "fatal" } | { status: "not_configured" };
  if (deps.aiConfigured && !deps.aiConfigured()) {
    log("外部 AI API の設定が未完了のため回答しない");
    result = { status: "not_configured" };
  } else try {
    result = await askQuestion(
      {
        query: e.text,
        actor: { kind: "slack", slackUserId: e.slackUserId },
        retrievalQuery,
        history,
        logMetadata: { event_id: e.eventId, slack_channel_id: e.channelId, slack_channel_type: e.channelType, slack_thread_ts: e.threadTs },
      },
      deps.ask(),
    );
  } catch (err) {
    // 監査ログの保存失敗などを含む。回答は送らない
    log(`質問の処理に失敗: ${err instanceof AskInputError ? "入力エラー" : (err as Error).message}`);
    result = { status: "fatal" };
  }

  // 回答は DM にだけ送る
  let delivered = false;
  if (isDm) {
    const reply = formatDmReply(result);
    delivered = !!(await safe("DM への回答", async () => {
      if (progress) await deps.slack.updateMessage({ channel: progress.channel, ts: progress.ts, text: reply });
      else await deps.slack.postMessage({ channel: e.channelId, text: reply, threadTs: e.threadTs });
      return true;
    }));
  } else {
    delivered = !!(await safe("DM への回答", async () => {
      const dm = await deps.slack.openDm(e.slackUserId);
      await deps.slack.postMessage({ channel: dm, text: formatDmReply(result, e.text) });
      return true;
    }));
    if (progress) {
      // 回答（または該当なし・未登録の案内）を DM に送れた場合だけ「DM で送りました」。上限超過・エラーは「回答できませんでした」
      const ok = delivered && result.status !== "fatal" && result.status !== "error" && result.status !== "rate_limited" && result.status !== "not_configured";
      await safe("チャンネルの進捗の更新", () => deps.slack.updateMessage({ channel: progress.channel, ts: progress.ts, text: ok ? CHANNEL_DONE : CHANNEL_FAILED }));
    }
  }

  // 会話履歴（回答・該当なしのみ。エラーや未登録は残さない）
  if (result.status === "answer" || result.status === "no_answer") {
    const answerText = result.status === "answer" ? result.message : NO_ANSWER_MESSAGE;
    const answerLogId = result.answerLogId;
    await safe("会話履歴の保存", () =>
      deps.store.appendTurns(e.channelId, e.threadTs, e.slackUserId, [
        { role: "user", content: e.text },
        { role: "assistant", content: answerText, auditLogId: answerLogId },
      ]),
    );
  }
  await safe("古い会話履歴の削除", () => deps.store.purgeHistory(deps.retentionDays ?? DEFAULT_RETENTION_DAYS));

  const outcome: ProcessOutcome =
    result.status === "fatal" ? "fatal" : result.status === "answer" ? "answered" : (result.status as Exclude<ProcessOutcome, "answered" | "fatal">);
  if (!delivered || outcome === "fatal" || outcome === "error" || outcome === "not_configured") {
    await safe("状態の更新(error)", () => deps.store.markError(e.eventId, !delivered ? "Slack への回答の投稿に失敗" : `処理結果: ${outcome}`));
  } else {
    await safe("状態の更新(done)", () => deps.store.markDone(e.eventId));
  }
  return outcome;
}

/** 異常終了で止まったイベントを error にし、利用者に DM で再質問を依頼する（本文は保存していないので質問内容は書かない） */
export async function notifyStaleEvents(deps: Pick<ProcessDeps, "slack" | "store" | "staleSeconds" | "log">): Promise<number> {
  const stale = await deps.store.sweepStale(deps.staleSeconds ?? DEFAULT_STALE_SECONDS);
  for (const s of stale) {
    try {
      const dm = s.channelType === "im" ? s.channelId : await deps.slack.openDm(s.slackUserId);
      await deps.slack.postMessage({ channel: dm, text: INTERRUPTED_MESSAGE, threadTs: s.channelType === "im" ? (s.threadTs ?? s.messageTs) : undefined });
      await deps.store.markNotified(s.eventId);
    } catch (err) {
      deps.log?.(`中断の通知に失敗(${s.eventId}): ${(err as Error).message}`);
    }
  }
  return stale.length;
}
