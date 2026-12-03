# 安全維護待辦

> 狀態：待驗證事項
> 最後更新：2026-09-21

公開前的實作與治理已完成；本文件只追蹤仍需驗證的項目，不以舊稽核結果代表目前線上狀態。
詳細操作沿用 [部署與驗收流程](../development/deployment.md)。

## CSP 政策

Worker 現在強制送出 `Content-Security-Policy`（政策內容見 [設定參考](../reference/configuration.md)），前端另有既有 CSP meta policy。
已儲存檔案的 `/p/:id`（`default-src 'none'; sandbox`）與 `/d/:id`（`sandbox`）保留各自政策。
強制後仍須確認正式環境沒有被誤擋的頁面。

- [ ] 部署後觀察正式站首頁、邀請、上傳、預覽、下載與管理頁，確認沒有 CSP violation。
- [ ] 將 violation 區分為必要來源、程式問題與瀏覽器擴充噪音，修正必要來源或程式問題。
- [ ] 若 violation 導致頁面故障，回退方式：將 `src/middleware/security-headers.ts` 改為以 `Content-Security-Policy-Report-Only` 送出相同政策並重新部署。

## 正式環境驗收紀錄

- [ ] 重新核對公開後監測是否已完成；舊文件沒有足夠的新紀錄可在本次標記完成。
- [ ] 核對 D1 metadata retention 的正式排程結果；完成條件見 [驗收規格](./d1-metadata-retention-fix.md)。

正式部署 SHA、時間、清理結果、告警收件者與實際防護設定保存在 repository 外的私人 Operations
紀錄；公開文件只保留驗收方法。這份清單不表示正式站目前故障，也不會自動建立監控或修改線上設定。

## 持續維護

依賴更新後執行 `pnpm audit` 與 `pnpm check`，並確認預計合併至 `main` 的 lockfile 不再包含受影響版本。
本機修補通過與 GitHub 告警關閉是不同結果；告警狀態需在修補合併後重新確認。
開發工具的暫時版本覆寫放在 `pnpm-workspace.yaml` 的 `overrides`（cross-spawn、shell-quote、source-map-js、ws），待上游版本範圍已包含修補版後應移除。
日常用量與防護檢查見 [成本護欄](../reference/cloudflare-free-tier-and-cost.md)。
