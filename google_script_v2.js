/*
  BCS Order Manager & Notifier (Google Apps Script) - V7 (匯款資訊改由官網 API 提供)

  FEATURES:
  - Supports LINE Messaging API (Flex Messages with Customer Info)
  - Beautiful HTML Email Template with Tracking Page Link
  - Robust Low Stock Alerting support
  - LINE Pay / 信用卡 payment_confirmed、LINE Pay payment_refunded notifications (email + LINE Flex)
  - ECPay 物流狀態變更：admin LINE Flex + 客戶里程碑 Email（已寄出 / 到店待取 / 已送達）
  - 訂單確認信依付款方式顯示下一步；銀行轉帳的匯款資訊即時向官網查詢
  - 創客世界課程報名（type: registration）：admin LINE Flex + admin Email，家長有留 Email 時另寄報名確認信

  SETUP:
  1. Script Properties: LINE_CHANNEL_ACCESS_TOKEN, LINE_USER_ID, ADMIN_EMAIL
  2. (Optional) Script Properties: BCS_BASE_URL（追蹤頁連結 + 匯款資訊查詢用，預設 https://bcs.tw）

  匯款帳號（重要，請勿更動這個設計）：
  - 本檔案「不含、也不可寫入」任何銀行帳號。整份貼到 GAS 後不需要、也不可以手動補帳號。
  - 訂單確認信的匯款資訊，是寄信當下以「訂單編號 + 訂單憑證」向
    {BCS_BASE_URL}/api/payment/bank-transfer 查詢而來，來源是 Vercel 環境變數
    PAYMENT_BANK_NAME / PAYMENT_ACCOUNT / PAYMENT_ACCOUNT_NAME（與官網感謝頁同一來源）。
  - 要更換匯款帳號：只改 Vercel 環境變數，GAS 不用動。
  - 這個 webhook 是公開網址，通知內容不能直接相信：查詢時會把收件信箱一併送給官網比對，
    必須與訂單紀錄相符才會附上帳號；信中的金額也改用官網依訂單紀錄回傳的數字。
  - 查不到（官網異常、訂單憑證缺漏、收件信箱與訂單不符、帳號疑似佔位值）時：信件不顯示任何帳號，
    改引導客人回下單完成頁或官方 LINE，並以 LINE 通知管理員。絕不顯示預設／假帳號。
  - 部署後可在編輯器執行 testBankInfoConnection() 確認 GAS 連得到官網。
*/

const BCS_BASE_URL = (function () {
    try {
        return PropertiesService.getScriptProperties().getProperty('BCS_BASE_URL') || 'https://bcs.tw';
    } catch (_) { return 'https://bcs.tw'; }
})();

// 販創所官方 LINE（訂單 / 付款 / 退款 / 物流信件共用）
const BCS_STORE_LINE_URL = 'https://lin.ee/ax9WURy';

// 創客世界官方 LINE（課程報名確認信用）
const BCS_MAKER_LINE_URL = 'https://lin.ee/vt7kVvG';

function bcsTrackingUrl(orderId) {
    return BCS_BASE_URL.replace(/\/$/, '') + '/store/track?orderId=' + encodeURIComponent(orderId || '');
}

// --- HELPER: HTML escape（寫進信件的外部文字一律先經過這裡）---
function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// ============================================================
// 匯款資訊：只向官網查詢，本檔案不保存任何帳號
// ============================================================
const BANK_INFO_PATH = '/api/payment/bank-transfer';
const ORDER_ID_FORMAT = /^ORD-\d{6}$/;
const RECEIPT_FORMAT = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const BANK_INFO_MAX_REDIRECTS = 3;

// 付款方式：未帶值視為銀行轉帳（與前端、資料庫的預設一致）
function resolvePaymentMethod(order) {
    const raw = order && order.paymentMethod;
    if (raw === undefined || raw === null || raw === '' || raw === 'bank_transfer') return 'bank_transfer';
    if (raw === 'line_pay' || raw === 'credit_card') return raw;
    return 'other';
}

// 線上付款方式的顯示名稱（只回傳固定文字，不帶入通知內容）
function onlinePaymentLabel(method) {
    return method === 'credit_card' ? '信用卡' : 'LINE Pay';
}

// 取出 https 網址的主機名稱（忽略 www.），用來確認轉址沒有離開官網
function siteHostKey(url) {
    const m = /^https:\/\/([^\/?#:@]+)(?::443)?(?:[\/?#]|$)/i.exec(String(url || ''));
    return m ? m[1].toLowerCase().replace(/^www\./, '') : null;
}

function headerValue(headers, name) {
    const wanted = String(name).toLowerCase();
    const keys = Object.keys(headers || {});
    for (let i = 0; i < keys.length; i++) {
        if (keys[i].toLowerCase() === wanted) {
            const value = headers[keys[i]];
            return Array.isArray(value) ? value[0] : value;
        }
    }
    return null;
}

// 擋下測試／佔位帳號（少於 7 碼、同一數字重複、純連號），寧可不顯示也不寄出假帳號
function isPlausibleBankAccount(account) {
    const digits = String(account || '').replace(/\D/g, '');
    if (digits.length < 7) return false;
    if (/^(\d)\1+$/.test(digits)) return false;
    if ('01234567890123456789'.indexOf(digits) !== -1) return false;
    return true;
}

/**
 * 向官網查詢這筆訂單的匯款資訊。
 * 這個 webhook 是公開網址，通知內容（收件信箱、金額）不能直接相信，所以：
 * - 把通知中的收件信箱一併送給官網比對，必須與訂單紀錄相符（官網回覆 recipientVerified）才算成功；
 * - 金額採用官網依訂單紀錄回傳的 totalAmount，不採用通知自報的金額。
 * 成功：{ ok: true, bank, account, accountName, totalAmount }
 * 失敗：{ ok: false, code, reason }（呼叫端不得顯示任何帳號）
 */
function fetchBankTransferInfo(order) {
    const orderId = order && order.orderId;
    const receipt = order && order.receipt;
    if (typeof orderId !== 'string' || !ORDER_ID_FORMAT.test(orderId)) {
        return { ok: false, code: 'bad_order_id', reason: '訂單編號格式不符' };
    }
    if (typeof receipt !== 'string' || !RECEIPT_FORMAT.test(receipt)) {
        return { ok: false, code: 'no_receipt', reason: '通知內容沒有訂單憑證（客人的瀏覽器可能還在使用舊版網頁）' };
    }
    const rawEmail = order && order.customer && order.customer.email;
    const email = typeof rawEmail === 'string' ? rawEmail.trim() : '';
    if (!email) {
        return { ok: false, code: 'no_email', reason: '通知內容沒有收件信箱' };
    }

    const siteKey = siteHostKey(BCS_BASE_URL);
    if (!siteKey) {
        return { ok: false, code: 'bad_base_url', reason: '指令碼屬性 BCS_BASE_URL 必須是 https 網址' };
    }

    let url = BCS_BASE_URL.replace(/\/$/, '') + BANK_INFO_PATH;
    const body = JSON.stringify({ orderId: orderId, receipt: receipt, email: email });

    try {
        for (let hop = 0; hop <= BANK_INFO_MAX_REDIRECTS; hop++) {
            // 自行處理轉址（bcs.tw → www.bcs.tw），確保仍以 POST 送出且不離開官網
            const res = UrlFetchApp.fetch(url, {
                method: 'post',
                contentType: 'application/json',
                payload: body,
                muteHttpExceptions: true,
                followRedirects: false
            });
            const status = res.getResponseCode();

            if (status >= 300 && status < 400) {
                const next = headerValue(res.getHeaders(), 'location');
                if (!next || siteHostKey(next) !== siteKey) {
                    return { ok: false, code: 'redirect', reason: '官網回應了非預期的轉址（HTTP ' + status + '）' };
                }
                url = next;
                continue;
            }
            if (status === 404) {
                return { ok: false, code: 'not_found', reason: '官網查無這筆待轉帳訂單' };
            }
            if (status === 403) {
                return { ok: false, code: 'recipient_mismatch', reason: '通知中的收件信箱與訂單紀錄不符（這則通知可能不是由官網下單流程送出）' };
            }
            if (status !== 200) {
                return { ok: false, code: 'http', reason: '官網匯款資訊 API 回應 HTTP ' + status };
            }

            let info = null;
            try { info = JSON.parse(res.getContentText()); } catch (_) { info = null; }
            const bank = info && typeof info.bank === 'string' ? info.bank.trim() : '';
            const account = info && typeof info.account === 'string' ? info.account.trim() : '';
            const accountName = info && typeof info.accountName === 'string' ? info.accountName.trim() : '';
            if (!bank || !account) {
                return { ok: false, code: 'bad_response', reason: '官網回傳的匯款資訊不完整' };
            }
            if (!isPlausibleBankAccount(account)) {
                return { ok: false, code: 'placeholder', reason: '官網回傳的帳號疑似測試／佔位值，已攔下（請檢查 Vercel 的 PAYMENT_ACCOUNT）' };
            }
            // 官網必須明確回覆「收件信箱與訂單相符」；舊版官網 API 不會回這個欄位，一律視為未驗證
            if (info.recipientVerified !== true) {
                return { ok: false, code: 'unverified', reason: '官網沒有回覆「收件信箱已驗證」（官網可能尚未部署最新版）' };
            }
            const totalAmount = info.totalAmount;
            if (typeof totalAmount !== 'number' || !isFinite(totalAmount) || totalAmount < 0) {
                return { ok: false, code: 'bad_response', reason: '官網回傳的匯款資訊不完整（缺少訂單金額）' };
            }
            return { ok: true, bank: bank, account: account, accountName: accountName, totalAmount: totalAmount };
        }
        return { ok: false, code: 'redirect', reason: '官網轉址次數過多' };
    } catch (err) {
        return { ok: false, code: 'network', reason: '無法連線到官網（' + err + '）' };
    }
}

// --- HELPER: 訂單確認信的「下一步：付款與確認」區塊 ---
// 只有 bankInfo.ok === true 才會出現帳號；其餘情況一律不顯示任何帳號。
function buildPaymentSectionHtml(order, paymentMethod, bankInfo) {
    const pStyle = 'margin: 5px 0; font-size: 14px;';
    const labelStyle = 'padding: 3px 14px 3px 0; color: #555; white-space: nowrap;';
    const orderIdHtml = escapeHtml(order.orderId);
    let inner;

    if (paymentMethod === 'line_pay' || paymentMethod === 'credit_card') {
        inner = '<p style="' + pStyle + '">您選擇以 <b>' + onlinePaymentLabel(paymentMethod) + '</b> 付款。付款完成後，系統會另外寄出「付款完成」確認信。</p>'
            + '<p style="' + pStyle + '">若付款尚未完成或過程遇到問題，請點擊下方按鈕透過官方 LINE 與我們聯繫。</p>';
    } else if (paymentMethod !== 'bank_transfer') {
        inner = '<p style="' + pStyle + '">我們已收到您的訂單。付款與後續流程若有任何疑問，請點擊下方按鈕透過官方 LINE 與我們聯繫。</p>';
    } else if (bankInfo && bankInfo.ok === true) {
        inner = '<p style="' + pStyle + '">1. 請將款項匯至以下帳戶：</p>'
            + '<table style="margin: 6px 0 10px 18px; font-size: 14px; border-collapse: collapse;">'
            + '<tr><td style="' + labelStyle + '">銀行</td><td style="padding: 3px 0;"><b>' + escapeHtml(bankInfo.bank) + '</b></td></tr>'
            + '<tr><td style="' + labelStyle + '">帳號</td><td style="padding: 3px 0;"><b style="font-family: monospace; font-size: 16px;">' + escapeHtml(bankInfo.account) + '</b></td></tr>'
            + (bankInfo.accountName
                ? '<tr><td style="' + labelStyle + '">戶名</td><td style="padding: 3px 0;"><b>' + escapeHtml(bankInfo.accountName) + '</b></td></tr>'
                : '')
            + '</table>'
            + '<p style="' + pStyle + '">2. 匯款後，請點擊下方按鈕加入官方 LINE，告知我們<b>「訂單編號」</b>與<b>「匯款帳號末五碼」</b>以完成對帳。</p>';
    } else {
        inner = '<p style="' + pStyle + '">1. 匯款帳號請至<b>下單完成頁面</b>查看；若頁面已關閉，請點擊下方按鈕加入官方 LINE 並提供訂單編號 <b>' + orderIdHtml + '</b>，我們會立即提供匯款資訊。</p>'
            + '<p style="' + pStyle + '">2. 匯款後，請於 LINE 告知我們<b>「訂單編號」</b>與<b>「匯款帳號末五碼」</b>以完成對帳。</p>';
    }

    return '<div style="background: #f0f7ff; border: 1px solid #cce4ff; padding: 15px; border-radius: 5px; margin-top: 30px;">'
        + '<h4 style="margin: 0 0 10px; color: #004488;">🛒 下一步：付款與確認</h4>'
        + inner
        + '<div style="text-align: center; margin-top: 20px;">'
        + '<a href="' + BCS_STORE_LINE_URL + '" class="btn" style="color: white !important;">LINE 聯繫客服</a>'
        + '</div>'
        + '</div>';
}

function doPost(e) {
    try {
        const data = JSON.parse(e.postData.contents);
        const scriptProps = PropertiesService.getScriptProperties();

        const CHANNEL_TOKEN = scriptProps.getProperty('LINE_CHANNEL_ACCESS_TOKEN');
        const USER_ID = scriptProps.getProperty('LINE_USER_ID');

        // --- CASE 1: SYSTEM ALERT (Low Stock) ---
        if (data.type === 'system_alert') {
            sendLineMessagingApi(CHANNEL_TOKEN, USER_ID, [
                { type: 'text', text: data.message }
            ]);
            return ContentService.createTextOutput(JSON.stringify({ status: 'success', type: 'alert' }));
        }

        // --- CASE 2: CUSTOM QUOTE REQUEST ---
        if (data.type === 'custom_quote') {
            // 1. Send Email Acknowledgment to Customer
            if (data.customer && data.customer.email) {
                try {
                    sendQuoteAcknowledgeEmail(data);
                } catch (err) {
                    console.error("Quote Email Error:", err);
                }
            }

            // 2. Send Quote Details to Admin via LINE
            try {
                const quoteFlex = createQuoteFlexMessage(data);
                sendLineMessagingApi(CHANNEL_TOKEN, USER_ID, [quoteFlex]);
            } catch (err) {
                console.error("Quote Line Error:", err);
            }
            return ContentService.createTextOutput(JSON.stringify({ status: 'success', id: data.quote_id }));
        }

        // --- CASE 3: CUSTOMER INQUIRY (網頁客服詢問) ---
        if (data.type === 'inquiry') {
            try {
                const inquiryFlex = createInquiryFlexMessage(data);
                sendLineMessagingApi(CHANNEL_TOKEN, USER_ID, [inquiryFlex]);
            } catch (err) {
                console.error("Inquiry Line Error:", err);
            }
            return ContentService.createTextOutput(JSON.stringify({ status: 'success', type: 'inquiry' }));
        }

        // --- CASE 4: LINE PAY PAYMENT CONFIRMED ---
        if (data.type === 'payment_confirmed') {
            // 1. Email to customer (付款完成確認信)
            if (data.customer && data.customer.email) {
                try {
                    sendPaymentConfirmedEmail(data);
                } catch (err) {
                    console.error("PaymentConfirmed Email Error:", err);
                }
            }

            // 2. Flex to admin (付款完成通知)
            try {
                const flex = createPaymentConfirmedFlex(data);
                sendLineMessagingApi(CHANNEL_TOKEN, USER_ID, [flex]);
            } catch (err) {
                console.error("PaymentConfirmed Line Error:", err);
            }

            return ContentService.createTextOutput(JSON.stringify({ status: 'success', type: 'payment_confirmed', id: data.orderId }));
        }

        // --- CASE 5: LINE PAY PAYMENT REFUNDED ---
        if (data.type === 'payment_refunded') {
            // 1. Email to customer (退款通知)
            if (data.customer && data.customer.email) {
                try {
                    sendPaymentRefundedEmail(data);
                } catch (err) {
                    console.error("PaymentRefunded Email Error:", err);
                }
            }

            // 2. Flex to admin (退款通知)
            try {
                const flex = createPaymentRefundedFlex(data);
                sendLineMessagingApi(CHANNEL_TOKEN, USER_ID, [flex]);
            } catch (err) {
                console.error("PaymentRefunded Line Error:", err);
            }

            return ContentService.createTextOutput(JSON.stringify({ status: 'success', type: 'payment_refunded', id: data.orderId }));
        }

        // --- CASE 6: ECPAY 物流狀態變更 ---
        if (data.type === 'logistics_status') {
            const milestone = classifyLogisticsStatus(data.subType, data.rtnCode);

            // 1. Admin Flex（不論里程碑都通知）
            try {
                const flex = createLogisticsStatusFlex(data, milestone);
                sendLineMessagingApi(CHANNEL_TOKEN, USER_ID, [flex]);
            } catch (err) {
                console.error("LogisticsStatus Line Error:", err);
            }

            // 2. Customer Email — 僅在關鍵里程碑（已寄出 / 到店待取 / 已送達）發送
            const SHOULD_EMAIL = { shipped: true, arrived: true, delivered: true };
            if (SHOULD_EMAIL[milestone.key] && data.customer && data.customer.email) {
                try {
                    sendLogisticsStatusEmail(data, milestone);
                } catch (err) {
                    console.error("LogisticsStatus Email Error:", err);
                }
            }

            return ContentService.createTextOutput(JSON.stringify({
                status: 'success',
                type: 'logistics_status',
                id: data.orderId,
                milestone: milestone.key,
            }));
        }

        // --- CASE 7: COURSE REGISTRATION (創客世界課程報名) ---
        if (data.type === 'registration') {
            // 這個 webhook 是公開網址，通知內容不可信：先限制欄位長度，收件信箱只接受單一地址
            const reg = normalizeRegistration(data);

            // 1. Admin LINE Flex 通知（主要：與訂單/詢問同一個管理員通知管道）
            try {
                const regFlex = createRegistrationFlex(reg);
                sendLineMessagingApi(CHANNEL_TOKEN, USER_ID, [regFlex]);
            } catch (err) {
                console.error("Registration Line Error:", err);
            }

            // 2. Admin Email 通知（備援：LINE 沒看到也會有一封信）
            try {
                sendRegistrationAdminEmail(reg);
            } catch (err) {
                console.error("Registration Admin Email Error:", err);
            }

            // 3. 家長報名確認信（若有留 email；不需要可刪除此區塊）
            if (reg.email) {
                try {
                    sendRegistrationConfirmEmail(reg);
                } catch (err) {
                    console.error("Registration Confirm Email Error:", err);
                }
            }

            return ContentService.createTextOutput(JSON.stringify({ status: 'success', type: 'registration' }));
        }

        // --- CASE 8: NEW ORDER (fallback，無 type 欄位) ---
        // 1. Send Beautiful Email to Customer
        //    銀行轉帳訂單先向官網查詢匯款資訊；查不到就不顯示帳號（見檔頭說明）
        const paymentMethod = resolvePaymentMethod(data);
        let bankInfo = null;
        if (data.customer && data.customer.email) {
            if (paymentMethod === 'bank_transfer') {
                bankInfo = fetchBankTransferInfo(data);
            }
            try {
                sendCustomerEmail(data, paymentMethod, bankInfo);
            } catch (err) {
                console.error("Email Error:", err);
            }
        }

        // 2. Send Flex Message Receipt to Admin
        try {
            const flexMessage = createFlexReceipt(data);
            sendLineMessagingApi(CHANNEL_TOKEN, USER_ID, [flexMessage]);
        } catch (err) {
            console.error("Line Error:", err);
        }

        // 3. 確認信沒附上匯款帳號 → 提醒管理員主動提供，避免客人不知道匯到哪裡
        if (bankInfo && bankInfo.ok !== true) {
            console.error("Bank Info Unavailable:", data.orderId, bankInfo.code, bankInfo.reason);
            try {
                sendLineMessagingApi(CHANNEL_TOKEN, USER_ID, [{
                    type: 'text',
                    text: '⚠️ 訂單 ' + data.orderId + ' 的確認信「沒有附上匯款帳號」\n'
                        + '原因：' + bankInfo.reason + '\n'
                        + (bankInfo.code === 'recipient_mismatch'
                            ? '請先到後台核對這筆訂單，並以訂單紀錄上的聯絡方式聯繫客人，不要直接回覆通知中的信箱。'
                            : '信中已改為引導客人回下單完成頁／官方 LINE 索取，請主動提供匯款資訊。')
                }]);
            } catch (err) {
                console.error("Bank Info Alert Error:", err);
            }
        }

        return ContentService.createTextOutput(JSON.stringify({ status: 'success', id: data.orderId }));

    } catch (error) {
        console.error("Error in doPost:", error);
        return ContentService.createTextOutput(JSON.stringify({ status: 'error', message: error.toString() }));
    }
}

// --- HELPER: Send Line Messaging API ---
function sendLineMessagingApi(token, userId, messages) {
    if (!token || !userId) return;

    UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
        'method': 'post',
        'headers': {
            'Authorization': 'Bearer ' + token,
            'Content-Type': 'application/json'
        },
        'payload': JSON.stringify({
            to: userId,
            messages: messages
        })
    });
}

// --- HELPER: Create Flex Message (Receipt Style) ---
function createFlexReceipt(order) {
    const itemRows = order.items.map(item => {
        let details = [];
        Object.keys(item).forEach(key => {
            if (['productId', 'productName', '_id', 'price', 'quantity', 'image'].includes(key)) return;
            if (key === 'proofFileLater') return;
            if (key.endsWith('_filename')) return;
            if (item[key + '_filename']) return; // file URL，下方專屬列出
            if (item[key] === null || item[key] === '' || item[key] === undefined) return;
            details.push(item[key]);
        });
        const detailText = details.join(' / ');

        // 檔案行
        const fileRows = Object.keys(item)
            .filter(k => k.endsWith('_filename') && item[k] && item[k.replace(/_filename$/, '')])
            .map(k => {
                const url = item[k.replace(/_filename$/, '')];
                return { type: "text", text: '📎 ' + item[k] + ' → ' + url, size: "xs", color: "#1d4ed8", wrap: true, margin: "xs" };
            });

        const lateRow = item.proofFileLater
            ? { type: "text", text: '⚠️ 稍後上傳（待客戶補件）', size: "xs", color: "#c2410c", weight: "bold", margin: "xs" }
            : null;

        return {
            type: "box",
            layout: "vertical",
            margin: "lg",
            spacing: "sm",
            contents: [
                {
                    type: "box",
                    layout: "baseline",
                    spacing: "sm",
                    contents: [
                        { type: "text", text: item.productName || item.productId, weight: "bold", size: "sm", color: "#333333", flex: 4, wrap: true },
                        { type: "text", text: `x${item.quantity}`, size: "sm", color: "#666666", align: "end", flex: 1 }
                    ]
                },
                detailText ? { type: "text", text: detailText, size: "xs", color: "#aaaaaa", wrap: true, margin: "xs" } : null,
                ...fileRows,
                lateRow
            ].filter(Boolean)
        };
    });

    return {
        type: "flex",
        altText: `新訂單 ${order.orderId}`,
        contents: {
            type: "bubble",
            body: {
                type: "box",
                layout: "vertical",
                contents: [
                    { type: "text", text: "NEW ORDER", weight: "bold", color: "#1DB446", size: "sm" },
                    { type: "text", text: "BCS 客製工坊", weight: "bold", size: "xl", margin: "md" },
                    { type: "text", text: `ID: ${order.orderId}`, size: "xs", color: "#aaaaaa", wrap: true },
                    { type: "separator", margin: "xxl" },
                    {
                        type: "box",
                        layout: "vertical",
                        margin: "xxl",
                        spacing: "sm",
                        contents: itemRows
                    },
                    { type: "separator", margin: "xxl" },
                    {
                        type: "box",
                        layout: "vertical",
                        margin: "xxl",
                        spacing: "sm",
                        contents: [
                            {
                                type: "box",
                                layout: "baseline",
                                contents: [
                                    { type: "text", text: "總金額", color: "#555555" },
                                    { type: "text", text: `$${order.totalAmount}`, color: "#111111", size: "lg", weight: "bold", align: "end" }
                                ]
                            }
                        ]
                    },
                    { type: "separator", margin: "xxl" },
                    {
                        type: "box", layout: "vertical", margin: "lg", spacing: "sm",
                        contents: [
                            { type: "text", text: `客戶: ${order.customer.name}`, size: "sm", color: "#555555" },
                            { type: "text", text: `電話: ${order.customer.phone}`, size: "sm", color: "#555555" },
                            { type: "text", text: `配送: ${order.customer.shippingMethod === 'pickup' ? '自取' : '郵寄'}`, size: "sm", color: "#555555" },
                            order.customer.address ? { type: "text", text: `地址: ${order.customer.address}`, size: "xs", color: "#999999", wrap: true } : null
                        ].filter(Boolean)
                    }
                ]
            }
        }
    };
}

// --- HELPER: Send Professional HTML Email ---
// paymentMethod / bankInfo 由 doPost 傳入；未傳 bankInfo 時不會顯示任何帳號。
function sendCustomerEmail(order, paymentMethod, bankInfo) {
    const subject = `【BCS 訂單確認】${order.orderId} - 感謝您的訂購`;
    const paymentSectionHtml = buildPaymentSectionHtml(order, paymentMethod || resolvePaymentMethod(order), bankInfo);
    // 附有匯款帳號的信，金額一律用官網依訂單紀錄回傳的數字，不用通知內容自報的金額
    const displayTotal = (bankInfo && bankInfo.ok === true) ? bankInfo.totalAmount : order.totalAmount;

    let itemsHtml = order.items.map(item => {
        let details = [];
        Object.keys(item).forEach(key => {
            if (['productId', 'productName', '_id', 'price', 'quantity', 'image'].includes(key)) return;
            if (key === 'proofFileLater') return;
            if (key.endsWith('_filename')) return;
            if (item[key + '_filename']) return;
            if (item[key] === null || item[key] === '' || item[key] === undefined) return;
            details.push(escapeHtml(`${key}: ${item[key]}`));
        });

        const fileLines = Object.keys(item)
            .filter(k => k.endsWith('_filename') && item[k] && item[k.replace(/_filename$/, '')])
            .map(k => {
                const url = item[k.replace(/_filename$/, '')];
                return `<div style="font-size:12px;margin-top:4px;"><a href="${escapeHtml(url)}" style="color:#1d4ed8;">📎 ${escapeHtml(item[k])}</a></div>`;
            }).join('');

        const lateHtml = item.proofFileLater
            ? '<div style="font-size:12px;color:#c2410c;font-weight:bold;margin-top:4px;">⚠️ 稍後上傳（待客戶補件）</div>'
            : '';

        return `
      <tr style="border-bottom: 1px solid #eee;">
        <td style="padding: 12px 0;">
          <div style="font-weight: bold; color: #333;">${escapeHtml(item.productName || item.productId)}</div>
          <div style="font-size: 12px; color: #888;">${details.join(' | ')}</div>
          ${fileLines}
          ${lateHtml}
        </td>
        <td style="padding: 12px 0; text-align: right; color: #555;">x ${escapeHtml(item.quantity)}</td>
      </tr>
    `;
    }).join('');

    const body = `
    <!DOCTYPE html>
    <html>
    <head>
      <style>
        .btn { display: inline-block; background: #00B900; color: white; padding: 10px 20px; text-decoration: none; border-radius: 5px; font-weight: bold; }
        .container { max-width: 600px; margin: 0 auto; font-family: sans-serif; border: 1px solid #eee; border-radius: 8px; overflow: hidden; }
        .header { background: #333; color: white; padding: 20px; text-align: center; }
        .content { padding: 20px; }
        .footer { background: #f9f9f9; padding: 20px; text-align: center; font-size: 12px; color: #999; }
      </style>
    </head>
    <body style="margin:0; padding:20px; background:#f5f5f5;">
      <div class="container" style="background: white;">
        <div class="header">
          <h1 style="margin:0; font-size: 20px;">訂單確認</h1>
          <p style="margin:5px 0 0; opacity: 0.8;">${escapeHtml(order.orderId)}</p>
        </div>

        <div class="content">
          <p>親愛的 ${escapeHtml(order.customer.name)} 您好，</p>
          <p>感謝您的訂購！我們已經收到您的訂單資料。</p>

          <h3 style="border-bottom: 2px solid #333; padding-bottom: 10px; margin-top: 30px;">訂單明細</h3>
          <table style="width: 100%; border-collapse: collapse;">
            ${itemsHtml}
            <tr>
              <td style="padding: 15px 0; font-weight: bold; font-size: 18px;">總金額</td>
              <td style="padding: 15px 0; text-align: right; font-weight: bold; font-size: 18px; color: #e53e3e;">$${escapeHtml(displayTotal)}</td>
            </tr>
          </table>

          ${paymentSectionHtml}

          <div style="text-align:center;margin-top:20px;">
            <a href="${bcsTrackingUrl(order.orderId)}" style="display:inline-block;background:#EA580C;color:white !important;padding:10px 20px;text-decoration:none;border-radius:5px;font-weight:bold;">📦 查看物流追蹤</a>
            <p style="font-size:12px;color:#888;margin-top:8px;">付款確認後會自動建立託運單，可隨時回此頁查看狀態。</p>
          </div>
        </div>
        
        <div class="footer">
          <p>此信件為系統自動發送</p>
          <p>Be Creative Space | 客製化工坊</p>
        </div>
      </div>
    </body>
    </html>
  `;

    MailApp.sendEmail({
        to: order.customer.email,
        subject: subject,
        htmlBody: body
    });
}

// --- HELPER: Create Flex Message for Custom Quotes ---
function createQuoteFlexMessage(quote) {
    let specText = "";
    if (quote.method === 'laser') {
        specText = `需向量服務: ${quote.specifications.needVectorService ? '是' : '否'}`;
    } else {
        specText = `填充: ${quote.specifications.infill} / 層高: ${quote.specifications.layerHeight}`;
    }

    const contents = [
        { type: "text", text: "NEW QUOTE REQUEST", weight: "bold", color: "#F59E0B", size: "sm" },
        { type: "text", text: "鍛造工坊詢價", weight: "bold", size: "xl", margin: "md" },
        { type: "text", text: `ID: ${quote.quote_id}`, size: "xs", color: "#aaaaaa", wrap: true },
        { type: "separator", margin: "xxl" },
        {
            type: "box", layout: "vertical", margin: "lg", spacing: "sm",
            contents: [
                { type: "text", text: `工法: ${quote.method === 'laser' ? '雷射切割/雕刻' : 'FDM 3D列印'}`, size: "sm", weight: "bold", color: "#333333" },
                { type: "text", text: `材質: ${quote.material}`, size: "sm", color: "#555555" },
                { type: "text", text: `規格: ${specText}`, size: "sm", color: "#555555" },
                { type: "text", text: `尺寸: X:${quote.dimensions.dimX} Y:${quote.dimensions.dimY} Z:${quote.dimensions.dimZ} (mm)`, size: "sm", color: "#555555" },
                { type: "text", text: `優化需求: ${quote.need_optimization ? '需要' : '不需要'}`, size: "sm", color: quote.need_optimization ? "#E11D48" : "#555555" }
            ]
        },
        { type: "separator", margin: "xxl" },
        {
            type: "box", layout: "vertical", margin: "lg", spacing: "sm",
            contents: [
                { type: "text", text: `客戶: ${quote.customer.name}`, size: "sm", color: "#555555" },
                { type: "text", text: `Email: ${quote.customer.email}`, size: "xs", color: "#555555" },
                quote.customer.lineId ? { type: "text", text: `LINE ID: ${quote.customer.lineId}`, size: "sm", color: "#555555" } : null,
                quote.notes ? { type: "text", text: `備註: ${quote.notes}`, size: "xs", color: "#999999", wrap: true, margin: "md" } : null
            ].filter(Boolean)
        }
    ];

    if (quote.file_url) {
        contents.push({
            type: "button",
            style: "primary",
            color: "#D97706",
            margin: "xl",
            action: {
                type: "uri",
                label: "下載設計檔",
                uri: quote.file_url
            }
        });
    }

    return {
        type: "flex",
        altText: `新詢價單 ${quote.quote_id}`,
        contents: {
            type: "bubble",
            body: {
                type: "box",
                layout: "vertical",
                contents: contents
            }
        }
    };
}

// --- HELPER: Create Flex Message for Customer Inquiry ---
function createInquiryFlexMessage(inquiry) {
    const BRAND_COLORS = {
        '販創所':   '#EA580C',
        '鍛造工坊': '#1D4ED8',
        '創客世界': '#16A34A',
        '比創空間': '#111111'
    };
    const brandColor = BRAND_COLORS[inquiry.brand] || '#111111';

    const ts = inquiry.submitted_at ? new Date(inquiry.submitted_at) : new Date();
    const timeStr = Utilities.formatDate(ts, 'Asia/Taipei', 'MM/dd HH:mm');

    // 客戶可能連續傳多則訊息，每則一行
    const messages = (inquiry.messages && inquiry.messages.length)
        ? inquiry.messages
        : [inquiry.question || ''];
    const messageContents = messages.map(function (msg) {
        return {
            type: "text",
            text: "💬 " + msg,
            size: "sm",
            color: "#333333",
            wrap: true,
            margin: "sm"
        };
    });

    // 來源頁面：商品頁顯示商品名，其他顯示 path
    const pageLabel = inquiry.product_name
        ? "📦 " + inquiry.product_name
        : "📍 " + (inquiry.page_path || '/');

    return {
        type: "flex",
        altText: "[" + inquiry.brand + "] 新詢問: " + (messages[0] || '').slice(0, 30),
        contents: {
            type: "bubble",
            body: {
                type: "box",
                layout: "vertical",
                contents: [
                    { type: "text", text: "NEW INQUIRY", weight: "bold", color: brandColor, size: "sm" },
                    { type: "text", text: inquiry.brand + " 客服詢問", weight: "bold", size: "lg", margin: "md" },
                    { type: "text", text: pageLabel, size: "xs", color: "#888888", wrap: true, margin: "sm" },
                    { type: "separator", margin: "lg" },
                    {
                        type: "box",
                        layout: "vertical",
                        margin: "lg",
                        spacing: "xs",
                        contents: messageContents
                    },
                    { type: "separator", margin: "lg" },
                    {
                        type: "box",
                        layout: "vertical",
                        margin: "lg",
                        spacing: "sm",
                        contents: [
                            { type: "text", text: "📞 " + inquiry.contact, size: "md", weight: "bold", color: brandColor, wrap: true },
                            { type: "text", text: timeStr, size: "xs", color: "#aaaaaa", margin: "xs" }
                        ]
                    }
                ]
            }
        }
    };
}

// --- HELPER: Send Quote Acknowledgment HTML Email ---
function sendQuoteAcknowledgeEmail(quote) {
    const subject = `【BCS 鍛造工坊】${quote.quote_id} - 已收到您的報價需求`;
    const methodStr = quote.method === 'laser' ? '雷射切割/雕刻' : 'FDM 3D列印';

    const body = `
    <!DOCTYPE html>
    <html>
    <head>
      <style>
        .container { max-width: 600px; margin: 0 auto; font-family: sans-serif; border: 1px solid #eee; border-radius: 8px; overflow: hidden; }
        .header { background: #333; color: white; padding: 20px; text-align: center; }
        .content { padding: 30px 20px; line-height: 1.6; color: #333; }
        .footer { background: #f9f9f9; padding: 20px; text-align: center; font-size: 12px; color: #999; }
        .box { background: #fdfbf7; border: 1px solid #e5e5e5; padding: 15px; border-radius: 5px; margin-top: 20px; }
      </style>
    </head>
    <body style="margin:0; padding:20px; background:#f5f5f5;">
      <div class="container" style="background: white;">
        <div class="header">
          <h1 style="margin:0; font-size: 20px; color: #F59E0B;">鍛造工坊 詢價確認</h1>
          <p style="margin:5px 0 0; opacity: 0.8;">${quote.quote_id}</p>
        </div>
        
        <div class="content">
          <p>親愛的 ${quote.customer.name} 您好，</p>
          <p>我們已經收到您的 <strong>${methodStr}</strong> 客製化製造評估需求與設計檔案。</p>
          <p>我們的工程團隊將會針對您提供的檔案進行製造可行性與成本評估。</p>
          
          <div class="box">
            <h4 style="margin: 0 0 10px; color: #D97706;">📝 需求摘要</h4>
            <ul style="margin: 0; padding-left: 20px; color: #555;">
              <li><strong>材質:</strong> ${quote.material}</li>
              <li><strong>最大包絡尺寸 (mm):</strong> X:${quote.dimensions.dimX}, Y:${quote.dimensions.dimY}, Z:${quote.dimensions.dimZ}</li>
              <li><strong>進階優化:</strong> ${quote.need_optimization ? '需要機構優化評估' : '無'}</li>
            </ul>
          </div>
          
          <p style="margin-top: 30px;"><strong>⏳ 接下來會發生什麼事？</strong><br>
          我們預計在 <strong>3 個工作天</strong>內，透過 Email (或您留下的 LINE ID) 提供給您正式報價單與加工建議。若圖檔有無法解讀之情形，我們也會盡快與您聯繫。</p>
          
          <p>感謝您對比創空間 (BCS) 的支持，期待為您 "Make it Real"！</p>
        </div>
        
        <div class="footer">
          <p>此信件為系統自動發送，請勿直接回覆。</p>
          <p>Be Creative Space | 鍛造工坊</p>
        </div>
      </div>
    </body>
    </html>
  `;

    MailApp.sendEmail({
        to: quote.customer.email,
        subject: subject,
        htmlBody: body
    });
}

// --- HELPER: Payment Confirmed Email (線上付款完成確認信) ---
function sendPaymentConfirmedEmail(data) {
    const subject = `【BCS 付款完成】${data.orderId} - ${onlinePaymentLabel(data.paymentMethod)} 付款已確認`;

    let itemsHtml = '';
    if (data.items && data.items.length) {
        itemsHtml = data.items.map(function (item) {
            let details = [];
            Object.keys(item).forEach(function (key) {
                if (['productId', 'productName', '_id', 'price', 'quantity', 'image'].includes(key)) return;
                if (key === 'proofFileLater') return;
                if (key.endsWith('_filename')) return;
                if (item[key + '_filename']) return;
                if (item[key] === null || item[key] === '' || item[key] === undefined) return;
                details.push(key + ': ' + item[key]);
            });
            const fileLines = Object.keys(item)
                .filter(function (k) { return k.endsWith('_filename') && item[k] && item[k.replace(/_filename$/, '')]; })
                .map(function (k) {
                    const url = item[k.replace(/_filename$/, '')];
                    return '<div style="font-size:12px;margin-top:4px;"><a href="' + url + '" style="color:#1d4ed8;">📎 ' + item[k] + '</a></div>';
                }).join('');
            const lateHtml = item.proofFileLater
                ? '<div style="font-size:12px;color:#c2410c;font-weight:bold;margin-top:4px;">⚠️ 稍後上傳（待客戶補件）</div>'
                : '';
            return '<tr style="border-bottom:1px solid #eee;">'
                + '<td style="padding:12px 0;">'
                + '<div style="font-weight:bold;color:#333;">' + (item.productName || item.productId) + '</div>'
                + '<div style="font-size:12px;color:#888;">' + details.join(' | ') + '</div>'
                + fileLines
                + lateHtml
                + '</td>'
                + '<td style="padding:12px 0;text-align:right;color:#555;">x ' + item.quantity + '</td>'
                + '</tr>';
        }).join('');
    }

    const paidAtStr = data.paidAt
        ? Utilities.formatDate(new Date(data.paidAt), 'Asia/Taipei', 'yyyy/MM/dd HH:mm')
        : Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy/MM/dd HH:mm');

    const body = ''
        + '<!DOCTYPE html><html><head><style>'
        + '.container{max-width:600px;margin:0 auto;font-family:sans-serif;border:1px solid #eee;border-radius:8px;overflow:hidden;}'
        + '.header{background:#00B900;color:white;padding:20px;text-align:center;}'
        + '.content{padding:20px;line-height:1.6;}'
        + '.footer{background:#f9f9f9;padding:20px;text-align:center;font-size:12px;color:#999;}'
        + '.info-box{background:#f0fdf4;border:1px solid #bbf7d0;padding:15px;border-radius:5px;margin-top:20px;}'
        + '</style></head>'
        + '<body style="margin:0;padding:20px;background:#f5f5f5;">'
        + '<div class="container" style="background:white;">'
        + '<div class="header">'
        + '<h1 style="margin:0;font-size:20px;">✅ 付款完成</h1>'
        + '<p style="margin:5px 0 0;opacity:0.9;">' + data.orderId + '</p>'
        + '</div>'
        + '<div class="content">'
        + '<p>親愛的 ' + (data.customer && data.customer.name ? data.customer.name : '客戶') + ' 您好，</p>'
        + '<p>我們已收到您透過 <strong>' + onlinePaymentLabel(data.paymentMethod) + '</strong> 完成的付款，訂單已進入處理階段。</p>'
        + '<div class="info-box">'
        + '<h4 style="margin:0 0 10px;color:#16a34a;">💳 付款資訊</h4>'
        + '<p style="margin:5px 0;font-size:14px;">訂單編號：<b>' + data.orderId + '</b></p>'
        + '<p style="margin:5px 0;font-size:14px;">付款金額：<b>$' + data.totalAmount + '</b></p>'
        + '<p style="margin:5px 0;font-size:14px;">付款時間：<b>' + paidAtStr + '</b></p>'
        + '<p style="margin:5px 0;font-size:14px;">交易編號：<b style="font-family:monospace;">' + (data.transactionId || '-') + '</b></p>'
        + '</div>'
        + (itemsHtml
            ? '<h3 style="border-bottom:2px solid #333;padding-bottom:10px;margin-top:30px;">訂單明細</h3>'
              + '<table style="width:100%;border-collapse:collapse;">' + itemsHtml
              + '<tr><td style="padding:15px 0;font-weight:bold;font-size:18px;">總金額</td>'
              + '<td style="padding:15px 0;text-align:right;font-weight:bold;font-size:18px;color:#16a34a;">$' + data.totalAmount + '</td></tr>'
              + '</table>'
            : '')
        + '<div style="text-align:center;margin-top:30px;">'
        + '<a href="' + bcsTrackingUrl(data.orderId) + '" style="display:inline-block;background:#EA580C;color:white !important;padding:10px 20px;text-decoration:none;border-radius:5px;font-weight:bold;">📦 查看物流追蹤</a>'
        + '<p style="font-size:12px;color:#888;margin-top:8px;">託運單建立後，狀態會自動更新到追蹤頁。</p>'
        + '</div>'
        + '<p style="margin-top:30px;">我們將盡快為您準備商品。若有任何問題，歡迎 <a href="' + BCS_STORE_LINE_URL + '">LINE 聯繫客服</a>。</p>'
        + '</div>'
        + '<div class="footer"><p>此信件為系統自動發送</p><p>Be Creative Space | 客製化工坊</p></div>'
        + '</div></body></html>';

    MailApp.sendEmail({
        to: data.customer.email,
        subject: subject,
        htmlBody: body
    });
}

// --- HELPER: Payment Confirmed Flex Message (管理員 LINE 通知) ---
function createPaymentConfirmedFlex(data) {
    const paidAtStr = data.paidAt
        ? Utilities.formatDate(new Date(data.paidAt), 'Asia/Taipei', 'MM/dd HH:mm')
        : Utilities.formatDate(new Date(), 'Asia/Taipei', 'MM/dd HH:mm');

    return {
        type: "flex",
        altText: '✅ ' + onlinePaymentLabel(data.paymentMethod) + ' 付款完成 ' + data.orderId + ' $' + data.totalAmount,
        contents: {
            type: "bubble",
            body: {
                type: "box",
                layout: "vertical",
                contents: [
                    { type: "text", text: "PAYMENT CONFIRMED", weight: "bold", color: "#00B900", size: "sm" },
                    { type: "text", text: onlinePaymentLabel(data.paymentMethod) + " 付款完成", weight: "bold", size: "xl", margin: "md" },
                    { type: "text", text: 'ID: ' + data.orderId, size: "xs", color: "#aaaaaa", wrap: true },
                    { type: "separator", margin: "xxl" },
                    {
                        type: "box", layout: "vertical", margin: "xxl", spacing: "sm",
                        contents: [
                            {
                                type: "box", layout: "baseline",
                                contents: [
                                    { type: "text", text: "付款金額", color: "#555555", size: "sm" },
                                    { type: "text", text: '$' + data.totalAmount, color: "#00B900", size: "lg", weight: "bold", align: "end" }
                                ]
                            },
                            {
                                type: "box", layout: "baseline",
                                contents: [
                                    { type: "text", text: "付款時間", color: "#555555", size: "sm", flex: 2 },
                                    { type: "text", text: paidAtStr, color: "#111111", size: "sm", align: "end", flex: 3 }
                                ]
                            },
                            {
                                type: "box", layout: "baseline",
                                contents: [
                                    { type: "text", text: "交易編號", color: "#555555", size: "sm", flex: 2 },
                                    { type: "text", text: String(data.transactionId || '-'), color: "#111111", size: "xs", align: "end", flex: 3, wrap: true }
                                ]
                            }
                        ]
                    },
                    { type: "separator", margin: "xxl" },
                    {
                        type: "box", layout: "vertical", margin: "lg", spacing: "sm",
                        contents: [
                            data.customer && data.customer.name ? { type: "text", text: '客戶: ' + data.customer.name, size: "sm", color: "#555555" } : null,
                            data.customer && data.customer.phone ? { type: "text", text: '電話: ' + data.customer.phone, size: "sm", color: "#555555" } : null
                        ].filter(Boolean)
                    }
                ]
            }
        }
    };
}

// --- HELPER: Payment Refunded Email (LINE Pay 退款通知) ---
function sendPaymentRefundedEmail(data) {
    const isFull = !!data.isFull;
    const subject = '【BCS ' + (isFull ? '全額' : '部分') + '退款通知】' + data.orderId;

    const body = ''
        + '<!DOCTYPE html><html><head><style>'
        + '.container{max-width:600px;margin:0 auto;font-family:sans-serif;border:1px solid #eee;border-radius:8px;overflow:hidden;}'
        + '.header{background:#dc2626;color:white;padding:20px;text-align:center;}'
        + '.content{padding:20px;line-height:1.6;}'
        + '.footer{background:#f9f9f9;padding:20px;text-align:center;font-size:12px;color:#999;}'
        + '.info-box{background:#fef2f2;border:1px solid #fecaca;padding:15px;border-radius:5px;margin-top:20px;}'
        + '</style></head>'
        + '<body style="margin:0;padding:20px;background:#f5f5f5;">'
        + '<div class="container" style="background:white;">'
        + '<div class="header">'
        + '<h1 style="margin:0;font-size:20px;">🔁 ' + (isFull ? '全額' : '部分') + '退款通知</h1>'
        + '<p style="margin:5px 0 0;opacity:0.9;">' + data.orderId + '</p>'
        + '</div>'
        + '<div class="content">'
        + '<p>親愛的 ' + (data.customer && data.customer.name ? data.customer.name : '客戶') + ' 您好，</p>'
        + '<p>我們已為您處理完成 LINE Pay ' + (isFull ? '全額' : '部分') + '退款，款項將由 LINE Pay 於數個工作日內退回您的原付款方式。</p>'
        + '<div class="info-box">'
        + '<h4 style="margin:0 0 10px;color:#dc2626;">💰 退款資訊</h4>'
        + '<p style="margin:5px 0;font-size:14px;">訂單編號：<b>' + data.orderId + '</b></p>'
        + '<p style="margin:5px 0;font-size:14px;">退款金額：<b>$' + data.refundAmount + '</b></p>'
        + '<p style="margin:5px 0;font-size:14px;">退款類型：<b>' + (isFull ? '全額退款（訂單已取消）' : '部分退款') + '</b></p>'
        + (data.refundTransactionId
            ? '<p style="margin:5px 0;font-size:14px;">退款交易編號：<b style="font-family:monospace;">' + data.refundTransactionId + '</b></p>'
            : '')
        + '</div>'
        + '<p style="margin-top:30px;">若有任何疑問，歡迎 <a href="' + BCS_STORE_LINE_URL + '">LINE 聯繫客服</a>。</p>'
        + '</div>'
        + '<div class="footer"><p>此信件為系統自動發送</p><p>Be Creative Space | 客製化工坊</p></div>'
        + '</div></body></html>';

    MailApp.sendEmail({
        to: data.customer.email,
        subject: subject,
        htmlBody: body
    });
}

// --- HELPER: Payment Refunded Flex Message (管理員 LINE 通知) ---
function createPaymentRefundedFlex(data) {
    const isFull = !!data.isFull;
    return {
        type: "flex",
        altText: '🔁 LINE Pay ' + (isFull ? '全額' : '部分') + '退款 ' + data.orderId + ' $' + data.refundAmount,
        contents: {
            type: "bubble",
            body: {
                type: "box",
                layout: "vertical",
                contents: [
                    { type: "text", text: "PAYMENT REFUNDED", weight: "bold", color: "#dc2626", size: "sm" },
                    { type: "text", text: 'LINE Pay ' + (isFull ? '全額' : '部分') + '退款', weight: "bold", size: "xl", margin: "md" },
                    { type: "text", text: 'ID: ' + data.orderId, size: "xs", color: "#aaaaaa", wrap: true },
                    { type: "separator", margin: "xxl" },
                    {
                        type: "box", layout: "vertical", margin: "xxl", spacing: "sm",
                        contents: [
                            {
                                type: "box", layout: "baseline",
                                contents: [
                                    { type: "text", text: "退款金額", color: "#555555", size: "sm" },
                                    { type: "text", text: '$' + data.refundAmount, color: "#dc2626", size: "lg", weight: "bold", align: "end" }
                                ]
                            },
                            {
                                type: "box", layout: "baseline",
                                contents: [
                                    { type: "text", text: "退款類型", color: "#555555", size: "sm", flex: 2 },
                                    { type: "text", text: isFull ? '全額退款' : '部分退款', color: "#111111", size: "sm", align: "end", flex: 3 }
                                ]
                            },
                            data.refundTransactionId ? {
                                type: "box", layout: "baseline",
                                contents: [
                                    { type: "text", text: "退款編號", color: "#555555", size: "sm", flex: 2 },
                                    { type: "text", text: String(data.refundTransactionId), color: "#111111", size: "xs", align: "end", flex: 3, wrap: true }
                                ]
                            } : null,
                            data.refundedBy ? {
                                type: "box", layout: "baseline",
                                contents: [
                                    { type: "text", text: "操作者", color: "#555555", size: "sm", flex: 2 },
                                    { type: "text", text: String(data.refundedBy), color: "#111111", size: "xs", align: "end", flex: 3, wrap: true }
                                ]
                            } : null
                        ].filter(Boolean)
                    },
                    data.customer && data.customer.name ? { type: "separator", margin: "xxl" } : null,
                    data.customer && data.customer.name ? {
                        type: "box", layout: "vertical", margin: "lg", spacing: "sm",
                        contents: [
                            { type: "text", text: '客戶: ' + data.customer.name, size: "sm", color: "#555555" }
                        ]
                    } : null
                ].filter(Boolean)
            }
        }
    };
}

// --- HELPER: 將綠界 RtnCode 對應到語意化里程碑 ---
function classifyLogisticsStatus(subType, rtnCode) {
    const code = String(rtnCode || '');
    const C2C_BRANDS = { UNIMARTC2C: 1, FAMIC2C: 1, HILIFEC2C: 1, OKMARTC2C: 1 };

    if (C2C_BRANDS[subType]) {
        if (code === '300' || code === '2030') return { key: 'created',  label: '訂單建立', emoji: '🆕', brand: brandLabel(subType) };
        if (code === '310' || code === '311')  return { key: 'shipped',  label: '已寄件',   emoji: '📦', brand: brandLabel(subType) };
        if (code === '2063' || code === '325' || code === '2067') return { key: 'arrived',   label: '到店待取', emoji: '🏪', brand: brandLabel(subType) };
        if (code === '320' || code === '322')  return { key: 'delivered', label: '已取貨',  emoji: '✅', brand: brandLabel(subType) };
    }
    if (subType === 'TCAT') {
        if (code === '300') return { key: 'created',  label: '訂單建立', emoji: '🆕', brand: '黑貓宅急便' };
        if (code === '901' || code === '902') return { key: 'shipped',   label: '已取件',  emoji: '📦', brand: '黑貓宅急便' };
        if (code === '906' || code === '907') return { key: 'inTransit', label: '配送中',  emoji: '🚚', brand: '黑貓宅急便' };
        if (code === '908' || code === '5008') return { key: 'delivered', label: '已送達', emoji: '✅', brand: '黑貓宅急便' };
    }
    if (subType === 'POST') {
        if (code === '300')   return { key: 'created',   label: '訂單建立', emoji: '🆕', brand: '中華郵政' };
        if (code === '30001') return { key: 'shipped',   label: '已交寄',   emoji: '📦', brand: '中華郵政' };
        if (code === '30002') return { key: 'inTransit', label: '投遞中',   emoji: '🚚', brand: '中華郵政' };
        if (code === '30003') return { key: 'delivered', label: '已投遞',   emoji: '✅', brand: '中華郵政' };
    }
    return { key: 'unknown', label: '狀態變更（' + code + '）', emoji: 'ℹ️', brand: brandLabel(subType) };
}

function brandLabel(subType) {
    return ({
        UNIMARTC2C: '7-11 賣貨便',
        FAMIC2C: '全家店到店',
        HILIFEC2C: '萊爾富店到店',
        OKMARTC2C: 'OK 超商店到店',
        TCAT: '黑貓宅急便',
        POST: '中華郵政',
    })[subType] || (subType || '物流');
}

// --- HELPER: 物流狀態變更 Admin Flex ---
function createLogisticsStatusFlex(data, milestone) {
    const tsStr = data.ts
        ? Utilities.formatDate(new Date(data.ts), 'Asia/Taipei', 'MM/dd HH:mm')
        : Utilities.formatDate(new Date(), 'Asia/Taipei', 'MM/dd HH:mm');

    const colorByMilestone = {
        shipped:   '#7c3aed',
        arrived:   '#16a34a',
        inTransit: '#2563eb',
        delivered: '#059669',
        created:   '#6b7280',
        unknown:   '#6b7280',
    }[milestone.key] || '#6b7280';

    const rows = [
        { type: "box", layout: "baseline", contents: [
            { type: "text", text: "物流", color: "#555555", size: "sm", flex: 2 },
            { type: "text", text: milestone.brand, color: "#111111", size: "sm", align: "end", flex: 3, wrap: true }
        ]},
        { type: "box", layout: "baseline", contents: [
            { type: "text", text: "狀態", color: "#555555", size: "sm", flex: 2 },
            { type: "text", text: milestone.label + '（' + (data.rtnMsg || data.rtnCode || '') + '）', color: colorByMilestone, size: "sm", weight: "bold", align: "end", flex: 3, wrap: true }
        ]},
        { type: "box", layout: "baseline", contents: [
            { type: "text", text: "託運單", color: "#555555", size: "sm", flex: 2 },
            { type: "text", text: String(data.shipmentNo || data.logisticsId || '-'), color: "#111111", size: "xs", align: "end", flex: 3, wrap: true }
        ]},
        data.storeName ? { type: "box", layout: "baseline", contents: [
            { type: "text", text: "取件門市", color: "#555555", size: "sm", flex: 2 },
            { type: "text", text: String(data.storeName), color: "#111111", size: "xs", align: "end", flex: 3, wrap: true }
        ]} : null,
        { type: "box", layout: "baseline", contents: [
            { type: "text", text: "更新時間", color: "#555555", size: "sm", flex: 2 },
            { type: "text", text: tsStr, color: "#111111", size: "sm", align: "end", flex: 3 }
        ]},
    ].filter(Boolean);

    return {
        type: "flex",
        altText: milestone.emoji + ' [物流] ' + milestone.label + ' ' + data.orderId,
        contents: {
            type: "bubble",
            body: {
                type: "box", layout: "vertical",
                contents: [
                    { type: "text", text: "LOGISTICS UPDATE", weight: "bold", color: colorByMilestone, size: "sm" },
                    { type: "text", text: milestone.emoji + ' ' + milestone.label, weight: "bold", size: "xl", margin: "md" },
                    { type: "text", text: 'ID: ' + data.orderId, size: "xs", color: "#aaaaaa", wrap: true },
                    { type: "separator", margin: "xxl" },
                    { type: "box", layout: "vertical", margin: "xxl", spacing: "sm", contents: rows },
                    (data.customer && (data.customer.name || data.customer.phone)) ? { type: "separator", margin: "xxl" } : null,
                    (data.customer && (data.customer.name || data.customer.phone)) ? {
                        type: "box", layout: "vertical", margin: "lg", spacing: "sm",
                        contents: [
                            data.customer.name  ? { type: "text", text: '客戶: ' + data.customer.name, size: "sm", color: "#555555" } : null,
                            data.customer.phone ? { type: "text", text: '電話: ' + data.customer.phone, size: "sm", color: "#555555" } : null,
                        ].filter(Boolean)
                    } : null,
                ].filter(Boolean)
            }
        }
    };
}

// --- HELPER: 物流里程碑 Email（給客戶）---
function sendLogisticsStatusEmail(data, milestone) {
    const subject = '【BCS 販創所】' + milestone.emoji + ' 訂單 ' + data.orderId + ' ' + milestone.label;
    const trackingUrl = bcsTrackingUrl(data.orderId);

    const tipByKey = {
        shipped:   '我們已將您的包裹交給物流，請耐心等待。',
        arrived:   '請於 7 天內持身分證件至取件門市領取，逾期將自動退回。',
        delivered: '感謝您的訂購！如商品有任何問題，歡迎透過 LINE 聯繫客服。',
    };
    const tip = tipByKey[milestone.key] || '';

    const storeBlock = (milestone.key === 'arrived' && data.storeName)
        ? '<div style="background:#fff7ed;border:1px solid #fed7aa;padding:15px;border-radius:5px;margin-top:20px;">'
          + '<h4 style="margin:0 0 10px;color:#c2410c;">🏪 取件門市</h4>'
          + '<p style="margin:5px 0;font-size:14px;"><b>' + data.storeName + '</b></p>'
          + (data.storeAddress ? '<p style="margin:5px 0;font-size:13px;color:#7c2d12;">' + data.storeAddress + '</p>' : '')
          + (data.paymentNo ? '<p style="margin:5px 0;font-size:13px;color:#7c2d12;">取件代碼：<span style="font-family:monospace;font-weight:bold;">' + data.paymentNo + '</span></p>' : '')
          + '</div>'
        : '';

    const body = ''
        + '<!DOCTYPE html><html><head><style>'
        + '.btn{display:inline-block;background:#EA580C;color:white;padding:10px 20px;text-decoration:none;border-radius:5px;font-weight:bold;}'
        + '.container{max-width:600px;margin:0 auto;font-family:sans-serif;border:1px solid #eee;border-radius:8px;overflow:hidden;}'
        + '.header{background:#EA580C;color:white;padding:20px;text-align:center;}'
        + '.content{padding:20px;line-height:1.6;}'
        + '.footer{background:#f9f9f9;padding:20px;text-align:center;font-size:12px;color:#999;}'
        + '.info-box{background:#fff7ed;border:1px solid #fed7aa;padding:15px;border-radius:5px;margin-top:20px;}'
        + '</style></head>'
        + '<body style="margin:0;padding:20px;background:#f5f5f5;">'
        + '<div class="container" style="background:white;">'
        + '<div class="header">'
        + '<h1 style="margin:0;font-size:20px;">' + milestone.emoji + ' ' + milestone.label + '</h1>'
        + '<p style="margin:5px 0 0;opacity:0.9;">' + data.orderId + '</p>'
        + '</div>'
        + '<div class="content">'
        + '<p>親愛的 ' + (data.customer && data.customer.name ? data.customer.name : '客戶') + ' 您好，</p>'
        + '<p>您的訂單物流狀態已更新為 <strong>' + milestone.label + '</strong>。' + tip + '</p>'
        + '<div class="info-box">'
        + '<p style="margin:5px 0;font-size:14px;">物流方式：<b>' + milestone.brand + '</b></p>'
        + '<p style="margin:5px 0;font-size:14px;">託運編號：<b style="font-family:monospace;">' + (data.shipmentNo || data.logisticsId || '-') + '</b></p>'
        + '<p style="margin:5px 0;font-size:14px;">最新狀態：<b>' + (data.rtnMsg || milestone.label) + '</b></p>'
        + '</div>'
        + storeBlock
        + '<div style="text-align:center;margin-top:30px;">'
        + '<a href="' + trackingUrl + '" class="btn" style="color:white !important;">📦 查看物流追蹤頁</a>'
        + '</div>'
        + '<p style="margin-top:30px;font-size:13px;color:#888;">如有任何問題，歡迎 <a href="' + BCS_STORE_LINE_URL + '">LINE 聯繫客服</a>。</p>'
        + '</div>'
        + '<div class="footer"><p>此信件為系統自動發送</p><p>比創空間 販創所</p></div>'
        + '</div></body></html>';

    MailApp.sendEmail({
        to: data.customer.email,
        subject: subject,
        htmlBody: body,
    });
}

// --- HELPER: 解析管理員 Email（優先讀 Script Property ADMIN_EMAIL，否則用腳本擁有者信箱）---
function getAdminEmail() {
    try {
        var props = PropertiesService.getScriptProperties();
        return props.getProperty('ADMIN_EMAIL') || Session.getEffectiveUser().getEmail();
    } catch (_) {
        return '';
    }
}

// --- HELPER: 課程報名通知的輸入整理 ---
// 這個 webhook 是公開網址，任何人都能送出 registration 通知，所以：
// - 收件信箱只接受「單一」地址（含逗號、分號、空白、角括號者一律視為未填），避免一次請求寄給多人；
// - 文字欄位限制長度，避免超長內容塞進信件與 LINE 訊息；
// - 除備註外一律壓成單行，避免換行字元進入信件主旨。
const REGISTRATION_EMAIL_FORMAT = /^[^\s@,;:<>()\[\]\\"']+@[^\s@,;:<>()\[\]\\"']+\.[^\s@,;:<>()\[\]\\"']+$/;
const REGISTRATION_EMAIL_MAX = 254;

function normalizeRegistrationEmail(value) {
    if (typeof value !== 'string') return '';
    const email = value.trim();
    if (!email || email.length > REGISTRATION_EMAIL_MAX || !REGISTRATION_EMAIL_FORMAT.test(email)) return '';
    return email;
}

function clipRegistrationText(value, max, keepLines) {
    if (!value) return '';
    let text = String(value);
    text = keepLines ? text.trim() : text.replace(/\s+/g, ' ').trim();
    if (text.length <= max) return text;
    // 以字元（而非 UTF-16 單位）截斷，避免把表情符號切成半個
    const chars = Array.from(text);
    return chars.length > max ? chars.slice(0, max).join('') + '…' : text;
}

function normalizeRegistration(data) {
    return {
        courseTitle: clipRegistrationText(data.courseTitle, 200),
        courseDate: clipRegistrationText(data.courseDate, 100),
        parentName: clipRegistrationText(data.parentName, 100),
        phone: clipRegistrationText(data.phone, 40),
        email: normalizeRegistrationEmail(data.email),
        childAge: clipRegistrationText(data.childAge, 20),
        note: clipRegistrationText(data.note, 1000, true)
    };
}

// --- HELPER: 課程報名 Admin Flex（創客世界 綠色主題）---
function createRegistrationFlex(data) {
    const rows = [
        { type: "box", layout: "baseline", contents: [
            { type: "text", text: "課程", color: "#555555", size: "sm", flex: 2 },
            { type: "text", text: String(data.courseTitle || '-'), color: "#111111", size: "sm", weight: "bold", align: "end", flex: 3, wrap: true }
        ]},
        data.courseDate ? { type: "box", layout: "baseline", contents: [
            { type: "text", text: "日期", color: "#555555", size: "sm", flex: 2 },
            { type: "text", text: String(data.courseDate), color: "#111111", size: "sm", align: "end", flex: 3, wrap: true }
        ]} : null,
        { type: "box", layout: "baseline", contents: [
            { type: "text", text: "家長", color: "#555555", size: "sm", flex: 2 },
            { type: "text", text: String(data.parentName || '-'), color: "#111111", size: "sm", align: "end", flex: 3, wrap: true }
        ]},
        { type: "box", layout: "baseline", contents: [
            { type: "text", text: "電話", color: "#555555", size: "sm", flex: 2 },
            { type: "text", text: String(data.phone || '-'), color: "#16A34A", size: "sm", weight: "bold", align: "end", flex: 3, wrap: true }
        ]},
        data.email ? { type: "box", layout: "baseline", contents: [
            { type: "text", text: "Email", color: "#555555", size: "sm", flex: 2 },
            { type: "text", text: String(data.email), color: "#111111", size: "xs", align: "end", flex: 3, wrap: true }
        ]} : null,
        data.childAge ? { type: "box", layout: "baseline", contents: [
            { type: "text", text: "孩童年齡", color: "#555555", size: "sm", flex: 2 },
            { type: "text", text: String(data.childAge) + ' 歲', color: "#111111", size: "sm", align: "end", flex: 3 }
        ]} : null,
        data.note ? { type: "box", layout: "vertical", margin: "md", contents: [
            { type: "text", text: "備註", color: "#555555", size: "sm" },
            { type: "text", text: String(data.note), color: "#111111", size: "sm", wrap: true, margin: "xs" }
        ]} : null
    ].filter(Boolean);

    return {
        type: "flex",
        altText: '🎓 新課程報名：' + (data.courseTitle || '') + ' / ' + (data.parentName || ''),
        contents: {
            type: "bubble",
            body: {
                type: "box", layout: "vertical",
                contents: [
                    { type: "text", text: "NEW REGISTRATION", weight: "bold", color: "#16A34A", size: "sm" },
                    { type: "text", text: "創客世界 課程報名", weight: "bold", size: "xl", margin: "md" },
                    { type: "separator", margin: "xxl" },
                    { type: "box", layout: "vertical", margin: "xxl", spacing: "sm", contents: rows }
                ]
            }
        }
    };
}

// --- HELPER: 課程報名 Admin Email（給管理員，備援通知）---
function sendRegistrationAdminEmail(data) {
    const to = getAdminEmail();
    if (!to) return;

    const subject = '【BCS 創客世界】新課程報名：' + (data.courseTitle || '') + ' - ' + (data.parentName || '');
    const body = ''
        + '<!DOCTYPE html><html><head><style>'
        + '.container{max-width:600px;margin:0 auto;font-family:sans-serif;border:1px solid #eee;border-radius:8px;overflow:hidden;}'
        + '.header{background:#16A34A;color:white;padding:20px;text-align:center;}'
        + '.content{padding:20px;line-height:1.8;}'
        + '.footer{background:#f9f9f9;padding:20px;text-align:center;font-size:12px;color:#999;}'
        + '.label{color:#888;font-size:13px;}'
        + '</style></head>'
        + '<body style="margin:0;padding:20px;background:#f5f5f5;">'
        + '<div class="container" style="background:white;">'
        + '<div class="header"><h1 style="margin:0;font-size:20px;">🎓 新課程報名</h1></div>'
        + '<div class="content">'
        + '<p><span class="label">課程：</span><b>' + escapeHtml(data.courseTitle || '-') + '</b></p>'
        + (data.courseDate ? '<p><span class="label">日期：</span>' + escapeHtml(data.courseDate) + '</p>' : '')
        + '<p><span class="label">家長：</span>' + escapeHtml(data.parentName || '-') + '</p>'
        + '<p><span class="label">電話：</span>' + escapeHtml(data.phone || '-') + '</p>'
        + (data.email ? '<p><span class="label">Email：</span>' + escapeHtml(data.email) + '</p>' : '')
        + (data.childAge ? '<p><span class="label">孩童年齡：</span>' + escapeHtml(data.childAge) + ' 歲</p>' : '')
        + (data.note ? '<p><span class="label">備註：</span>' + escapeHtml(data.note) + '</p>' : '')
        + '</div>'
        + '<div class="footer"><p>此信件為系統自動發送</p><p>比創空間 創客世界</p></div>'
        + '</div></body></html>';

    MailApp.sendEmail({ to: to, subject: subject, htmlBody: body });
}

// --- HELPER: 課程報名 家長確認信（給留 email 的家長）---
function sendRegistrationConfirmEmail(data) {
    const subject = '【比創空間 創客世界】報名確認 - ' + (data.courseTitle || '');
    const body = ''
        + '<!DOCTYPE html><html><head><style>'
        + '.container{max-width:600px;margin:0 auto;font-family:sans-serif;border:1px solid #eee;border-radius:8px;overflow:hidden;}'
        + '.header{background:#16A34A;color:white;padding:20px;text-align:center;}'
        + '.content{padding:30px 20px;line-height:1.6;color:#333;}'
        + '.footer{background:#f9f9f9;padding:20px;text-align:center;font-size:12px;color:#999;}'
        + '.box{background:#f0fdf4;border:1px solid #bbf7d0;padding:15px;border-radius:5px;margin-top:20px;}'
        + '</style></head>'
        + '<body style="margin:0;padding:20px;background:#f5f5f5;">'
        + '<div class="container" style="background:white;">'
        + '<div class="header"><h1 style="margin:0;font-size:20px;">創客世界 報名確認</h1></div>'
        + '<div class="content">'
        + '<p>親愛的 ' + escapeHtml(data.parentName || '家長') + ' 您好，</p>'
        + '<p>我們已收到您的課程報名，詳細資訊如下：</p>'
        + '<div class="box">'
        + '<h4 style="margin:0 0 10px;color:#16a34a;">📚 報名資訊</h4>'
        + '<p style="margin:5px 0;font-size:14px;">課程：<b>' + escapeHtml(data.courseTitle || '-') + '</b></p>'
        + (data.courseDate ? '<p style="margin:5px 0;font-size:14px;">日期：<b>' + escapeHtml(data.courseDate) + '</b></p>' : '')
        + (data.childAge ? '<p style="margin:5px 0;font-size:14px;">孩童年齡：<b>' + escapeHtml(data.childAge) + ' 歲</b></p>' : '')
        + '</div>'
        + '<p style="margin-top:30px;">我們會盡快與您聯繫確認課程細節。若有任何問題，歡迎 <a href="' + BCS_MAKER_LINE_URL + '">LINE 聯繫我們</a>。</p>'
        + '<p>期待與您和孩子一起動手實作！</p>'
        + '</div>'
        + '<div class="footer"><p>此信件為系統自動發送</p><p>比創空間 創客世界</p></div>'
        + '</div></body></html>';

    MailApp.sendEmail({ to: data.email, subject: subject, htmlBody: body });
}

// 部署後在 GAS 編輯器手動執行一次：確認 GAS 連得到官網的匯款資訊 API。
// 使用不存在的測試訂單，所以「查無這筆待轉帳訂單」才是正確結果（代表連線、轉址、API 都正常）。
function testBankInfoConnection() {
    const result = fetchBankTransferInfo({
        orderId: 'ORD-000000',
        receipt: '00000000-0000-4000-8000-000000000000',
        customer: { email: 'connection-test@example.invalid' }
    });
    if (result.code === 'not_found') {
        Logger.log('✅ 連線正常：GAS 可以向 ' + BCS_BASE_URL + ' 查詢匯款資訊（測試訂單查無資料為正常結果）。');
    } else if (result.ok) {
        Logger.log('⚠️ 非預期：測試訂單竟查到匯款資訊，請檢查官網 API。');
    } else {
        Logger.log('❌ 無法取得匯款資訊：' + result.reason + '（code=' + result.code + '）。在修好之前，確認信不會顯示帳號。');
    }
    return result;
}

function testLine() {
    var scriptProps = PropertiesService.getScriptProperties();
    var token = scriptProps.getProperty('LINE_CHANNEL_ACCESS_TOKEN');
    var userId = scriptProps.getProperty('LINE_USER_ID');

    if (!token || !userId) {
        Logger.log("❌ 錯誤：找不到 TOKEN 或 USER_ID！請檢查「專案設定 > 指令碼屬性」。");
        return;
    }

    Logger.log("✅ 準備發送...");
    try {
        sendLineMessagingApi(token, userId, [{ type: 'text', text: "🔔 測試成功！這是來自 GAS (Messaging API) 的測試訊息。" }]);
        Logger.log("✅ 訊息發送指令已執行，請檢查手機。");
    } catch (e) {
        Logger.log("❌ 發送失敗：" + e.toString());
    }
}
