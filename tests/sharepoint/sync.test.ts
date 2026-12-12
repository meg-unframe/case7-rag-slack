import { describe, expect, it } from "vitest";
import { fakeEmbedder, type Embedder } from "@/lib/embedding";
import { ingestFiles } from "@/lib/ingest/pipeline";
import type { SourceStateReader } from "@/lib/ingest/store";
import { folderOf, inFolder, sharePointKey, syncSharePoint } from "@/lib/sharepoint/sync";
import { makeDocx } from "../fixtures/make-docx";
import { FakeGraph } from "../helpers/fake-graph";
import { MemoryStore } from "../helpers/memory-store";

/** MemoryStore に「取り込み元の更新日時の読み取り」を足したもの（本番の SupabaseStore と同じ契約） */
class StateStore extends MemoryStore implements SourceStateReader {
  async listSourceModifiedAt(prefix: string) {
    return new Map([...this.docs].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, v.doc.source_modified_at]));
  }
}

const docx = (dept: string | null, body = "本文です。三十文字を超えるように説明を書いておきます。") =>
  makeDocx({ title: "架空の報告書", headerLine: dept ? `部署: ${dept}` : undefined, sections: [{ heading: "1. 概要", paragraphs: [body] }] });

function countingEmbedder() {
  const base = fakeEmbedder();
  const calls: number[] = [];
  const embedder: Embedder = { model: base.model, embed: async (x) => (calls.push(x.length), base.embed(x)) };
  return { embedder, calls };
}

async function setup() {
  const graph = new FakeGraph();
  const store = new StateStore();
  const { embedder, calls } = countingEmbedder();
  const run = (extra: Partial<Parameters<typeof syncSharePoint>[0]> = {}) =>
    syncSharePoint({ graph, store, embedder, trigger: "cron", folderPath: "/取り込み", ...extra });
  return { graph, store, embedCalls: calls, run };
}

describe("SharePoint の差分取り込み（疑似 Graph）", () => {
  it("対象フォルダの .pdf / .docx だけを取り込み、source_key・出典 URL・更新日時・部署を保存する", async () => {
    const { graph, store, run } = await setup();
    graph.folder("dir", "取り込み");
    graph.put("i1", "it.docx", await docx("IT"));
    graph.put("i2", "hr.docx", await docx("人事"), { folder: "/取り込み/人事" });
    graph.put("i3", "outside.docx", await docx("営業"), { folder: "/その他" });
    graph.put("i4", "memo.txt", new TextEncoder().encode("対象外"));

    const r = await run();
    expect(r).toMatchObject({ listed: 2, unchanged: 0, downloaded: 2, deferred: 0, downloadFailed: 0, unsupported: 1, missingInSource: 0 });
    expect(r.stats).toEqual({ docs_seen: 2, docs_ingested: 2, docs_skipped: 0, docs_failed: 0 });
    expect(graph.downloads.sort()).toEqual(["i1", "i2"]);

    const it = store.docs.get(sharePointKey("i1"))!.doc;
    expect(it).toMatchObject({ source_key: "sharepoint:i1", department_code: "it", source_type: "docx", source_modified_at: "2026-12-01T00:00:00Z" });
    expect(it.source_url).toMatch(/^https:\/\/example\.sharepoint\.com\//);
    expect(store.docs.get(sharePointKey("i2"))!.doc.department_code).toBe("hr");
    expect(store.docs.has("it.docx")).toBe(false); // ファイル名ではなく SharePoint の ID で管理
    expect([...store.runs.values()].map((x) => [x.source, x.status])).toEqual([["sharepoint", "succeeded"]]);
  });

  it("変更がなければダウンロードも Embedding もしない（実行履歴は残る）", async () => {
    const { graph, store, embedCalls, run } = await setup();
    graph.put("i1", "a.docx", await docx("IT"));
    await run();
    const embedsAfterFirst = embedCalls.length;
    graph.downloads = [];

    const r = await run();
    expect(r).toMatchObject({ listed: 1, unchanged: 1, downloaded: 0 });
    expect(r.stats).toEqual({ docs_seen: 0, docs_ingested: 0, docs_skipped: 0, docs_failed: 0 });
    expect(graph.downloads).toEqual([]);
    expect(embedCalls.length).toBe(embedsAfterFirst);
    expect(store.runs.size).toBe(2);
  });

  it("更新日時が変わり内容も変わったら取り込み直す。日時だけ変わり内容が同じなら Embedding しない", async () => {
    const { graph, store, embedCalls, run } = await setup();
    graph.put("i1", "a.docx", await docx("IT"));
    await run();
    const id = store.docs.get("sharepoint:i1")!.id;

    graph.put("i1", "a.docx", await docx("IT", "内容を更新しました。三十文字を超えるように説明を書き足しておきます。"), { modified: "2026-12-05T00:00:00Z" });
    const r1 = await run();
    expect(r1.stats.docs_ingested).toBe(1);
    expect(store.docs.get("sharepoint:i1")!).toMatchObject({ id }); // 同じ文書を置き換え（重複しない）
    expect(store.docs.get("sharepoint:i1")!.doc.source_modified_at).toBe("2026-12-05T00:00:00Z");

    const before = embedCalls.length;
    const same = store.docs.get("sharepoint:i1")!; // 同じ内容のまま日時だけ変える
    graph.put("i1", "a.docx", graph.items.get("i1")!.data!, { modified: "2026-12-06T00:00:00Z" });
    const r2 = await run();
    expect(r2.downloaded).toBe(1);
    expect(r2.stats.docs_skipped).toBe(1);
    expect(embedCalls.length).toBe(before);
    expect(store.docs.get("sharepoint:i1")).toBe(same);
  });

  it("ファイル名を変えても（同じ ID なら）同じ文書として扱う", async () => {
    const { graph, store, run } = await setup();
    graph.put("i1", "old.docx", await docx("IT"));
    await run();
    graph.put("i1", "new.docx", graph.items.get("i1")!.data!, { modified: "2026-12-02T00:00:00Z" });
    await run();
    expect([...store.docs.keys()]).toEqual(["sharepoint:i1"]);
  });

  it("部署の記載がない文書は推測せずに失敗として記録し、次回も再び対象にする", async () => {
    const { graph, store, run } = await setup();
    graph.put("i1", "no-dept.docx", await docx(null));
    const r1 = await run();
    expect(r1.stats.docs_failed).toBe(1);
    expect(r1.results[0]).toMatchObject({ status: "failed", code: "DEPARTMENT_MISSING" });
    expect(store.docs.size).toBe(0);
    expect(store.audits.at(-1)).toMatchObject({ action: "ingest_error", metadata: { source_key: "sharepoint:i1" } });
    const r2 = await run();
    expect(r2.downloaded).toBe(1);
  });

  it("SharePoint から消えたファイルは件数だけ報告し、DB からは削除しない", async () => {
    const { graph, store, run } = await setup();
    graph.put("i1", "a.docx", await docx("IT"));
    await run();
    graph.remove("i1");
    const warnings: string[] = [];
    const r = await run({ onWarning: (m) => warnings.push(m) });
    expect(r.missingInSource).toBe(1);
    expect(store.docs.has("sharepoint:i1")).toBe(true);
    expect(warnings.some((w) => w.includes("削除はしていません"))).toBe(true);
  });

  it("ダウンロードに失敗したファイルは次回に回し、ほかのファイルは取り込む", async () => {
    const { graph, store, run } = await setup();
    graph.put("i1", "a.docx", await docx("IT"));
    graph.put("i2", "b.docx", await docx("IT"));
    graph.failDownload.add("i1");
    const r = await run();
    expect(r).toMatchObject({ downloaded: 1, downloadFailed: 1 });
    expect([...store.docs.keys()]).toEqual(["sharepoint:i2"]);
    graph.failDownload.clear();
    const r2 = await run();
    expect(r2.stats.docs_ingested).toBe(1);
  });

  it("件数の上限を超えた分は次回に持ち越す", async () => {
    const { graph, store, run } = await setup();
    for (const i of [1, 2, 3]) graph.put(`i${i}`, `${i}.docx`, await docx("IT", `${i}件目の本文です。三十文字を超えるように説明を書いておきます。`));
    const r1 = await run({ maxFiles: 2 });
    expect(r1).toMatchObject({ downloaded: 2, deferred: 1 });
    const r2 = await run({ maxFiles: 2 });
    expect(r2).toMatchObject({ downloaded: 1, deferred: 0, unchanged: 2 });
    expect(store.docs.size).toBe(3);
  });

  it("時間の上限を過ぎたら新しいダウンロード・取り込みを始めず、次回に持ち越す", async () => {
    const { graph, store, run } = await setup();
    for (const i of [1, 2, 3]) graph.put(`i${i}`, `${i}.docx`, await docx("IT", `${i}件目の本文です。三十文字を超えるように説明を書いておきます。`));
    let t = 0;
    const origDownload = graph.download.bind(graph);
    graph.download = async (id) => {
      t += 100; // 1件ダウンロードするたびに時間が進む
      return origDownload(id);
    };
    // 2件ダウンロードした時点（t=200）で期限（150）を過ぎる → 3件目はダウンロードせず、ダウンロード済みの2件も取り込みを始めない
    const r = await run({ now: () => t, deadline: 150 });
    expect(r).toMatchObject({ downloaded: 2, deferred: 3 });
    expect(r.stats).toEqual({ docs_seen: 2, docs_ingested: 0, docs_skipped: 2, docs_failed: 0 });
    expect(store.docs.size).toBe(0);
    expect([...store.runs.values()].at(-1)!.status).toBe("succeeded");

    // 次回（期限なし）にすべて取り込まれる
    const r2 = await run();
    expect(r2).toMatchObject({ downloaded: 3, deferred: 0, unchanged: 0 });
    expect(store.docs.size).toBe(3);
  });
});

describe("フォルダの判定", () => {
  const item = (parentPath: string | null) => ({ id: "x", name: "a.pdf", parentPath, webUrl: null, lastModifiedDateTime: null, size: 1, isFile: true, deleted: false });
  it("Graph の parentReference.path からフォルダを取り出し、配下かどうかを判定する", () => {
    expect(folderOf(item("/drives/d/root:"))).toBe("/");
    expect(folderOf(item("/drives/d/root:/a/%E5%8F%96"))).toBe("/a/取");
    expect(inFolder(item("/drives/d/root:/取り込み/人事"), "/取り込み")).toBe(true);
    expect(inFolder(item("/drives/d/root:/取り込み2"), "/取り込み")).toBe(false);
    expect(inFolder(item("/drives/d/root:/x"), undefined)).toBe(true);
    expect(inFolder(item(null), "/取り込み")).toBe(false);
    expect(inFolder(item("/drives/d/root:/取り込み"), "取り込み/")).toBe(true);
  });
});

describe("取り込み処理の拡張（既存の動作は変えない）", () => {
  it("sourceKey を指定するとファイル名の代わりに使い、未指定なら従来どおりファイル名", async () => {
    const store = new MemoryStore();
    await ingestFiles([{ name: "a.docx", data: await docx("IT"), sourceKey: "sharepoint:abc" }, { name: "b.docx", data: await docx("IT", "別の本文です。三十文字を超えるように説明を書いておきます。") }], {
      store,
      embedder: fakeEmbedder(),
      trigger: "cli",
    });
    expect([...store.docs.keys()].sort()).toEqual(["b.docx", "sharepoint:abc"]);
  });

  it("shouldStop が true になったら、まだ始めていない文書を持ち越しにする", async () => {
    const store = new MemoryStore();
    let stop = false;
    const files = await Promise.all([1, 2, 3].map(async (i) => ({ name: `${i}.docx`, data: await docx("IT", `${i}件目の本文です。三十文字を超えるように説明を書いておきます。`) })));
    const r = await ingestFiles(files, {
      store,
      embedder: { model: "fake-hash-1536", embed: async (x) => ((stop = true), fakeEmbedder().embed(x)) },
      trigger: "cron",
      concurrency: 1,
      shouldStop: () => stop,
    });
    expect(r.results.map((x) => (x.status === "skipped" && x.deferred ? "deferred" : x.status))).toEqual(["ingested", "deferred", "deferred"]);
    expect(r.stats).toEqual({ docs_seen: 3, docs_ingested: 1, docs_skipped: 2, docs_failed: 0 });
    expect(store.audits.map((a) => a.action)).toEqual(["ingest"]); // 持ち越しは監査ログに「スキップ」として残さない
  });
});
