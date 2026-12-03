# Cloudflare 環境與部署

> 狀態：現行操作文件  
> 最後更新：2026-09-21
> 用途：建立或維護 Cloudflare 資源、Workers Builds 與正式部署

日常部署優先透過 GitHub 與 Cloudflare Workers Builds 完成。只有重建環境、修復資源或自動部署無法使用時，才需要執行本文件中的手動命令。

## 正式環境

| 項目              | 現況                                                      |
| ----------------- | --------------------------------------------------------- |
| Production branch | `main`                                                    |
| Worker            | `jwander-temp-storage`                                    |
| 公開入口          | `https://upload.jwander.net`                              |
| R2                | `cdn` bucket，僅使用 `temp-storage/objects/` prefix       |
| R2 Custom Domain  | `https://cdn.jwander.net`                                 |
| D1                | `jwander-temp-storage-db`                                 |
| Migration files   | `0001`–`0012`                                             |
| 正式 migration    | 以 Cloudflare deployment log 為準；公開文件不記錄線上狀態 |
| Scheduled trigger | `0 * * * *`                                               |
| Cloudflare Access | 只允許保護 Admin paths；線上狀態記錄於私人 Operations     |
| CDN 邊緣防護      | 設計原則見公開指南；線上規則與門檻不放在 repository       |

`cdn.jwander.net` 由既有 R2 Custom Domain 提供，不由 Worker 接管。Worker 只宣告 `upload.jwander.net`，且所有 R2 清理與 reconciliation 都必須限制在 `temp-storage/objects/`。

## 推薦部署流程

1. 在功能分支完成驗證與 review。
2. 將核准的 commit 合併或推送至 `main`。
3. Cloudflare Workers Builds 執行 `pnpm run build:client`。
4. Deploy command 執行 `pnpm run deploy:cloudflare`，先套用 D1 migrations，再部署 Worker 與 Static Assets。
5. 在 **Workers & Pages → jwander-temp-storage → Deployments → Build history** 確認結果。

不要在同一次更新同時使用自動部署與本機手動部署，避免重複執行 migration 或產生難以追蹤的部署順序。

私密分區功能需先套用 `0012_private_partitions.sql`，再一起交付新版 Worker 與 Static Assets。
Migration 為新增資料表、nullable 關聯欄位、索引及讀取 view，既有檔案維持共用區。
正式 migration 與部署仍需明確授權。本機通過不代表已套用正式環境。

建立私密分區資料後，不可直接回退到沒有分區篩選的舊 Worker，否則舊列表會列出私密檔案。
需要回退時應使用保留分區過濾／生命週期支援的修正版，或先停用入口並另行規劃資料處置；
不要為回退而直接刪除分區欄位或資料表。

## Workers Builds 設定

若需要重新連接 GitHub：

1. 開啟 **Workers & Pages → jwander-temp-storage → Settings → Builds**。
2. 連接 repository `Jwander0820/temp-storage`。
3. Production branch 設為 `main`。
4. Root directory 設為 `/`。
5. Build command 設為 `pnpm run build:client`。
6. Deploy command 設為 `pnpm run deploy:cloudflare`。

Workers Builds 使用的 API token 必須具備 Workers Scripts、D1、R2 與 Workers Routes 的必要編輯權限。GitHub 連線不會複製 Worker runtime secrets。

## Cloudflare bindings

正式 binding 與非秘密設定都在 [`../../wrangler.jsonc`](../../wrangler.jsonc)：

- `ASSETS`：Vite 產生的 `dist/client`。
- `DB`：D1 `jwander-temp-storage-db`。
- `FILES`：R2 `cdn` bucket。
- `FILE_BROWSER_RATE_LIMITER`：共享檔案清單的 session 級限流。
- `ADMIN_LOGIN_RATE_LIMITER`：`POST /api/admin/session` 的獨立 IP 級限流，預設每分鐘 5 次；不得與檔案瀏覽 binding 共用 namespace。
- `INVITATION_EXCHANGE_RATE_LIMITER`：邀請交換的獨立 IP 級限流，預設每分鐘 20 次，且在 JSON 與 Turnstile 前執行。
- `PUBLIC_FILE_RATE_LIMITER`：Worker 公開單檔 metadata、預覽與下載的 IP 級限流，預設每分鐘 300 次。
- `UPLOAD_MUTATION_RATE_LIMITER`：reserve 與 raw upload PUT 共用的 IP 級限流，預設每分鐘 120 次，且在 session、D1 與 R2 前執行。
- `DELETE_MUTATION_RATE_LIMITER`：DeleteToken mutation 的獨立 IP 級限流，預設每分鐘 20 次，且在 D1 與 R2 前執行。

在其他 Cloudflare 帳號重建時，必須更新 D1 `database_id`、Turnstile site key，並確認所有 Rate Limiting `namespace_id` 彼此不同，也沒有和該帳號其他 binding 共用。

上傳者刪除連結功能沿用既有 delete-token hash 與檔案生命週期，不新增 D1 migration。
更新時需一起交付 Worker、Static Assets 與 `DELETE_MUTATION_RATE_LIMITER` binding；新前端依賴
`/api/config` 的 `uploadOrigin` 與上傳完成回應的 `deleteUrl`。保留舊的 DeleteToken API 相容路由。

## Runtime secrets

正式 Worker 必須設定：

```text
TURNSTILE_SECRET_KEY
DELETE_TOKEN_PEPPER
IP_HASH_PEPPER
ADMIN_TOKEN
```

選用：

```text
UPLOAD_ACCESS_CODE
```

Cloudflare Access 驗證（程式上為選用 binding，正式環境必須設定，缺少時管理功能 fail closed）：

```text
ACCESS_TEAM_DOMAIN
ACCESS_AUD
```

Secret 只能放在 Cloudflare runtime secrets 或本機 `.dev.vars`，不得寫入 GitHub Builds variables、repository、文件、log 或前端。

`ADMIN_TOKEN` 必須是 43–512 個 URL-safe 字元（`A-Z`、`a-z`、`0-9`、`_`、`-`）。建議直接產生 32 bytes 隨機材料，而不是自行設計密碼：

```powershell
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

公開 repository 前應輪替一次正式 `ADMIN_TOKEN`。Worker 會在處理請求前驗證 token 格式，缺少或強度格式不足時 fail closed。

設定正式 secret：

```powershell
pnpm run cf:secret:turnstile
pnpm run cf:secret:delete-pepper
pnpm run cf:secret:ip-pepper
pnpm run cf:secret:admin
pnpm run cf:secret:access-team
pnpm run cf:secret:access-aud
```

`ACCESS_TEAM_DOMAIN` 填 `https://<team>.cloudflareaccess.com`（或僅 host）；`ACCESS_AUD` 填 Access application 的 64 位十六進位 Application Audience (AUD) Tag（Zero Trust → Access → Applications → 該應用程式 → Overview）。**這兩個 secret 必須在部署包含 Worker 端 Access 驗證的版本之前設定**，否則管理員登入與 admin 功能不可用。

需要第二道共用存取碼時：

```powershell
pnpm exec wrangler secret put UPLOAD_ACCESS_CODE
```

## Cloudflare Access（手動設定）

程式部署並驗證後，再由 Cloudflare Zero Trust 建立 self-hosted Access application，只保護：

```text
upload.jwander.net/admin
upload.jwander.net/admin/*
upload.jwander.net/api/admin/*
```

`/admin` 與 `/admin/*` 必須分別列出。Allow policy 只加入管理員身分，初始 Access session 可設為 24 小時。不得保護 `/`、`/invite`、`/files`、`/file/*`、檔案傳輸路由或 `/api/session/capabilities`，以免一般受邀使用者被迫登入 Access。

Worker 會再自行驗證 Access application token（`Cf-Access-Jwt-Assertion` header 或 `CF_Authorization` Cookie 的簽章、`iss`、`aud` 與時間 claims），不只依賴邊緣 Access；設定見 [`../reference/configuration.md`](../reference/configuration.md)。本機 `UPLOAD_ORIGIN` 為 localhost 且 `ACCESS_TEAM_DOMAIN`／`ACCESS_AUD` 皆為空時停用此檢查，只驗證 Turnstile、`ADMIN_TOKEN` 與 4 小時 admin session；非本機 origin 設定缺少或格式錯誤時回覆 500 並 fail closed。正式環境的管理邊界為 Access（邊緣與 Worker 端）+ bootstrap token + admin session。

## 建立新環境

下列命令不是日常部署流程，只在建立新環境時使用：

```powershell
pnpm exec wrangler login
pnpm run cf:r2:info
pnpm run cf:d1:create
pnpm run db:migrate:remote
pnpm run cf:lifecycle:add
pnpm run cf:lifecycle:list
```

`cf:d1:create` 會輸出新的 database UUID，必須寫回 `wrangler.jsonc`。R2 Lifecycle Rule 只對 `temp-storage/objects/` 設定 90 天 expiration；它是漏刪保險，不取代 Worker Cron，也不會同步 D1 帳本。

Wrangler 的 R2 object 命令可能預設操作本機模擬 bucket。任何正式 R2 操作都必須明確確認 remote resource；未取得使用者授權時不得加上 `--remote`。

## 手動備援部署

只有使用者明確要求跳過 GitHub 自動部署時才執行：

```powershell
pnpm run deploy:cloudflare
```

部署前確認：

- D1 UUID、Turnstile site key 與所有 bindings 正確。
- Runtime secrets 已設定。
- `ADMIN_LOGIN_RATE_LIMITER` binding 已部署，且 namespace 未與其他 limiter 共用。
- `UPLOAD_MUTATION_RATE_LIMITER` binding 已部署為 namespace `1005`，且 reserve／PUT 的正常流量不會誤觸 429。
- 新 migration 已完成驗證並可安全依序套用。
- `0011_reconciliation_checkpoint.sql` 必須先於使用分段 reconciliation 的 Worker 版本套用。
- `cdn.jwander.net` 仍由 R2 Custom Domain 提供，`r2.dev` 保持關閉。
- R2 Lifecycle Rule 只涵蓋 `temp-storage/objects/`。
- Worker route 只接管 `upload.jwander.net`。

## 部署後驗證

```text
GET https://upload.jwander.net/api/health
GET https://upload.jwander.net/api/config
```

Health 預期回傳：

```json
{ "status": "ok" }
```

`GET /api/storage` 需要有效 invitation session，不是匿名健康檢查。部署後仍應透過瀏覽器驗證邀請交換、檔案清單、上傳或僅瀏覽權限、預覽、下載與管理頁。

啟用 Access 後另以無痕視窗確認：

- `/`、`/invite`、`/files`、`/file/:id` 與 `/api/session/capabilities` 不出現 Access 登入。
- `/admin` 先通過 Access，再顯示管理 token gate。
- 沒有 Access 時 `/api/admin/status` 在 Worker 前被阻擋。
- 編碼路徑如 `/api/%61dmin/session` 與 `/%61pi/admin/session` 必須被拒絕（由 Access 或 Worker 回 401），因為 Hono 會解碼 percent-encoded path。
- 正確 `ADMIN_TOKEN` 直接放在其他 Admin API 的 Bearer header 仍回覆 401。

部署後也要在瀏覽器 DevTools 確認首頁、邀請交換、Turnstile、上傳、公開圖片、影音預覽與管理頁沒有
CSP violation。Worker 已強制送出 `Content-Security-Policy`（政策見 [`../reference/configuration.md`](../reference/configuration.md)）；若 violation 導致頁面故障，將 `src/middleware/security-headers.ts` 改回以 `Content-Security-Policy-Report-Only` 送出相同政策並重新部署。

此版本改用 `__Host-` 前綴 session Cookie，部署後既有 session 會失效一次：管理員需重新登入，受邀者需重新開啟邀請連結。

## HTTPS 與 HSTS（手動設定）

Cloudflare Edge 設定不由 Worker deploy 取代。確認 `upload.jwander.net` 與 `cdn.jwander.net` 全程支援
HTTPS 後，依 [`cloudflare-edge-protection.md`](./cloudflare-edge-protection.md) 開啟 HTTP → HTTPS 轉址。
HSTS 初期使用一個月 Max Age，並保持 `includeSubDomains` 與 preload 關閉。完成所有 `jwander.net`
hostname 的 HTTPS 盤點前，不使用 zone-wide HSTS；改用只匹配 `upload.jwander.net` 與
`cdn.jwander.net` 的 Response Header Transform Rule。

## ADMIN_TOKEN 疑似外洩

立即輪替受影響的 Worker secret、撤銷既有管理 session，並檢查 Cloudflare／Worker logs 與管理操作。不得
複製或輸出 Authorization、Cookie、Turnstile token 或 Access cookie。正式恢復順序、操作者與事故時間線
只記錄於私人 Operations runbook。

## 邊緣防護與成本護欄

官方計價來源、用量量測方法、通用成本護欄與定期檢查表見
[`../reference/cloudflare-free-tier-and-cost.md`](../reference/cloudflare-free-tier-and-cost.md)。
公開的 CDN WAF、Cache、Rate Limiting、Budget Alert 與驗證原則見
[`cloudflare-edge-protection.md`](./cloudflare-edge-protection.md)。
正式規則、門檻、告警與事故恢復順序只保存於 repository 外的私人 Operations 紀錄。

應先用 Security Analytics 觀察正常流量，再在 Cloudflare Security rules 針對下列路徑建立
host-scoped WAF Custom Rules。方案可用欄位、規則數、計數特徵與週期可能調整，必須以帳號當下 Dashboard
與官方文件為準，不把公開文件中的範例當成已套用的正式設定：

- `upload.jwander.net/api/invitations/exchange`
- `upload.jwander.net/api/uploads/reserve`
- `upload.jwander.net/api/uploads/*`
- `upload.jwander.net/api/admin/*`
- `cdn.jwander.net/temp-storage/objects/*`

影音 Range request 會產生多次正常請求，CDN 規則必須依 Security Events 調整，且不得影響同 bucket
其他 prefix。另建議依可接受損失開啟低額 Budget Alert；通知不是硬性斷路器，`UPLOADS_ENABLED=false`
也只停止新 reservation。真正緊急止血必須依私人 runbook 逐項執行與驗證。
