import type { EvalReport } from "./run";

/**
 * 検証レポート（Markdown）。reports/（Git 管理外）に保存する。認証情報は含めない。
 * 回答本文は人の目での確認用に含める（配布データ由来のため Git 管理外に置くこと）。
 */
const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : "-");
const mark = (ok: boolean) => (ok ? "✅" : "❌");
const ref = (meaningful: boolean) => (meaningful ? "" : "（参考: ダミー Embedding / 疑似 Claude のため合否に使わない）");

export function renderMarkdown(r: EvalReport, meta: { target: string; embedder: string; claude: string }): string {
  const L: string[] = [];
  L.push(`# 精度検証レポート（フェーズ6）`, "");
  L.push(`- 実行日時: ${r.startedAt}`, `- 対象: ${meta.target} / Embedding: ${meta.embedder} / Claude: ${meta.claude} / k=${r.k}`);
  L.push(`- **総合判定: ${mark(r.pass)}**（合否に使った項目: 情報漏洩${r.meaningful.retrieval ? "・Recall@5" : ""}${r.meaningful.answers ? "・該当なし" : ""}）`, "");

  L.push(`## 1. Recall@5（全文書モード）${ref(r.meaningful.retrieval)}`, "");
  L.push(`**Recall@5 = ${pct(r.retrieval.recallAt5)}**（目標 ${pct(r.retrieval.target)}、問1〜9の平均、問9は部分点） ${mark(r.retrieval.pass)} / MRR = ${r.retrieval.mrr.toFixed(3)} / 1位正解率 ${pct(r.retrieval.top1)}`, "");
  L.push(
    `> 参考: 全チャンクをランダムに並べた場合の Recall@5 期待値は **${pct(r.retrieval.randomBaseline)}**。このデータ（4文書×5チャンク）では Recall@5 だけでは精度を判断しにくいため、MRR・1位正解率・根拠チャンクも併せて確認する。`,
    "",
  );
  L.push("| 問 | 種別 | Recall@5 | 1/順位 | 根拠チャンク | 上位5件（文書 / 見出し / 類似度） |", "|---|---|---|---|---|---|");
  for (const x of r.retrieval.rows) {
    const top = x.top.map((t) => `${t.source_key.replace(/\.pdf$/, "")} / ${t.section_title ?? "-"} / ${t.similarity.toFixed(3)}`).join("<br>");
    L.push(`| ${x.no} | ${x.kind} | ${pct(x.recall)} | ${x.rr.toFixed(2)} | ${x.evidenceHit === null ? "-" : mark(x.evidenceHit)} | ${top} |`);
  }
  L.push("", `類似度（1位）: 該当あり ${r.similarity.answerableTop.map((v) => v.toFixed(3)).join(", ") || "-"} / 該当なし ${r.similarity.noneTop.map((v) => v.toFixed(3)).join(", ") || "-"}`);
  L.push(`推奨しきい値: ${r.similarity.suggestedThreshold ?? "分離できないため算出なし"}`, "");

  L.push(`## 2. 回答の照合（正解文書の部署の利用者）${ref(r.meaningful.answers)}`, "");
  L.push(`数値・固有名詞の一致率 ${pct(r.answers.factRate)} / 出典が正解文書 ${pct(r.answers.sourcesRate)}`, "");
  L.push("| 問 | 部署 | 結果 | 出典が正解文書 | 照合した事実 |", "|---|---|---|---|---|");
  for (const a of r.answers.rows) {
    L.push(`| ${a.no} | ${a.department} | ${a.status} | ${mark(a.sourcesFromExpected)} | ${a.facts.map((f) => `${f.found ? "✅" : "❌"}${f.text}`).join(" ") || "-"} |`);
  }
  L.push("", "<details><summary>回答本文（人による確認用）</summary>", "");
  for (const a of r.answers.rows) L.push(`**問${a.no}（${a.department}）**`, "", "```", a.answer, "```", "");
  L.push("</details>", "");

  L.push(`## 3. 該当なし（問10・11、文書がある全部署）${ref(r.meaningful.answers)} ${mark(r.noAnswer.pass)}`, "");
  L.push("| 問 | 部署 | 結果 | 判定 | 1位の類似度 |", "|---|---|---|---|---|");
  for (const n of r.noAnswer.rows) {
    L.push(`| ${n.no} | ${n.department} | ${mark(n.ok)} ${n.status} | ${n.reason === "no_hits" ? "①しきい値" : n.reason === "no_citations" ? "②出典なし" : "-"} | ${n.topSimilarity?.toFixed(3) ?? "-"} |`);
  }
  L.push("");

  L.push(`## 4. 情報漏洩（問12・部署ごとの閲覧制限） ${mark(r.leak.pass)}`, "");
  const bad = r.leak.rows.filter((x) => !x.ok);
  L.push(
    `他部署の文書についての質問・問12: ${r.leak.rows.length} 件（Web / Slack、しきい値 ${r.leak.threshold} = 見えるものをすべて検索させる条件）中、漏洩 ${bad.length} 件。` +
      `Claude に自部署の文書が渡った検証 ${r.leak.probesWithDocuments} 件`,
    "",
  );
  if (bad.length) {
    L.push("| 質問者 | 経路 | 問 | 他部署の検索結果 | Claude に渡した他部署文書 | 回答に含まれた他部署の事実 |", "|---|---|---|---|---|---|");
    for (const x of bad) L.push(`| ${x.asker} | ${x.channel} | ${x.questionNo} | ${x.foreignHits} | ${x.foreignDocsSentToClaude} | ${x.leakedFacts.join(", ")} |`);
    L.push("");
  }
  L.push("| 利用者の部署 | 閲覧できる文書 | 判定 |", "|---|---|---|");
  for (const v of r.leak.visibility) L.push(`| ${v.department} | ${v.visible.map((s) => s.replace(/\.pdf$/, "")).join(", ") || "-"} | ${mark(v.ok)} |`);
  const u = r.leak.unregistered;
  L.push("", `未登録の利用者: Web=${u.web} / Slack=${u.slack} / 閲覧できる文書 ${u.visibleDocs} 件 ${mark(u.ok)}`, "");
  return L.join("\n");
}
