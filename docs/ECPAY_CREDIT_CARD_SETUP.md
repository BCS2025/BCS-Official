# 綠界信用卡付款：設定、上線、退款與停用

付款頁由綠界代管，本站不經手卡號。程式合併後預設關閉，設定完環境變數並重新部署才會出現在結帳頁。

## 一、上線前準備

1. **更新通知程式（Google Apps Script）**：把 `google_script_v2.js` 整份貼到現有專案，在「專案設定 > 指令碼屬性」新增 `BANK_TRANSFER_INFO`（訂單確認信要顯示的匯款銀行、帳號、戶名），再到「部署 > 管理部署作業」編輯現有部署、選「新版本」。不要另外新增部署，否則網址會變。
2. **資料庫規則**：在 Supabase 的 SQL Editor 執行 `supabase/migrations/20261228_orders_insert_guard.sql`。

## 二、Vercel 環境變數

| 變數 | Preview（測試） | Production（正式） |
|------|------|------|
| `ECPAY_PAYMENT_ENABLED` | `true` | `true` |
| `ECPAY_PAYMENT_BASE_URL` | `https://payment-stage.ecpay.com.tw` | `https://payment.ecpay.com.tw` |
| `ECPAY_PAYMENT_MERCHANT_ID` | 見 `.env.example` 的公開測試商店 | 綠界廠商後台「系統開發管理 > 系統介接設定」 |
| `ECPAY_PAYMENT_HASH_KEY` | 同上 | 同上 |
| `ECPAY_PAYMENT_HASH_IV` | 同上 | 同上 |

- 正式的 HashKey、HashIV 只填在 Vercel，不要寫進程式碼或貼到對話裡。
- 變數改完要重新部署才會生效。
- 正式站若誤填測試網址，刷卡會自動停用。

## 三、測試

1. **Preview**：用綠界測試卡 `4311-9511-1111-1111`、任意未來效期與末三碼、簡訊驗證碼 `1234`，走一次結帳。測試付款不會扣款，也不會建立物流單；但 Preview 若連到正式資料庫，會留下一張真的訂單並扣庫存，測完請刪單並補回庫存。
2. **正式站**：上架一個低價商品、選自取，用自己的卡刷一筆。確認三件事：結果頁顯示成功、後台訂單變成「已付款」、收到付款確認信。
3. **伺服器通知**：到綠界後台看該筆交易的付款通知是否成功。如果失敗，多半是 Cloudflare 擋下綠界的伺服器，請放行 `/api/ecpay/return` 與 `/api/logistics/status-webhook`。

## 四、退款

信用卡退款在綠界廠商後台操作，網站後台沒有退刷按鈕：

1. 找到該筆信用卡交易。尚未請款時取消授權，已請款則退刷。
2. 回網站後台把訂單狀態改成「已取消」。付款狀態仍會顯示「已付款」。
3. 庫存不會自動加回，需要時手動補。

## 五、停用與還原

- **只停刷卡**：把 Production 的 `ECPAY_PAYMENT_ENABLED` 改成 `false` 並重新部署。已經送到綠界的付款仍會照常入帳。
- **整版還原**：在 Vercel 的 Deployments 找到上一個正式部署，選 Instant Rollback。

## 六、需要人工處理的紀錄

後台「通知失敗」頁面出現下列項目時，請到綠界後台核對：

| 紀錄 | 意思 |
|------|------|
| `ecpay_duplicate_payment` | 同一張訂單刷了兩次，要退一筆 |
| `ecpay_paid_after_closed` | 訂單取消後才收到款項，要退款或恢復訂單 |
| `ecpay_amount_mismatch` | 付款金額與訂單不同 |
| `ecpay_unknown_order` | 收到付款但找不到訂單 |
| `logistics_create_failed` | 已付款，但綠界物流單沒有建立成功 |
