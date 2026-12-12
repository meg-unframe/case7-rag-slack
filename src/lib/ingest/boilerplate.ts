import { existsSync, readFileSync } from "node:fs";

/**
 * 検索用チャンクから除外する定型文（原本は変更しない）。
 *
 * 照合パターンは講座配布データの文言そのものなので、コードには書かない（GitHub に配布データの文言を置かないため。D5-B）。
 * 読み込む順番:
 *   1. 環境変数 INGEST_BOILERPLATE_PATTERNS … 正規表現の文字列の JSON 配列（例: ["^...$"]）。Vercel（Cron の取り込み）用
 *   2. ローカルの設定ファイル（既定: data/config/boilerplate-patterns.json、変更: INGEST_BOILERPLATE_PATTERNS_FILE）
 *        … { "patterns": ["^...$", ...] }。Git 管理外
 *   3. どちらも無ければ「除外する定型文なし」（取り込みは続け、チャンクに定型文が残るだけ。Cron の取り込みは設定未完了として止める）
 * 誤除外を避けるため、パターンは文全体に一致する明確なものだけを書くこと。照合は normalizeChars 後の文字列に対して行う。
 */
export const DEFAULT_BOILERPLATE_FILE = "data/config/boilerplate-patterns.json";
export const BOILERPLATE_ENV = "INGEST_BOILERPLATE_PATTERNS";

let cached: { key: string; patterns: RegExp[] } | undefined;

function toPatterns(list: unknown, where: string): RegExp[] {
  if (!Array.isArray(list) || !list.every((p) => typeof p === "string" && p.length > 0)) {
    throw new Error(`定型文の照合パターンの形式が不正です: ${where}（空でない文字列の配列）`);
  }
  try {
    return list.map((p: string) => new RegExp(p));
  } catch {
    throw new Error(`定型文の照合パターンに正規表現として不正なものがあります: ${where}`);
  }
}

function parseJson(text: string, where: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // パターンの文言はエラーに含めない
    throw new Error(`定型文の照合パターンが JSON として読めません: ${where}`);
  }
}

/** 環境変数 → ローカルの設定ファイル の順に読む。file を渡した場合はそのファイルだけを読む（テスト用） */
export function loadBoilerplatePatterns(file?: string): RegExp[] {
  const envValue = file === undefined ? process.env[BOILERPLATE_ENV]?.trim() : undefined;
  const path = file ?? (process.env.INGEST_BOILERPLATE_PATTERNS_FILE || DEFAULT_BOILERPLATE_FILE);
  const key = envValue ? `env:${envValue}` : `file:${path}`;
  if (cached?.key === key) return cached.patterns;

  let patterns: RegExp[] = [];
  if (envValue) {
    patterns = toPatterns(parseJson(envValue, BOILERPLATE_ENV), BOILERPLATE_ENV);
  } else if (
    // 設定ファイルの場所は実行時に決まる（ローカル専用・Git 管理外）。デプロイ時のファイル追跡の対象から外す
    // （外さないとプロジェクト全体がサーバーのコードとしてデプロイに含まれる）
    existsSync(/*turbopackIgnore: true*/ path)
  ) {
    const json = parseJson(readFileSync(/*turbopackIgnore: true*/ path, "utf8"), path) as { patterns?: unknown } | null;
    patterns = toPatterns(json?.patterns, path);
  }
  cached = { key, patterns };
  return patterns;
}

export function isBoilerplate(text: string, patterns: RegExp[] = loadBoilerplatePatterns()): boolean {
  const t = text.trim();
  return patterns.some((re) => re.test(t));
}
