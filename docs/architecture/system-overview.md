# 系統架構總覽

> 狀態：現行架構  
> 最後更新：2026-10-02
> 適用版本：D1 migrations `0001`–`0012`

## 1. 系統目標

Jwander Temp Storage 是私有、邀請制的共享暫存檔案服務。系統提供：

- 可命名、可撤銷、具期限與額度的邀請。
- 「上傳與瀏覽」及「僅瀏覽與下載」兩種權限。
- 檔案 reservation、內容檢測、R2 儲存、共享瀏覽與受控下載。
- 管理員邀請管理與檔案刪除。
- 到期清理、D1/R2 reconciliation 與 R2 lifecycle 保險。

它不是永久雲端硬碟，也不提供階層資料夾、版本控制、帳號系統或細粒度單檔 ACL。一般邀請只能列出共用暫存區；私密邀請另可列出所屬分區，管理員可查看全部或單一分區。取得公開單檔 URL 後，仍可在檔案有效期間直接開啟或下載。分區是目錄可見性的界線，並不為 CDN 加上驗證。

## 2. 技術棧

| 層級           | 技術                                      | 責任                                                  |
| -------------- | ----------------------------------------- | ----------------------------------------------------- |
| Web UI         | TypeScript、HTML、CSS、Vite               | 邀請驗證、上傳、共享瀏覽、檔案預覽與管理介面          |
| Edge API       | Cloudflare Workers、Hono                  | 驗證、配額、檔案政策、媒體串流、清理與 API            |
| Metadata       | Cloudflare D1                             | 檔案狀態、reservation、邀請、session、配額與清理紀錄  |
| Object storage | Cloudflare R2 `cdn` bucket                | `temp-storage/objects/` 下的檔案本體                  |
| Public media   | R2 Custom Domain                          | 白名單媒體直接預覽；已知物件 URL 可直接附件下載       |
| Bot protection | Cloudflare Turnstile                      | 邀請交換與管理員登入前的人機驗證                      |
| Rate limiting  | Workers Rate Limiting binding + D1 events | 邀請交換、檔案讀取、刪除、清單輪詢與上傳 IP／流量限制 |
| Scheduled work | Worker Cron + R2 Lifecycle                | 每小時清理、每日 reconciliation 與漏刪保險            |

## 3. 高階拓樸

```text
Browser
  │
  ├─ https://upload.jwander.net
  │    └─ Cloudflare Worker (Hono)
  │         ├─ Static Assets → dist/client
  │         ├─ API / session / quota / file policy
  │         ├─ D1 binding: DB
  │         └─ R2 binding: FILES
  │
  └─ https://cdn.jwander.net
       └─ R2 Custom Domain
            └─ temp-storage/objects/*（安全 inline 預覽或附件下載）

Cron 0 * * * *
  └─ Worker scheduled handler
       ├─ 每小時 cleanup
       └─ 03:00 UTC reconciliation
```

Worker 的 hostname boundary 只接受 `UPLOAD_ORIGIN` hostname。`cdn.jwander.net` 不由 Worker 接管，仍是既有 R2 Custom Domain。

## 4. 程式結構

```text
public/                 # 瀏覽器 UI、樣式與純前端 helpers
src/index.ts            # Hono 組裝、共用 middleware、scheduled handler
src/routes/             # HTTP route 與 request/response 邊界
src/middleware/         # session、admin、hostname、headers、request ID、rate limit
src/services/           # 業務流程、內容分類、R2、清理與刪除
src/repositories/       # D1 query 與交易邊界
src/domain/             # 核心型別、錯誤與常數
migrations/             # 依序套用的 D1 schema
test/                   # Workers runtime、D1 與 R2 整合測試
```

依賴方向原則：route 呼叫 service/repository；service 可以組合 repository 與 R2；repository 不依賴 HTTP context 或 UI。

## 5. 信任與權限模型

| 能力                | 取得方式                                     | 主要用途                                                             |
| ------------------- | -------------------------------------------- | -------------------------------------------------------------------- |
| 匿名公開能力        | 公開 route 或不可猜測的單檔 URL              | Health/config、有效單檔頁面、預覽或下載                              |
| Invitation token    | 邀請 URL fragment                            | 經 Turnstile 交換 invitation session；不直接當 API Bearer token 使用 |
| Invitation session  | HttpOnly Cookie                              | 共享檔案清單、容量、上傳；每次請求重新驗證邀請狀態與期限             |
| Browse-only session | `can_upload = 0` 的 invitation session       | 可瀏覽、預覽與下載；所有 `/api/uploads/*` 由後端回覆 403             |
| Admin bootstrap     | Access 後通過限流、Turnstile 與管理 token    | 只可由 `POST /api/admin/session` 交換 admin session                  |
| Admin session       | 4 小時 HttpOnly Cookie，且需有效 Access 身分 | 邀請管理、共享檔案 capability 與管理員刪除                           |
| Delete token        | 完成上傳時一次回傳的 URL-fragment capability | 刪除對應單檔，不授予其他檔案或管理能力；不保存明文、不可補發         |

這些能力彼此獨立。永久 `ADMIN_TOKEN` 不能直接操作管理 API；Admin session 不自動授予上傳權限；browse-only invitation 不可因額度欄位或 UI 狀態繞過後端限制。正式環境以 Cloudflare Access 只包住 `/admin`、`/admin/*` 與 `/api/admin/*`，不得讓一般邀請流程經過 Access。

Worker 也會自行驗證 Cloudflare Access application token（`Cf-Access-Jwt-Assertion` header，或 `CF_Authorization` Cookie），不只信任邊緣 Access：`POST /api/admin/session`、其餘 `/api/admin/*`，以及 `GET /api/files` 與 `GET /api/session/capabilities` 的 admin 能力都需要有效 Access 身分。Admin session Cookie 只在同時有有效 Access 身分時才算 admin；沒有時 `/api/files` 退回 invitation session 處理，capabilities 回 `{ "admin": false }`。沒有 admin session Cookie 的請求不需要 Access，邀請流程不變。這是縱深防禦：邊緣設定錯誤或路徑編碼繞過時，Worker 仍會拒絕。

Session Cookie 使用 `__Host-` 前綴（`__Host-jwander_admin_session`、`__Host-jwander_upload_session`），`Path=/`、`Secure`、`HttpOnly`、`SameSite=Strict`、無 `Domain`，使同站子網域（如 `cdn.jwander.net`）不能植入或遮蔽 Cookie，避免受害者被固定到攻擊者的邀請 session。

帶有 admin 或 invitation session Cookie 的 `POST`、`PUT`、`PATCH`、`DELETE` 必須提供完全符合 `UPLOAD_ORIGIN` 的 `Origin`。缺少 Origin、`Origin: null` 或同一主網域下其他子網域的要求，會在 session、D1 與 R2 操作前回覆 403；匿名 mutation 與不使用 Cookie 的 capability 仍由各自的既有驗證處理。

## 6. 核心流程

### 6.1 邀請建立與交換

1. 管理員使用 admin session 建立具 label、期限、權限與額度的邀請。
2. Worker 只保存 invitation token hash；原始 token 放在邀請 URL fragment。同一邀請可新增多條有效連結，並共用期限、權限與額度。
3. 瀏覽器讀取 fragment，連同 Turnstile token 與選用 access code 呼叫 `/api/invitations/exchange`。
4. Worker 驗證後建立短期 HttpOnly invitation session，回傳權限與剩餘額度。
5. 複製邀請會新增等效連結，原連結與既有 session 保持有效；重新簽發或撤銷時，所有舊連結與相關 session 一併失效。

邀請交換會在讀取 JSON 與呼叫 Turnstile 前先套用 IP 限流。所有 JSON mutation request 固定限制為 16 KiB，避免大型或畸形 request 放大 Worker 成本。

私密分區使用 `private_partitions` 保存共用期限與累計上傳額度；每個上傳者使用獨立 `upload_invitations` 憑證。`effective_invitations` 讓驗證、配額與 session 即時讀取分區政策；同一 D1 reservation transaction 累計所有同區憑證的事件，避免並行超額。增發憑證不增加額度，「複製邀請」則仍是同一上傳者的等效連結。

管理員可修改尚未到期分區的名稱、到期日、檔案數及容量，所有憑證同步生效。縮減額度只阻止新的 reservation，已預留上傳可完成。session 本身仍有短期上限，延長分區不延長既有 Cookie，需要時可由原連結重新驗證。

撤銷單張憑證會撤銷其 session；撤銷最後一張有效憑證時，同一 transaction 將分區關閉。直接刪除分區則關閉分區及全部憑證。到期或關閉後，Worker 立即停止列表與單檔存取，進行有界、可重試的 R2 刪除與帳本釋放；Cron 接續剩餘清理。已關閉或到期分區不可延長、復活或增發。

### 6.2 管理員登入

```text
Cloudflare Access（正式環境，邊緣）
  → ADMIN_LOGIN_RATE_LIMITER（5 次／分鐘／IP）
  → Worker 端 Access JWT 驗證（讀取 body 與 Turnstile 前）
  → Turnstile
  → timing-safe ADMIN_TOKEN 比對
  → 4 小時 HttpOnly Admin Session
```

所有後續 `/api/admin/*` 只接受 admin session，且同樣需要有效 Access 身分。`GET /api/session/capabilities` 位於邊緣 Access 範圍外，只回傳 `admin: true/false` 給 `/files` 與 `/file/:id` 使用；Admin Cookie 需搭配有效 `CF_Authorization` 才回 `true`，真正管理動作仍由伺服器重新授權。

### 6.3 上傳

```text
POST /api/uploads/reserve
  → UPLOAD_MUTATION_RATE_LIMITER（每 IP 每分鐘 120 次）
  → 驗證 invitation session 與 can_upload
  → 檢查全站、邀請、IP 與時間窗配額
  → D1 transaction 建立 file + reservation 並預留 bytes

PUT /api/uploads/:uploadId
  → UPLOAD_MUTATION_RATE_LIMITER（與 reserve 共用每 IP bucket）
  → 驗證 session、invitation ownership、Content-Length 與 reservation
  → 讀取內容前綴並分類檔案
  → blocked: 取消 reservation
  → allowed: 串流寫入 R2
  → 驗證實際大小
  → D1 將 file 標為 active 並消耗 reservation
  → 回傳 public file metadata + 一次性揭露的 delete token／刪除連結
```

批次上傳仍是逐檔完成：每個成功檔案各自取得不同的刪除連結。前端可逐檔複製，或把目前已完成項目匯出成一份本機文字清單；離開或重新整理頁面後，伺服器不提供查詢或補發明文 token 的 API。

物件 key 固定在 `temp-storage/objects/YYYY/MM/DD/:fileId`。檔案宣告 MIME、副檔名與內容偵測都會參與政策判斷；HTML、SVG、JavaScript 等主動內容 fail closed。

### 6.4 瀏覽、預覽與下載

- `/api/files` 需要有效 invitation 或 admin session，使用 `created_at + id` cursor 分頁。
- `partition` 篩選在 SQL 分頁前套用；私密邀請預設顯示自己的分區，可切換共用區，不能查其他分區或 `all`。管理員預設顯示全部。
- 清單只回傳 `active` 且未到期的安全 public serializer，不含 hash、pepper 或 invitation ID，也不單獨回傳 object key 欄位。唯一例外是白名單 inline 媒體的 `previewUrl`：它是公開 CDN URL `${CDN_ORIGIN}/temp-storage/objects/YYYY/MM/DD/<fileId>`，必然包含 R2 object key，屬於直接 CDN 交付的既定設計。`download_only` 檔案的 object 不會出現在回應中，但其 key 可由公開 file id 與建立日期推得；因為允許 CDN 直接存取，這是已接受的行為。
- `/file/:id` 是前端單檔頁面。
- 白名單媒體可使用 `cdn.jwander.net` 的 R2 URL inline 預覽。
- `/p/:id` 是 Worker 預覽 fallback。
- `/d/:id` 永遠先由 Worker 查 D1 狀態，再從 R2 串流附件下載並支援 HEAD/Range。

Worker 提供的公開單檔 metadata、預覽與下載會在 D1／R2 前共用寬鬆的 IP 限流；DeleteToken mutation 使用獨立、較低額度的 binding。R2 Custom Domain 不經 Worker，另由 Cloudflare WAF 與 CDN rate rule 控制。

邀請檔案數或容量用完時，只拒絕新的 reservation；既有有效 session 仍可瀏覽與下載。

### 6.5 刪除

1. 上傳回應只在完成時提供 `/delete/:fileId#token=...`；fragment 不會隨初始 GET 傳給伺服器。
2. 刪除頁先顯示檔案與不可逆警告，只有使用者確認後才以 `DELETE /api/delete/:fileId` 傳送 token，避免預覽器、預抓或安全掃描器因開啟網址而誤刪。
3. Delete-token route 或 admin route 將檔案進入刪除流程；專屬 binding 會在 D1／R2 前限制匿名 mutation。
4. D1 狀態避免重複扣除容量。管理員已先刪除、token 重複使用或檔案已到期時，UI 會安全顯示檔案已不存在。
5. R2 物件刪除後，metadata 保留一段時間供稽核與重試；已刪除或到期檔案不再出現在共享清單，public item/download 回覆 404。

### 6.6 Cleanup 與 reconciliation

每小時 Cron：

- 釋放到期 reservation。
- 刪除到期檔案。
- 清除逾期 invitation/admin session。
- 移除超過保留期的 deleted metadata。
- 移除建立超過 7 日、且 quota 已釋放的 failed／rejected 上傳 metadata。
- 移除超過 30 日的已完成 cleanup 執行紀錄。
- 移除超過 90 日、已無檔案或 reservation 關聯的撤銷／到期邀請及其 token、session 與額度事件。
- 寫入 `cleanup_runs` 並輸出結構化事件 log；頂層錯誤會最佳努力終結為 `failed`，局部失敗依成功進度標成 `partial` 或 `failed`。

每日 03:00 UTC 另外執行 reconciliation：

- D1 顯示 active 但 R2 遺失的檔案標為 deleted。
- R2 prefix 中沒有 D1 metadata 且超過安全等待時間的 orphan object 會被刪除。
- D1 使用 `created_at + id` keyset cursor，R2 使用 list cursor。
- 每次 invocation 只處理設定的頁數預算，並把 phase 與 cursor 寫入 `reconciliation_state`；下次從 checkpoint 接續，完成一輪後才清除 checkpoint。

R2 Lifecycle Rule 對 `temp-storage/objects/` 提供 90 天漏刪保險，但不取代 Worker cleanup，也不更新 D1 帳本。

直接 CDN 存取是允許的交付方式，不查詢 D1 狀態或套用 Worker 限流。`download_only` 以附件方式交付，不代表物件對 CDN 不公開；到期／分區關閉與實體刪除間的存取時間差屬接受的產品行為。已知 URL 在物件尚存或快取尚有效時可能仍可讀取，不承諾即時撤銷。

私密檔案的 `files.expires_at` 保留原本檔案保留期限；`effective_files` 以原期限與分區期限的較早者提供查詢及清理。延長分區可延長尚存檔案的有效期，但不會超過每個檔案原本的 90 天上限。共用區檔案仍不因一般邀請撤銷或到期而刪除。R2 Custom Domain 已快取的內容可能在刪除後短暫保留，不承諾即時撤回已分享內容。

## 7. D1 資料模型

| Table                                       | 角色                                                                          |
| ------------------------------------------- | ----------------------------------------------------------------------------- |
| `files`                                     | 檔案 metadata、狀態、MIME、期限、R2 key 與 invitation 關聯                    |
| `upload_reservations`                       | 上傳前的 byte reservation 與釋放狀態                                          |
| `storage_usage`                             | 全站 used/reserved/max bytes 單列帳本                                         |
| `rate_limit_events`                         | IP hash 與 invitation 維度的 reservation／流量事件                            |
| `upload_invitations`                        | 主要 token hash、label、期限、檔案／容量額度、`unlimited_files`、`can_upload` |
| `private_partitions`                        | 私密分區名稱、共用期限／額度、關閉狀態；檔案及憑證透過 `partition_id` 關聯    |
| `effective_invitations` / `effective_files` | 讀取用 view：套用共用政策及實際檔案期限，不保存額外 token                     |
| `upload_invitation_tokens`                  | 同一邀請額外簽發的 token hash；不保存明文 token                               |
| `upload_sessions`                           | Invitation 的短期 HttpOnly session hash 與撤銷狀態                            |
| `admin_sessions`                            | 管理員短期 HttpOnly session hash 與撤銷狀態                                   |
| `cleanup_runs`                              | 排程清理的開始、結果與錯誤統計                                                |
| `reconciliation_state`                      | D1／R2 reconciliation 的單例 phase 與續跑 cursor                              |

Schema 只透過 `migrations/` 依序演進。不得修改已在正式環境套用的舊 migration；新增下一個編號並讓程式在 migration 前後的部署順序可預期。

## 8. API 分區

### 公開／URL capability

- `GET /api/health`
- `GET /api/config`
- `POST /api/invitations/exchange`
- `GET /api/files/:fileId`
- `DELETE /api/delete/:fileId`（DeleteToken）
- `DELETE /api/files/:fileId`（舊 DeleteToken capability 相容路由）
- `GET|HEAD /p/:fileId`
- `GET|HEAD /d/:fileId`

### Invitation session

- `GET /api/storage`
- `GET /api/files`
- `GET|DELETE /api/invitations/session`
- `POST /api/uploads/reserve`
- `PUT /api/uploads/:uploadId`

### Admin session

- `GET /api/session/capabilities`（公開、只回傳 capability）
- `GET|POST|DELETE /api/admin/session`
- `POST /api/admin/sessions/revoke-all`
- `GET /api/admin/status`
- `GET /api/admin/invitations`
- `POST /api/admin/invitations`
- `POST /api/admin/invitations/:invitationId/copy`
- `POST /api/admin/invitations/:invitationId/reissue`
- `DELETE /api/admin/invitations/:invitationId`
- `GET /api/admin/partitions`
- `PATCH|DELETE /api/admin/partitions/:partitionId`
- `GET /api/admin/files`
- `DELETE /api/admin/files/:fileId`
- `POST /api/admin/cleanup`
- `POST /api/admin/reconcile`

實際 request schema 與狀態碼以 route、domain error 與測試為準；新增 endpoint 時同步更新本節與 README API 摘要。

## 9. 設定與秘密

非秘密設定集中在 `wrangler.jsonc` 的 `vars`，啟動時由 `src/env.ts` 驗證相依關係。Cloudflare bindings 包含 `ASSETS`、`DB`、`FILES`，以及檔案瀏覽、管理登入、邀請交換、公開檔案、刪除 mutation 與上傳 mutation 的獨立 Rate Limiting bindings。

必要秘密：

- `TURNSTILE_SECRET_KEY`
- `DELETE_TOKEN_PEPPER`
- `IP_HASH_PEPPER`
- `ADMIN_TOKEN`

選用秘密：

- `UPLOAD_ACCESS_CODE`

Cloudflare Access 驗證設定（程式上為選用 binding，正式環境必須設定，缺少或格式錯誤時 admin fail closed）：

- `ACCESS_TEAM_DOMAIN`
- `ACCESS_AUD`

秘密只放 `.dev.vars` 或 Cloudflare runtime secrets，不放 Git、前端、文件、log 或 Workers Builds 的公開變數。

## 10. 部署與可觀測性

- Production branch 為 `main`，GitHub 連接 Cloudflare Workers Builds。
- `deploy:cloudflare` 先套用遠端 D1 migrations，再部署 Worker 與 Static Assets。
- `wrangler.jsonc` 開啟 invocation logs；log 使用 JSON event 名稱、request ID 與非秘密識別資訊。
- Trace 採樣率與 Rate Limiting binding 由 Wrangler 設定控制。
- 日常應透過 GitHub/Workers Builds 部署；手動 deploy 是需要明確授權的備援流程。

## 11. 架構變更檢查

- [ ] 權限是否在後端 enforcement，而不只是 UI？
- [ ] D1 與 R2 是否可能留下 reservation、orphan 或重複扣帳？
- [ ] 是否只操作 `temp-storage/objects/`？
- [ ] API 是否避免回傳 hash、pepper、secret 或 invitation ID，且除白名單 inline 媒體的 CDN `previewUrl` 外不暴露 R2 object key？
- [ ] Session 到期、撤銷、額度耗盡與重試路徑是否有測試？
- [ ] 新 schema 是否使用新的 migration 編號？
- [ ] Cleanup、reconciliation、Range/HEAD 與 public URL 是否仍相容？
- [ ] `AGENTS.md`、本文件、README 與相關規格是否需要同步更新？
