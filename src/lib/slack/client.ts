import { withRetry, type RetryOptions } from "@/lib/retry";

/**
 * Slack Web API の最小クライアント（chat.postMessage / chat.update / conversations.open）。
 * 429（Retry-After あり）と 5xx・通信エラーは src/lib/retry.ts の 1秒・2秒・4秒（Retry-After が長ければ優先）で再試行。
 * Slack は論理エラーを HTTP 200 + {"ok": false, "error": "..."} で返すため、それは再試行せずに失敗とする。
 */
export interface SlackClient {
  postMessage(p: { channel: string; text: string; threadTs?: string }): Promise<{ channel: string; ts: string }>;
  updateMessage(p: { channel: string; ts: string; text: string }): Promise<void>;
  /** 利用者との DM チャンネルを開き、チャンネル ID を返す */
  openDm(userId: string): Promise<string>;
}

export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly status: number,
    readonly slackError: string | null,
    readonly headers?: Headers,
  ) {
    super(`Slack API ${method} 失敗（HTTP ${status}${slackError ? `、${slackError}` : ""}）`);
    this.name = "SlackApiError";
  }
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export class SlackWebClient implements SlackClient {
  constructor(
    private readonly token: string,
    private readonly opts: { fetch?: FetchLike; retry?: RetryOptions; baseUrl?: string } = {},
  ) {}

  private async call<T>(method: string, body: Record<string, unknown>): Promise<T> {
    const doFetch = this.opts.fetch ?? (fetch as FetchLike);
    return withRetry(async () => {
      const res = await doFetch(`${this.opts.baseUrl ?? "https://slack.com/api"}/${method}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(body),
      });
      // status と headers を持つエラーにして、retry.ts が 429 / 5xx と Retry-After を判定できるようにする
      if (!res.ok) throw new SlackApiError(method, res.status, null, res.headers);
      const json = (await res.json()) as { ok: boolean; error?: string } & T;
      if (!json.ok) throw new SlackApiError(method, 200, json.error ?? "unknown_error");
      return json;
    }, this.opts.retry);
  }

  async postMessage(p: { channel: string; text: string; threadTs?: string }) {
    const r = await this.call<{ channel: string; ts: string }>("chat.postMessage", {
      channel: p.channel,
      text: p.text,
      thread_ts: p.threadTs,
      unfurl_links: false,
      unfurl_media: false,
    });
    return { channel: r.channel, ts: r.ts };
  }

  async updateMessage(p: { channel: string; ts: string; text: string }) {
    await this.call("chat.update", { channel: p.channel, ts: p.ts, text: p.text });
  }

  async openDm(userId: string) {
    const r = await this.call<{ channel: { id: string } }>("conversations.open", { users: userId });
    return r.channel.id;
  }
}
