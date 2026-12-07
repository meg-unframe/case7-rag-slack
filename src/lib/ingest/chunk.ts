import { splitSentences } from "./reflow";
import { DEFAULT_CHUNK_OPTIONS, type Block, type Chunk, type ChunkOptions } from "./types";

/**
 * セクション（見出し）単位のチャンキング。
 *  1. 見出しごとにセクションを作る（見出しがない文書は全体で1セクション）
 *  2. 本文が minChars 未満のセクションは次（末尾なら前）のセクションへ結合
 *  3. maxChars を超えるセクションは 段落/箇条 → 文 → 文字 の順で区切って分割し、
 *     直前チャンク末尾 overlapChars 文字以内を次チャンクの先頭に重ねる。
 *     2つ目以降のチャンクには見出しを「（続き）」付きで前置する。
 * content の長さは見出しを含めて必ず maxChars 以下。
 */
type Line = { text: string; page: number | null; heading: boolean };
type Section = { titles: string[]; headingLine: string | null; lines: Line[] };

const bodyLength = (s: Section) => s.lines.filter((l) => !l.heading).reduce((n, l) => n + l.text.length, 0);

function toSections(blocks: Block[]): Section[] {
  const sections: Section[] = [];
  let cur: Section = { titles: [], headingLine: null, lines: [] };
  for (const b of blocks) {
    if (b.kind === "title") continue;
    if (b.kind === "heading") {
      if (cur.lines.length) sections.push(cur);
      cur = { titles: [b.text], headingLine: b.text, lines: [{ text: b.text, page: b.pageStart, heading: true }] };
      continue;
    }
    const text = b.kind === "list_item" ? `・${b.text}` : b.text;
    cur.lines.push({ text, page: b.pageStart, heading: false });
    if (b.pageEnd !== null && b.pageEnd !== b.pageStart) cur.lines.push({ text: "", page: b.pageEnd, heading: false });
  }
  if (cur.lines.length) sections.push(cur);
  return sections
    .map((s) => ({ ...s, lines: s.lines.filter((l) => l.text || l.page !== null) }))
    .filter((s) => s.lines.some((l) => l.text));
}

function mergeShort(sections: Section[], minChars: number): Section[] {
  const out = [...sections];
  for (let i = 0; i < out.length && out.length > 1; ) {
    if (bodyLength(out[i]) >= minChars) {
      i++;
      continue;
    }
    const [a, b, at] = i + 1 < out.length ? [out[i], out[i + 1], i] : [out[i - 1], out[i], i - 1];
    out.splice(at, 2, {
      titles: [...a.titles, ...b.titles],
      headingLine: a.headingLine ?? b.headingLine,
      lines: [...a.lines, ...b.lines],
    });
    i = Math.max(0, at);
  }
  return out;
}

/** budget 以下の断片に分解（段落/箇条 → 文 → 文字） */
function atomize(lines: Line[], budget: number): Line[] {
  const out: Line[] = [];
  for (const l of lines) {
    if (l.text.length <= budget) {
      out.push(l);
      continue;
    }
    for (const s of splitSentences(l.text)) {
      for (let i = 0; i < s.length; i += budget) out.push({ ...l, text: s.slice(i, i + budget) });
    }
  }
  return out;
}

/** 直前チャンク本文の末尾から overlapChars 以内（文の切れ目を優先） */
function tailOverlap(lines: Line[], overlapChars: number): Line | null {
  if (overlapChars <= 0) return null;
  const body = lines.filter((l) => !l.heading && l.text);
  if (!body.length) return null;
  const text = body.map((l) => l.text).join("\n");
  const sentences = splitSentences(text);
  let tail = "";
  for (let i = sentences.length - 1; i >= 0; i--) {
    const next = tail ? `${sentences[i]}\n${tail}` : sentences[i];
    if (next.length > overlapChars) break;
    tail = next;
  }
  if (!tail) tail = text.slice(-overlapChars);
  return { text: tail, page: body[body.length - 1].page, heading: false };
}

function splitSection(s: Section, opts: ChunkOptions): Line[][] {
  const render = (ls: Line[]) => ls.map((l) => l.text).filter(Boolean).join("\n");
  if (render(s.lines).length <= opts.maxChars) return [s.lines];

  const contPrefix = s.headingLine ? `${s.headingLine}（続き）` : null;
  const budget = opts.maxChars - (contPrefix ? contPrefix.length + 1 : 0);
  const overlapChars = Math.min(opts.overlapChars, Math.floor(budget / 2));
  const units = atomize(s.lines, budget);

  const pieces: Line[][] = [];
  let cur: Line[] = [];
  const len = (ls: Line[]) => render(ls).length;
  for (const u of units) {
    if (cur.length && len([...cur, u]) > budget) {
      pieces.push(cur);
      const ov = tailOverlap(cur, overlapChars);
      cur = ov && len([ov, u]) <= budget ? [ov] : [];
    }
    cur.push(u);
  }
  if (cur.some((l) => l.text && !l.heading)) pieces.push(cur);

  return pieces.map((p, i) =>
    i > 0 && contPrefix ? [{ text: contPrefix, page: p.find((l) => l.page !== null)?.page ?? null, heading: true }, ...p] : p,
  );
}

export function buildChunks(
  blocks: Block[],
  meta: { title: string; customer?: string },
  opts: ChunkOptions = DEFAULT_CHUNK_OPTIONS,
): Chunk[] {
  const sections = mergeShort(toSections(blocks), opts.minChars);
  const context = [`文書: ${meta.title}`, meta.customer ? `客先: ${meta.customer}` : null].filter(Boolean).join("\n");

  const chunks: Chunk[] = [];
  for (const s of sections) {
    for (const piece of splitSection(s, opts)) {
      const content = piece.map((l) => l.text).filter(Boolean).join("\n");
      const pages = piece.map((l) => l.page).filter((p): p is number => p !== null);
      chunks.push({
        index: chunks.length,
        sectionTitle: s.titles.length ? s.titles.join(" / ") : null,
        content,
        embeddingText: `${context}\n${content}`,
        pageStart: pages.length ? Math.min(...pages) : null,
        pageEnd: pages.length ? Math.max(...pages) : null,
      });
    }
  }
  return chunks;
}
