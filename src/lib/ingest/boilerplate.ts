import { existsSync, readFileSync } from "node:fs";

/**
 * 検索用チャンクから除外する定型文（原本は変更しない）。
 *
 * 照合パターンは講座配布データの文言そのものなので、コードには書かず、Git 管理外のローカル設定ファイルから読む
 * （GitHub に配布データの文言を置かないため。D5-B）。
 *   既定: data/config/boilerplate-patterns.json  … { "patterns": ["^...$", ...] }（正規表現の文字列）
 *   変更: 環境変数 INGEST_BOILERPLATE_PATTERNS_FILE
 * ファイルが無い環境では「除外する定型文なし」として動く（取り込みは続け、チャンクに定型文が残るだけ）。
 * 誤除外を避けるため、パターンは文全体に一致する明確なものだけを書くこと。照合は normalizeChars 後の文字列に対して行う。
 */
export const DEFAULT_BOILERPLATE_FILE = "data/config/boilerplate-patterns.json";

let cached: { file: string; patterns: RegExp[] } | undefined;

export function loadBoilerplatePatterns(file = process.env.INGEST_BOILERPLATE_PATTERNS_FILE || DEFAULT_BOILERPLATE_FILE): RegExp[] {
  if (cached?.file === file) return cached.patterns;
  let patterns: RegExp[] = [];
  if (existsSync(file)) {
    const json = JSON.parse(readFileSync(file, "utf8")) as { patterns?: unknown };
    if (!Array.isArray(json.patterns) || !json.patterns.every((p) => typeof p === "string")) {
      throw new Error(`定型文の照合パターンの形式が不正です: ${file}（"patterns" は文字列の配列）`);
    }
    patterns = json.patterns.map((p: string) => new RegExp(p));
  }
  cached = { file, patterns };
  return patterns;
}

export function isBoilerplate(text: string, patterns: RegExp[] = loadBoilerplatePatterns()): boolean {
  const t = text.trim();
  return patterns.some((re) => re.test(t));
}
