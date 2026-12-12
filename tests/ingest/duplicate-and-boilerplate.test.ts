import { afterEach, describe, expect, it } from "vitest";
import { missingCronIngestConfig } from "@/lib/cron/config";
import { fakeEmbedder } from "@/lib/embedding";
import { BOILERPLATE_ENV, isBoilerplate, loadBoilerplatePatterns } from "@/lib/ingest/boilerplate";
import { ingestFiles } from "@/lib/ingest/pipeline";
import { makeDocx } from "../fixtures/make-docx";
import { MemoryStore } from "../helpers/memory-store";

const docx = (dept: string, body = "本文です。三十文字を超えるように説明を書いておきます。") =>
  makeDocx({ title: "架空の報告書", headerLine: `部署: ${dept}`, sections: [{ heading: "1. 概要", paragraphs: [body] }] });

describe("二重登録の防止（同じ内容の文書が別の source_key で登録済みならスキップ）", () => {
  it("手元から取り込んだ文書と同じ内容を SharePoint から取り込もうとするとスキップし、監査ログに重複元を残す", async () => {
    const store = new MemoryStore();
    const data = await docx("IT");
    await ingestFiles([{ name: "a.docx", data }], { store, embedder: fakeEmbedder(), trigger: "cli" });
    let embeds = 0;
    const r = await ingestFiles([{ name: "a.docx", data, sourceKey: "sharepoint:item-1" }], {
      store,
      embedder: { model: "fake-hash-1536", embed: async (x) => (embeds++, fakeEmbedder().embed(x)) },
      trigger: "cron",
      source: "sharepoint",
    });
    expect(r.results[0]).toMatchObject({ status: "skipped", reason: "同じ内容の文書が登録済み（a.docx）" });
    expect(embeds).toBe(0); // Embedding の費用をかけない
    expect([...store.docs.keys()]).toEqual(["a.docx"]);
    expect(store.audits.at(-1)).toMatchObject({
      action: "ingest_skip",
      metadata: { source_key: "sharepoint:item-1", reason: "duplicate_content", duplicate_of: "a.docx" },
    });
  });

  it("逆向き（SharePoint が先）でも、同じ内容を手元から取り込むとスキップする", async () => {
    const store = new MemoryStore();
    const data = await docx("IT");
    await ingestFiles([{ name: "a.docx", data, sourceKey: "sharepoint:item-1" }], { store, embedder: fakeEmbedder(), trigger: "cron" });
    const r = await ingestFiles([{ name: "a.docx", data }], { store, embedder: fakeEmbedder(), trigger: "cli" });
    expect(r.stats).toMatchObject({ docs_ingested: 0, docs_skipped: 1 });
    expect([...store.docs.keys()]).toEqual(["sharepoint:item-1"]);
  });

  it("SharePoint に同じファイルが2つあっても1件だけ登録する。内容が違えばどちらも登録する", async () => {
    const store = new MemoryStore();
    const same = await docx("IT");
    const other = await docx("IT", "別の本文です。三十文字を超えるように説明を書いておきます。");
    const r = await ingestFiles(
      [
        { name: "a.docx", data: same, sourceKey: "sharepoint:1" },
        { name: "a-copy.docx", data: same, sourceKey: "sharepoint:2" },
        { name: "b.docx", data: other, sourceKey: "sharepoint:3" },
      ],
      { store, embedder: fakeEmbedder(), trigger: "cron", concurrency: 1 },
    );
    expect(r.results.map((x) => x.status)).toEqual(["ingested", "skipped", "ingested"]);
    expect([...store.docs.keys()].sort()).toEqual(["sharepoint:1", "sharepoint:3"]);
  });

  it("同じ source_key の再取り込み（内容の変更・force）は従来どおり", async () => {
    const store = new MemoryStore();
    const files = [{ name: "a.docx", data: await docx("IT") }];
    await ingestFiles(files, { store, embedder: fakeEmbedder(), trigger: "cli" });
    const r = await ingestFiles(files, { store, embedder: fakeEmbedder(), trigger: "cli", force: true });
    expect(r.stats.docs_ingested).toBe(1);
    const changed = [{ name: "a.docx", data: await docx("IT", "更新した本文です。三十文字を超えるように説明を書いておきます。") }];
    expect((await ingestFiles(changed, { store, embedder: fakeEmbedder(), trigger: "cli" })).stats.docs_ingested).toBe(1);
  });
});

describe("定型文の照合パターン（環境変数 → ローカルの設定ファイル）", () => {
  const saved = { patterns: process.env[BOILERPLATE_ENV], file: process.env.INGEST_BOILERPLATE_PATTERNS_FILE };
  afterEach(() => {
    for (const [k, v] of [
      [BOILERPLATE_ENV, saved.patterns],
      ["INGEST_BOILERPLATE_PATTERNS_FILE", saved.file],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("環境変数のパターンをファイルより優先して使う", () => {
    process.env[BOILERPLATE_ENV] = JSON.stringify(["^架空の注記: この文書は検証用です。?$"]);
    process.env.INGEST_BOILERPLATE_PATTERNS_FILE = "/nonexistent/patterns.json";
    const p = loadBoilerplatePatterns();
    expect(p).toHaveLength(1);
    expect(isBoilerplate("架空の注記: この文書は検証用です。", p)).toBe(true);
    expect(isBoilerplate("本文です。", p)).toBe(false);
  });

  it("環境変数が空ならファイル、どちらも無ければパターンなし", () => {
    process.env[BOILERPLATE_ENV] = "  ";
    process.env.INGEST_BOILERPLATE_PATTERNS_FILE = "/nonexistent/patterns.json";
    expect(loadBoilerplatePatterns()).toEqual([]);
  });

  it("JSON でない・配列でない・空文字・正規表現として不正ならエラー（パターンの文言はエラーに含めない）", () => {
    for (const v of ["not-json-秘密の文言", '{"patterns":["^a$"]}', '[""]', '["(unclosed"]', "[1]"]) {
      process.env[BOILERPLATE_ENV] = v;
      expect(() => loadBoilerplatePatterns()).toThrow(/定型文の照合パターン/);
      try {
        loadBoilerplatePatterns();
      } catch (e) {
        expect((e as Error).message).not.toContain("秘密の文言");
      }
    }
  });
});

describe("Cron の取り込みに必要な設定", () => {
  const KEYS = [
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
    "SUPABASE_SECRET_KEY",
    "OPENAI_API_KEY",
    "MS_TENANT_ID",
    "MS_CLIENT_ID",
    "MS_CLIENT_SECRET",
    "SHAREPOINT_SITE_ID",
    "SHAREPOINT_DRIVE_ID",
    BOILERPLATE_ENV,
    "INGEST_BOILERPLATE_PATTERNS_FILE",
  ];
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  const setAll = () => {
    Object.assign(process.env, {
      NEXT_PUBLIC_SUPABASE_URL: "http://localhost:54321",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "test-publishable",
      SUPABASE_SECRET_KEY: "test-secret",
      OPENAI_API_KEY: "test-openai",
      MS_TENANT_ID: "t",
      MS_CLIENT_ID: "c",
      MS_CLIENT_SECRET: "s",
      SHAREPOINT_SITE_ID: "site",
      SHAREPOINT_DRIVE_ID: "drive",
      INGEST_BOILERPLATE_PATTERNS_FILE: "/nonexistent/patterns.json",
    });
  };

  it("定型文のパターンが無ければ boilerplate を不足として返す（Cron は 503 で止まる）", () => {
    setAll();
    delete process.env[BOILERPLATE_ENV];
    expect(missingCronIngestConfig()).toEqual(["boilerplate"]);
    process.env[BOILERPLATE_ENV] = "not-json";
    expect(missingCronIngestConfig()).toEqual(["boilerplate"]);
  });

  it("すべて揃えば不足なし。SharePoint の設定が無ければ sharepoint", () => {
    setAll();
    process.env[BOILERPLATE_ENV] = JSON.stringify(["^架空の注記$"]);
    expect(missingCronIngestConfig()).toEqual([]);
    delete process.env.SHAREPOINT_DRIVE_ID;
    expect(missingCronIngestConfig()).toEqual(["sharepoint"]);
  });
});
