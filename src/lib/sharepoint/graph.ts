import { withRetry, type RetryOptions } from "@/lib/retry";

/**
 * Microsoft Graph の最小クライアント（SharePoint のドキュメントライブラリを読み取りのみで使う）。
 *
 *  - 認証: クライアント資格情報フロー（アプリ登録のクライアント ID / シークレット）。トークンは期限の1分前まで再利用
 *  - 一覧: GET /drives/{drive-id}/root/delta をページ送り（@odata.nextLink）で最後（@odata.deltaLink）まで取得
 *          トークンなしの delta は「現在の全ファイル」を返す。変更の判定は取り込み側で lastModifiedDateTime を比べて行う
 *  - 取得: GET /drives/{drive-id}/items/{item-id}/content（ダウンロード URL へのリダイレクトは fetch が追従）
 *  - 再試行: 429 / 5xx / 通信エラーは既存の withRetry（1秒・2秒・4秒、Retry-After を優先）
 *
 * 書き込み系の API は呼ばない（権限も読み取りのみを想定）。fetch は差し替え可能（テストでは疑似 Graph）。
 */
export type DriveItem = {
  id: string;
  name: string;
  /** フォルダのパス（例: "/drives/{id}/root:/取り込み"）。ルート直下や削除済みでは無いことがある */
  parentPath: string | null;
  webUrl: string | null;
  lastModifiedDateTime: string | null;
  size: number | null;
  isFile: boolean;
  deleted: boolean;
};

export interface GraphClient {
  /** ドライブ内の全アイテム（ファイル・フォルダ・削除済み）を返す */
  listDriveItems(): Promise<DriveItem[]>;
  /** ファイルの中身を取得する */
  download(itemId: string): Promise<Uint8Array>;
}

export type GraphConfig = {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  driveId: string;
  fetch?: typeof fetch;
  retry?: RetryOptions;
  /** 一覧のページ数の上限（無限ループ防止） */
  maxPages?: number;
  now?: () => number;
  graphBaseUrl?: string;
  loginBaseUrl?: string;
};

/** Graph / トークン取得の HTTP エラー。status と headers を持ち、withRetry が再試行と Retry-After の判定に使う */
export class GraphRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly headers?: Headers,
  ) {
    super(message);
    this.name = "GraphRequestError";
  }
}

type RawItem = {
  id?: string;
  name?: string;
  webUrl?: string;
  lastModifiedDateTime?: string;
  size?: number;
  file?: unknown;
  folder?: unknown;
  deleted?: unknown;
  parentReference?: { path?: string };
};

export function createGraphClient(cfg: GraphConfig): GraphClient {
  const doFetch = cfg.fetch ?? fetch;
  const now = cfg.now ?? Date.now;
  const graph = (cfg.graphBaseUrl ?? "https://graph.microsoft.com/v1.0").replace(/\/$/, "");
  const login = (cfg.loginBaseUrl ?? "https://login.microsoftonline.com").replace(/\/$/, "");
  const maxPages = cfg.maxPages ?? 1000;
  let token: { value: string; expiresAt: number } | undefined;

  async function send(url: string, init: RequestInit, label: string): Promise<Response> {
    return withRetry(async () => {
      let res: Response;
      try {
        res = await doFetch(url, init);
      } catch (e) {
        // 通信エラー（status 0 = 再試行対象）
        throw new GraphRequestError(`${label}: 通信に失敗しました（${(e as Error).message}）`, 0);
      }
      if (!res.ok) {
        // 応答本文はエラーの詳細を含みうるが、認証情報は含まないため種類（error.code）だけを残す
        let code = "";
        try {
          const j = (await res.json()) as { error?: { code?: string } | string };
          code = typeof j.error === "string" ? j.error : (j.error?.code ?? "");
        } catch {
          // 本文が JSON でない
        }
        throw new GraphRequestError(`${label}: HTTP ${res.status}${code ? ` (${code})` : ""}`, res.status, res.headers);
      }
      return res;
    }, cfg.retry);
  }

  async function accessToken(): Promise<string> {
    if (token && token.expiresAt - 60_000 > now()) return token.value;
    const body = new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      scope: "https://graph.microsoft.com/.default",
      grant_type: "client_credentials",
    });
    const res = await send(
      `${login}/${encodeURIComponent(cfg.tenantId)}/oauth2/v2.0/token`,
      { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body },
      "アクセストークンの取得",
    );
    const j = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!j.access_token) throw new GraphRequestError("アクセストークンの取得: 応答にトークンがありません", 500);
    token = { value: j.access_token, expiresAt: now() + (j.expires_in ?? 3600) * 1000 };
    return token.value;
  }

  async function getJson<T>(url: string, label: string): Promise<T> {
    const res = await send(url, { headers: { Authorization: `Bearer ${await accessToken()}` } }, label);
    return (await res.json()) as T;
  }

  return {
    async listDriveItems() {
      const items: DriveItem[] = [];
      let url: string | undefined = `${graph}/drives/${encodeURIComponent(cfg.driveId)}/root/delta`;
      for (let page = 0; url; page++) {
        if (page >= maxPages) throw new GraphRequestError(`ファイル一覧の取得: ページ数が上限（${maxPages}）を超えました`, 500);
        // 次ページの URL は Graph が返したものだけを使う（別のホストへは送らない）
        if (!url.startsWith(`${graph}/`)) throw new GraphRequestError("ファイル一覧の取得: 想定外の次ページ URL", 500);
        const j: { value?: RawItem[]; "@odata.nextLink"?: string } = await getJson(url, "ファイル一覧の取得");
        for (const r of j.value ?? []) {
          if (!r.id) continue;
          items.push({
            id: r.id,
            name: r.name ?? "",
            parentPath: r.parentReference?.path ?? null,
            webUrl: r.webUrl ?? null,
            lastModifiedDateTime: r.lastModifiedDateTime ?? null,
            size: typeof r.size === "number" ? r.size : null,
            isFile: !!r.file,
            deleted: !!r.deleted,
          });
        }
        url = j["@odata.nextLink"];
      }
      return items;
    },

    async download(itemId: string) {
      const res = await send(
        `${graph}/drives/${encodeURIComponent(cfg.driveId)}/items/${encodeURIComponent(itemId)}/content`,
        { headers: { Authorization: `Bearer ${await accessToken()}` } },
        "ファイルの取得",
      );
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}
