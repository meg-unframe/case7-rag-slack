// 講座の配布データ（data/ の PDF・テスト質問 CSV）の文言が、Git の管理対象のファイルに含まれていないかを確認する。
// GitHub へ push する前に実行する（D5-B: 配布データの文言はローカル専用ファイルにだけ置く）。
//
//   npm run check:course-data
//
// 配布データそのものから照合用の目印を作るため、このスクリプト自体には配布データの文言を含まない。
// 目印: 本文・質問・根拠の「連続した8文字」（日本語を含むもの）、ファイル名、文書タイトル、客先名、根拠の数値（万円・億円などの単位付き）、根拠の英字の語。
// 見つかった場所（ファイル:行）と一致した部分をローカルの画面にだけ表示し、1件でもあれば終了コード 1。
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { parseQuestions } from "../src/lib/eval/csv";
import { extractFacts, normalizeForMatch } from "../src/lib/eval/metrics";
import { extractDocx } from "../src/lib/ingest/extract-docx";
import { extractPdf } from "../src/lib/ingest/extract-pdf";
import { prepareDocument } from "../src/lib/ingest/pipeline";

const DOCS_DIR = "data/docs";
const CSV = "data/case7-test-questions.csv";
const NGRAM = 8;
const SKIP = [/^data\//, /^reports\//, /(^|\/)package-lock\.json$/, /\.(png|jpe?g|gif|ico|pdf|docx|woff2?)$/i];

if (!existsSync(DOCS_DIR) && !existsSync(CSV)) {
  console.log("配布データ（data/）が無いため確認できません（このスクリプトはローカル専用）");
  process.exit(0);
}

// ---- 目印を作る ----
const texts: string[] = [];
const exact = new Map<string, string>(); // 正規化した目印 → 種類

const addExact = (s: string | undefined, kind: string) => {
  const k = s ? normalizeForMatch(s) : "";
  if (k.length >= 4) exact.set(k, kind);
};

for (const f of existsSync(DOCS_DIR) ? readdirSync(DOCS_DIR).sort() : []) {
  if (!/\.(pdf|docx)$/i.test(f)) continue;
  const data = new Uint8Array(readFileSync(join(DOCS_DIR, f)));
  const d = await prepareDocument(f, data);
  addExact(basename(f, extname(f)), "ファイル名");
  addExact(d.title, "文書タイトル");
  addExact(d.header.customer, "客先名");
  // チャンクだけでなく、取り込みで除外する冒頭の行・定型文も含めた抽出結果の全文から目印を作る
  const raw = /\.pdf$/i.test(f) ? await extractPdf(data) : await extractDocx(data);
  texts.push(...raw.blocks.map((b) => b.text));
}
if (existsSync(CSV)) {
  for (const q of parseQuestions(readFileSync(CSV, "utf8"))) {
    texts.push(q.question, q.evidence);
    for (const r of q.expectedRefs) addExact(r, "ファイル名");
    for (const fact of extractFacts(q.evidence)) {
      if (fact.kind === "number" && /万円|億円|~/.test(fact.text)) addExact(fact.text, "根拠の数値");
      if (fact.kind === "word" && fact.text.length >= 5) addExact(fact.text, "根拠の語");
    }
  }
}
// この案件自身の名前（README の見出し等）は配布データと一部の文字列が重なるが、配布データの抜粋ではないため照合から除く
const ALLOW = ["RAGナレッジ検索 + Slack連携ボット"].map(normalizeForMatch);
const allowed = (g: string) => ALLOW.some((a) => a.includes(g));
const grams = new Set<string>();
for (const t of texts) {
  const n = normalizeForMatch(t);
  for (let i = 0; i + NGRAM <= n.length; i++) {
    const g = n.slice(i, i + NGRAM);
    // 英数字・記号だけの8文字（postgres など）は技術用語と区別できないため対象外。英字の固有名詞は「根拠の語」・ファイル名で照合する
    if (/[^\x00-\x7F]/.test(g) && !allowed(g)) grams.add(g);
  }
}

// ---- Git の管理対象（と、まだ追加していない管理対象外でないファイル）を走査 ----
const listed = (args: string[]) => execFileSync("git", args, { encoding: "utf8" }).split("\n").filter(Boolean);
const files = [...new Set([...listed(["ls-files"]), ...listed(["ls-files", "--others", "--exclude-standard"])])].filter(
  (f) => !SKIP.some((re) => re.test(f)) && existsSync(f) && statSync(f).isFile(),
);

type Finding = { file: string; line: number; kind: string; match: string };
const findings: Finding[] = [];
for (const file of files) {
  const lines = readFileSync(file, "utf8").split("\n");
  lines.forEach((raw, i) => {
    const line = normalizeForMatch(raw);
    if (!line) return;
    for (const [k, kind] of exact) {
      if (line.includes(k)) {
        findings.push({ file, line: i + 1, kind, match: k });
        return;
      }
    }
    for (let j = 0; j + NGRAM <= line.length; j++) {
      const g = line.slice(j, j + NGRAM);
      if (grams.has(g)) {
        findings.push({ file, line: i + 1, kind: "本文・質問の連続8文字", match: g });
        return;
      }
    }
  });
}

console.log(`目印: 連続${NGRAM}文字 ${grams.size} 個 / 語句 ${exact.size} 個、確認したファイル: ${files.length} 件`);
if (!findings.length) {
  console.log("✅ Git の管理対象のファイルに配布データの文言は見つかりませんでした");
  process.exit(0);
}
const byFile = new Map<string, Finding[]>();
for (const f of findings) (byFile.get(f.file) ?? byFile.set(f.file, []).get(f.file)!).push(f);
for (const [file, fs] of byFile) {
  console.log(`\n✗ ${file}（${fs.length} 行）`);
  for (const f of fs.slice(0, 50)) console.log(`   ${String(f.line).padStart(4)}: [${f.kind}] ${f.match}`);
  if (fs.length > 50) console.log(`   … ほか ${fs.length - 50} 行`);
}
console.log(`\n❌ 配布データの文言が ${byFile.size} ファイル・${findings.length} 行で見つかりました`);
process.exit(1);
