# 綠界信用卡付款：設定、上線、退款與停用

付款頁由綠界代管，本站不經手卡號。程式合併後預設關閉，設定完環境變數並重新部署才會出現在結帳頁。

## 一、上線前準備

1. **更新通知程式（Google Apps Script）**：合併後把 main 上的 `google_script_v2.js` 整份貼到現有專案（貼之前先備份線上版），再到「部署 > 管理部署作業」編輯現有部署、選「新版本」。不要另外新增部署，否則網址會變。這一版只多了信用卡的文字；沒更新的話，刷卡客人的付款完成信會寫成 LINE Pay。匯款帳號由 Vercel 的 `PAYMENT_*` 提供，不用填進腳本。
2. **綠界物流帳戶**：確認餘額足夠支付超商運費。餘額不足時付款仍會成功，但物流單建立會失敗，要到後台補建。
3. **資料庫規則**：在 Supabase 的 SQL Editor 執行 `supabase/migrations/20261228_orders_insert_guard.sql`。

## 二、Vercel 環境變數

| 變數 | Preview（測試） | Production（正式） |
|------|------|------|
| `ECPAY_PAYMENT_ENABLED` | 要測試才設 `true` | `true` |
| `ECPAY_PAYMENT_BASE_URL` | `https://payment-stage.ecpay.com.tw` | `https://payment.ecpay.com.tw` |
| `ECPAY_PAYMENT_MERCHANT_ID` | 見 `.env.example` 的公開測試商店 | 綠界廠商後台「系統開發管理 > 系統介接設定」 |
| `ECPAY_PAYMENT_HASH_KEY` | 同上 | 同上 |
| `ECPAY_PAYMENT_HASH_IV` | 同上 | 同上 |

- 正式的 HashKey、HashIV 只填在 Vercel，不要寫進程式碼或貼到對話裡。
- 變數改完要重新部署才會生效。
- 正式站若誤填測試網址，刷卡會自動停用。

## 三、測試

1. **正式站小額實測（必做）**：挑一個低價商品、選自取，用自己的卡刷一筆。確認三件事：結果頁顯示成功、後台訂單變成「已付款」、收到付款確認信。
2. **確認綠界的伺服器通知**：到綠界後台看該筆交易的付款通知是否成功。網站前面有 Cloudflare，可能擋下綠界的伺服器；失敗時請放行 `/api/ecpay/return` 與 `/api/logistics/status-webhook`。就算通知被擋，客人付款後由瀏覽器帶回的結果也會入帳，但客人中途關掉頁面就不會。
3. **退掉測試單**：照第四節退款，並補回庫存。

選做：在 Preview 用綠界測試卡走流程（`4311-9511-1111-1111`、任意未來效期與末三碼、驗證碼 `1234`）。目前 Preview 有 Vercel 登入保護，綠界的通知進不來，所以只能確認付款頁打得開；另外 Preview 若連到正式資料庫，會留下真的訂單並扣庫存。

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
