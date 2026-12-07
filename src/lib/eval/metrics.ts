import { normalizeChars } from "@/lib/text/normalize";
import { matchesRef } from "./csv";

/**
 * 精度検証の指標（純粋関数）。
 *  - recallAtK   : 上位 k チャンクに含まれる正解文書の割合（複数文書の問は部分点）
 *  - reciprocalRank: 最初の正解文書の順位の逆数（MRR 用）
 *  - extractFacts : 「正解の根拠」から照合用の事実（数値+単位・英字語・区切られた語句）を取り出す
 *  - factFound    : 回答・チャンクに事実が含まれるか（数値・英字は完全一致、語句は文字の2-gram で 70% 以上一致）
 */
export type RankedChunk = { source_key: string; department_code: string; content: string; similarity: number };

export function recallAtK(ranked: RankedChunk[], refs: string[], k = 5): number {
  if (!refs.length) return NaN;
  const top = ranked.slice(0, k);
  return refs.filter((ref) => top.some((c) => matchesRef(c.source_key, ref))).length / refs.length;
}

export function reciprocalRank(ranked: RankedChunk[], refs: string[]): number {
  const i = ranked.findIndex((c) => refs.some((ref) => matchesRef(c.source_key, ref)));
  return i < 0 ? 0 : 1 / (i + 1);
}

export type Fact = { text: string; kind: "number" | "word" | "phrase" };

/** 比較用の正規化（NFKC・空白除去・波線と矢印の表記揺れを統一） */
export function normalizeForMatch(s: string): string {
  return normalizeChars(s)
    .replace(/[\s　]+/g, "")
    .replace(/[〜~～]/g, "~")
    .replace(/[⇒→]/g, "→")
    .toLowerCase();
}

const NUMBER = /\d+(?:[.,]\d+)*(?:~\d+(?:[.,]\d+)*)?(?:%|億円|万円|円|分|時間|年目|ヶ月|か月|名|人|台|TB|GB|店舗|点|倍)/g;
// 英字の語（「queue12分」から「queue」を取り出す）と、「1on1」のような数字で挟まれた語
const WORD = /\d+[A-Za-z]+\d+|[A-Za-z]{2,}/g;
const STOP_WORDS = new Set(["the", "and", "of"]);

export function extractFacts(evidence: string): Fact[] {
  const e = normalizeChars(evidence).replace(/[〜～]/g, "~");
  const facts: Fact[] = [];
  const seen = new Set<string>();
  const add = (text: string, kind: Fact["kind"]) => {
    const key = normalizeForMatch(text);
    if (key && !seen.has(key)) {
      seen.add(key);
      facts.push({ text, kind });
    }
  };
  for (const m of e.matchAll(NUMBER)) add(m[0], "number");
  for (const m of e.matchAll(WORD)) if (m[0].length >= 3 && !STOP_WORDS.has(m[0].toLowerCase())) add(m[0], "word");
  // 「・」などで区切られた、数字を含まない語句（例: 施策名の列挙）
  for (const seg of e.split(/[・、,/()（）]/)) {
    const t = seg.trim();
    if (t.length >= 3 && t.length <= 20 && !/\d/.test(t) && /[^\x00-\x7F]/.test(t) && e.includes("・")) add(t, "phrase");
  }
  return facts;
}

function bigrams(s: string): string[] {
  return Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2));
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function factFound(fact: Fact, text: string): boolean {
  const hay = normalizeForMatch(text);
  const needle = normalizeForMatch(fact.text);
  if (!needle) return true;
  if (fact.kind === "number") {
    // 「5%」が「35%」や「2.5%」の一部として一致しないよう、直前が数字・小数点でないことを確認
    return new RegExp(`(?<![\\d.])${escapeRe(needle)}`).test(hay);
  }
  if (fact.kind === "word") {
    // 英字の語は単語の境界で判定するため、空白を残して比べる（「Nimbus Engine」が1語につながらないように）
    const spaced = normalizeChars(text).toLowerCase();
    return new RegExp(`(?<![a-z0-9])${escapeRe(needle)}(?![a-z])`).test(spaced);
  }
  if (hay.includes(needle)) return true;
  // 語句は表記揺れ（「評価基準可視化」と「評価基準の可視化」、「組込み」と「組み込み」など）を許容:
  // ひらがな（助詞・送り仮名）を除いてから、文字の2-gram の70%以上が含まれていれば一致とする
  const strip = (s: string) => s.replace(/[\u3041-\u309f]/g, "");
  const n = strip(needle);
  const h = strip(hay);
  if (n && h.includes(n)) return true;
  const grams = bigrams(n);
  return grams.length > 0 && grams.filter((g) => h.includes(g)).length / grams.length >= 0.7;
}

/** ランダムに並べた場合の Recall@k の期待値（全 total チャンク中、正解文書のチャンクが relevant 件） */
export function randomRecallAtK(total: number, relevant: number, k: number): number {
  if (relevant <= 0 || total <= 0) return 0;
  // 1 - C(total - relevant, k) / C(total, k)
  let pNone = 1;
  for (let i = 0; i < k; i++) pNone *= Math.max(0, total - relevant - i) / (total - i);
  return 1 - pNone;
}

/** 根拠の事実を1つ以上含むチャンクが上位 k に入っているか（事実がなければ null = 判定対象外） */
export function evidenceChunkHit(ranked: RankedChunk[], facts: Fact[], k = 5): boolean | null {
  const hard = facts.filter((f) => f.kind !== "phrase");
  const use = hard.length ? hard : facts;
  if (!use.length) return null;
  return ranked.slice(0, k).some((c) => use.some((f) => factFound(f, c.content)));
}

export function mean(xs: number[]): number {
  const v = xs.filter((x) => Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN;
}
