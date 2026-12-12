import type { DriveItem, GraphClient } from "@/lib/sharepoint/graph";

/** 疑似 Graph（SharePoint のドキュメントライブラリをメモリ上で再現）。Microsoft には接続しない */
export class FakeGraph implements GraphClient {
  items = new Map<string, DriveItem & { data?: Uint8Array }>();
  downloads: string[] = [];
  listCalls = 0;
  failDownload = new Set<string>();

  constructor(private readonly driveId = "drive-1") {}

  put(id: string, name: string, data: Uint8Array, opts: { folder?: string; modified?: string } = {}) {
    const folder = opts.folder ?? "/取り込み";
    this.items.set(id, {
      id,
      name,
      parentPath: `/drives/${this.driveId}/root:${folder === "/" ? "" : folder}`,
      webUrl: `https://example.sharepoint.com/sites/kb/Shared%20Documents${folder === "/" ? "" : folder}/${encodeURIComponent(name)}`,
      lastModifiedDateTime: opts.modified ?? "2026-12-01T00:00:00Z",
      size: data.byteLength,
      isFile: true,
      deleted: false,
      data,
    });
  }

  folder(id: string, name: string, parent = "/") {
    this.items.set(id, { id, name, parentPath: `/drives/${this.driveId}/root:${parent === "/" ? "" : parent}`, webUrl: null, lastModifiedDateTime: null, size: null, isFile: false, deleted: false });
  }

  remove(id: string) {
    const i = this.items.get(id);
    if (i) this.items.set(id, { ...i, deleted: true, isFile: false, parentPath: null, data: undefined });
  }

  async listDriveItems() {
    this.listCalls++;
    return [...this.items.values()].map((i) => ({ id: i.id, name: i.name, parentPath: i.parentPath, webUrl: i.webUrl, lastModifiedDateTime: i.lastModifiedDateTime, size: i.size, isFile: i.isFile, deleted: i.deleted }));
  }

  async download(id: string) {
    this.downloads.push(id);
    if (this.failDownload.has(id)) throw new Error("simulated download failure");
    const i = this.items.get(id);
    if (!i?.data) throw new Error(`no such file: ${id}`);
    return i.data;
  }
}
