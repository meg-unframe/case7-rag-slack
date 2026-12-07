/**
 * 折り返しで分断された行を連結する。
 * 日本語どうしは空白なしで連結し（「受付業」+「務の」→「受付業務の」）、
 * 英数字どうしの境界だけ空白を入れる（「Nimbus」+「Engine」→「Nimbus Engine」）。
 */
const ASCII_WORD_END = /[A-Za-z0-9.,;:%)\]]$/;
const ASCII_WORD_START = /^[A-Za-z0-9(\[]/;

export function joinWrapped(prev: string, next: string): string {
  const a = prev.replace(/\s+$/, "");
  const b = next.replace(/^\s+/, "");
  if (!a) return b;
  if (!b) return a;
  return ASCII_WORD_END.test(a) && ASCII_WORD_START.test(b) ? `${a} ${b}` : a + b;
}

/** 文単位に分割（句点・感嘆符・疑問符・改行で区切り、区切り文字は前の文に残す） */
export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[。！？!?])|\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}
