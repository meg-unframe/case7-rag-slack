import { describe, expect, it } from "vitest";
import { createGraphClient, GraphRequestError } from "@/lib/sharepoint/graph";

const SECRET = "test-client-secret-value";

type Call = { url: string; init: RequestInit };

/** 疑似 fetch（login / graph の応答を URL ごとに返す。Microsoft には接続しない） */
function fakeFetch(routes: (url: string, init: RequestInit, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    return routes(url, init, calls.length);
  }) as typeof fetch;
  return { f, calls };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const tokenRes = () => json({ access_token: "access-token-1", expires_in: 3600 });

const base = { tenantId: "tenant-1", clientId: "client-1", clientSecret: SECRET, driveId: "drive-1" };
const noSleep = { sleep: async () => {} };

describe("Microsoft Graph クライアント（疑似 fetch）", () => {
  it("クライアント資格情報でトークンを取得し、期限内は再利用する", async () => {
    let t = 0;
    const { f, calls } = fakeFetch((url) => (url.includes("/oauth2/") ? tokenRes() : json({ value: [] })));
    const g = createGraphClient({ ...base, fetch: f, now: () => t, retry: noSleep });
    await g.listDriveItems();
    await g.listDriveItems();
    const tokenCalls = calls.filter((c) => c.url.includes("/oauth2/"));
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0].url).toBe("https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token");
    const body = new URLSearchParams(String(tokenCalls[0].init.body));
    expect(Object.fromEntries(body)).toMatchObject({ grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default", client_id: "client-1" });
    expect(calls.filter((c) => !c.url.includes("/oauth2/")).every((c) => (c.init.headers as Record<string, string>).Authorization === "Bearer access-token-1")).toBe(true);

    t = 3600_000; // 期限切れ → 取り直す
    await g.listDriveItems();
    expect(calls.filter((c) => c.url.includes("/oauth2/"))).toHaveLength(2);
  });

  it("delta をページ送りで最後まで取得し、ファイル・フォルダ・削除済みを区別する", async () => {
    const page2 = "https://graph.microsoft.com/v1.0/drives/drive-1/root/delta?token=p2";
    const { f, calls } = fakeFetch((url) => {
      if (url.includes("/oauth2/")) return tokenRes();
      if (url === page2)
        return json({
          value: [{ id: "f2", name: "b.docx", file: {}, deleted: {}, parentReference: { path: "/drives/drive-1/root:/x" } }],
          "@odata.deltaLink": "https://graph.microsoft.com/v1.0/drives/drive-1/root/delta?token=end",
        });
      return json({
        value: [
          { id: "root", name: "root", folder: {} },
          { id: "f1", name: "a.pdf", file: {}, size: 10, webUrl: "https://example/a.pdf", lastModifiedDateTime: "2026-12-01T00:00:00Z", parentReference: { path: "/drives/drive-1/root:/x" } },
        ],
        "@odata.nextLink": page2,
      });
    });
    const items = await createGraphClient({ ...base, fetch: f, retry: noSleep }).listDriveItems();
    expect(calls.filter((c) => !c.url.includes("/oauth2/")).map((c) => c.url)).toEqual(["https://graph.microsoft.com/v1.0/drives/drive-1/root/delta", page2]);
    expect(items).toEqual([
      { id: "root", name: "root", parentPath: null, webUrl: null, lastModifiedDateTime: null, size: null, isFile: false, deleted: false },
      { id: "f1", name: "a.pdf", parentPath: "/drives/drive-1/root:/x", webUrl: "https://example/a.pdf", lastModifiedDateTime: "2026-12-01T00:00:00Z", size: 10, isFile: true, deleted: false },
      { id: "f2", name: "b.docx", parentPath: "/drives/drive-1/root:/x", webUrl: null, lastModifiedDateTime: null, size: null, isFile: true, deleted: true },
    ]);
  });

  it("次ページの URL が Graph 以外のホストなら、トークンを送らずに止める", async () => {
    const { f, calls } = fakeFetch((url) =>
      url.includes("/oauth2/") ? tokenRes() : json({ value: [], "@odata.nextLink": "https://evil.example.com/steal" }),
    );
    await expect(createGraphClient({ ...base, fetch: f, retry: noSleep }).listDriveItems()).rejects.toThrow(/想定外の次ページ URL/);
    expect(calls.some((c) => c.url.includes("evil.example.com"))).toBe(false);
  });

  it("ファイルの中身を取得する", async () => {
    const { f, calls } = fakeFetch((url) => (url.includes("/oauth2/") ? tokenRes() : new Response(new Uint8Array([1, 2, 3]))));
    const data = await createGraphClient({ ...base, fetch: f, retry: noSleep }).download("item/1");
    expect([...data]).toEqual([1, 2, 3]);
    expect(calls.at(-1)!.url).toBe("https://graph.microsoft.com/v1.0/drives/drive-1/items/item%2F1/content");
  });

  it("429 は Retry-After を優先して再試行し、401 は再試行しない。エラーに認証情報を含めない", async () => {
    const waits: number[] = [];
    let n = 0;
    const { f } = fakeFetch((url) => {
      if (url.includes("/oauth2/")) return tokenRes();
      n++;
      return n === 1 ? json({ error: { code: "TooManyRequests" } }, 429, { "Retry-After": "3" }) : json({ value: [] });
    });
    await createGraphClient({ ...base, fetch: f, retry: { sleep: async (ms) => void waits.push(ms) } }).listDriveItems();
    expect(waits).toEqual([3000]);

    const denied = fakeFetch((url) => (url.includes("/oauth2/") ? json({ error: "invalid_client" }, 401) : json({ value: [] })));
    const err = await createGraphClient({ ...base, fetch: denied.f, retry: { sleep: async () => {} } })
      .listDriveItems()
      .catch((e) => e);
    expect(err).toBeInstanceOf(GraphRequestError);
    expect((err as GraphRequestError).status).toBe(401);
    expect(denied.calls).toHaveLength(1); // 再試行していない
    expect(String((err as Error).message)).toContain("invalid_client");
    expect(String((err as Error).message)).not.toContain(SECRET);
  });

  it("通信エラーは再試行し、4回失敗したら打ち切る", async () => {
    const { f, calls } = fakeFetch(() => {
      throw new TypeError("fetch failed");
    });
    await expect(createGraphClient({ ...base, fetch: f, retry: noSleep }).listDriveItems()).rejects.toThrow(/4回試行して失敗/);
    expect(calls).toHaveLength(4);
  });
});
