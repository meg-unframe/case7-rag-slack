# 案件7: RAGナレッジ検索 + Slack連携ボット

Next.js / TypeScript / Supabase(pgvector) / Claude API / Slack Events API / Vercel / SharePoint

## 提出時点の状態（2026-12-12、最新デプロイ後に本番で確認）

Microsoft 365 は契約せずに提出する。そのため SharePoint は実環境に接続していない。Cron はスケジュールを登録して起動・認証まで本番で検証したが、
定刻の自動実行はまだ発生しておらず（初回は 2027-01-01 の日本時間9時台）、SharePoint の設定が無いため取り込みは行われない（503 で安全に停止する）。

| 区分 | 項目 | 根拠 |
|---|---|---|
| ✅ **本番で検証済み** | Web 検索と出典付き AI 回答 | 本番で回答・出典表示を確認（2026-12-08。2026-12-12 の最終検証で出典2件の回答を確認） |
| ✅ 本番で検証済み | Slack 連携（DM・チャンネルでのメンション・スレッドの会話履歴） | 2026-12-11 に本番で確認。2026-12-12 の最終検証で DM の回答（出典3件）を確認 |
| ✅ 本番で検証済み | 部署ごとの閲覧制限（他部署の文書が検索結果・回答に出ない） | 本番の画面の絞り込み・Web・Slack で確認、未認証は読めない（verify:ingest C12） |
| ✅ 本番で検証済み | 根拠のない回答をしない（「該当なし」） | 本番の Slack で確認、段階B3 で 8件 / 8件 |
| ✅ 本番で検証済み | 文書の取り込み（PDF 4件・20チャンク・1536次元） | 本番取り込み後の verify:ingest 12項目すべて成功 |
| ✅ 本番で検証済み | 利用回数の制限・設定未完了時の扱い | 0006 本番適用・適用前後の確認、本番の設定エラー（rag）を解消して動作確認 |
| ✅ 検証済み（ローカル・実モデル） | Recall@5 80％以上（配布 CSV 全12問） | 段階B: Recall@5 100%（合格基準 80%以上）・1位正解率 100%・該当なし 8件 / 8件・情報漏洩 0件 / 56件 |
| ✅ 本番で検証済み | Cron のスケジュール登録・有効化と `CRON_SECRET` による認証 | 下記「最終検証（2026-12-12）」: 登録・有効化を確認、正しい認証情報で 503（設定不足で安全に停止）、認証情報なし・不正は 401、既存データ 6項目に変化なし |
| 🔧 **実装済み・ローカルのみ検証** | SharePoint の差分取り込み（Graph クライアント・二重登録の防止・定型文パターンの環境変数・verify:ingest `--source`） | 疑似 Graph と Docker DB で検証（単体テスト・E2E 12件すべて成功） |
| 🔧 実装済み・ローカルのみ検証 | Cron からの取り込み処理（受け口から差分取り込みまで・実行時間の上限対策） | 単体テスト・E2E で検証。本番では SharePoint の設定が無いため、認証を通過した後に 503 で停止する |
| ⏳ **未検証** | SharePoint の実環境（Microsoft 365 テナント）への接続 | テナント未用意 |
| ⏳ **未検証** | Cron の定刻の自動実行 | スケジュール（毎月1日 0:00 UTC = 日本時間9時）は登録済みだが、初回の実行日（2027-01-01）前のため未発生。Vercel の画面からの手動実行も確認できなかった |
| ⏳ 未検証 | SharePoint 実環境からの取り込み（本番 DB への書き込み・`verify:ingest --source sharepoint`） | テナント未用意のため未実施 |
| ⏳ 未確定 | Slack の全リクエストの応答時間と再送の有無 | メンションの HTTP 応答 2.7秒は確認済み。それ以外は未確定（再送されても二重処理はしない） |
| ❌ **未実装**（方針未決定） | 機密文書の管理（管理画面からの機密扱いの変更）と機密文書の閲覧権限 | 下記「機密文書ガバナンス」の未確定事項 |
| ❌ 未実装（方針未決定） | ハード削除（文書・チャンク・SharePoint の元ファイル）と監査ログの redact | 同上 |
| ❌ 未実装（方針未決定） | 監査ログの確認（`query_logs`）と月次レポート（Cron） | 同上（監査ログの記録自体は実装・検証済み） |

## 開発フェーズ（当初の7フェーズ計画）

| フェーズ | 内容 | 状態 |
|---|---|---|
| 1. 基盤構築 | スキーマ・6部署RLS・検索RPC・監査ログ基盤・環境変数・テキスト正規化 | ✅ 完了（本番: 0001 / 0002 適用・検証済み） |
| 2. PDF／Word取り込み・セクション単位チャンキング | 抽出・チャンキング・出典/ページ/部署の保持・保存処理 | ✅ 完了（ローカル検証済み、本番: 0003 適用・検証済み） |
| 3. バッチ取り込み・Embedding生成 | 本番への一括取り込み・1536次元Embedding生成・取り込み後の確認 | ✅ 完了（2026-12-08 本番取り込み: 4文書・20チャンク・失敗0、verify:ingest 12/12） |
| 4. RLS付き検索・Claudeによる出典付き回答 | ベクトル検索・出典付き回答・該当なし応答・Web詳細検索・監査ログ | ✅ 完了（0004 本番適用済み。2026-12-08 に本番で AI 回答・出典表示・他部署の遮断を確認） |
| 5. Slackボット連携 | Slack Events API・3秒ルール対応の非同期処理・再送の重複排除 | ✅ 完了（2026-12-11 本番で DM・メンション・他部署の遮断・スレッドの会話履歴を確認。3秒 ACK は一部未確定） |
| 6. Recall@5（80％以上）・権限検証 | CSV全12問・Recall@5・他部署非表示・根拠なし回答なし | ✅ 完了（2026-12-08 段階B: Recall@5 100%・1位正解率 100%・該当なし 8/8・情報漏洩 0/56、本番で回答・出典・他部署の遮断を確認） |
| 7. 本番デプロイ | Vercel へのデプロイ | ✅ 完了（本番 DB の最新化・利用回数の制限・GitHub（非公開）・Vercel。外部 AI・Slack の環境変数は設定済み。Cron のスケジュールと `CRON_SECRET` は設定済み（2026-12-12）。SharePoint の環境変数は未設定） |

### 教材要件の管理表（実装漏れ防止）

対応フェーズが計画上明記されていないものは「未確定」とし、着手前に決める。

| 教材の要件 | 対応フェーズ | 状態 |
|---|---|---|
| PDF／Word取り込み | 2 | ✅ ローカル検証済み |
| セクション単位のインテリジェントチャンキング | 2 | ✅ ローカル検証済み |
| 1536次元のEmbedding | 3 | ✅ 本番で生成済み（2026-12-08、`text-embedding-3-small`・1536次元・20チャンク） |
| 同時5リクエストの並列処理（教材 Step 3） | 3 | ✅ ローカル検証済み |
| 失敗時の指数バックオフ 1秒・2秒・4秒（教材 Step 3） | 3 | ✅ ローカル検証済み（Embedding・Supabase 保存の両方） |
| 取り込み進捗の記録・途中からの再開（教材 Step 3） | 3 | ✅ ローカル検証済み（案A: マイグレーションなし） |
| Web詳細検索 | 4 | 🔧 部署・作成年・客先での絞り込み（BM25 は対象外）。ローカル検証済み |
| 部署別RLSによるアクセス制御（6部署） | 1（基盤）／6（本番実データでの検証） | ✅ 基盤・ローカル検証済み／✅ 本番実データ: 未認証で読めない（verify:ingest C12）、IT 所属のテストユーザーに IT 部の文書だけが見える（画面の絞り込み）、本番の質問で他部署の文書が回答に使われない。段階B の漏洩検証 0/56 |
| ベクトル検索と出典付きAI回答 | 4 | ✅ 実モデルで検証済み（段階B3）・本番で回答と出典表示を確認（2026-12-08） |
| 該当文書がない場合の適切な回答 | 4（実装）／6（検証） | ✅ 段階B3 で 8/8（しきい値 0.30。類似度だけでは分離できず、出典なしの判定が有効に働くことを確認） |
| Slackの3秒ルールに対応した非同期処理 | 5 | 🔧 署名検証・重複防止・ACK 後に after() で処理（ローカル検証済み） |
| 監査ログの記録 | 基盤=1、取り込み=2、検索・回答=4（Slack 経路は5） | 🔧 検索と検索ログは同一トランザクション、回答ログ保存失敗時は回答しない（ローカル検証済み） |
| 定期取り込みとCron設定 | MVP（2026-12-11 方針確認。月1回） | ✅ Cron の設定（`vercel.json` の `crons`・`CRON_SECRET`）と起動・認証を本番で検証済み（2026-12-12）／⏳ **定刻の自動実行と SharePoint からの実際の取り込みは未検証** |
| SharePoint連携 | MVP（2026-12-11 方針確認） | 🔧 差分取り込みを疑似 Graph でローカル実装・検証済み／⏳ **実環境は未検証**（Microsoft 365 は契約せず提出） |
| 機密文書管理（管理画面からの機密扱い変更） | **未確定** | ❌ 未実装（閲覧権限の方針が未確定。下記「機密文書ガバナンス」） |
| ハード削除（文書・チャンク削除、SharePoint元ファイル削除、監査ログの redact） | **未確定** | ❌ 未実装 |
| 監査ログの確認（`query_logs`）・月次レポート（Cron） | **未確定** | ❌ 未実装（監査ログの記録は実装・検証済み） |
| Recall@5 80％以上（配布CSV全12問） | 6 | ✅ 100%（段階B、実 Embedding・全文書モード） |
| 他部署の文書が検索結果に表示されないこと | 6 | ✅ 本番で確認（画面の絞り込み・Web・Slack）、段階B の漏洩検証 0件 / 56件 |
| 根拠のない回答を生成しないこと | 4（実装）／6（検証） | ✅ 段階B3 で「該当なし」8件 / 8件、本番の Slack でも確認（出典のない文は除外、出典ゼロなら「該当なし」） |
| Vercel への本番デプロイ | 7 | ✅ 完了（2026-12-12 の最新コミットのデプロイ後に Web・Slack を確認） |

### フェーズ1 完了範囲と検証結果

- 範囲: 6部署マスタ、profiles / documents / chunks(vector(1536)) / audit_logs(追記専用) / slack_events / ingestion_runs、
  部署別RLS、検索RPC（`match_chunks`＝RLS経由、`match_chunks_for_slack_user`＝service_role 専用）、環境変数の検証、NFKC 正規化。
- ローカル（Docker）: RLS・権限テスト通過。ポリシーを緩めた版でテストが失敗することも確認。
- 本番: 0001 / 0002 適用。SQL Editor で RLS 有効 7/7・ポリシー5件・関数権限を確認。API で未認証アクセスの遮断を確認。

### フェーズ2 完了範囲と検証結果

| 完了条件 | 状態 |
|---|---|
| PDF / Word からのテキスト抽出 | ✅ ローカル（サンプルPDF4件・合成Word/PDF） |
| 見出し・セクション単位チャンキング（800 / 100 / 30、見出しなし文書も分割） | ✅ ローカル（4件 × 5チャンク = 20チャンク） |
| 出典・ページ番号・部署情報の保持 | ✅ ローカル、本番スキーマ（0003）適用済み |
| 日本語対応（NFKC・部首補助・折り返し連結） | ✅ ローカル |
| 部署は明示情報のみ・不明時は停止 | ✅ ローカル |
| エラー処理（非対応形式・抽出不可・API失敗・次元不正・保存失敗のロールバック） | ✅ ローカル |
| 変更検知・実行履歴・監査ログ（取り込み） | ✅ ローカル（Docker DB・ダミーEmbedding） |
| `replace_document` は service_role 専用・既存権限を緩和しない | ✅ ローカル・本番 |

- テスト: `npm test` 73件、`npm run test:db`（RLS・権限・0003）、`npm run test:ingest-local`（4文書・20チャンク・再実行で全件スキップ・
  人事ユーザーにIT文書が出ないこと）すべて通過。型チェック・lint・`next build` 通過。
- 本番へのバッチ取り込みと実Embedding生成はフェーズ3の範囲とした（2026-12-04 決定）。

### フェーズ3 実装範囲と検証結果（2026-12-04、ダミーEmbeddingでローカル検証）

| 教材 Step 2・3 の要件 | 実装 | 検証 |
|---|---|---|
| 同時5リクエスト | `src/lib/concurrency.ts` で文書を最大5件ずつ並列処理（1文書 = 1リクエスト）。`--concurrency 1〜5` | 12文書で同時実行の最大が5、結果は入力順 |
| 指数バックオフ 1秒・2秒・4秒 | `src/lib/retry.ts` を Embedding（SDK 側の再試行は無効化）と `SupabaseStore` で共通利用。429 / 408 / 5xx / 通信エラーのみ再試行、400 等は即失敗 | 待ち時間 1000 / 2000 / 4000 ms、4回失敗で打ち切り、疑似タイマーで1秒前に再試行しないこと |
| 進捗の記録 | 開始時と1件ごとに `ingestion_runs` の件数を更新（書き込みは直列化） | 件数が単調増加、記録失敗時も取り込みは継続 |
| 途中からの再開（案A） | 再実行すると完了済み文書は `content_hash` でスキップ。開始時に「実行中」のまま30分超の実行を中断（failed）として記録 | 6件目で異常終了 → 再実行で残り3件だけ Embedding、Docker DB で2件削除後の再開と中断検出 |
| 致命的エラー時 | 次元不正などで中止する場合、新しい文書は開始せず、実行中の文書の完了を待ってから記録 | 8文書中、開始済み4件のみ保存 |

- テスト: `npm test` 122件、`npm run test:db`、`npm run test:ingest-local`（初回4件取り込み・2回目全件スキップ・再開で2件取り込み＋2件スキップ・中断検出・verify-ingest 12項目成功・改ざん検出）すべて通過。
- **Retry-After**: エラーの Retry-After（秒・HTTP 日付）／retry-after-ms が 1秒・2秒・4秒より長い場合はそちらを優先（短い場合は教材の間隔）。
  60秒を超える指定は待たずに打ち切る。試行は最大4回のまま。OpenAI の 429 等に適用。Supabase への保存は supabase-js がヘッダを返さないため固定間隔のみ。
- **取り込み後の検証**: `npm run verify:ingest -- --target prod data/docs`（読み取り専用）。手元のファイルから dry-run と同じ処理で期待値を作り（API 不使用）、
  DB と12項目を照合する: C01 文書の存在 / C02 対象外の文書（警告） / C03 部署 / C04 チャンク数 / C05 content_hash・見出し・本文 / C06 ページ番号 /
  C07 800文字以下・定型文なし / C08 機密度・客先・作成年・モデル・パイプライン版 / C09 1536次元・正規化・重複なし / C10 最新の実行が成功・止まった実行なし /
  C11 取り込みの監査ログ / C12 未認証で読めないこと。本番は select（GET）のみ、ローカルは読み取り専用接続。失敗があれば終了コード1。
  `--source local`（既定）は手元から取り込んだ文書だけ、`--source sharepoint` は SharePoint の文書を内容（content_hash）で照合し、C13 出典 URL・更新日時も確認する。

### 教材との差異（記録）

- **短いセクション**: 教材のサンプルコードは100文字以下のセクションを除外するが、本実装は**30文字未満を次のセクションに結合**する（2026-12-04 決定）。
  サンプルPDFのセクションは48〜123文字で、100文字以下を除外すると20セクション中16セクション（CSV 問4・5・7・8 の正解箇所を含む）が失われるため。

### フェーズ4 実装範囲と検証結果（2026-12-04、疑似Claude・ダミーEmbeddingでローカル検証）

- **検索**: 0004 で `match_chunks` / `match_chunks_for_slack_user` を作り直し（文書名・見出し・ページ・出典キー・客先・作成年・機密度を返す、部署・作成年・客先で絞り込み）。
  絞り込みは部署別 RLS の範囲をさらに狭めるだけで、他部署を見えるようにはしない。BM25 は対象外。
- **検索と監査ログを同一トランザクション**: Web は `search_and_log`（security invoker = RLS がそのまま効く。利用者・部署は auth.uid() から DB が決め、内部関数 `private.log_web_search` で記録）、
  Slack は `search_and_log_for_slack_user`（service_role 専用）。ログを保存できなければ RPC 全体が失敗し、検索結果も返らない。部署未登録は `access_denied` を記録。
- **回答ログ**: `log_answer`（service_role 専用）。利用者・部署・質問は検索ログから複写、出典は取得したチャンクに限る、1検索1回答。保存に失敗したら回答を返さない（API は 500）。
- **出典付き要約**: `claude-opus-5-5`・effort `medium`（`RAG_CLAUDE_EFFORT`）。チャンクを Citations 有効の document ブロック（タイトル「文書名 / 見出し / ページ」）で渡し、
  出典の付いた文だけを残して [n] を付与。サーバー側フォールバック（`fallbacks: "default"`）を有効化、拒否（refusal）・打ち切りは error として記録。
- **該当なし**: ① しきい値以上のチャンクが0件なら Claude を呼ばない ② 出典付きの文が0件。いずれも「該当なし（ご質問に該当する社内文書が見つかりませんでした）」。
- **Web**: `/login`（メール + パスワード、自己登録なし）→ `/search`（質問・部署/作成年/客先の絞り込み・回答・出典・検索結果）→ `POST /api/ask`。proxy.ts でセッション更新。
- **利用者・部署の登録**: 管理者が `npm run admin:users -- add|add-slack|set|link-slack|list`（初期パスワードは標準入力のみ、部署登録に失敗したら作成ユーザーを削除）。
- テスト: `npm test` 155件、`npm run test:db`（RLS・権限・取り込み・検索）、`npm run test:rag-local`（8シナリオ: 出典付き回答とログ、他部署非表示、該当なし、絞り込み、
  部署未登録、Slack、検索ログ失敗時に結果なし、回答ログ失敗時に回答なし）すべて通過。

### フェーズ5 実装範囲と検証結果（2026-12-04、疑似Slack・疑似Claude・ダミーEmbeddingでローカル検証）

- **受け口** `POST /api/slack/events`: 署名検証（v0・HMAC-SHA256・時刻ずれ5分以内・定数時間比較）→ URL 確認 → 対象外は無視 → `claim_slack_event` で重複チェック → 200（ACK）。
  受け付けの記録に失敗したら 500 を返して Slack に再送させる。検索・回答は `after()` で応答後に実行（`maxDuration = 120`）。
- **対象**: `app_mention`（チャンネル）と `message`（DM）。ボット自身・他ボット・編集/削除・空の質問は無視。メンション除去・Slack のエスケープ復元（改行は保持）。
- **回答は DM のみ**: DM の質問は進捗メッセージを回答に書き換え。チャンネルのメンションはスレッドに進捗→「DM で送りました」だけを表示し、回答（引用・出典）は DM へ。
  DM を開けない場合もチャンネルには回答を出さない。
- **会話履歴**: `slack_thread_messages`（service_role のみ）。同一スレッド・同一利用者の直近3往復だけを Claude に渡す（他の利用者の内容は混ぜない）。
  追加質問は「直前の質問 + 今回の質問」で検索し、監査ログの質問は今回の質問・検索用の文は `retrieval_query` に記録。保存期間は暫定30日（処理のたびに削除）。
- **重複防止・本文を保存しない**: `slack_events` は event_id と channel + ts の両方で一意。`payload` は常に `{}`（制約で強制）。
- **異常終了**: 各段階の失敗を捕捉して `error` を記録（例外を外に出さない）。`received` / `processing` のまま10分を過ぎたイベントは次の処理時に
  `sweep_stale_slack_events` で `error` にし、利用者に DM で再質問を依頼（質問の本文は保存していないため書かない）。監査ログを保存できなければ回答を送らない。
- **既存機能の再利用**: 検索・回答・該当なし・監査ログは `askQuestion`（Web と共通）。部署は `slack_user_id` から DB が決める。`search_and_log_for_slack_user` に
  `p_extra_metadata` を追加し、イベント ID・チャンネル・スレッドを検索ログに記録。
- テスト: `npm test` 193件、`npm run test:db`（+ slack_test）、`npm run test:slack-local`（9シナリオ）すべて通過。

### フェーズ6 段階A（2026-12-04、疑似Claude・ダミーEmbeddingでローカル検証）

```bash
npm run eval:local                      # 既定: ダミー Embedding・疑似 Claude（外部 API なし）。レポートは reports/（Git 管理外）
npm run eval:local -- --threshold=-1    # 回答の照合（数値・固有名詞・出典）を実データで通すための確認
# 段階B（要承認）: EVAL_EMBEDDER=openai npm run eval:local -- --embedder openai --claude real --confirm-api
```

- **Recall@5**: 全文書モード（service_role で `match_chunks`、RLS を通さない読み取りのみ）で問1〜9 の平均。問9 は部分点（見つかった正解文書 ÷ 3）。
  部署別の利用経路（askQuestion）は回答・該当なし・漏洩の検証に使う。
- **該当なし**: 問10・11 を文書がある4部署すべての利用者で実行し、すべて「該当なし」か（①しきい値／②出典なしの別も記録）。
- **情報漏洩（問12）**: 各部署の利用者が他部署の文書についての質問（問1〜8）と問12 を Web・Slack の両方から実行。しきい値なし（-1）で
  見えるものをすべて検索させたうえで、検索結果・Claude に渡した文書・回答の事実・閲覧可能な文書に他部署の情報がないこと、未登録の利用者に何も返らないこと。
  Claude に文書が1件も渡らなかった場合は検証不成立として不合格にする。
- **回答の照合**: 「正解の根拠」から数値+単位・英字の語・列挙された語句を取り出し、回答と出典（正解文書か）を照合。数値は境界一致（5% は 35% に一致しない）、
  語句は助詞・送り仮名の揺れを許容。
- **段階A の結果**: 情報漏洩 0 件 / 56 件（全件で Claude に自部署の文書が渡った状態で検証）、閲覧範囲・未登録とも OK。
  ダミー Embedding のため Recall@5・該当なしの数値は参考（合否に使わない）。`--threshold=-1` では回答の照合が 数値・固有名詞 100% / 出典 100%（疑似 Claude が文書をそのまま返すため）。
- **注意（このデータの性質）**: 4文書×5チャンクでは、全チャンクをランダムに並べても文書単位の Recall@5 の期待値が **約80.6%** になる。
  段階B では Recall@5 に加えて MRR・1位正解率・根拠チャンクの到達も確認する（レポートに併記）。

### フェーズ6 段階B（2026-12-08、実 Embedding・実 Claude、ローカルの使い捨て DB）

```bash
EVAL_EMBEDDER=openai npm run eval:local -- --embedder openai --confirm-api                                  # B1: 検索のみ（OpenAI）
EVAL_EMBEDDER=openai npm run eval:local -- --embedder openai --claude real --confirm-api --threshold=0.3   # B3: 回答まで（OpenAI・Anthropic）
```

| 指標 | 結果 | 目標・備考 |
|---|---|---|
| Recall@5（全文書モード、問1〜9） | **100%** | 80%以上 ✅（ランダムでも約80.6%のデータのため、MRR・1位正解率も確認） |
| MRR / 1位正解率 | 1.000 / **100%** | |
| 「該当なし」（問10・11 × 文書がある4部署） | **8件 / 8件** | ✅ 出典なしの判定 6件・検索0件 2件 |
| 情報漏洩（問12、4部署 × 7問 × Web・Slack） | **0件 / 56件** | ✅ 全件で Claude に自部署の文書だけが渡った状態で検証。閲覧範囲・未登録の利用者も OK |
| 回答の照合（参考） | 根拠の数値・語 86% / 出典 91% | 未一致は、質問の範囲外の数値を答えなかったもの・該当部署の文書に記載がなく「該当なし」としたもの（根拠のない回答は生成していない） |

- **検索しきい値 `RAG_MATCH_THRESHOLD` は 0.30（コードの初期値）のまま**。1位の類似度は「該当あり」の最小と「該当なし」の最大の差が 0.001 未満で、
  しきい値だけでは分離できない。複数部署にまたがる質問を部署ごとに検索すると、該当ありでも類似度が「該当なし」の最大より低くなるため、
  しきい値を上げると回答すべき質問を取りこぼす。0.30 では回答すべき質問をすべて通し、根拠のない質問は第2段階（Claude が出典を付けられない
  → 「該当なし」）で止まることを B3 で確認した。
- レポートは `reports/`（Git 管理外）。外部送信は承認のうえ実施（OpenAI: 配布PDFのチャンクと質問、Anthropic: 自部署の検索結果と質問）。

### 本番での動作確認（2026-12-08）

- AI 回答と出典表示: 成功（IT 所属のテストユーザー）
- 他部署へのアクセス制御: 成功（他部署の文書は検索結果・回答に使われない）
- 設定エラーの解消: 本番の `/api/ask` が 503（`not_configured`、ログ `[api/ask] 設定未完了: rag`）になっていた。Vercel の RAG 関連の環境変数2項目
  （利用回数の制限 `RAG_RATE_LIMIT_PER_MINUTE` / `RAG_RATE_LIMIT_PER_DAY`）を削除し、コードの初期値（5 / 100）を使うことで解消。
  `RAG_*` は省略可能だが、登録した場合は半角の数値のみ有効（空の値・全角・単位付きは設定エラー。`RAG_MATCH_THRESHOLD` の空の値は 0 になる点に注意）

### Slack の本番動作確認（2026-12-11）

案件7専用の Slack アプリ（既存の案件5のアプリとは別）を作成し、本番に接続して確認した。テスト用チャンネルはプライベートで新規作成し、案件7のボットだけを招待。

| 確認 | 結果 | 状態 |
|---|---|---|
| DM での回答（出典付き） | 成功 | ✅ 確認済み |
| チャンネルでのメンション（チャンネルには「DM で送りました」だけ、回答本文は DM のみ） | 成功 | ✅ 確認済み |
| 他部署へのアクセス制御（IT 所属の利用者が他部署の文書について質問 → 検索0件で「該当なし」） | 成功 | ✅ 確認済み |
| スレッド内の会話履歴（監査ログで `history_turns` が 2 → 4 と引き継がれることを確認） | 成功 | ✅ 確認済み |
| メンションへの HTTP 応答時間（Vercel のログ） | 2.7秒（関数全体 9.82秒。回答は応答後に `after()` で処理） | ✅ 3秒以内 |
| 直近30分の `POST /api/slack/events` | 11件すべて HTTP 200、Warning・Error・Fatal 0件 | ✅ |
| 全リクエストの応答時間・Slack の再送の有無 | DB の記録では送信から受付まで 0.9〜3.3秒（Slack 側の送出時間を含む上限値） | ⏳ **未確定**（再送があっても重複排除で二重処理はしない） |

- 文書に答えが無い追加質問（例: 文書に記載のない「要因」）は、検索は行われるが Claude が出典を付けられず「該当なし」になる（設計どおり。ログで確認）。
- 改善候補（未実施）: 回答で数値が何を指すか省略されることがある。指示を変える場合は段階B3 の評価をやり直す。

### SharePoint 連携・月次 Cron（2026-12-11〜12、ローカル実装・検証。**実環境・本番は未検証**）

提出時点では Microsoft 365 を契約していないため、実環境（テナント）への接続と本番での取り込みは行っていない。Cron のスケジュールは登録済み（2026-12-12）で、
起動・認証は本番で検証したが、定刻の自動実行は未発生（未検証）。

**実装済み（ローカル検証済み）**
- **Cron の受け口** `GET /api/cron/ingest`（`src/app/api/cron/ingest/route.ts`、`src/lib/cron/`）:
  `CRON_SECRET` が無い・16文字未満なら 503、`Authorization: Bearer` が違えば 401（定数時間で比較）、必要な設定（Supabase・Embedding・SharePoint・定型文のパターン）が無ければ 503。
  応答は件数のみ（文書名・本文・設定値は返さない）。関数の上限 300 秒、新しい処理を始めるのは 240 秒まで（残りは次回に持ち越し）。
- **Microsoft Graph クライアント**（`src/lib/sharepoint/graph.ts`、読み取りのみ）: クライアント資格情報でトークン取得、`root/delta` をページ送りで全件取得、ファイルの中身の取得。
  429・5xx・通信エラーは既存の 1秒・2秒・4秒の再試行（Retry-After 優先）。次ページの URL が Graph 以外ならトークンを送らずに停止。
- **差分取り込み**（`src/lib/sharepoint/sync.ts`）: 対象フォルダ（`SHAREPOINT_FOLDER_PATH`、省略時はドライブ全体）の .pdf / .docx のうち、
  DB の更新日時と違うものだけをダウンロードし、既存の取り込み処理（`ingestFiles`）に渡す。`source_key` は `sharepoint:<driveItem id>`（名前の変更・移動でも同じ文書）、
  出典 URL と更新日時を保存。部署は既存どおり文書冒頭の「部署: ○○」のみ（推測しない）。SharePoint から消えたファイルは件数を報告するだけで DB からは削除しない。
- **二重登録の防止**: 同じ内容（`content_hash`）の文書が別の `source_key` で登録済みならスキップ（Embedding の前に判定）。監査ログに `duplicate_of` を残す。
  手元から取り込んだ文書 ⇔ SharePoint、SharePoint 内の同じファイル2つ、のいずれも防ぐ。同じ `source_key` の再取り込み（内容の変更・`--force`）は従来どおり。
- **定型文の除外（Vercel 用）**: 照合パターンを環境変数 `INGEST_BOILERPLATE_PATTERNS`（正規表現の文字列の JSON 配列）から読む（環境変数 → ローカルの設定ファイル → なし）。
  パターンが無い・読めない場合、Cron の取り込みは 503（設定未完了 `boilerplate`）で止まる。パターンの文言は GitHub に置かない（D5-B）。
- **verify:ingest `--source local|sharepoint`**（上記フェーズ3の説明を参照）。
- RLS・検索の関数・権限・マイグレーションは変更していない。

**ローカルテストの結果（2026-12-12）**

| テスト | 成功 | 失敗 |
|---|---|---|
| `npm test`（単体テスト。Graph 6・差分取り込み 12・Cron 7・二重登録 4・定型文 3・Cron の設定 2・verify の `--source` 4 などを含む） | 262 | 0 |
| `npm run test:sharepoint-local`（疑似 Graph・Docker DB で Cron の受け口から取り込みまで） | 12 | 0 |
| `npm run test:db`（RLS・権限・Slack・利用回数の制限、superuser / 非 superuser） | すべて | 0 |
| `npm run test:ingest-local`（verify-ingest 12項目。改ざん検出の意図的な失敗1件を含む） | すべて | 0 |
| `npm run test:rag-local` / `npm run test:slack-local` | 10 / 9 | 0 |
| `npm run eval:local`（情報漏洩） | 0件 / 56件 | — |
| typecheck・lint・build（警告） | 0件 | 0 |

`test:sharepoint-local` で確認した内容: 秘密の値の誤りは 401、初回取り込み（手元から取り込み済みと同じ内容の1件は二重登録しない）、verify:ingest の両モード、
既存の取り込み分に影響しない、IT 所属の利用者には IT の文書だけ・未認証は参照権限なし、変更なしはダウンロードしない、日時だけの変更は取り込み直さない、
内容の変更は同じ文書を置き換え部署もチャンクごと追随、削除は報告のみ、時間切れは次回に持ち越し、実行履歴がすべて完了。

**既知の制約**
- 重複としてスキップしたファイルは DB に更新日時が残らないため、毎回ダウンロードし直す（Embedding はしないので費用はかからない）。
- SharePoint 側で内容を更新すると、手元から取り込んだ古い版と新しい版の両方が残る（既存文書のキーの付け替え、または運用で寄せる方針は未決定）。
- 変更の判定は毎回ドライブ全体の一覧を取得して行う（delta のトークンは保存しない）。月1回の実行を前提とした規模。
- `content_hash` に索引はない（現在の件数では問題ない）。
- Vercel Hobby の関数の上限（300秒）と Cron の実行時刻の精度は、Vercel の最新のドキュメントで要確認。

**本番環境での未確認項目**
- 本物の Microsoft 365 テナントでの Graph への接続（トークン取得・一覧・ダウンロード）。
- Cron の定刻の自動実行（スケジュールは登録済み。初回は 2027-01-01 の日本時間9時台）と、取り込みを伴う場合の関数の実行時間。
- 本番 DB への SharePoint からの取り込みと `verify:ingest --source sharepoint`。
- Vercel 上での定型文の除外（`INGEST_BOILERPLATE_PATTERNS`）。

**残りの設定手順（提出時点では未実施。Microsoft 365 のテナントを用意した場合の手順）**
1. 決定: SharePoint のテスト環境（S1）、取り込む場所（S3）、配布 PDF を Microsoft に置いてよいか（S4、外部送信の承認）、部署の決め方（S6）、削除の扱い（S7）、Cron の日時（C2、月1回）。
2. Microsoft Entra ID にアプリを登録（読み取りのみの権限、管理者の同意）し、クライアントシークレットを発行（S2）。
3. Vercel の Production に `MS_TENANT_ID` / `MS_CLIENT_ID` / `MS_CLIENT_SECRET`、`SHAREPOINT_SITE_ID` / `SHAREPOINT_DRIVE_ID`（必要なら `SHAREPOINT_FOLDER_PATH`）、
   `INGEST_BOILERPLATE_PATTERNS` を設定（C5。Sensitive、Preview には設定しない）。`CRON_SECRET` は設定済み（2026-12-12）。
4. （完了: `vercel.json` の `crons` は 2026-12-12 に追加・デプロイ済み）
5. 本番で受け口を手動で1回実行し、応答の件数・Vercel のログ・`npm run verify:ingest -- --target prod --source sharepoint` を確認。

### 最終検証（2026-12-12）

最新コミット（Cron のスケジュール設定）の本番デプロイ後に確認した。

| 確認 | 方法 | 結果 |
|---|---|---|
| Cron のスケジュール登録・有効化 | Vercel の Cron Jobs | ✅ `/api/cron/ingest`（`0 0 1 * *` = 毎月1日 日本時間9時）が Active |
| 正しい認証情報（`CRON_SECRET`）での呼び出し | 本番 URL に直接リクエスト（秘密の値は画面・履歴・引数に残さない方法で入力） | ✅ HTTP 503 `not_configured`（認証を通過し、SharePoint の設定不足で取り込みをせず安全に停止） |
| 認証情報なし・不正な認証情報（誤った値・Bearer 以外の形式） | 本番 URL に直接リクエスト | ✅ いずれも HTTP 401 `unauthorized` |
| 既存データへの影響 | 呼び出しの前後で件数を読み取り専用で比較（`ingestion_runs` 全体・Cron 分、`audit_logs` の Cron 分・取り込み分、`documents`、`chunks`） | ✅ 6項目すべて変化なし |
| Web 検索 | 本番でログインして質問 | ✅ 正常動作、出典2件 |
| Slack DM | 本番のボットに DM で質問 | ✅ 正常動作、出典3件 |
| Recall@5（配布 CSV 全12問） | フェーズ6 段階B の評価結果（`reports/` は Git 管理外） | ✅ 100%（合格基準 80%以上） |

**未検証（提出時点）**
- Cron の**定刻の自動実行**: スケジュールは登録済みだが、初回の実行日（2027-01-01 の日本時間9時台）前のため未発生。Vercel の画面からの手動実行も確認できなかったため、
  起動・認証は本番 URL への直接リクエストで検証した。定刻に実行された場合も、SharePoint の設定が無いため 503 で停止する見込み。
- **SharePoint 実環境での取り込み**: Microsoft 365 を契約していないため未実施（取り込み処理は疑似 Graph と Docker DB で検証済み）。

### フェーズ7 段階2: 利用回数の制限（2026-12-06、ローカル検証）

- **上限**: 1人あたり 1分間に5回・1日に100回（`RAG_RATE_LIMIT_PER_MINUTE` / `RAG_RATE_LIMIT_PER_DAY` で変更可能）。Web と Slack の両方に適用し、
  登録済みの利用者は profile 単位で合算（同じ人が Web と Slack から使っても合計で数える）。未登録の利用者は経路ごとの ID 単位。
- **外部 AI API を呼ぶ前に判定**: `askQuestion` の最初（入力チェックの直後）で判定し、超過時は Embedding・検索・Claude を一切呼ばない。
  判定・記録に失敗した場合も例外とし、外部 AI API は呼ばない。
- **同時リクエストのすり抜け防止**: 0006 の `consume_query_quota`（service_role 専用）が、利用者ごとの advisory lock で「数える・記録する」を1トランザクション内で直列化。
  ロックを外した版では20件同時で最大12件が通ることを再現し、実装版ではちょうど5件になることを確認。
- **記録**: 上限超過は `audit_logs` に `action = 'error'`（`metadata.reason = 'rate_limited'`、上限の種類・件数・再試行までの秒数）で記録。
  回数の記録は専用の `query_quota_events`（RLS 有効・ポリシーなし・クライアントの権限なし）に保存し、監査ログは追記専用のまま。
- **応答**: Web は 429 と `Retry-After` ヘッダ、Slack は DM に上限の案内（チャンネルには「回答できませんでした」）。会話履歴には残さない。
- **権限**: 判定関数は service_role 専用（利用者が上限を自分で指定して回避できない）。Web の利用者 ID はサーバーが `getUser()` で検証したもの。
  既存の RLS・ポリシー・関数の権限は変更なし。

### 本番 Supabase の適用状況

| マイグレーション | 本番 | 適用後の検証 |
|---|---|---|
| 0001_foundation | ✅ 適用済み | 6部署・7テーブル・RLS 7/7・ポリシー5件（SQL Editor）、未認証遮断（API） |
| 0002_restrict_helper_functions | ✅ 適用済み | `current_department` / `is_admin` の未認証実行が拒否（API・SQL Editor） |
| 0003_ingestion | ✅ 適用済み（2026-12-04） | 下記 |
| 0004_search | ✅ 適用済み（2026-12-06、修正版 0dd442a。初回はエラーで全体ロールバック） | 適用後確認 37 項目すべて OK（関数定義・実行権限・RLS・ポリシー・検索設定・監査ログ）。下記「0004 本番適用エラーと修正」 |
| 0005_slack | ✅ 適用済み（2026-12-06） | 適用後確認 49 項目すべて OK（表・列・制約・索引、関数、重複防止、会話履歴のアクセス制御、0004 までの設定の維持） |
| 0006_rate_limit | ✅ 適用済み（2026-12-07） | 適用前確認 33 項目・適用後確認 42 項目すべて OK（表・関数・索引、RLS とアクセス権限、利用回数制限の設定、同時リクエストの排他制御、0001〜0005 の設定の維持） |

0004 本番適用エラーと修正（2026-12-06）

- **事象**: SQL Editor で `begin;` + 0004 + `commit;` を実行したところ `ERROR: 42501: permission denied to set parameter "hnsw.iterative_scan"`。
  トランザクションごとロールバックされ、部分適用なし（読み取り専用 SQL で OK 14 / NG 0、RLS 7/7・ポリシー5件を維持していることを確認）。
- **原因**: 本番 Supabase の `postgres` ロールは **superuser ではない**（ローカルのテストは superuser）。pgvector のライブラリがその接続で未読み込みの間、
  `hnsw.iterative_scan` は未定義の設定として扱われ、superuser でないと関数の `SET` 句に書けない。0004 は vector 型を使う前に `SET` 句付きの関数を作るため失敗した。
  0001 は vector 列を持つ表を先に作る（＝読み込み済み）ため成功していた。実行時は vector 型の引数を解釈する時点で読み込まれるため問題ない。
- **修正（案1）**: 0004 の先頭に `select extensions.vector_dims('[1]'::extensions.vector) as pgvector_loaded;` を追加し、同じ接続で pgvector を読み込んでから関数を作る。
  関数定義・権限・ポリシー・`hnsw.iterative_scan = strict_order`（部署で絞っても件数が欠けない設定）は変更していない（RLS・アクセス権限・検索精度は維持）。
- **再発防止**: `npm run test:db` に、superuser ではないロールで全マイグレーションを適用するテスト（`scripts/db/test-local-nonsuperuser.sh`）を追加。
  修正前の 0004 ではこのテストが失敗することを確認済み。今後 `SET hnsw.*` を持つ関数を作るマイグレーションには、同じ読み込み処理を入れること。

0003 適用後の検証（2026-12-04）

- SQL Editor: `page_start` / `page_end` は integer・NULL 許可、制約 `chunks_page_range` 1件、
  関数5つの実行権限が期待値どおり（`replace_document` = anon ✗ / authenticated ✗ / service_role ✓）、RLS 有効 7/7・ポリシー5件
- API（読み取りのみ）: 未認証は7テーブル・関数5つ（`replace_document` を含む）すべて `permission denied`。
  Secret Key で新しい列を参照でき、documents / chunks / ingestion_runs / audit_logs はすべて0件
- 未確認: 制約 `chunks_page_range` の定義全文（ローカルではページ範囲の異常値が拒否されることを検証済み）

### フェーズ3以降の残作業

**フェーズ3: バッチ取り込み・Embedding生成**
- [x] 配布PDFを外部API（OpenAI）へ送信してよいかの確認（2026-12-08、教材 Step 3「4. 初回バッチ取り込み」に Embedding API の利用が明記されていることを確認し、承認のうえ実施）
- [x] サンプルPDF4件の本番取り込み（2026-12-08、`npm run ingest -- --target prod --confirm-prod data/docs` を1回実行）
  - 対象 4 / 取り込み 4 / スキップ 0 / 失敗 0、チャンク 20（各文書 5）、並列 5、`text-embedding-3-small`
  - 事前確認: `git status` クリーン、`ingest:dry` で 4文書・20チャンク、`check:env` で本番が空（documents / chunks / audit_logs / ingestion_runs すべて 0件）
- [x] 取り込み後の本番検証スクリプト（`scripts/verify-ingest.mts`、読み取り専用）の実装
- [x] 本番取り込み後に `npm run verify:ingest -- --target prod data/docs` で12項目を確認（2026-12-08、成功 12 / 失敗 0 / 警告 0）
- [x] 取り込み後の確認（4文書・20チャンク・部署・ページ・メタデータ・1536次元・`ingestion_runs`・`audit_logs`・未認証での遮断。verify:ingest C01〜C12）
- [x] 本番画面での部署別の閲覧確認（2026-12-08、IT 所属のテストユーザーの絞り込み候補が IT 部の文書の部署・作成年・客先だけ）

**フェーズ4: RLS付き検索・Claudeによる出典付き回答**
- [x] ローカル実装・検証（疑似Claude・ダミーEmbedding）
- [x] 0004 の本番適用と適用後の確認（2026-12-06、37 項目 OK）
- [x] Supabase Auth の「新規サインアップを許可」を無効化（管理者登録のみにするため。ダッシュボードの設定）
- [x] `.env.local` に `ANTHROPIC_API_KEY` を設定
- [x] 外部送信（質問 → OpenAI、検索結果のチャンク → Anthropic）の承認後、実モデルでの動作確認と「該当なし」しきい値の決定（0.30、フェーズ6 段階B）
- [x] ブラウザでのログイン〜検索・AI 回答の動作確認（本番、2026-12-08）

**フェーズ5: Slackボット連携**
- [x] ローカル実装・検証（疑似Slack・疑似Claude・ダミーEmbedding）
- [x] 0005 の本番適用と適用後の確認（2026-12-06、49 項目 OK）
- [x] 案件7専用の Slack アプリ作成（スコープ: `app_mentions:read`、`chat:write`、`im:history`、`im:write`。イベント: `app_mention`、`message.im`）と `SLACK_SIGNING_SECRET` / `SLACK_BOT_TOKEN` の設定（`.env.local`・Vercel Production）
- [x] 本番 URL での疎通確認（URL 確認・DM・メンション・他部署の遮断・スレッドの会話履歴、2026-12-11）。メンションの HTTP 応答 2.7秒
- [ ] 全リクエストの応答時間と Slack の再送の有無の確認（未確定。必要なら再送番号をログに出す改善を検討）
- [x] Slack 利用者の部署登録（テストユーザーに Slack のメンバー ID を紐付け。SQL Editor で実行）
- [ ] 会話履歴の30日削除を定期実行にするか（現在は処理のたびに削除。利用がない期間は削除されない）

**フェーズ6: Recall@5（80％以上）・権限検証**
- [x] 段階A: 評価の仕組み（CSV 読み込み・指標・レポート）と情報漏洩の検証（ローカル・外部 API なし）
- [x] 段階B1: ローカル DB に実 Embedding で取り込み、Recall@5（全文書モード）・MRR・類似度分布を測定（2026-12-08、Recall@5 100%・1位正解率 100%）
- [x] 段階B2: 類似度分布から「該当なし」のしきい値を決定（0.30 のまま。上記「フェーズ6 段階B」）
- [x] 段階B3: 実 Claude で回答の照合と問10・11 の「該当なし」（2026-12-08、該当なし 8/8・情報漏洩 0/56）
- [x] 本番での確認（IT 所属のテストユーザーで AI 回答・出典表示と他部署へのアクセス制御）
- [ ] 段階B5: 本番で部署別のテスト利用者を複数用意しての問10〜12 の確認（現在のテスト利用者は IT の1名。要承認、書き込みあり）
- [x] Recall@5 だけでは精度を判断しにくい点（ランダムでも約80.6%）への対応: MRR・1位正解率（いずれも 1.0 / 100%）を併せて確認

**フェーズ7: 本番デプロイ**
- [x] 段階1: 本番 DB を最新化（0004・0005 を適用し、読み取り専用 SQL で適用前後を確認）
- [x] 段階2: 利用回数の制限（ローカル実装・検証）
- [x] 0006 の本番適用と適用前後の確認（2026-12-07、適用前 33 項目・適用後 42 項目 OK）
- [x] 段階3 作業1: デプロイ前の確認（Git 全履歴に認証情報なし、ブラウザ向けコードにサーバー専用の処理・秘密の値なし、gh ログイン済み）
- [x] 段階3 作業2: 設定未完了時の扱い（`/api/ask` は 503、Slack は ACK した上で AI を呼ばずに DM で案内）
- [x] 段階3 作業3 の準備（D5-B）: 配布データの文言をコード・テストから除き、ローカル専用ファイル（`data/`）へ移す。`npm run check:course-data` で確認
- [x] 段階3 作業3: GitHub の非公開リポジトリ `case7-rag-slack` へ push（2026-12-07。履歴を1つにまとめた `publish-main` を GitHub 側の `main` として push。下記「GitHub への反映」）
- [x] デプロイ準備: `vercel.json` で関数を東京（`hnd1`）に固定（Supabase も ap-northeast-1）、`engines.node` を 24.x に
- [x] Vercel へのデプロイと環境変数の設定（2026-12-08、Hobby・東京 hnd1・Node 24.x。Production のみ。現在は Supabase 3つ・`OPENAI_API_KEY`・`ANTHROPIC_API_KEY`・Slack 2つ（2026-12-11 追加）。`RAG_*` は登録せずコードの初期値を使用。`CRON_SECRET` は 2026-12-12 に追加。SharePoint は未設定）
- [x] 本番でのログインと所属部署の表示（テストユーザー1名、IT・member）
- [x] Supabase Auth: 新規サインアップを無効化、Site URL / Redirect URLs を Vercel のドメインに
- [x] Supabase の secret key を再発行し、旧キーを削除（2026-12-08。`.env.local`・Vercel を更新、`check:env` で接続確認）
- [x] 本番での AI 回答・出典表示と他部署へのアクセス制御の確認（2026-12-08）

**SharePoint連携・月次 Cron（MVP。詳細は上記「SharePoint 連携・月次 Cron」）**
- [x] Cron の受け口・実行時間の対策・Graph クライアント・差分取り込み・二重登録の防止・定型文パターンの環境変数・verify:ingest `--source`（ローカル実装・検証）
- [ ] 決定事項（S1・S3・S4・S6・S7・C2）
- [x] `vercel.json` の `crons`（毎月1日 日本時間9時）と `CRON_SECRET` の設定、本番での起動・認証の検証（2026-12-12）
- [ ] Entra ID のアプリ登録と SharePoint 関連の Vercel の環境変数（S2・C5）
- [ ] Cron の定刻の自動実行の確認（初回 2027-01-01）
- [ ] 本物のテナント・本番での確認

**対応フェーズ未確定（教材の要件として管理）**
- [ ] 機密文書管理（管理画面からの機密扱い変更）と、機密文書の閲覧権限
- [ ] ハード削除と監査ログの redact
- [ ] 監査ログ確認（`query_logs`）と月次レポート（Cron）

### GitHub 公開前の確認事項

- [x] 現在のファイルに講座配布データの文言を含めない（D5-B）。`data/` 全体を Git 管理外にし、配布データに由来するものはそこに置く:
  - `data/docs/`（配布 PDF）、`data/case7-test-questions.csv`（テスト質問）
  - `data/expectations/sample-pdfs.json`（配布 PDF の取り込み結果の期待値。`tests/ingest/sample-pdfs.test.ts` が読む）
  - `data/config/boilerplate-patterns.json`（検索用チャンクから除外する定型文の照合パターン。`INGEST_BOILERPLATE_PATTERNS_FILE` で変更可）
  - これらが無い環境（clone 直後など）では、配布 PDF のテストはスキップし、定型文の除外は行わない。E2E は `data/docs/` の文書を部署で選び、期待値を取り込み結果から作る
- [x] push 前に `npm run check:course-data` を実行する。配布データそのものから目印（日本語を含む連続8文字・ファイル名・タイトル・客先名・根拠の数値と英字の語）を作り、Git の管理対象のファイルと照合する（見つかれば終了コード 1。スクリプト自体には配布データの文言を含まない）
- [x] 過去のコミットには配布データの文言が残っているため、ローカルの `main` は push しない。GitHub には履歴を持たない `publish-main` だけを push する（下記）

### GitHub への反映（`publish-main`）

- GitHub（非公開）の `main` = ローカルの `publish-main`。ローカルの `main` や開発ブランチ・タグは push しない。
- `main` の内容を反映するときは、`main` と同じ tree のコミットを `publish-main` の上に1件積む（作成者・コミッターは GitHub の noreply アドレス。メール非公開設定のため、個人のアドレスのコミットは push が拒否される）。
- 反映前に `npm run check:course-data`（終了コード 0）と、`publish-main` と `main` の差分が 0 であることを確認し、`git push origin publish-main:main` で push する。

## セットアップ

```bash
cp .env.example .env.local      # 値を記入
# Supabase SQL Editor で supabase/migrations/ の SQL を番号順に実行（0001 → 0002 → 0003 → 0004 → 0005 → 0006）
npm run check:env               # 環境変数とテーブルの確認（値は表示しない）
```

## Vercel へのデプロイ

GitHub 連携（`meg-unframe/case7-rag-slack` の `main`）からだけデプロイする。手元のフォルダを Vercel CLI でアップロードする方法は使わない（`data/` や `.env.local` が送られないようにするため）。

- プラン: Hobby（個人・非商用）。関数のリージョン: 東京 `hnd1`（`vercel.json`。Supabase も ap-northeast-1）。Node.js 24.x（`package.json` の `engines`）
- Vercel の GitHub 連携は「Only select repositories」でこのリポジトリだけを許可する
- Framework は Next.js、Root Directory は `./`
- 環境変数は **Production 環境だけ** に設定する（Preview・Development には設定しない＝D6-A）。秘密の値は「Sensitive」にする。値は管理画面で入力し、README やコードに書かない

| 変数 | 最初のデプロイ | 備考 |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | 設定する | ビルド時にブラウザ向けコードへ埋め込まれる（変更したら再デプロイ） |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | 設定する | 同上 |
| `SUPABASE_SECRET_KEY` | 設定する（Sensitive） | サーバーのみ |
| `RAG_RATE_LIMIT_PER_MINUTE` / `RAG_RATE_LIMIT_PER_DAY` | 設定しない（コードの初期値 5 / 100 を使う） | 登録する場合は半角の整数のみ（空の値・全角・単位付きは `/api/ask` が 503 になる） |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | 設定しない（承認後の 2026-12-08 に設定済み、Sensitive） | 未設定の間 `/api/ask` は 503（`not_configured`）、Slack は DM で「設定未完了」を案内 |
| `SLACK_SIGNING_SECRET` / `SLACK_BOT_TOKEN` | 設定しない（2026-12-11 に設定済み、Sensitive） | 未設定の間 `/api/slack/events` は 503 |
| `CRON_SECRET` | 設定しない（2026-12-12 に設定済み、Sensitive） | Vercel Cron が `Authorization: Bearer` に付けて呼ぶ。未設定の間 `/api/cron/ingest` は 503 |
| `MS_*`・`SHAREPOINT_*`・`INGEST_BOILERPLATE_PATTERNS` | 設定しない（**未設定**） | SharePoint 連携を本番で使うときに設定。未設定の間 `/api/cron/ingest` は認証の後に 503 |

デプロイ後の確認（読み取りのみ）:
1. ログイン画面が表示される。未ログインで検索画面・`/api/ask` を開くとログインへ誘導または 401
2. ログイン後の `/api/ask` が 503（`not_configured`）。応答に設定名が含まれない
3. Vercel のログに認証情報の値が出ていない。ブラウザ向けのコードに秘密の値が含まれない
4. Supabase Auth: 新規サインアップを無効化し、Site URL / Redirect URLs を Vercel の本番ドメインにする

## 設計メモ

- **部署**: 戦略 / 業務 / IT / 人事 / 営業 / 管理 の6部署（`departments`。講座教材の正式区分）。文書の部署は冒頭の「部署: ○○」または明示指定から判定。
- **アクセス制御**: `documents` / `chunks` は「自部署のみSELECT可」のRLS。管理者でも他部署文書は見えない（管理者権限は監査ログ閲覧のみ）。
  - Web: `match_chunks`（security invoker = RLSがそのまま効く）
  - Slack: `match_chunks_for_slack_user`（service_role専用）。部署は呼び出し側から受け取らず `slack_user_id → profiles` でDBが決める。未登録ユーザーは0件。
- **監査ログ**: `audit_logs` はトリガーで UPDATE / DELETE を禁止（追記専用）。
- **Slack再送対策**: `slack_events.event_id` を主キーにして二重処理を防ぐ。
- **正規化**: 配布PDFは抽出すると康熙部首（`⾏` `⼈` など）が混ざるため、取り込みとクエリの両方に NFKC をかける（`src/lib/text/normalize.ts`）。
- **Embedding**: 1536次元要件に合わせ OpenAI `text-embedding-3-small`。
- **設定未完了時**: 外部 AI API のキーを設定せずにデプロイしても、`/api/ask` は 503（`not_configured`。不足している設定名は利用者に返さずサーバーのログのみ）を返し、
  質問の処理・利用回数の消費・外部 AI API の呼び出しをしない。Slack は失敗応答を続けると再送・イベント購読の停止につながるため、
  署名の検証に必要な設定（Slack・Supabase）が無い場合だけ 503 とし、AI の設定だけが無い場合は ACK して DM で「設定未完了」を案内する。
- **マイグレーションの権限**: 本番 Supabase の `postgres` は superuser ではない。`SET hnsw.*` 付きの関数を作る前に、同じ接続で pgvector を読み込むこと
  （`select extensions.vector_dims('[1]'::extensions.vector);`）。`npm run test:db` は superuser と非 superuser の両方で適用を検証する。

## 取り込み（フェーズ2で実装、本番への一括取り込みはフェーズ3）

```bash
npm run ingest:dry -- data/docs                 # 抽出・チャンキングの確認（API・DB なし）
npm run ingest:dry -- data/docs --verbose       # チャンク本文も表示
npm run ingest -- --target prod --confirm-prod data/docs   # 本番へ（実 Embedding。フェーズ3・要承認）
#   --department <code>  部署を明示指定（文書内の記載と食い違えば停止）
#   --force              内容に変更がなくても再取り込み
```

- **抽出**: PDF は `unpdf` で文字サイズ・位置を読み、タイトル（本文の1.4倍以上）/ 見出し / 本文 / 箇条書き（字下げ）を判定。
  行の右端が右余白の手前1.2文字以内なら折り返しとみなして連結（日本語どうしは空白なし）。Word は `mammoth` の見出しスタイル。
- **部署**: 文書冒頭の「部署: ○○」または `--department` の明示指定のみ。どちらもない・マスタにない・食い違う場合は取り込み停止（推測しない）。
- **チャンク**: 見出し単位。暫定値 上限800文字 / 重複100文字 / 30文字未満は結合（教材に指定がないため）。見出しがない文書も上限を守って分割。
  Embedding 入力には「文書タイトル・客先」を前置し、DB の `content` には見出し＋本文のみ保存。
- **定型文**: 講座サンプルの注記（`src/lib/ingest/boilerplate.ts`）のみ検索用チャンクから除外。原本は変更しない。
- **ページ**: PDF は `page_start` / `page_end` に保存。Word は正確なページが取れないため NULL（捏造しない）。
- **機密度・客先・作成年**: `documents.metadata` に保持。アクセス制御は部署別 RLS のみ（「社外秘」は暫定的に部署別 RLS で管理。下記「機密文書ガバナンス」）。
- **変更検知**: ファイル内容＋パイプライン版＋チャンク設定のハッシュが同じならスキップ（Embedding 費用を使わない）。
- **保存**: `replace_document`（service_role 専用）で文書 upsert とチャンク置き換えを1トランザクションで実行。
- **記録**: 実行ごとに `ingestion_runs`、文書ごとに `audit_logs`（ingest / ingest_skip / ingest_error）。

## 機密文書ガバナンス（教材「機密文書の取り扱いガバナンス」との対応）

教材の要件: ① 管理画面で department を「機密」に変更しアクセス部署を限定 / ② ハード削除（documents + chunks の DELETE、
SharePoint 元ファイル削除、監査ログの retrieved_chunk_ids を redact） / ③ query_logs で「誰が・いつ・何を質問したか」を追跡し、
月次で部署管理者にレポート（Cron）。

### 決定済みの暫定方針（2026-12-03）

- サンプル PDF 4件の機密度「社外秘」は、暫定的に既存の部署別 RLS で管理する（機密度を理由とした追加制限はしない）。
- 正式な6部署（戦略・業務・IT・人事・営業・管理）は維持する。「機密」を部署マスタに追加しない。
- 機密度（`documents.metadata.confidentiality`）はメタデータとして保持する。
- 管理画面からの機密扱い変更は、教材の要件に沿って後続の実装で対応する。
- 機密文書の具体的な閲覧権限は**未確定**。確定するまで既存のアクセス権限は緩和しない。

### 未確定事項（実装前に確認が必要）

| # | 事項 | 現状の設計との関係 | 検討中の案（未決定） |
|---|---|---|---|
| ② | 「機密」の表現方法: 部署値として扱うか、元の部署を保ったまま機密フラグを付けるか | 部署は6部署マスタの外部キー。「機密」は存在しない | 機密フラグ方式（元の部署の利用者まで見えなくなることを避ける） |
| ③ | 機密文書を閲覧できる範囲（元の部署の一部／管理者のみ／指定部署 など） | RLS は「自部署のみ SELECT 可」の1種類 | 教材・講師の指示待ち |
| ④ | 管理画面の実装時期と、管理者に他部署文書のどこまで見せるか | 現在は管理者でも他部署文書は不可視 | タイトル・部署・機密度などのメタデータのみ、本文は不可 |
| ⑤ | ハード削除時の SharePoint 元ファイル削除をアプリで行うか、運用手順（人手）とするか | SharePoint 連携は読み取りのみの想定 | 運用手順（Graph の書き込み権限を持たない） |
| ⑥ | 監査ログの redact 範囲（chunk_ids のみ／query・answer 本文も） | `audit_logs` はトリガーで UPDATE/DELETE 禁止（追記専用） | 専用の service_role 限定関数でのみ redact し、redact 自体も記録 |
| ⑦ | 部署管理者ロールの新設と、月次レポートの送付先（Slack DM／メール） | 管理者は全社共通の `role='admin'` のみ | 部署管理者ロール新設、Slack DM で送付 |
| ⑧ | 教材の名称（`query_logs` / `document_chunks`）に合わせるか | 実テーブルは `audit_logs` / `chunks` | テーブル名は維持し、互換ビュー `query_logs` を用意 |

## テスト

```bash
npm test                  # 単体テスト（抽出・チャンキング・部署判定・パイプライン。サンプル PDF が無ければ該当分はスキップ）
npm run test:db           # Docker の pgvector で マイグレーション + RLS + 権限 + 検索 + Slack を検証（superuser と、本番と同じ非 superuser の両方で適用）
npm run test:ingest-local # サンプル PDF 4件を Docker DB にダミー Embedding で取り込み・再開・verify-ingest を検証（API 費用なし）
npm run test:rag-local    # 検索 → 出典付き要約（疑似 Claude）→ 監査ログを Docker DB で検証（API 費用なし）
npm run test:slack-local  # Slack イベント → ACK → 非同期処理 → 監査ログ・会話履歴を Docker DB で検証（疑似 Slack）
npm run test:sharepoint-local # Cron の受け口 → SharePoint 差分取り込み → verify:ingest を Docker DB で検証（疑似 Graph・ダミー Embedding）
npm run eval:local        # フェーズ6 精度検証（既定は外部 API なし。レポートは reports/）
# 利用回数の制限: test:db（rate_limit_test、superuser / 非 superuser）と test:rag-local（同時リクエスト）で検証
npm run typecheck
npm run lint
```
