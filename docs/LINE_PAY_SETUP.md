# LINE Pay 整合設定手冊

本手冊說明「販創所」結帳頁面 LINE Pay 線上付款的設定、測試、上線與日常處理。
信用卡（綠界）請看 `docs/ECPAY_CREDIT_CARD_SETUP.md`。

---

## 一、前置作業

### 1.1 準備帳號
- **LINE Pay Merchant Center**：已通過合作廠商審核，取得 `Channel ID` 與 `Channel Secret`。
- **Supabase 專案**：現有專案，`orders` 表已有 `payment_method / payment_status / payment_ref / paid_at` 欄位。
- **Vercel 專案**：部署生產站點。

### 1.2 取得 LINE Pay 金鑰
1. 登入 [LINE Pay Merchant Center](https://pay.line.me/tw/login/)
2. 進入「管理商店 → 付款連結管理 → API 開發資訊」
3. 「沙盒測試環境」與「正式環境」各有一組 **Channel ID** 與 **Channel Secret**，兩組不能混用

---

## 二、Vercel 環境變數設定

到 Vercel Dashboard → 專案 → Settings → Environment Variables 設定。改完**必須重新部署**才會生效。

| 變數 | Production（正式站） | Preview／Development（測試用） |
|------|------|------|
| `LINE_PAY_CHANNEL_ID` | 正式 Channel ID | 沙盒 Channel ID |
| `LINE_PAY_CHANNEL_SECRET` | 正式 Channel Secret（**機密**） | 沙盒 Channel Secret |
| `LINE_PAY_API_BASE` | `https://api-pay.line.me` | `https://sandbox-api-pay.line.me` |

- 正式金鑰只勾 **Production**，不要勾 Preview／Development。
- `LINE_PAY_API_BASE` 沒設時預設是沙盒，所以 **Production 一定要明確填正式網址**。
- 付款完成後導回的網址不需要設定：正式站固定用 `https://www.bcs.tw`，Preview 跟著當次部署的網址（`api/_lib/site.js`，不看 `VITE_SITE_URL`）。

### 正式站會拒絕沙盒設定

沙盒的「付款」不會真的扣款。正式站若還接著沙盒，訂單會被標成已付款並自動建立物流單，等於免費出貨。所以設定不合理時，LINE Pay 會直接從結帳頁消失，原因寫在 Vercel → 專案 → Logs（搜尋 `LINE Pay 設定無效`）：

| 原因代碼 | 意思 | 處理 |
|------|------|------|
| （沒有紀錄） | Channel ID 或 Secret 沒設 | 補齊後重新部署 |
| `sandbox_in_production` | 正式站仍是沙盒網址，或沒有設定 `LINE_PAY_API_BASE` | 改成 `https://api-pay.line.me`，並換成正式的 Channel ID／Secret |
| `bad_api_base` | 網址不是 LINE Pay 的正式或沙盒網址 | 照上表填寫 |

直接開 `https://www.bcs.tw/api/ecpay?action=config` 也看得到目前狀態：`linePay.enabled` 是 `true` 才會顯示 LINE Pay。

### 銀行轉帳資訊

| 變數 | Scope | 說明 |
|------|-------|------|
| `PAYMENT_BANK_NAME` | All | 轉帳銀行名稱（例：`中華郵政 (700)`）。server-only，由 `/api/payment/bank-transfer` 讀取 |
| `PAYMENT_ACCOUNT` | All | 轉帳帳號。server-only |
| `PAYMENT_ACCOUNT_NAME` | All | 戶名。server-only，只回傳給持有效訂單憑證的客戶 |

> 匯款資訊已改由後端 API 提供（不再打包進前端 bundle）。舊的 `VITE_PAYMENT_BANK_NAME` / `VITE_PAYMENT_ACCOUNT` / `VITE_PAYMENT_ACCOUNT_NAME` 仍可作為後援讀取，但建議改設上面三個 server-only 變數後移除舊變數。
>
> **這三個變數是匯款帳號的唯一來源。** 感謝頁與 GAS 寄出的「訂單確認信」都向 `/api/payment/bank-transfer` 查詢（GAS 以訂單編號＋訂單憑證查詢，見 `google_script_v2.js` 檔頭）。GAS 腳本內不保存、也不可手動寫入帳號；查不到時信件不顯示帳號並以 LINE 通知管理員。更換帳號只需改 Vercel 變數並重新部署，GAS 不用動。

---

## 三、付款流程

1. 客人在結帳頁選 LINE Pay，按「送出並前往 LINE Pay」。送出前，伺服器會先用資料庫的售價、優惠碼、運費核對金額，不一致就不送出訂單。
2. 訂單寫入 Supabase（`payment_method='line_pay'`、`payment_status='pending'`），並寄出訂單確認信。
3. `/api/linepay/request`：核對「訂單編號＋訂單憑證」、再重算一次金額，向 LINE Pay 建立付款，並把 LINE Pay 交易編號綁在訂單的 `payment_ref`。
4. 客人在 LINE Pay 完成驗證，回到 `/store/payment/confirm`。
5. `/api/linepay/confirm`：只接受與訂單綁定的那個交易編號，向 LINE Pay 請款。**這一步才會真的扣款。**
6. 成功後訂單改為已付款、記錄付款時間、發出 `payment_confirmed` 通知，需要寄送的訂單會自動建立物流單。

沒有付款成功時：

| 情況 | 訂單狀態 | 客人看到什麼 |
|------|------|------|
| 客人在 LINE Pay 按取消 | 維持待付款 | 尚未完成付款，可以用同一張訂單重新付款 |
| LINE Pay 明確拒絕 | `payment_status='failed'` | 款項沒有扣除，可以重新付款 |
| 請款時逾時或 LINE Pay 內部錯誤 | 維持待付款，並發出告警 | 結果確認中，請先不要重複付款 |

最後一種情況下，系統會先向 LINE Pay 查詢這筆交易：查到已收款就直接入帳；查不出來就暫停這張訂單重新付款（最長 24 小時），等您人工確認。

---

## 四、沙盒測試（只能在 Preview）

正式站已不接受沙盒設定，所以沙盒測試要用 Vercel 的 Preview 網址。Preview 網站需要登入 Vercel 才能開。

1. 在 Preview 填好沙盒的三個 `LINE_PAY_*` 變數，推送分支後開啟 Preview 網址。
2. 下單選 LINE Pay（選項旁會標示「測試環境」），用沙盒帳號付款；Merchant Center 的「沙盒測試環境」頁面有 Sandbox App 與網頁版測試帳號。請用**同一個瀏覽器**完成，否則導回時會停在 Vercel 的登入頁。
3. 確認訂單變成已付款。沙盒交易的 `payment_ref` 會加上 `TEST-`，後台標示「測試」，系統不會替它建立物流單。
4. **同一張訂單重新付款**：下單後在 LINE Pay 按取消，再按「重新前往 LINE Pay 付款」，確認可以再次開啟付款頁。
   LINE Pay 的文件列有「訂單編號重複」的錯誤代碼 1172，沒有說明未完成的訂單能不能用同一個編號重新建立付款，所以要實測。若出現代碼 1172，系統不會讓客人再付一次，並會發出 `linepay_order_exists` 告警；這種情況客人需要重新下單，請通知維護人員調整。
5. 測完到後台刪除測試訂單：**Preview 與正式站共用同一個資料庫**。

---

## 五、退款流程（後台）

1. 後台「訂單管理」→ 該訂單詳情 →「LINE Pay 退款」（只有已付款的 LINE Pay 訂單會出現）。
2. 輸入退款金額：
   - 留空 = **全額退款**，訂單改為已取消。
   - 填較小的金額 = **部分退款**，訂單狀態不變，付款狀態改為部分退款。
   - 必須是大於 0 的整數，不可超過訂單金額；填錯會被擋下，不會當成全額退款。
3. 這個按鈕會**真的把錢退給客人**。系統會先把訂單標記為退款再呼叫 LINE Pay，所以連點兩次或兩個人同時操作也不會退兩次。
4. `admin_notes` 會自動附上退款紀錄（執行者、時間、退款交易編號），並寄出退款通知。

部分退款之後，其餘款項要到 LINE Pay 商家後台處理。

沒有得到 LINE Pay 明確結果時，訂單會維持在退款狀態、備註寫明「沒有收到明確結果」並發出告警，也不會寄退款信給客人。請先到 LINE Pay 商家後台確認，**不要直接再退一次**。

---

## 六、切換到正式環境

1. Merchant Center 取得正式環境的 `Channel ID` / `Channel Secret`。
2. Vercel 的 Production 三個 `LINE_PAY_*` 變數改成正式值（見第二節）。
3. 重新部署。
4. 開結帳頁，確認有 LINE Pay 而且沒有「測試環境」字樣。
5. 用低價商品、運送方式選「自取」跑一筆真實付款，再從後台退款。

---

## 七、告警對照

告警會推到 LINE，同時列在後台「通知失敗與異常記錄」。

| 分類 | 發生什麼事 | 怎麼處理 |
|------|------|------|
| `linepay_confirm_unknown` | 請款沒有得到明確結果，可能已收款也可能沒有。之後查到已收款並入帳，紀錄會自動消失 | 到 LINE Pay 商家後台查交易編號：已付款就把訂單手動改為已付款並安排出貨；確認前不要請客人重新付款 |
| `linepay_order_exists` | 客人要重新付款時，LINE Pay 表示這個訂單編號已經有付款紀錄 | 到 LINE Pay 商家後台用訂單編號查詢：已付款就手動改為已付款並出貨；確定沒有付款，請客人重新下單 |
| `linepay_paid_not_recorded` | 已收款，但訂單沒有更新，或同一張訂單付了兩次 | 依告警文字處理：手動改為已付款並出貨，或把多收的那一筆退款 |
| `linepay_paid_after_closed` | 訂單已取消（或您手動改過狀態）之後才收到款項 | 已取消：按「LINE Pay 退款」。手動改過狀態：自行安排出貨 |
| `linepay_refund_unknown` | 無法確定款項有沒有退給客人 | 到 LINE Pay 商家後台確認，沒退的話直接在那裡退 |
| `payment_amount_mismatch` | 訂單金額與重算結果不同，系統拒絕付款，客人沒有被扣款 | 訂單詳情按「核對金額」 |
| `payment_item_mismatch` | 訂單上的品名和實際計價的商品不同；照常收款 | 最近改過商品名稱就不必理會；沒有改過，出貨前先聯絡客人 |

---

## 八、GAS Webhook 通知類型

以 `google_script_v2.js` 為準，需手動貼到 GAS 部署（步驟見該檔開頭）。

| type | 觸發時機 | 用途 |
|------|---------|------|
| （無 type）| 訂單建立時 | 訂單確認信＋通知店主 |
| `payment_confirmed` | 線上付款成功 | 付款成功信＋通知店主 |
| `payment_refunded` | 後台退款 | 退款通知信＋通知店主 |
| `logistics_status` | 物流狀態更新 | 出貨／到店／送達通知 |
| `system_alert` | 金流異常、庫存低於安全量 | 只通知店主 |

前四種在寄信之前，GAS 會先向官網 `/api/ecpay?action=verify` 查證，信件內容一律採用官網的訂單紀錄；查證不過就不寄給客人（詳見 `docs/ECPAY_CREDIT_CARD_SETUP.md` 第二節）。

---

## 九、常見問題

**Q：客人在 LINE Pay 按了付款，但還沒跳回官網就關掉瀏覽器，會怎樣？**
A：不會扣款。LINE Pay 要等客人回到官網、由後端送出 Confirm 才會請款。訂單會停在待付款，客人可以用同一張訂單重新付款。

**Q：為什麼要後端驗金額？**
A：訂單的 `total_amount` 是客人的瀏覽器寫入的，可以被竄改。所以向 LINE Pay 請款之前，後端會用資料庫的售價、優惠碼、運費重算一次（`api/_lib/order-amount.js`），不一致就拒絕付款並通知您。

**Q：外人猜到訂單編號，能動到別人的訂單嗎？**
A：不能。建立付款需要訂單憑證（下單時由客人瀏覽器產生的 UUID），確認付款需要當初綁定的 LINE Pay 交易編號。

**Q：Channel Secret 會外流嗎？**
A：程式碼不會把它送到前端：所有用到 Secret 的程式都在 `api/`（Vercel 後端執行）。`.env` 已被 `.gitignore` 排除，`.env.example` 只放佔位字串。Secret 只填在 Vercel，不要貼到聊天、文件或 Issue。
