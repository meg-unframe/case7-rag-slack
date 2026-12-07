/**
 * 取り込み・検索クエリの両方に同じ正規化をかける。
 *
 * 配布 PDF は抽出すると「⾏」「⼈」「⽅」など康熙部首(U+2F00–)が混入する。
 * NFKC で「行」「人」「方」に戻さないと、埋め込み・キーワード一致の両方で取りこぼす。
 * NFKC は全角英数→半角、半角カナ→全角も揃える。
 *
 * ただし CJK 部首補助(U+2E80–2EFF)の多くは NFKC の対象外（例: 「⻑」が「長」にならない）。
 * 単独の漢字として使われるものだけを明示的に置き換える。
 * 偏・旁などの部品形（⺅ ⻌ など）は対応する漢字が一意でないため対象外。
 */
const CJK_RADICAL_SUPPLEMENT: Record<string, string> = {
  "⺠": "民", // ⺠
  "⻁": "虎", // ⻁
  "⻄": "西", // ⻄
  "⻆": "角", // ⻆
  "⻑": "長", // ⻑
  "⻘": "青", // ⻘
  "⻝": "食", // ⻝
  "⻣": "骨", // ⻣
  "⻤": "鬼", // ⻤
  "⻨": "麦", // ⻨
  "⻩": "黄", // ⻩
  "⻭": "歯", // ⻭
  "⻯": "竜", // ⻯
  "⻲": "亀", // ⻲
};
const RADICAL_RE = new RegExp(`[${Object.keys(CJK_RADICAL_SUPPLEMENT).join("")}]`, "g");

/** 1行内の文字だけを揃える（改行構造は保つ） */
export function normalizeChars(input: string): string {
  return input
    .normalize("NFKC")
    .replace(RADICAL_RE, (c) => CJK_RADICAL_SUPPLEMENT[c])
    .replace(/[​-‍﻿]/g, ""); // ゼロ幅文字
}

export function normalizeText(input: string): string {
  return normalizeChars(input)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t　]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
