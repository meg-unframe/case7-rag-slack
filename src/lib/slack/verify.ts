import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Slack のリクエスト署名検証（v0）。
 *   基底文字列 = "v0:" + X-Slack-Request-Timestamp + ":" + 生のリクエスト本文
 *   署名       = "v0=" + HMAC-SHA256(signing secret, 基底文字列) の16進表記
 * リプレイ攻撃対策として、時刻が5分以上ずれたリクエストは拒否する。比較は一定時間で行う。
 */
export const MAX_CLOCK_SKEW_SECONDS = 60 * 5;

export type VerifyResult = { ok: true } | { ok: false; reason: "missing_headers" | "stale_timestamp" | "bad_signature" };

export function signSlackRequest(secret: string, timestamp: string, rawBody: string): string {
  return `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`;
}

export function verifySlackSignature(args: {
  rawBody: string;
  timestamp: string | null;
  signature: string | null;
  secret: string;
  nowSeconds?: number;
}): VerifyResult {
  const { rawBody, timestamp, signature, secret } = args;
  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return { ok: false, reason: "missing_headers" };
  const now = args.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > MAX_CLOCK_SKEW_SECONDS) return { ok: false, reason: "stale_timestamp" };

  const expected = Buffer.from(signSlackRequest(secret, timestamp, rawBody));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return { ok: false, reason: "bad_signature" };
  return { ok: true };
}
