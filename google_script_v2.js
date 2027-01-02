/*
  BCS Order Manager & Notifier (Google Apps Script) - V8 (信用卡付款、通知先向官網查證)

  FEATURES:
  - Supports LINE Messaging API (Flex Messages with Customer Info)
  - Beautiful HTML Email Template with Tracking Page Link
  - Robust Low Stock Alerting support
  - 付款成功 / 退款通知（LINE Pay、信用卡〔綠界科技 ECPay〕）：email + LINE Flex
  - ECPay 物流狀態變更：admin LINE Flex + 客戶里程碑 Email（已寄出 / 到店待取 / 已送達）
  - 訂單確認信依付款方式顯示下一步；銀行轉帳的匯款資訊即時向官網查詢；信用卡訂單附「前往付款」按鈕
  - 創客世界課程報名（type: registration）：admin LINE Flex + admin Email，家長有留 Email 時另寄報名確認信

  SETUP:
  1. Script Properties: LINE_CHANNEL_ACCESS_TOKEN, LINE_USER_ID, ADMIN_EMAIL
  2. (Optional) Script Properties: BCS_BASE_URL（預設 https://bcs.tw）
     用途：追蹤頁連結、匯款資訊查詢、通知查證、信用卡「前往付款」連結。
  V8 沒有新增任何指令碼屬性，沿用既有設定即可。

  版本紀錄：
  - 2026-12-29（V8）
    1. 信用卡（綠界科技 ECPay）：訂單確認信、付款成功信、退款信與管理員 LINE 通知都會依付款方式顯示內容；
       測試環境的交易會標示【測試】。
    2. 通知查證：新訂單、付款成功、退款、物流通知都先向官網 /api/ecpay?action=verify 查證，
       信件內容一律採用官網的訂單紀錄（見下方說明）。同一則通知重複送達時只處理一次。
    3. 內容安全：所有信件範本的外部文字一律 HTML 跳脫，文字中的網址不會變成可以點的連結；
       檔案連結只接受官網與 Supabase Storage 的 https 網址；信件主旨不含換行；
       LINE 訊息的文字截斷在 LINE 的上限以內；訂單信件只寄給單一收件信箱。
    4. 通知不漏接：LINE 推播失敗（當月則數用完、權杖失效）時改寄到管理員信箱（ADMIN_EMAIL，未設定時為腳本擁有者）；
       客人的信寄不出去時會提醒管理員。官網後端送出的通知若沒有送達，會出現在後台「通知失敗與異常記錄」。
    5. 防止濫用：來路不明的提醒每一類每小時最多推送 20 則，官網後端送出的提醒另外計數，不會被擠掉；
       寄信額度剩 40 封時停寄詢價與報名回覆信，剩 20 封時停寄訂單確認信，最後 20 封留給付款／退款／物流通知；
       無法辨識的通知種類不再被當成新訂單處理。
    6. 管理員的新訂單通知補上配送方式、取件門市、取貨時間與是否需要對稿。

  部署（請照順序）：
  1. 這一版需要官網已上線「提供 /api/ecpay?action=verify」的版本。請先確認該版官網已在 Vercel 部署完成，再貼上本檔。
     太早貼上的話，所有通知都會查證失敗：客人收不到付款／退款／物流通知信，訂單確認信也不會有明細與匯款帳號，
     管理員會一直收到「無法查證」的 LINE 提醒。
  2. 貼上前，先把線上的舊版腳本另存到本機備份（不要放進同一個 GAS 專案，同名函式會互相覆蓋）。
  3. 整份貼上後：部署 → 管理部署作業 → 編輯（鉛筆）→ 版本選「新版本」→ 部署。
     不要用「新增部署作業」，那會產生新網址，官網的 VITE_GAS_WEBHOOK_URL 就對不上了。
  4. 部署後在編輯器各執行一次 testBankInfoConnection() 與 testPaymentVerifyConnection()，確認 GAS 連得到官網。

  匯款帳號（重要，請勿更動這個設計）：
  - 本檔案「不含、也不可寫入」任何銀行帳號。整份貼到 GAS 後不需要、也不可以手動補帳號。
  - 訂單確認信的匯款資訊，是寄信當下以「訂單編號 + 訂單憑證」向
    {BCS_BASE_URL}/api/payment/bank-transfer 查詢而來，來源是 Vercel 環境變數
    PAYMENT_BANK_NAME / PAYMENT_ACCOUNT / PAYMENT_ACCOUNT_NAME（與官網感謝頁同一來源）。
  - 要更換匯款帳號：只改 Vercel 環境變數，GAS 不用動。
  - 查詢時會把收件信箱一併送給官網比對，必須與訂單紀錄相符才會附上帳號。
  - 查不到（官網異常、訂單憑證缺漏、收件信箱與訂單不符、帳號疑似佔位值）時：信件不顯示任何帳號，
    改引導客人回下單完成頁或官方 LINE，並以 LINE 通知管理員。絕不顯示預設／假帳號。
  - 部署後可在編輯器執行 testBankInfoConnection() 確認 GAS 連得到官網。

  通知查證（重要，請勿更動這個設計）：
  - 這個 webhook 是公開網址，任何人都能對它送出「新訂單」「付款成功」「已退款」「已出貨」之類的通知，
    所以通知只當成「觸發」，內容不能直接相信。
  - 先以通知中的「訂單編號 + 訂單憑證 + 收件信箱」向 {BCS_BASE_URL}/api/ecpay?action=verify 查證。
    訂單憑證只有官網後端與下單的客人知道；收件信箱必須與訂單紀錄相符，信件只會寄到這個已查證的信箱。
  - 查證通過才寄信給客人、才發正常的管理員通知；姓名、商品、金額、付款與退款、物流狀態
    一律採用官網回覆的內容。只有電話、地址、配送方式來自通知本身，而且只給管理員看。
  - 查證不過：不寄信給客人，改以 LINE 文字提醒管理員（哪一種通知、訂單編號、原因、處理方式）。
  - 唯一的例外是「新訂單」遇到官網暫時連不上：訂單可能是真的，所以寄一封只有訂單編號與固定文字的確認信，
    管理員的通知會標示「未經查證」。
  - 信用卡訂單確認信的「前往付款」按鈕，只有官網紀錄顯示尚未付款時才會出現。
  - 金流異常等系統提醒沒有訂單可以核對，改為附上一次性的查證碼，同樣向官網確認；
    沒有查證碼的提醒（例如由網頁送出的庫存警報）會附上「沒有身分驗證」的警語。
  - 詢價、客服詢問、課程報名沒有辦法查證：回覆信只有固定文字與簡短的摘要。
  - 部署後可在編輯器執行 testPaymentVerifyConnection() 確認查證功能連得到官網。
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

// ============================================================
// 外部文字的處理
// 這個 webhook 是公開網址，通知中的每個欄位都可能是外人填的：
// 寫進信件前一律 HTML 跳脫，寫進 LINE 訊息前一律截斷在 LINE 的上限以內。
// ============================================================
const LINE_TEXT_MAX = 5000;     // LINE 文字訊息的字數上限
const LINE_ALT_TEXT_MAX = 400;  // Flex 訊息 altText 的字數上限
const LINE_URI_MAX = 1000;      // LINE 連結（URI action）的長度上限
// 一則 Flex 訊息約 30KB 上限，超過時整則通知會被 LINE 拒收，所以明細只列前幾項，其餘請管理員看後台
const FLEX_MAX_ITEMS = 8;
const FLEX_MAX_FILES_PER_ITEM = 2;
// 客服詢問沒有寫進資料庫，LINE 是管理員看到內容的唯一管道，所以上限放寬到 Flex 裝得下的程度
const FLEX_INQUIRY_TOTAL_MAX = 6000;
const FLEX_INQUIRY_MAX_MESSAGES = 30;

const ORDER_ID_TEXT_MAX = 40;
const NAME_MAX = 60;
const PRODUCT_NAME_MAX = 120;
const ITEM_DETAIL_MAX = 500;
const FILE_NAME_MAX = 120;

function bcsTrackingUrl(orderId) {
    let query = '';
    // 不成對的 surrogate 會讓 encodeURIComponent 丟例外；追蹤連結壞掉不該讓整封信寄不出去
    try { query = encodeURIComponent(clipText(orderId, ORDER_ID_TEXT_MAX)); } catch (_) { query = ''; }
    return BCS_BASE_URL.replace(/\/$/, '') + '/store/track?orderId=' + query;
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

// --- HELPER: 截斷過長文字 ---
// keepLines 為 false 時，換行與控制字元會壓成一個空白，結果可以安全放進信件主旨與單行欄位。
// 長度以 UTF-16 單位計算（最保守的算法），並以「字元」為單位截斷，不會把表情符號切成半個。
function clipText(value, max, keepLines) {
    if (value === null || value === undefined) return '';
    let text = String(value);
    text = keepLines
        ? text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim()
        : text.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim();
    if (text.length <= max) return text;
    const chars = Array.from(text);
    let out = '';
    for (let i = 0; i < chars.length; i++) {
        if (out.length + chars[i].length > max - 1) break;
        out += chars[i];
    }
    return out + '…';
}

// 信件軟體會把看起來像網址的文字自動變成連結。外部文字（姓名、刻字內容、檔名…）在「://」與網域的「.」後面
// 插入看不見的零寬空白，外人就無法借用官方信件夾帶可以點的網址；肉眼看起來完全相同。
function unlinkText(text) {
    return text.replace(/:\/\//g, ':\u200b//').replace(/\.(?=[^\s\d.]{2})/g, '.\u200b');
}

// 信件用：截斷、拆開網址後做 HTML 跳脫
function htmlText(value, max) {
    return escapeHtml(unlinkText(clipText(value, max)));
}

// LINE 用：LINE 不接受空字串的文字元件（整則訊息會被拒收），所以空值一律補上替代文字
function lineText(value, max, fallback) {
    return clipText(value, max) || fallback || '-';
}

function lineMultiline(value, max, fallback) {
    return clipText(value, max, true) || fallback || '-';
}

function customerOf(data) {
    const customer = data && data.customer;
    return (customer && typeof customer === 'object' && !Array.isArray(customer)) ? customer : {};
}

// 訂單相關信件的收件信箱只接受「單一」地址。
// MailApp 的 to 欄位可以用逗號一次寄給多人；這個 webhook 是公開網址，不能讓一則通知寄給一串人。
// 本機部分允許撇號（o'brien@…）：官網結帳頁接受這種信箱，這裡擋掉的話客人會完全收不到信。
const CUSTOMER_EMAIL_FORMAT = /^[^\s@,;:<>()\[\]\\"\u0000-\u001f\u007f]+@[^\s@,;:<>()\[\]\\"'\u0000-\u001f\u007f]+\.[^\s@,;:<>()\[\]\\"'\u0000-\u001f\u007f]+$/;
const CUSTOMER_EMAIL_MAX = 254;

function normalizeCustomerEmail(value) {
    if (typeof value !== 'string') return '';
    const email = value.trim();
    if (!email || email.length > CUSTOMER_EMAIL_MAX || !CUSTOMER_EMAIL_FORMAT.test(email)) return '';
    return email;
}

// 把時間字串轉成台灣時間；格式不對時回傳空字串（不拿「現在」冒充付款時間）
function formatTaipeiTime(value, pattern) {
    if (value === null || value === undefined || value === '') return '';
    const date = new Date(value);
    if (isNaN(date.getTime())) return '';
    return Utilities.formatDate(date, 'Asia/Taipei', pattern);
}

// ============================================================
// 匯款資訊：只向官網查詢，本檔案不保存任何帳號
// ============================================================
const BANK_INFO_PATH = '/api/payment/bank-transfer';
const ORDER_ID_FORMAT = /^ORD-\d{6}$/;
// 訂單憑證與系統提醒的查證碼都是 UUID v4
const UUID_FORMAT = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const BANK_INFO_MAX_REDIRECTS = 3;

// 付款方式的顯示文字。provider 是實際經手款項的金流服務。
const PAYMENT_METHOD_TEXT = {
    bank_transfer: { label: '銀行轉帳', provider: '', transactionLabel: '交易編號', paidSubject: '已收到您的匯款' },
    line_pay: { label: 'LINE Pay', provider: '', transactionLabel: 'LINE Pay 交易編號', paidSubject: '已收到您的 LINE Pay 付款' },
    credit_card: { label: '信用卡', provider: '綠界科技 ECPay', transactionLabel: '綠界交易編號', paidSubject: '已收到您的信用卡付款' }
};

// 付款方式：未帶值視為銀行轉帳（與前端、資料庫的預設一致）
function resolvePaymentMethod(order) {
    const raw = order && order.paymentMethod;
    if (raw === undefined || raw === null || raw === '' || raw === 'bank_transfer') return 'bank_transfer';
    if (raw === 'line_pay') return 'line_pay';
    if (raw === 'credit_card') return 'credit_card';
    return 'other';
}

// 付款方式的顯示文字；不認得的付款方式回傳空白標籤，範本會改用不提付款方式的說法
function describePaymentMethod(method) {
    const known = (typeof method === 'string' && Object.prototype.hasOwnProperty.call(PAYMENT_METHOD_TEXT, method))
        ? PAYMENT_METHOD_TEXT[method]
        : null;
    if (!known) {
        return { key: 'other', label: '', provider: '', fullLabel: '', transactionLabel: '交易編號', paidSubject: '已收到您的付款' };
    }
    return {
        key: method,
        label: known.label,
        provider: known.provider,
        fullLabel: known.provider ? known.label + '（' + known.provider + '）' : known.label,
        transactionLabel: known.transactionLabel,
        paidSubject: known.paidSubject
    };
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

// 訂單與詢價的上傳檔存放在 Supabase Storage。信件與 LINE 中只把「官網自己」或「Supabase Storage」的
// https 網址做成連結；其他網址（http、javascript:、陌生網域）只顯示檔名，避免通知被拿來夾帶釣魚連結。
const TRUSTED_FILE_HOST_SUFFIX = '.supabase.co';

function trustedFileUrl(value) {
    if (typeof value !== 'string') return '';
    const url = value.trim();
    if (!url || url.length > LINE_URI_MAX) return '';
    if (!/^https:\/\/[^\s"'<>\\^`{|}\u0000-\u001f\u007f]+$/i.test(url)) return '';
    const host = siteHostKey(url);
    if (!host) return '';
    if (host === siteHostKey(BCS_BASE_URL)) return url;
    const suffix = TRUSTED_FILE_HOST_SUFFIX;
    if (host.length > suffix.length && host.slice(-suffix.length) === suffix) return url;
    return '';
}

// 信用卡「前往付款」連結：只用通過格式檢查的訂單編號、訂單憑證與指令碼屬性中的官網網址組成，
// 不使用通知裡的任何其他欄位。憑證放在 # 之後，不會送到伺服器、也不會進 Referer。
function bcsCardPaymentUrl(orderId, receipt) {
    if (typeof orderId !== 'string' || !ORDER_ID_FORMAT.test(orderId)) return '';
    if (typeof receipt !== 'string' || !UUID_FORMAT.test(receipt)) return '';
    if (!siteHostKey(BCS_BASE_URL)) return '';
    return BCS_BASE_URL.replace(/\/$/, '') + '/store/payment/result?orderId=' + orderId + '#receipt=' + receipt;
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
    if (typeof receipt !== 'string' || !UUID_FORMAT.test(receipt)) {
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

// ============================================================
// 通知查證：寄信給客人之前，先向官網確認這筆訂單與收件信箱，並取得訂單紀錄的內容
// ============================================================
const VERIFY_PATH = '/api/ecpay?action=verify';
const VERIFY_MAX_ATTEMPTS = 3;
// 第 2、3 次嘗試前的等待（毫秒）。官網部署切換或暫時性錯誤通常幾秒內就恢復；
// 等太久會拖住正在呼叫這個 webhook 的官網後端，所以只做短暫重試。
const VERIFY_RETRY_WAIT_MS = [1000, 2000];

/**
 * 對官網查證 API 送出一次請求（含官網自己的轉址）。
 * 回傳 { ok: true, reply } 或 { ok: false, reason, detail, retry }；retry 表示值得稍後再試一次。
 */
function requestVerification(startUrl, body, siteKey) {
    let url = startUrl;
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
                    return { ok: false, reason: 'bad_response', detail: '官網回應了非預期的轉址（HTTP ' + status + '）', retry: false };
                }
                url = next;
                continue;
            }
            if (status >= 500) {
                return { ok: false, reason: 'unreachable', detail: '官網回應 HTTP ' + status, retry: true };
            }

            let parsed = null;
            try { parsed = JSON.parse(res.getContentText()); } catch (_) { parsed = null; }
            const isObject = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);

            if (status !== 200) {
                // 400／403／404 必須是查證 API 自己的 JSON 回覆才算數。
                // 防火牆或主機商的錯誤頁（HTML）不代表這筆訂單有問題，不能據此說通知是偽造的。
                if (!isObject || typeof parsed.error !== 'string') {
                    return { ok: false, reason: 'bad_response', detail: '官網回應 HTTP ' + status + '，內容不是查證結果', retry: false };
                }
                if (status === 404) {
                    return { ok: false, reason: 'not_found', detail: '官網查無這筆訂單（訂單編號與訂單憑證對不上）', retry: false };
                }
                if (status === 403) {
                    return { ok: false, reason: 'recipient_mismatch', detail: '通知中的收件信箱與訂單紀錄不符', retry: false };
                }
                if (status === 400) {
                    return { ok: false, reason: 'bad_input', detail: '官網認定通知中的訂單資料格式不正確', retry: false };
                }
                return { ok: false, reason: 'bad_response', detail: '官網回應 HTTP ' + status, retry: false };
            }

            if (!isObject) {
                // 官網還沒有這支 API 時，網站會回首頁的 HTML（HTTP 200）；部署切換的瞬間也可能如此，所以值得重試
                return { ok: false, reason: 'bad_response', detail: '官網回應的內容不是查證結果（不是 JSON，官網可能尚未部署新版）', retry: true };
            }
            return { ok: true, reply: parsed, retry: false };
        }
        return { ok: false, reason: 'bad_response', detail: '官網轉址次數過多', retry: false };
    } catch (err) {
        return { ok: false, reason: 'unreachable', detail: '無法連線到官網（' + clipText(err, 120) + '）', retry: true };
    }
}

// 向官網查證 API 提問。只有連線失敗、HTTP 5xx、回覆不是 JSON 才會重試（可能正在部署）；
// 400／403／404 是明確答案，不重試。
function askVerifyApi(question) {
    const siteKey = siteHostKey(BCS_BASE_URL);
    if (!siteKey) {
        return { ok: false, reason: 'unreachable', detail: '指令碼屬性 BCS_BASE_URL 必須是 https 網址' };
    }
    const startUrl = BCS_BASE_URL.replace(/\/$/, '') + VERIFY_PATH;
    const body = JSON.stringify(question);

    let outcome = null;
    for (let attempt = 1; attempt <= VERIFY_MAX_ATTEMPTS; attempt++) {
        if (attempt > 1) Utilities.sleep(VERIFY_RETRY_WAIT_MS[attempt - 2]);
        outcome = requestVerification(startUrl, body, siteKey);
        if (outcome.ok || !outcome.retry) break;
    }
    return outcome;
}

function textOf(value) {
    return typeof value === 'string' ? value : '';
}

// 官網回覆的物流紀錄；還沒有物流狀態時回傳 null
function readLogisticsRecord(value) {
    if (!value || typeof value !== 'object' || !textOf(value.status)) return null;
    return {
        subType: textOf(value.subType),
        status: value.status,
        message: textOf(value.message),
        statusAt: textOf(value.statusAt),
        trackingNo: textOf(value.shipmentNo) || textOf(value.logisticsId),
        storeName: textOf(value.storeName),
        storeAddress: textOf(value.storeAddress)
    };
}

/**
 * 向官網查證一則通知：這筆訂單存在、訂單憑證正確、收件信箱與訂單紀錄相符。
 * 訂單憑證只有官網後端與下單的客人知道，外人無法替別人的訂單通過查證。
 *
 * 成功：{ ok: true, info }，info 是官網依訂單紀錄回覆的內容（通知信與管理員通知都用它，不用通知自報的）
 *       { orderId, email, customerName, items, paymentMethod, paymentStatus, orderStatus, paid,
 *         totalAmount, refunds, transactionId, paidAt, test, logistics }
 * 失敗：{ ok: false, reason, detail }
 *       reason：bad_input（通知格式不對）｜not_found（查無訂單）｜recipient_mismatch（信箱不符）｜
 *               unreachable（官網連不上或 5xx）｜bad_response（官網的回覆不是預期的查證結果）
 *       detail：給管理員看的白話原因
 */
function verifyOrderWithSite(data) {
    const orderId = data && data.orderId;
    const receipt = data && data.receipt;
    if (typeof orderId !== 'string' || !ORDER_ID_FORMAT.test(orderId)) {
        return { ok: false, reason: 'bad_input', detail: '通知中的訂單編號格式不符' };
    }
    if (typeof receipt !== 'string' || !UUID_FORMAT.test(receipt)) {
        return { ok: false, reason: 'bad_input', detail: '通知內容沒有訂單憑證' };
    }
    const email = normalizeCustomerEmail(customerOf(data).email);
    if (!email) {
        return { ok: false, reason: 'bad_input', detail: '通知內容沒有可用的收件信箱（必須是單一信箱）' };
    }

    const answer = askVerifyApi({ orderId: orderId, receipt: receipt, email: email });
    if (!answer.ok) return { ok: false, reason: answer.reason, detail: answer.detail };

    const reply = answer.reply;
    let problem = '';
    if (reply.recipientVerified !== true) problem = '官網沒有回覆「收件信箱已驗證」';
    else if (reply.orderId !== orderId) problem = '官網回覆的訂單編號與通知不同';
    else if (typeof reply.totalAmount !== 'number' || !isFinite(reply.totalAmount) || reply.totalAmount < 0) problem = '官網的回覆缺少訂單金額';
    if (problem) return { ok: false, reason: 'bad_response', detail: problem };

    const paymentStatus = textOf(reply.paymentStatus);
    return {
        ok: true,
        info: {
            orderId: orderId,
            // 已與訂單紀錄比對相符的收件信箱；通知信只寄到這裡
            email: email,
            customerName: textOf(reply.customerName),
            items: Array.isArray(reply.items) ? reply.items : [],
            paymentMethod: textOf(reply.paymentMethod),
            paymentStatus: paymentStatus,
            orderStatus: textOf(reply.orderStatus),
            paid: reply.paid === true && paymentStatus === 'paid',
            totalAmount: reply.totalAmount,
            refunds: Array.isArray(reply.refunds) ? reply.refunds : [],
            transactionId: textOf(reply.transactionId),
            paidAt: textOf(reply.paidAt),
            test: reply.test === true,
            logistics: readLogisticsRecord(reply.logistics)
        }
    };
}

// 官網後端送出的系統提醒會附上一次性的查證碼；官網確認「剛剛送出過這則提醒」才算是真的
function isGenuineAlert(alertToken) {
    if (typeof alertToken !== 'string' || !UUID_FORMAT.test(alertToken)) return false;
    const answer = askVerifyApi({ alertToken: alertToken });
    return answer.ok && answer.reply.alertVerified === true;
}

const NEW_ORDER_LABEL = '新訂單';

// 查證不過時告訴管理員該怎麼做。
// 新訂單通知有可能是真的（例如客人用舊分頁送出，通知裡沒有憑證），所以請管理員依編號查一次。
function unverifiedAdvice(reason, isNewOrder) {
    if (reason === 'unreachable' || reason === 'bad_response') {
        return '官網暫時連不上或尚未部署新版，請到後台確認這筆訂單，必要時手動通知客人。';
    }
    if (isNewOrder) {
        return '請到後台「訂單管理」查這個編號。查得到：客人沒有收到確認信，請用訂單上的聯絡方式聯繫；查不到：這是偽造的通知，可以忽略。';
    }
    if (reason === 'state_mismatch') {
        return '可能是偽造或過期的通知，已略過。訂單的實際狀態請以後台為準。';
    }
    return '可能是偽造的通知，已略過。訂單的實際狀態請以後台為準。';
}

function buildUnverifiedAlertText(label, data, problem, claimLine) {
    const orderId = ORDER_ID_FORMAT.test(textOf(data && data.orderId)) ? data.orderId : '';
    return '⚠️ 「' + label + '」通知無法查證，沒有寄信給客人\n'
        + '訂單：' + (orderId || '（通知中的訂單編號格式不符）') + '\n'
        + (claimLine ? claimLine + '\n' : '')
        + '原因：' + problem.detail + '\n'
        + '處理方式：' + unverifiedAdvice(problem.reason, label === NEW_ORDER_LABEL && orderId !== '');
}

// 查證不過：不寄信給客人，只用 LINE 文字提醒管理員
function reportUnverifiedNotification(token, userId, label, data, problem, claimLine) {
    // 只記錄原因，不記錄通知內容：裡面可能有訂單憑證與客人的個資
    console.error('Unverified Notification:', label, problem.reason, problem.detail);
    const slot = takeHourlySlot('unverified', ALERT_LIMIT_PER_HOUR);
    if (slot === 'muted') return;
    tryStep('Unverified Alert Error:', function () {
        pushAdminText(token, userId, buildUnverifiedAlertText(label, data, problem, claimLine)
            + (slot === 'last' ? alertPausedText(ALERT_LIMIT_PER_HOUR) : ''));
    });
}

const PAYMENT_STATUS_TEXT = {
    pending: '待付款',
    paid: '已付款',
    failed: '付款失敗',
    refunded: '已退款',
    partial_refunded: '已部分退款'
};

function paymentStatusText(status) {
    return Object.prototype.hasOwnProperty.call(PAYMENT_STATUS_TEXT, status)
        ? PAYMENT_STATUS_TEXT[status]
        : (clipText(status, 30) || '不明');
}

/**
 * 退款通知的金額與類型。
 * 金額必須是官網記錄過的退款之一（info.refunds），否則回傳 null（視為未查證）。
 * 「已全數退還」必須通知與官網的訂單紀錄都這麼說；兩者不一致時一律當成部分退款，不對客人多說。
 */
function resolveRefund(data, info) {
    const amount = data.refundAmount;
    if (info.refunds.indexOf(amount) === -1) return null;
    const settled = data.isFull === true && info.paymentStatus === 'refunded';
    // 信用卡可以分次退款：最後一次退完時 isFull 為 true，但這次的金額小於訂單金額
    const kind = !settled ? 'partial' : (amount === info.totalAmount ? 'full' : 'final');
    return { amount: amount, kind: kind, cancelled: settled && info.orderStatus === 'cancelled' };
}

const REFUND_KIND_TEXT = { full: '全額退款', partial: '部分退款', final: '退款' };

// 這張訂單現在的付款狀態：
// 'payable' 等待付款｜'free' 應付 0 元｜'paid' 已付清｜'closed' 已取消、已退款等，不需要再付款
function resolvePaymentState(info) {
    if (info.paid) return 'paid';
    const unpaid = info.paymentStatus === 'pending' || info.paymentStatus === 'failed';
    if (!unpaid || info.orderStatus !== 'pending') return 'closed';
    return info.totalAmount === 0 ? 'free' : 'payable';
}

const PAYMENT_P_STYLE = 'margin: 5px 0; font-size: 14px;';

function paymentParagraph(html) {
    return '<p style="' + PAYMENT_P_STYLE + '">' + html + '</p>';
}

// 等待付款的訂單：依付款方式說明下一步。
// 只有 bankInfo.ok === true 才會出現帳號；其餘情況一律不顯示任何帳號。
// 只有 cardPayUrl 有值（已向官網查證、訂單尚未付款）才會出現「前往付款」按鈕。
// 線上付款（LINE Pay、信用卡）在這封信寄出時還沒有完成，內容不可寫成已收到款項。
function payableStepsHtml(order, bankInfo, cardPayUrl) {
    if (order.paymentMethod === 'line_pay') {
        return paymentParagraph('您選擇以 <b>LINE Pay</b> 付款。付款成功後，系統會另外寄出「付款成功」通知信。')
            + paymentParagraph('若付款尚未完成或過程遇到問題，請點擊下方按鈕透過官方 LINE 與我們聯繫。');
    }
    if (order.paymentMethod === 'credit_card') {
        return paymentParagraph('付款方式：<b>' + escapeHtml(describePaymentMethod('credit_card').fullLabel) + '</b>')
            + paymentParagraph('請在綠界科技的付款頁面完成刷卡。付款成功後，我們才會確認訂單並開始製作，系統也會另外寄出「付款成功」通知信。')
            + (cardPayUrl
                ? '<div style="text-align: center; margin: 18px 0 8px;">'
                    + '<a href="' + escapeHtml(cardPayUrl) + '" style="display: inline-block; background: #EA580C; color: white !important; padding: 12px 28px; text-decoration: none; border-radius: 5px; font-weight: bold; font-size: 16px;">前往付款</a>'
                    + '</div>'
                    + '<p style="margin: 5px 0; font-size: 13px; color: #555;">付款頁面已關閉或付款沒有成功時，可以點上方按鈕重新前往付款；已經完成付款的訂單請勿重複付款。</p>'
                : '')
            + paymentParagraph('若付款過程遇到問題，請點擊下方按鈕透過官方 LINE 與我們聯繫。');
    }
    if (order.paymentMethod !== 'bank_transfer') {
        return paymentParagraph('我們已收到您的訂單。付款與後續流程若有任何疑問，請點擊下方按鈕透過官方 LINE 與我們聯繫。');
    }

    const lastStep = '2. 匯款後，請點擊下方按鈕加入官方 LINE，告知我們<b>「訂單編號」</b>與<b>「匯款帳號末五碼」</b>以完成對帳。';
    if (!bankInfo || bankInfo.ok !== true) {
        return paymentParagraph('1. 匯款帳號請至<b>下單完成頁面</b>查看；若頁面已關閉，請點擊下方按鈕加入官方 LINE 並提供訂單編號 <b>'
                + htmlText(order.orderId, ORDER_ID_TEXT_MAX) + '</b>，我們會立即提供匯款資訊。')
            + paymentParagraph(lastStep);
    }
    const labelStyle = 'padding: 3px 14px 3px 0; color: #555; white-space: nowrap;';
    const accountRow = function (label, valueHtml) {
        return '<tr><td style="' + labelStyle + '">' + label + '</td><td style="padding: 3px 0;">' + valueHtml + '</td></tr>';
    };
    return paymentParagraph('1. 請將款項匯至以下帳戶：')
        + '<table style="margin: 6px 0 10px 18px; font-size: 14px; border-collapse: collapse;">'
        + accountRow('銀行', '<b>' + escapeHtml(bankInfo.bank) + '</b>')
        + accountRow('帳號', '<b style="font-family: monospace; font-size: 16px;">' + escapeHtml(bankInfo.account) + '</b>')
        + (bankInfo.accountName ? accountRow('戶名', '<b>' + escapeHtml(bankInfo.accountName) + '</b>') : '')
        + '</table>'
        + paymentParagraph(lastStep);
}

// --- HELPER: 訂單確認信的「付款與確認」區塊 ---
function buildPaymentSectionHtml(order, bankInfo, cardPayUrl) {
    const askLine = '若有任何疑問，請點擊下方按鈕透過官方 LINE 與我們聯繫。';
    let title = '付款與確認';
    let inner;
    if (order.paymentState === 'free') {
        inner = paymentParagraph('這張訂單的應付金額是 <b>0 元，不需要付款</b>。我們確認訂單內容後就會開始處理。') + paymentParagraph(askLine);
    } else if (order.paymentState === 'paid') {
        inner = paymentParagraph('這張訂單已經完成付款，<b>請勿重複付款</b>。') + paymentParagraph(askLine);
    } else if (order.paymentState === 'closed') {
        inner = paymentParagraph('這張訂單目前不需要付款。') + paymentParagraph(askLine);
    } else {
        title = '下一步：付款與確認';
        inner = payableStepsHtml(order, bankInfo, cardPayUrl);
    }

    return '<div style="background: #f0f7ff; border: 1px solid #cce4ff; padding: 15px; border-radius: 5px; margin-top: 30px;">'
        + '<h4 style="margin: 0 0 10px; color: #004488;">🛒 ' + title + '</h4>'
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

        // --- CASE 1: SYSTEM ALERT (Low Stock／金流異常) ---
        // 官網後端送出的提醒（金流、退款、建單異常）會附上查證碼，向官網確認過才當成真的；
        // 其他一律視為來路不明（庫存警報由網頁送出，也屬於這一類）：另外計數、附上警語、網址不可點。
        // 金流異常在官網另有紀錄（後台「通知失敗與異常記錄」），這裡沒推送也不會遺失。
        if (data.type === 'system_alert') {
            const genuine = isGenuineAlert(data.alertToken);
            const limit = genuine ? SITE_ALERT_LIMIT_PER_HOUR : ALERT_LIMIT_PER_HOUR;
            const slot = takeHourlySlot(genuine ? 'site_alert' : 'system_alert', limit);
            if (slot === 'muted') return replyJson({ status: 'undelivered', type: 'alert', reason: 'throttled' });
            let message = lineMultiline(data.message, SYSTEM_ALERT_TEXT_MAX, '（系統通知沒有內容）');
            // 拆開網址會讓文字變長，要再截斷一次，警語才不會被擠出 LINE 的字數上限
            if (!genuine) message = clipText(unlinkText(message), SYSTEM_ALERT_TEXT_MAX, true) + ANONYMOUS_ALERT_FOOTER;
            pushAdminText(CHANNEL_TOKEN, USER_ID, message + (slot === 'last' ? alertPausedText(limit) : ''), genuine);
            return replyJson({ status: 'success', type: 'alert' });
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
            const notified = tryStep("Quote Line Error:", function () {
                pushAdminFlex(CHANNEL_TOKEN, USER_ID, createQuoteFlexMessage(data),
                    '新詢價單 ' + lineText(data.quote_id, ORDER_ID_TEXT_MAX) + '\n（通知內容無法以卡片顯示，請到後台查看詢價內容）');
            });
            return replyJson(notified
                ? { status: 'success', id: data.quote_id }
                : { status: 'undelivered', type: 'custom_quote', id: data.quote_id, reason: 'owner_alert_failed' });
        }

        // --- CASE 3: CUSTOMER INQUIRY (網頁客服詢問) ---
        if (data.type === 'inquiry') {
            const notified = tryStep("Inquiry Line Error:", function () {
                pushAdminFlex(CHANNEL_TOKEN, USER_ID, createInquiryFlexMessage(data), buildInquiryFallbackText(data));
            });
            return replyJson(notified
                ? { status: 'success', type: 'inquiry' }
                : { status: 'undelivered', type: 'inquiry', reason: 'owner_alert_failed' });
        }

        // --- CASE 4: PAYMENT CONFIRMED（LINE Pay／信用卡）---
        if (data.type === 'payment_confirmed') {
            // 先向官網查證：訂單存在、憑證正確、收件信箱相符，而且官網的紀錄確實是「已付款」
            const check = verifyOrderWithSite(data);
            let problem = check.ok ? null : check;
            if (!problem && check.info.paid !== true) {
                problem = {
                    reason: 'state_mismatch',
                    detail: '官網的訂單紀錄顯示這筆訂單目前不是「已付款」（付款狀態：' + paymentStatusText(check.info.paymentStatus) + '）'
                };
            }

            if (problem) {
                reportUnverifiedNotification(CHANNEL_TOKEN, USER_ID, '付款成功', data, problem);
                return replyJson({ status: 'undelivered', type: 'payment_confirmed', id: data.orderId, reason: 'unverified' });
            }
            const info = check.info;
            if (!claimDelivery('paid:' + info.orderId + ':' + info.transactionId)) {
                return replyJson(deliveryReply('payment_confirmed', info.orderId, true, true));
            }

            // 1. Email to customer (付款成功通知信，只寄到已查證的信箱)
            const mailed = tryStep("PaymentConfirmed Email Error:", function () {
                sendPaymentConfirmedEmail(info);
            });

            // 2. Flex to admin (付款成功通知)
            const notified = tryStep("PaymentConfirmed Line Error:", function () {
                pushAdminFlex(CHANNEL_TOKEN, USER_ID, createPaymentConfirmedFlex(data, info),
                    (info.test ? '【測試】' : '') + '✅ 付款成功 ' + info.orderId + ' $' + info.totalAmount
                    + '\n（通知內容無法以卡片顯示，請到後台查看這筆訂單）', true);
            });

            if (!mailed) warnCustomerMailFailed(CHANNEL_TOKEN, USER_ID, '付款成功', info.orderId);
            return replyJson(deliveryReply('payment_confirmed', info.orderId, mailed, notified));
        }

        // --- CASE 5: PAYMENT REFUNDED（LINE Pay／信用卡）---
        if (data.type === 'payment_refunded') {
            // 先向官網查證：官網的紀錄必須是已退款／已部分退款，退款金額也必須合理
            const check = verifyOrderWithSite(data);
            let problem = check.ok ? null : check;
            let refund = null;
            if (!problem) {
                const paymentStatus = check.info.paymentStatus;
                if (paymentStatus !== 'refunded' && paymentStatus !== 'partial_refunded') {
                    problem = {
                        reason: 'state_mismatch',
                        detail: '官網的訂單紀錄顯示這筆訂單沒有退款（付款狀態：' + paymentStatusText(paymentStatus) + '）'
                    };
                } else {
                    refund = resolveRefund(data, check.info);
                    if (!refund) {
                        problem = {
                            reason: 'state_mismatch',
                            detail: '通知中的退款金額與官網的退款紀錄不符'
                        };
                    }
                }
            }

            if (problem) {
                reportUnverifiedNotification(CHANNEL_TOKEN, USER_ID, '退款', data, problem);
                return replyJson({ status: 'undelivered', type: 'payment_refunded', id: data.orderId, reason: 'unverified' });
            }
            const info = check.info;
            // 分次退款時金額可能相同，所以連「這是第幾次退款」一起比對
            if (!claimDelivery('refund:' + info.orderId + ':' + info.refunds.length + ':' + refund.amount)) {
                return replyJson(deliveryReply('payment_refunded', info.orderId, true, true));
            }

            // 1. Email to customer (退款通知，只寄到已查證的信箱)
            const mailed = tryStep("PaymentRefunded Email Error:", function () {
                sendPaymentRefundedEmail(data, info, refund);
            });

            // 2. Flex to admin (退款通知)
            const notified = tryStep("PaymentRefunded Line Error:", function () {
                pushAdminFlex(CHANNEL_TOKEN, USER_ID, createPaymentRefundedFlex(data, info, refund),
                    (info.test ? '【測試】' : '') + '🔁 ' + REFUND_KIND_TEXT[refund.kind] + ' ' + info.orderId + ' $' + refund.amount
                    + '\n（通知內容無法以卡片顯示，請到後台查看這筆訂單）', true);
            });

            if (!mailed) warnCustomerMailFailed(CHANNEL_TOKEN, USER_ID, '退款', info.orderId);
            return replyJson(deliveryReply('payment_refunded', info.orderId, mailed, notified));
        }

        // --- CASE 6: ECPAY 物流狀態變更 ---
        if (data.type === 'logistics_status') {
            // 先向官網查證這筆訂單與收件信箱；查證不過就不寄信，也不發正常的物流通知
            const check = verifyOrderWithSite(data);
            let problem = check.ok ? null : check;
            if (!problem && !check.info.logistics) {
                problem = { reason: 'state_mismatch', detail: '官網的訂單紀錄沒有物流狀態' };
            }
            if (problem) {
                const claimed = classifyLogisticsStatus(data.subType, data.rtnCode);
                reportUnverifiedNotification(CHANNEL_TOKEN, USER_ID, '物流狀態', data, problem,
                    '通知自報的狀態：' + lineText(claimed.brand, 40) + '／' + lineText(claimed.label, 60) + '（未經查證）');
                return replyJson({ status: 'undelivered', type: 'logistics_status', id: data.orderId, milestone: claimed.key, reason: 'unverified' });
            }
            // 狀態、門市、託運單號一律採用官網的訂單紀錄
            const info = check.info;
            const shipment = info.logistics;
            const milestone = classifyLogisticsStatus(shipment.subType, shipment.status);
            if (!claimDelivery('logistics:' + info.orderId + ':' + shipment.status + ':' + shipment.statusAt)) {
                return replyJson(Object.assign(deliveryReply('logistics_status', info.orderId, true, true), { milestone: milestone.key }));
            }

            // 1. Admin Flex（不論里程碑都通知）
            const notified = tryStep("LogisticsStatus Line Error:", function () {
                pushAdminFlex(CHANNEL_TOKEN, USER_ID, createLogisticsStatusFlex(data, info, milestone),
                    milestone.emoji + ' [物流] ' + lineText(milestone.label, 60) + ' ' + info.orderId
                    + '\n（通知內容無法以卡片顯示，請到後台查看這筆訂單）', true);
            });

            // 2. Customer Email — 僅在關鍵里程碑（已寄出 / 到店待取 / 已送達）發送，只寄到已查證的信箱。
            // 同一個里程碑有好幾個代碼（例如門市寄件、物流中心驗收都算「已寄件」），里程碑沒變就不重複寄信
            const SHOULD_EMAIL = { shipped: true, arrived: true, delivered: true };
            const isNewStep = classifyLogisticsStatus(shipment.subType, data.prevRtnCode).key !== milestone.key;
            const mailed = !isNewStep || SHOULD_EMAIL[milestone.key] !== true || tryStep("LogisticsStatus Email Error:", function () {
                sendLogisticsStatusEmail(info, milestone);
            });

            if (!mailed) warnCustomerMailFailed(CHANNEL_TOKEN, USER_ID, '物流狀態：' + lineText(milestone.label, 60), info.orderId);
            return replyJson(Object.assign(deliveryReply('logistics_status', info.orderId, mailed, notified), { milestone: milestone.key }));
        }

        // --- CASE 7: COURSE REGISTRATION (創客世界課程報名) ---
        if (data.type === 'registration') {
            // 這個 webhook 是公開網址，通知內容不可信：先限制欄位長度，收件信箱只接受單一地址
            const reg = normalizeRegistration(data);

            // 1. Admin LINE Flex 通知（主要：與訂單/詢問同一個管理員通知管道）
            const pushed = tryStep("Registration Line Error:", function () {
                sendLineMessagingApi(CHANNEL_TOKEN, USER_ID, [createRegistrationFlex(reg)]);
            });

            // 2. Admin Email 通知（備援：LINE 沒看到也會有一封信）
            const adminMailed = tryStep("Registration Admin Email Error:", function () {
                sendRegistrationAdminEmail(reg);
            });

            // 3. 家長報名確認信（若有留 email；不需要可刪除此區塊）
            if (reg.email) {
                try {
                    sendRegistrationConfirmEmail(reg);
                } catch (err) {
                    console.error("Registration Confirm Email Error:", err);
                }
            }

            return replyJson(pushed || adminMailed
                ? { status: 'success', type: 'registration' }
                : { status: 'undelivered', type: 'registration', reason: 'owner_alert_failed' });
        }

        // 無法辨識的通知種類（例如官網已新增、這份腳本還沒更新）：不可當成新訂單，否則會寄出內容錯誤的訂單確認信
        if (data.type) {
            console.error('Unknown Notification Type:', clipText(data.type, 40));
            return replyJson({ status: 'error', message: '無法辨識的通知種類' });
        }

        // --- CASE 8: NEW ORDER (fallback，無 type 欄位) ---
        return replyJson(handleNewOrder(CHANNEL_TOKEN, USER_ID, data));

    } catch (error) {
        console.error("Error in doPost:", error);
        // 這是公開網址：不把內部錯誤的內容回給呼叫者，細節請看 Apps Script 的執行紀錄
        return replyJson({ status: 'error', message: '通知處理失敗' });
    }
}

function replyJson(body) {
    return ContentService.createTextOutput(JSON.stringify(body));
}

// ============================================================
// 新訂單：訂單確認信與管理員的新訂單通知
// ============================================================

/**
 * 這則通知由客人的瀏覽器送出，任何人都能仿造，所以先向官網查證，再依結果處理：
 * - 查證通過：商品、金額、付款方式、姓名、收件信箱一律採用官網的訂單紀錄；
 * - 官網沒有這筆訂單、或收件信箱不符：不寄信，只提醒管理員；
 * - 官網連不上：訂單可能是真的，所以寄一封只有訂單編號與固定文字的確認信，
 *   並把通知自報的內容標示「未經查證」推給管理員。
 */
function handleNewOrder(token, userId, data) {
    const check = verifyOrderWithSite(data);
    if (check.ok) return deliverVerifiedOrder(token, userId, data, check.info);
    if (check.reason === 'unreachable' || check.reason === 'bad_response') {
        return deliverUnconfirmedOrder(token, userId, data, check);
    }
    reportUnverifiedNotification(token, userId, NEW_ORDER_LABEL, data, check);
    return { status: 'undelivered', type: 'new_order', id: data.orderId, reason: 'unverified' };
}

function deliverVerifiedOrder(token, userId, data, info) {
    if (!claimDelivery('order:' + info.orderId)) return deliveryReply('new_order', info.orderId, true, true);

    const order = {
        orderId: info.orderId,
        verified: true,
        customerName: info.customerName,
        items: info.items,
        totalAmount: info.totalAmount,
        paymentMethod: resolvePaymentMethod(info),
        paymentState: resolvePaymentState(info),
        // 電話、地址、配送方式只有這則通知裡有（官網查證時不回傳這些個資），只給管理員參考
        contact: customerOf(data)
    };
    const payable = order.paymentState === 'payable';
    const bankInfo = payable && order.paymentMethod === 'bank_transfer'
        ? fetchBankTransferInfo({ orderId: info.orderId, receipt: data.receipt, customer: { email: info.email } })
        : null;
    const cardPayUrl = payable && order.paymentMethod === 'credit_card' ? bcsCardPaymentUrl(info.orderId, data.receipt) : '';

    const mailed = tryStep("Email Error:", function () {
        sendCustomerEmail(order, info.email, bankInfo, cardPayUrl, MAIL_RESERVE_ORDER);
    });
    const notified = tryStep("Line Error:", function () {
        pushAdminFlex(token, userId, createFlexReceipt(order, []),
            '新訂單 ' + order.orderId + ' $' + order.totalAmount + '\n（通知內容無法以卡片顯示，請到後台查看訂單明細）');
    });

    // 確認信沒寄出／沒附上匯款帳號 → 提醒管理員主動處理，避免客人不知道下一步
    let mailProblem = '';
    if (!mailed) {
        mailProblem = '的確認信「沒有寄出」\n'
            + '原因：寄信失敗（常見原因是 Google 帳號當天的寄信額度快用完，剩下的額度保留給付款與退款通知）\n'
            + '請到後台核對這筆訂單，並主動聯繫客人' + (bankInfo ? '、提供匯款資訊。' : '。');
    } else if (bankInfo && bankInfo.ok !== true) {
        console.error("Bank Info Unavailable:", order.orderId, bankInfo.code, bankInfo.reason);
        mailProblem = '的確認信「沒有附上匯款帳號」\n'
            + '原因：' + clipText(bankInfo.reason, 300) + '\n'
            + '信中已改為引導客人回下單完成頁／官方 LINE 索取，請主動提供匯款資訊。';
    }
    if (mailProblem) {
        tryStep("Order Mail Alert Error:", function () {
            pushAdminText(token, userId, '⚠️ 訂單 ' + order.orderId + ' ' + mailProblem);
        });
    }

    return deliveryReply('new_order', order.orderId, mailed, notified);
}

// 官網連不上時無從分辨真假，所以信件不含任何通知自報的內容，並限制每小時處理的筆數
function deliverUnconfirmedOrder(token, userId, data, problem) {
    console.error('Order Not Confirmed:', problem.reason, problem.detail);
    const reply = { status: 'undelivered', type: 'new_order', id: data.orderId, reason: 'unverified' };
    if (!claimDelivery('unconfirmed:' + data.orderId)) return reply;
    const slot = takeHourlySlot('unconfirmed_order', ALERT_LIMIT_PER_HOUR);
    if (slot === 'muted') return reply;

    const paymentMethod = resolvePaymentMethod(data);
    const mailed = tryStep("Email Error:", function () {
        sendCustomerEmail({
            orderId: data.orderId, verified: false, customerName: '', items: [], totalAmount: null,
            paymentMethod: paymentMethod, paymentState: 'payable'
        }, normalizeCustomerEmail(customerOf(data).email), null, '', MAIL_RESERVE_ANONYMOUS);
    });

    const warning = '⚠️ 未經查證：' + problem.detail + '。以下是通知自報的內容，請以後台「訂單管理」為準。\n'
        + (mailed ? '寄給客人的確認信沒有附上明細與匯款帳號，請主動聯繫客人。' : '確認信沒有寄出，請主動聯繫客人。');
    tryStep("Line Error:", function () {
        pushAdminFlex(token, userId, createFlexReceipt({
            orderId: data.orderId, verified: false, customerName: customerOf(data).name, items: data.items, totalAmount: data.totalAmount,
            paymentMethod: paymentMethod, paymentState: 'payable', contact: customerOf(data)
        }, [warning, slot === 'last' ? alertPausedText(ALERT_LIMIT_PER_HOUR) : '']), '新訂單 ' + data.orderId + '\n' + warning);
    });
    return reply;
}

// 執行一個寄信或推播動作：失敗時留下紀錄並回傳 false，不影響後面的動作
function tryStep(errorLabel, action) {
    try {
        action();
        return true;
    } catch (err) {
        console.error(errorLabel, err);
        return false;
    }
}

// 給客人的信、給管理員的通知有任何一個沒送出，就如實回覆官網；官網會記到後台「通知失敗與異常記錄」
function deliveryReply(type, orderId, mailed, notified) {
    if (!mailed) return { status: 'undelivered', type: type, id: orderId, reason: 'mail_failed' };
    if (!notified) return { status: 'undelivered', type: type, id: orderId, reason: 'owner_alert_failed' };
    return { status: 'success', type: type, id: orderId };
}

// 客人的通知信沒有寄出 → 提醒管理員自行通知客人
function warnCustomerMailFailed(token, userId, label, orderId) {
    tryStep('Mail Failure Alert Error:', function () {
        pushAdminText(token, userId,
            '⚠️ 訂單 ' + orderId + ' 的「' + label + '」通知信沒有寄給客人\n'
            + '原因：寄信失敗（常見原因是 Google 帳號當天的寄信額度用完）\n'
            + '處理方式：請以訂單紀錄上的聯絡方式自行通知客人。', true);
    });
}

// ============================================================
// 防止濫用：這個 webhook 是公開網址，任何人都能觸發下列提醒與信件
// ============================================================
// 來路不明的提醒（沒有查證碼的系統提醒、無法查證的通知）每一類每小時最多推送的則數
const ALERT_LIMIT_PER_HOUR = 20;
// 確認是官網後端送出的提醒另外計數，不會被外人灌爆；仍設上限，避免官網異常時把 LINE 的免費則數用完
const SITE_ALERT_LIMIT_PER_HOUR = 60;
const SYSTEM_ALERT_TEXT_MAX = 4500;
const ANONYMOUS_ALERT_FOOTER = '\n\n※ 這則提醒沒有身分驗證，請以後台資料為準；不要直接照內容退款、匯款或打開網址。';

function alertPausedText(limit) {
    return '\n\n⏸ 這一小時的同類提醒已達 ' + limit + ' 則，整點前不再推送。'
        + '其餘內容請到後台「通知失敗與異常記錄」與「訂單管理」查看；若您沒有在做測試，可能有人在濫用通知網址。';
}

/**
 * 取得一次處理名額：'ok' 照常處理、'last' 本小時的最後一次（提醒要附上暫停說明）、'muted' 不處理。
 * 計數服務出問題時照常處理：寧可多推，也不要漏掉。
 */
function takeHourlySlot(kind, limit) {
    try {
        const cache = CacheService.getScriptCache();
        const key = 'alerts:' + kind + ':' + Math.floor(Date.now() / 3600000);
        const used = (Number(cache.get(key)) || 0) + 1;
        if (used > limit) return 'muted';
        cache.put(key, String(used), 3600);
        return used === limit ? 'last' : 'ok';
    } catch (err) {
        console.error('Hourly Limit Error:', err);
        return 'ok';
    }
}

const DELIVERED_TTL_SECONDS = 21600; // 6 小時，CacheService 的上限

/**
 * 同一則通知只處理一次：網路不穩時瀏覽器會重送，也可能有人拿自己的訂單重複送出。
 * 一律在查證通過之後才登記，外人無法先用假通知把真的通知擋掉。
 * @returns {boolean} true＝第一次處理；登記服務出問題時也回傳 true（寧可多寄，也不要漏掉）
 */
function claimDelivery(key) {
    let lock = null;
    try {
        lock = LockService.getScriptLock();
        lock.waitLock(5000);
    } catch (_) {
        lock = null; // 等不到鎖：頂多多寄一次
    }
    try {
        const cache = CacheService.getScriptCache();
        const cacheKey = 'sent:' + clipText(key, 200);
        if (cache.get(cacheKey)) return false;
        cache.put(cacheKey, '1', DELIVERED_TTL_SECONDS);
        return true;
    } catch (err) {
        console.error('Delivery Record Error:', err);
        return true;
    } finally {
        if (lock) lock.releaseLock();
    }
}

// Google 帳號每天能寄的信有限（一般帳號 100 封），任何人都能觸發的信件不可以把額度用光：
// 剩 40 封時停寄沒有查證的信（詢價回覆、課程報名），剩 20 封時停寄訂單確認信（任何人都能下單），
// 最後 20 封留給付款成功、退款與物流通知。
const MAIL_RESERVE_ANONYMOUS = 40;
const MAIL_RESERVE_ORDER = 20;

function sendLimitedMail(mail, reserve) {
    let remaining = Infinity;
    try {
        remaining = MailApp.getRemainingDailyQuota();
    } catch (_) { /* 查不到剩餘額度時照常寄送 */ }
    if (remaining <= reserve) {
        throw new Error('今天的寄信額度剩下 ' + remaining + ' 封，保留給更重要的通知');
    }
    MailApp.sendEmail(mail);
}

// --- HELPER: Send Line Messaging API ---
function sendLineMessagingApi(token, userId, messages) {
    if (!token || !userId) throw new Error('尚未設定指令碼屬性 LINE_CHANNEL_ACCESS_TOKEN 或 LINE_USER_ID');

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

// --- HELPER: 推送 Flex 給管理員；被 LINE 拒收時改送純文字 ---
// Flex 只要有一個欄位不合規（空字串、超過大小上限）整則就會被 LINE 拒收。
// 訂單、付款這類通知不能因此無聲無息，所以改送一則純文字摘要，讓管理員至少知道有這件事。
// verified：這則通知已向官網查證過（備援信件可以動用保留的寄信額度）
function pushAdminFlex(token, userId, flex, fallbackText, verified) {
    try {
        sendLineMessagingApi(token, userId, [flex]);
    } catch (err) {
        console.error('LINE Flex Error:', err);
        pushAdminText(token, userId, fallbackText, verified);
    }
}

// --- HELPER: 推送純文字給管理員；LINE 送不出去時改寄信 ---
// LINE 官方帳號每月的免費推播則數用完、或權杖失效時，LINE 會拒收每一則推播。
// 此時改寄到管理員信箱；兩個管道都失敗才丟例外，由呼叫端決定如何回報。
function pushAdminText(token, userId, text, verified) {
    const content = lineMultiline(text, LINE_TEXT_MAX);
    try {
        sendLineMessagingApi(token, userId, [{ type: 'text', text: content }]);
    } catch (err) {
        console.error('LINE Text Error:', err);
        const to = getAdminEmail();
        if (!to) throw new Error('LINE 推播失敗，也沒有管理員信箱可以改寄');
        const mail = {
            to: to,
            subject: '【BCS 通知】' + clipText(content, 60),
            body: content + '\n\n----------\n'
                + '這則通知原本要推送到 LINE，因為 LINE 沒有接受，所以改寄到這個信箱。\n'
                + '常見原因：LINE 官方帳號本月的免費訊息則數已用完，或 LINE_CHANNEL_ACCESS_TOKEN 已失效。'
        };
        if (verified) MailApp.sendEmail(mail);
        else sendLimitedMail(mail, MAIL_RESERVE_ORDER);
    }
}

// --- HELPER: Flex 的「標籤 + 內容」一列 ---
function flexRow(label, value, valueStyle) {
    return {
        type: "box", layout: "baseline",
        contents: [
            { type: "text", text: label, color: "#555555", size: "sm", flex: 2, wrap: true },
            Object.assign({ type: "text", text: value, color: "#111111", size: "sm", align: "end", flex: 3, wrap: true }, valueStyle || {})
        ]
    };
}

// --- HELPER: 訂單商品的選項與上傳檔（信件與 LINE 共用同一套挑選規則）---
const ITEM_INTERNAL_KEYS = ['productId', 'productName', '_id', 'price', 'quantity', 'image'];

function orderItemsOf(items) {
    return Array.isArray(items)
        ? items.filter(function (item) { return item && typeof item === 'object' && !Array.isArray(item); })
        : [];
}

function orderItemDetails(item) {
    const details = [];
    Object.keys(item).forEach(function (key) {
        if (ITEM_INTERNAL_KEYS.indexOf(key) !== -1) return;
        if (key === 'proofFileLater') return;
        if (key.endsWith('_filename')) return;
        if (item[key + '_filename']) return; // 檔案網址，另外列在檔案行
        if (item[key] === null || item[key] === '' || item[key] === undefined) return;
        details.push({ key: key, value: item[key] });
    });
    return details;
}

function orderItemFiles(item) {
    return Object.keys(item)
        .filter(function (key) { return key.endsWith('_filename') && item[key] && item[key.replace(/_filename$/, '')]; })
        .map(function (key) { return { name: item[key], url: item[key.replace(/_filename$/, '')] }; });
}

function buildOrderItemRowHtml(item) {
    const details = orderItemDetails(item).map(function (detail) {
        return htmlText(detail.key + ': ' + detail.value, ITEM_DETAIL_MAX);
    });

    const fileLines = orderItemFiles(item).map(function (file) {
        const nameHtml = '📎 ' + htmlText(file.name, FILE_NAME_MAX);
        const url = trustedFileUrl(file.url);
        // 不是官網或 Supabase Storage 的 https 網址：只顯示檔名，不做成連結
        return url
            ? '<div style="font-size:12px;margin-top:4px;"><a href="' + escapeHtml(url) + '" style="color:#1d4ed8;">' + nameHtml + '</a></div>'
            : '<div style="font-size:12px;margin-top:4px;color:#555;">' + nameHtml + '</div>';
    }).join('');

    const lateHtml = item.proofFileLater
        ? '<div style="font-size:12px;color:#c2410c;font-weight:bold;margin-top:4px;">⚠️ 稍後上傳（待客戶補件）</div>'
        : '';

    return '<tr style="border-bottom: 1px solid #eee;">'
        + '<td style="padding: 12px 0;">'
        + '<div style="font-weight: bold; color: #333;">' + htmlText(item.productName || item.productId, PRODUCT_NAME_MAX) + '</div>'
        + '<div style="font-size: 12px; color: #888;">' + details.join(' | ') + '</div>'
        + fileLines
        + lateHtml
        + '</td>'
        + '<td style="padding: 12px 0; text-align: right; color: #555;">x ' + htmlText(item.quantity, 10) + '</td>'
        + '</tr>';
}

// 一封信的內容上限是 200 KB，超過就整封寄不出去；團體訂製可能有上百筆品項，所以明細有總長度上限。
// 中文一個字佔 3 個位元組，6 萬個字元最多 180 KB。
const MAIL_ITEMS_HTML_MAX = 60000;

// --- HELPER: 信件中的訂單明細列（訂單確認信、付款成功信共用）---
function buildOrderItemsHtml(items) {
    const list = orderItemsOf(items);
    let html = '';
    for (let i = 0; i < list.length; i++) {
        const row = buildOrderItemRowHtml(list[i]);
        if (html.length + row.length > MAIL_ITEMS_HTML_MAX) {
            return html + '<tr><td colspan="2" style="padding: 12px 0; font-size: 13px; color: #888;">…另有 '
                + (list.length - i) + ' 項商品沒有列在信中，總金額已包含全部商品。</td></tr>';
        }
        html += row;
    }
    return html;
}

// --- HELPER: LINE Flex 中的訂單明細列 ---
function buildFlexItemRows(items) {
    const list = orderItemsOf(items);
    const rows = list.slice(0, FLEX_MAX_ITEMS).map(function (item) {
        const detailText = clipText(orderItemDetails(item).map(function (detail) {
            return clipText(detail.value, 120);
        }).join(' / '), 300);

        // 檔案行
        const files = orderItemFiles(item);
        const fileRows = files.slice(0, FLEX_MAX_FILES_PER_ITEM).map(function (file) {
            const url = trustedFileUrl(file.url);
            const text = '📎 ' + lineText(file.name, 60, '檔案')
                + (url && url.length <= 300 ? ' → ' + url : '（連結未顯示，請到後台查看）');
            return { type: "text", text: text, size: "xs", color: "#1d4ed8", wrap: true, margin: "xs" };
        });
        if (files.length > FLEX_MAX_FILES_PER_ITEM) {
            fileRows.push({ type: "text", text: '…另有 ' + (files.length - FLEX_MAX_FILES_PER_ITEM) + ' 個檔案，請到後台查看', size: "xs", color: "#aaaaaa", wrap: true, margin: "xs" });
        }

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
                        { type: "text", text: lineText(item.productName || item.productId, 80, '（未命名商品）'), weight: "bold", size: "sm", color: "#333333", flex: 4, wrap: true },
                        { type: "text", text: 'x' + lineText(item.quantity, 10, '?'), size: "sm", color: "#666666", align: "end", flex: 1 }
                    ]
                },
                detailText ? { type: "text", text: detailText, size: "xs", color: "#aaaaaa", wrap: true, margin: "xs" } : null
            ].concat(fileRows, [lateRow]).filter(Boolean)
        };
    });

    if (list.length > FLEX_MAX_ITEMS) {
        rows.push({ type: "text", text: '…另有 ' + (list.length - FLEX_MAX_ITEMS) + ' 項商品，完整明細請看後台訂單', size: "xs", color: "#aaaaaa", wrap: true, margin: "lg" });
    }
    if (rows.length === 0) {
        rows.push({ type: "text", text: '（通知內容沒有商品明細）', size: "xs", color: "#aaaaaa", wrap: true });
    }
    return rows;
}

const SHIPPING_TEXT = { store: '超商店到店', tcat: '黑貓宅配', post: '中華郵政', pickup: '自取' };
const PROOF_TEXT = { yes: '需要對稿，請先傳設計稿給客人確認', no: '不需對稿' };

function lookupText(table, key) {
    return typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : '';
}

// 新訂單通知上的付款說明。線上付款在這個時間點通常還沒完成，要讓管理員一眼看出「先不要開始製作」。
function newOrderPaymentRows(order) {
    const method = describePaymentMethod(order.paymentMethod);
    const isOnline = method.key === 'credit_card' || method.key === 'line_pay';
    const note = {
        payable: isOnline ? '尚未付款；付款成功後才確認製作，屆時另有「付款成功」通知' : '',
        free: '應付金額 0 元，客人不需要付款；製作前請先到後台按「核對金額」確認',
        paid: '已完成付款',
        closed: '訂單狀態已經變更（可能已取消或退款），請以後台為準'
    }[order.paymentState];
    return [
        method.fullLabel ? { type: "text", text: '付款方式：' + method.fullLabel, size: "sm", color: "#555555", wrap: true } : null,
        note ? { type: "text", text: note, size: "xs", color: "#c2410c", wrap: true } : null
    ].filter(Boolean);
}

// 新訂單通知上的客人與配送資料
function newOrderContactRows(order) {
    const contact = order.contact;
    const shipping = contact.shippingMethod;
    const joined = function (values) {
        return values.map(function (value) { return clipText(value, 60); }).filter(Boolean).join(' ');
    };
    const store = shipping === 'store' ? joined([lookupText(LOGISTICS_BRAND_TEXT, contact.cvsStoreBrand), contact.cvsStoreName]) : '';
    const pickup = shipping === 'pickup' ? joined([contact.pickupDate, contact.pickupTime, contact.pickupLocation]) : '';
    // 超商與自取的地址就是門市，上面已經列出
    const address = store || pickup ? '' : clipText(contact.address, 200);
    const proof = lookupText(PROOF_TEXT, contact.needProof);

    return [
        '客戶: ' + lineText(order.customerName, NAME_MAX),
        '電話: ' + lineText(contact.phone, 30),
        '配送: ' + (lookupText(SHIPPING_TEXT, shipping) || lineText(shipping, 40)),
        store ? '門市: ' + store : '',
        pickup ? '取貨: ' + pickup : '',
        address ? '地址: ' + address : '',
        proof ? '對稿: ' + proof : ''
    ].filter(Boolean).map(function (text) {
        return { type: "text", text: text, size: "sm", color: "#555555", wrap: true };
    });
}

// --- HELPER: Create Flex Message (Receipt Style) ---
// order 由 deliverVerifiedOrder／deliverUnconfirmedOrder 組成；warnings 是要放在最上面的警語。
function createFlexReceipt(order, warnings) {
    const orderIdText = lineText(order.orderId, ORDER_ID_TEXT_MAX);
    const warningRows = warnings.filter(Boolean).map(function (text) {
        return { type: "text", text: lineMultiline(text, 1000), size: "sm", color: "#c2410c", weight: "bold", wrap: true, margin: "md" };
    });

    return {
        type: "flex",
        altText: clipText('新訂單 ' + orderIdText + (order.verified ? '' : '（未經查證）'), LINE_ALT_TEXT_MAX),
        contents: {
            type: "bubble",
            body: {
                type: "box",
                layout: "vertical",
                contents: [
                    { type: "text", text: "NEW ORDER", weight: "bold", color: "#1DB446", size: "sm" },
                    { type: "text", text: "BCS 客製工坊", weight: "bold", size: "xl", margin: "md" },
                    { type: "text", text: 'ID: ' + orderIdText, size: "xs", color: "#aaaaaa", wrap: true }
                ].concat(warningRows, [
                    { type: "separator", margin: "xxl" },
                    {
                        type: "box",
                        layout: "vertical",
                        margin: "xxl",
                        spacing: "sm",
                        contents: buildFlexItemRows(order.items)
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
                                    { type: "text", text: '$' + lineText(order.totalAmount, 20, '?'), color: "#111111", size: "lg", weight: "bold", align: "end" }
                                ]
                            }
                        ].concat(newOrderPaymentRows(order))
                    },
                    { type: "separator", margin: "xxl" },
                    { type: "box", layout: "vertical", margin: "lg", spacing: "sm", contents: newOrderContactRows(order) }
                ])
            }
        }
    };
}

// --- HELPER: Send Professional HTML Email ---
// order.verified 為 false 時（官網連不上）只寫訂單編號與固定文字，不列出商品、金額與姓名。
function sendCustomerEmail(order, recipient, bankInfo, cardPayUrl, mailReserve) {
    const orderIdText = clipText(order.orderId, ORDER_ID_TEXT_MAX);
    const greeting = '親愛的 ' + (htmlText(order.customerName, NAME_MAX) || '客戶') + ' 您好，';
    const intro = order.verified
        ? '感謝您的訂購！我們已經收到您的訂單資料。'
        : '感謝您的訂購！我們已經收到您的下單通知。系統目前暫時讀取不到訂單內容，所以這封信沒有列出商品與金額；我們核對後會再與您聯繫。';
    const detailsHtml = order.verified ? `
          <h3 style="border-bottom: 2px solid #333; padding-bottom: 10px; margin-top: 30px;">訂單明細</h3>
          <table style="width: 100%; border-collapse: collapse;">
            ${buildOrderItemsHtml(order.items)}
            <tr>
              <td style="padding: 15px 0; font-weight: bold; font-size: 18px;">總金額</td>
              <td style="padding: 15px 0; text-align: right; font-weight: bold; font-size: 18px; color: #e53e3e;">$${htmlText(order.totalAmount, 20)}</td>
            </tr>
          </table>` : '';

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
          <p style="margin:5px 0 0; opacity: 0.8;">${escapeHtml(orderIdText)}</p>
        </div>

        <div class="content">
          <p>${greeting}</p>
          <p>${intro}</p>
          ${detailsHtml}

          ${buildPaymentSectionHtml(order, bankInfo, cardPayUrl)}

          <div style="text-align:center;margin-top:20px;">
            <a href="${escapeHtml(bcsTrackingUrl(order.orderId))}" style="display:inline-block;background:#EA580C;color:white !important;padding:10px 20px;text-decoration:none;border-radius:5px;font-weight:bold;">📦 查看物流追蹤</a>
            <p style="font-size:12px;color:#888;margin-top:8px;">出貨後可以隨時回到此頁查看物流狀態。</p>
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

    sendLimitedMail({
        to: recipient,
        subject: '【BCS 訂單確認】' + orderIdText + ' - 感謝您的訂購',
        htmlBody: body
    }, mailReserve);
}

// --- HELPER: Create Flex Message for Custom Quotes ---
function createQuoteFlexMessage(quote) {
    const spec = (quote.specifications && typeof quote.specifications === 'object') ? quote.specifications : {};
    const dim = (quote.dimensions && typeof quote.dimensions === 'object') ? quote.dimensions : {};
    const customer = customerOf(quote);
    const quoteIdText = lineText(quote.quote_id, ORDER_ID_TEXT_MAX);
    const isLaser = quote.method === 'laser';
    const specText = isLaser
        ? '需向量服務: ' + (spec.needVectorService ? '是' : '否')
        : '填充: ' + lineText(spec.infill, 40) + ' / 層高: ' + lineText(spec.layerHeight, 40);
    const notes = clipText(quote.notes, 1000, true);
    // LINE 的連結按鈕只接受合規的網址，否則整則訊息會被拒收；也不讓通知夾帶陌生網域的連結
    const fileUrl = trustedFileUrl(quote.file_url);

    const contents = [
        { type: "text", text: "NEW QUOTE REQUEST", weight: "bold", color: "#F59E0B", size: "sm" },
        { type: "text", text: "鍛造工坊詢價", weight: "bold", size: "xl", margin: "md" },
        { type: "text", text: 'ID: ' + quoteIdText, size: "xs", color: "#aaaaaa", wrap: true },
        { type: "separator", margin: "xxl" },
        {
            type: "box", layout: "vertical", margin: "lg", spacing: "sm",
            contents: [
                { type: "text", text: '工法: ' + (isLaser ? '雷射切割/雕刻' : 'FDM 3D列印'), size: "sm", weight: "bold", color: "#333333" },
                { type: "text", text: '材質: ' + lineText(quote.material, 80), size: "sm", color: "#555555", wrap: true },
                { type: "text", text: '規格: ' + specText, size: "sm", color: "#555555", wrap: true },
                { type: "text", text: '尺寸: X:' + lineText(dim.dimX, 20) + ' Y:' + lineText(dim.dimY, 20) + ' Z:' + lineText(dim.dimZ, 20) + ' (mm)', size: "sm", color: "#555555", wrap: true },
                { type: "text", text: '優化需求: ' + (quote.need_optimization ? '需要' : '不需要'), size: "sm", color: quote.need_optimization ? "#E11D48" : "#555555" }
            ]
        },
        { type: "separator", margin: "xxl" },
        {
            type: "box", layout: "vertical", margin: "lg", spacing: "sm",
            contents: [
                { type: "text", text: '客戶: ' + lineText(customer.name, NAME_MAX), size: "sm", color: "#555555", wrap: true },
                { type: "text", text: 'Email: ' + lineText(customer.email, 254), size: "xs", color: "#555555", wrap: true },
                customer.lineId ? { type: "text", text: 'LINE ID: ' + lineText(customer.lineId, 60), size: "sm", color: "#555555", wrap: true } : null,
                notes ? { type: "text", text: '備註: ' + notes, size: "xs", color: "#999999", wrap: true, margin: "md" } : null
            ].filter(Boolean)
        }
    ];

    if (fileUrl) {
        contents.push({
            type: "button",
            style: "primary",
            color: "#D97706",
            margin: "xl",
            action: {
                type: "uri",
                label: "下載設計檔",
                uri: fileUrl
            }
        });
    } else if (quote.file_url) {
        contents.push({ type: "text", text: '⚠️ 設計檔連結不在官網的儲存空間，未提供下載按鈕，請到後台查看', size: "xs", color: "#c2410c", wrap: true, margin: "xl" });
    }

    return {
        type: "flex",
        altText: clipText('新詢價單 ' + quoteIdText, LINE_ALT_TEXT_MAX),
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

// 客服詢問的訊息清單：每則一行，總字數與則數設上限（見 FLEX_INQUIRY_TOTAL_MAX）
function inquiryMessages(inquiry) {
    const raw = (Array.isArray(inquiry.messages) && inquiry.messages.length)
        ? inquiry.messages
        : [inquiry.question || ''];
    const list = [];
    let budget = FLEX_INQUIRY_TOTAL_MAX;
    let omitted = 0;
    for (let i = 0; i < raw.length; i++) {
        if (list.length >= FLEX_INQUIRY_MAX_MESSAGES || budget < 20) {
            omitted = raw.length - i;
            break;
        }
        const text = clipText(raw[i], Math.min(budget, 2000), true);
        if (!text) continue;
        list.push(text);
        budget -= text.length;
    }
    return { list: list, omitted: omitted };
}

// Flex 被 LINE 拒收時的純文字版：詢問沒有其他紀錄，所以內容要一起帶上
function buildInquiryFallbackText(inquiry) {
    const messages = inquiryMessages(inquiry);
    return '[' + lineText(inquiry.brand, 20, '比創空間') + '] 新詢問\n'
        + '📞 ' + lineText(inquiry.contact, 200, '（未留聯絡方式）') + '\n'
        + messages.list.map(function (msg) { return '💬 ' + clipText(msg, 800, true); }).join('\n');
}

// --- HELPER: Create Flex Message for Customer Inquiry ---
function createInquiryFlexMessage(inquiry) {
    const BRAND_COLORS = {
        '販創所':   '#EA580C',
        '鍛造工坊': '#1D4ED8',
        '創客世界': '#16A34A',
        '比創空間': '#111111'
    };
    const brand = lineText(inquiry.brand, 20, '比創空間');
    const brandColor = Object.prototype.hasOwnProperty.call(BRAND_COLORS, brand) ? BRAND_COLORS[brand] : '#111111';

    const timeStr = formatTaipeiTime(inquiry.submitted_at, 'MM/dd HH:mm') || formatTaipeiTime(new Date(), 'MM/dd HH:mm');

    // 客戶可能連續傳多則訊息，每則一行
    const messages = inquiryMessages(inquiry);
    const messageContents = messages.list.map(function (msg) {
        return {
            type: "text",
            text: "💬 " + msg,
            size: "sm",
            color: "#333333",
            wrap: true,
            margin: "sm"
        };
    });
    if (messages.omitted > 0) {
        messageContents.push({ type: "text", text: '…另有 ' + messages.omitted + ' 則訊息未顯示（內容過長），請直接聯絡客人', size: "xs", color: "#c2410c", wrap: true, margin: "sm" });
    }
    if (messageContents.length === 0) {
        messageContents.push({ type: "text", text: '（沒有訊息內容）', size: "sm", color: "#888888", wrap: true, margin: "sm" });
    }

    // 來源頁面：商品頁顯示商品名，其他顯示 path
    const pageLabel = inquiry.product_name
        ? "📦 " + lineText(inquiry.product_name, PRODUCT_NAME_MAX)
        : "📍 " + lineText(inquiry.page_path, 200, '/');

    return {
        type: "flex",
        altText: clipText("[" + brand + "] 新詢問: " + clipText(messages.list[0] || '', 30), LINE_ALT_TEXT_MAX),
        contents: {
            type: "bubble",
            body: {
                type: "box",
                layout: "vertical",
                contents: [
                    { type: "text", text: "NEW INQUIRY", weight: "bold", color: brandColor, size: "sm" },
                    { type: "text", text: brand + " 客服詢問", weight: "bold", size: "lg", margin: "md" },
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
                            { type: "text", text: "📞 " + lineText(inquiry.contact, 200, '（未留聯絡方式）'), size: "md", weight: "bold", color: brandColor, wrap: true },
                            { type: "text", text: timeStr, size: "xs", color: "#aaaaaa", margin: "xs" }
                        ]
                    }
                ]
            }
        }
    };
}

// 詢價編號由官網的詢價頁產生（QT- 加上數字）
const QUOTE_ID_FORMAT = /^QT-\d{1,12}$/;

// --- HELPER: Send Quote Acknowledgment HTML Email ---
function sendQuoteAcknowledgeEmail(quote) {
    const customer = customerOf(quote);
    // 只寄給單一信箱（這個 webhook 是公開網址，不能讓一則通知寄給一串人）
    const recipient = normalizeCustomerEmail(customer.email);
    if (!recipient) return;

    const dim = (quote.dimensions && typeof quote.dimensions === 'object') ? quote.dimensions : {};
    // 詢價無法向官網查證，主旨與標題只放格式正確的編號，不讓外人決定信件的主旨
    const quoteIdText = QUOTE_ID_FORMAT.test(textOf(quote.quote_id)) ? quote.quote_id : '';
    const subject = '【BCS 鍛造工坊】' + (quoteIdText ? quoteIdText + ' - ' : '') + '已收到您的報價需求';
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
          <p style="margin:5px 0 0; opacity: 0.8;">${quoteIdText}</p>
        </div>
        
        <div class="content">
          <p>親愛的 ${htmlText(customer.name, 30) || '客戶'} 您好，</p>
          <p>我們已經收到您的 <strong>${methodStr}</strong> 客製化製造評估需求與設計檔案。</p>
          <p>我們的工程團隊將會針對您提供的檔案進行製造可行性與成本評估。</p>
          
          <div class="box">
            <h4 style="margin: 0 0 10px; color: #D97706;">📝 需求摘要</h4>
            <ul style="margin: 0; padding-left: 20px; color: #555;">
              <li><strong>材質:</strong> ${htmlText(quote.material, 80)}</li>
              <li><strong>最大包絡尺寸 (mm):</strong> X:${htmlText(dim.dimX, 20)}, Y:${htmlText(dim.dimY, 20)}, Z:${htmlText(dim.dimZ, 20)}</li>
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

    sendLimitedMail({
        to: recipient,
        subject: subject,
        htmlBody: body
    }, MAIL_RESERVE_ANONYMOUS);
}

// 信件中的【測試】提示（測試環境的交易沒有真的金流）
function testNoticeHtml(text) {
    return '<div style="background:#fef9c3;border:1px solid #fde047;color:#713f12;padding:12px 15px;border-radius:5px;margin-bottom:16px;font-size:14px;">'
        + '<b>【測試】</b>' + text
        + '</div>';
}

// --- HELPER: Payment Confirmed Email (付款成功通知信；LINE Pay／信用卡) ---
// info 是官網查證後回覆的訂單紀錄；信件的每一項內容都用它，不用通知自報的。
function sendPaymentConfirmedEmail(info) {
    const method = describePaymentMethod(info.paymentMethod);
    const orderIdHtml = escapeHtml(info.orderId);
    const amountHtml = '$' + escapeHtml(info.totalAmount);
    const subject = (info.test ? '【測試】' : '') + '【BCS 付款成功】' + info.orderId + ' - ' + method.paidSubject;

    const itemsHtml = buildOrderItemsHtml(info.items);
    const paidAtStr = formatTaipeiTime(info.paidAt, 'yyyy/MM/dd HH:mm');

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
        + '<h1 style="margin:0;font-size:20px;">' + (info.test ? '【測試】' : '') + '✅ 付款成功</h1>'
        + '<p style="margin:5px 0 0;opacity:0.9;">' + orderIdHtml + '</p>'
        + '</div>'
        + '<div class="content">'
        + (info.test ? testNoticeHtml('這是測試環境的交易，沒有實際扣款。') : '')
        + '<p>親愛的 ' + (htmlText(info.customerName, NAME_MAX) || '客戶') + ' 您好，</p>'
        + (method.fullLabel
            ? '<p>我們已收到您透過 <strong>' + escapeHtml(method.fullLabel) + '</strong> 完成的付款，訂單已進入處理階段。</p>'
            : '<p>我們已收到您的付款，訂單已進入處理階段。</p>')
        + '<div class="info-box">'
        + '<h4 style="margin:0 0 10px;color:#16a34a;">💳 付款資訊</h4>'
        + '<p style="margin:5px 0;font-size:14px;">訂單編號：<b>' + orderIdHtml + '</b></p>'
        + (method.fullLabel ? '<p style="margin:5px 0;font-size:14px;">付款方式：<b>' + escapeHtml(method.fullLabel) + '</b></p>' : '')
        + '<p style="margin:5px 0;font-size:14px;">付款金額：<b>' + amountHtml + '</b></p>'
        + (paidAtStr ? '<p style="margin:5px 0;font-size:14px;">付款時間：<b>' + escapeHtml(paidAtStr) + '</b></p>' : '')
        + (info.transactionId
            ? '<p style="margin:5px 0;font-size:14px;">' + escapeHtml(method.transactionLabel) + '：<b style="font-family:monospace;">' + htmlText(info.transactionId, 64) + '</b></p>'
            : '')
        + '</div>'
        + (itemsHtml
            ? '<h3 style="border-bottom:2px solid #333;padding-bottom:10px;margin-top:30px;">訂單明細</h3>'
              + '<table style="width:100%;border-collapse:collapse;">' + itemsHtml
              + '<tr><td style="padding:15px 0;font-weight:bold;font-size:18px;">總金額</td>'
              + '<td style="padding:15px 0;text-align:right;font-weight:bold;font-size:18px;color:#16a34a;">' + amountHtml + '</td></tr>'
              + '</table>'
            : '')
        + '<div style="text-align:center;margin-top:30px;">'
        + '<a href="' + escapeHtml(bcsTrackingUrl(info.orderId)) + '" style="display:inline-block;background:#EA580C;color:white !important;padding:10px 20px;text-decoration:none;border-radius:5px;font-weight:bold;">📦 查看物流追蹤</a>'
        + '<p style="font-size:12px;color:#888;margin-top:8px;">託運單建立後，狀態會自動更新到追蹤頁。</p>'
        + '</div>'
        + '<p style="margin-top:30px;">我們將盡快為您準備商品。若有任何問題，歡迎 <a href="' + BCS_STORE_LINE_URL + '">LINE 聯繫客服</a>。</p>'
        + '</div>'
        + '<div class="footer"><p>此信件為系統自動發送</p><p>Be Creative Space | 客製化工坊</p></div>'
        + '</div></body></html>';

    MailApp.sendEmail({
        to: info.email,
        subject: subject,
        htmlBody: body
    });
}

// --- HELPER: Payment Confirmed Flex Message (管理員 LINE 通知) ---
function createPaymentConfirmedFlex(data, info) {
    const method = describePaymentMethod(info.paymentMethod);
    const customer = customerOf(data);
    const testTag = info.test ? '【測試】' : '';
    const title = testTag + (method.label ? method.label + ' ' : '') + '付款成功';
    const paidAtStr = formatTaipeiTime(info.paidAt, 'MM/dd HH:mm');

    const customerRows = [
        info.customerName ? { type: "text", text: '客戶: ' + lineText(info.customerName, NAME_MAX), size: "sm", color: "#555555", wrap: true } : null,
        customer.phone ? { type: "text", text: '電話: ' + lineText(customer.phone, 30), size: "sm", color: "#555555", wrap: true } : null
    ].filter(Boolean);

    return {
        type: "flex",
        altText: clipText('✅ ' + title + ' ' + info.orderId + ' $' + info.totalAmount, LINE_ALT_TEXT_MAX),
        contents: {
            type: "bubble",
            body: {
                type: "box",
                layout: "vertical",
                contents: [
                    { type: "text", text: "PAYMENT CONFIRMED", weight: "bold", color: "#00B900", size: "sm" },
                    { type: "text", text: title, weight: "bold", size: "xl", margin: "md", wrap: true },
                    { type: "text", text: 'ID: ' + info.orderId, size: "xs", color: "#aaaaaa", wrap: true },
                    info.test ? { type: "text", text: '測試環境的交易，沒有實際收款，請勿出貨', size: "sm", color: "#c2410c", weight: "bold", wrap: true, margin: "md" } : null,
                    { type: "separator", margin: "xxl" },
                    {
                        type: "box", layout: "vertical", margin: "xxl", spacing: "sm",
                        contents: [
                            {
                                type: "box", layout: "baseline",
                                contents: [
                                    { type: "text", text: "付款金額", color: "#555555", size: "sm" },
                                    { type: "text", text: '$' + info.totalAmount, color: "#00B900", size: "lg", weight: "bold", align: "end" }
                                ]
                            },
                            method.fullLabel ? flexRow("付款方式", method.fullLabel) : null,
                            paidAtStr ? flexRow("付款時間", paidAtStr) : null,
                            info.transactionId ? flexRow(method.transactionLabel, lineText(info.transactionId, 64), { size: "xs" }) : null
                        ].filter(Boolean)
                    },
                    customerRows.length ? { type: "separator", margin: "xxl" } : null,
                    customerRows.length ? { type: "box", layout: "vertical", margin: "lg", spacing: "sm", contents: customerRows } : null
                ].filter(Boolean)
            }
        }
    };
}

// --- HELPER: Payment Refunded Email (退款通知；LINE Pay／信用卡) ---
// info 是官網查證後回覆的訂單紀錄；refund 由 resolveRefund() 依通知與官網紀錄算出。
function sendPaymentRefundedEmail(data, info, refund) {
    const method = describePaymentMethod(info.paymentMethod);
    const orderIdHtml = escapeHtml(info.orderId);
    const kindText = REFUND_KIND_TEXT[refund.kind];
    const testTag = info.test ? '【測試】' : '';
    const subject = testTag + '【BCS ' + kindText + '通知】' + info.orderId;

    // 這句話只描述「這一次」退了什麼，以及錢會怎麼回到客人手上
    const scopeText = refund.kind === 'full' ? '全額' : (refund.kind === 'partial' ? '部分' : '');
    let lead;
    if (method.key === 'credit_card') {
        lead = '我們已為您辦理信用卡' + scopeText + '退款。款項會退回您原本刷卡的那張信用卡；'
            + '實際入帳時間依發卡銀行作業而定，一般約 7–14 個工作天，或列在下一期信用卡帳單上。';
    } else if (method.key === 'line_pay') {
        lead = '我們已為您處理完成 LINE Pay ' + scopeText + '退款，款項將由 LINE Pay 於數個工作日內退回您的原付款方式。';
    } else {
        lead = '我們已為您辦理' + scopeText + '退款。退款方式與入帳時間若有疑問，歡迎透過官方 LINE 與我們聯繫。';
    }

    const typeText = refund.kind === 'full'
        ? '全額退款' + (refund.cancelled ? '（訂單已取消）' : '')
        : (refund.kind === 'partial'
            ? '部分退款'
            : '連同先前的退款，款項已全數退還' + (refund.cancelled ? '（訂單已取消）' : ''));
    const refundIdText = /^[A-Za-z0-9-]{1,40}$/.test(String(data.refundTransactionId || '')) ? String(data.refundTransactionId) : '';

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
        + '<h1 style="margin:0;font-size:20px;">' + testTag + '🔁 ' + kindText + '通知</h1>'
        + '<p style="margin:5px 0 0;opacity:0.9;">' + orderIdHtml + '</p>'
        + '</div>'
        + '<div class="content">'
        + (info.test ? testNoticeHtml('這是測試環境的交易，當初沒有實際扣款，這次也不會有實際的款項退回。') : '')
        + '<p>親愛的 ' + (htmlText(info.customerName, NAME_MAX) || '客戶') + ' 您好，</p>'
        + '<p>' + lead + '</p>'
        + '<div class="info-box">'
        + '<h4 style="margin:0 0 10px;color:#dc2626;">💰 退款資訊</h4>'
        + '<p style="margin:5px 0;font-size:14px;">訂單編號：<b>' + orderIdHtml + '</b></p>'
        + (method.fullLabel ? '<p style="margin:5px 0;font-size:14px;">付款方式：<b>' + escapeHtml(method.fullLabel) + '</b></p>' : '')
        + '<p style="margin:5px 0;font-size:14px;">' + (refund.kind === 'final' ? '本次退款金額' : '退款金額') + '：<b>$' + escapeHtml(refund.amount) + '</b></p>'
        + '<p style="margin:5px 0;font-size:14px;">退款類型：<b>' + typeText + '</b></p>'
        + (refundIdText
            ? '<p style="margin:5px 0;font-size:14px;">退款交易編號：<b style="font-family:monospace;">' + escapeHtml(refundIdText) + '</b></p>'
            : '')
        + '</div>'
        + '<p style="margin-top:30px;">若有任何疑問，歡迎 <a href="' + BCS_STORE_LINE_URL + '">LINE 聯繫客服</a>。</p>'
        + '</div>'
        + '<div class="footer"><p>此信件為系統自動發送</p><p>Be Creative Space | 客製化工坊</p></div>'
        + '</div></body></html>';

    MailApp.sendEmail({
        to: info.email,
        subject: subject,
        htmlBody: body
    });
}

// --- HELPER: Payment Refunded Flex Message (管理員 LINE 通知) ---
function createPaymentRefundedFlex(data, info, refund) {
    const method = describePaymentMethod(info.paymentMethod);
    const kindText = REFUND_KIND_TEXT[refund.kind];
    const title = (info.test ? '【測試】' : '') + (method.label ? method.label + ' ' : '') + kindText;
    const typeText = refund.kind === 'full' ? '全額退款' : (refund.kind === 'partial' ? '部分退款' : '已全數退還（含先前退款）');

    return {
        type: "flex",
        altText: clipText('🔁 ' + title + ' ' + info.orderId + ' $' + refund.amount, LINE_ALT_TEXT_MAX),
        contents: {
            type: "bubble",
            body: {
                type: "box",
                layout: "vertical",
                contents: [
                    { type: "text", text: "PAYMENT REFUNDED", weight: "bold", color: "#dc2626", size: "sm" },
                    { type: "text", text: title, weight: "bold", size: "xl", margin: "md", wrap: true },
                    { type: "text", text: 'ID: ' + info.orderId, size: "xs", color: "#aaaaaa", wrap: true },
                    info.test ? { type: "text", text: '測試環境的交易，沒有實際的款項進出', size: "sm", color: "#c2410c", weight: "bold", wrap: true, margin: "md" } : null,
                    { type: "separator", margin: "xxl" },
                    {
                        type: "box", layout: "vertical", margin: "xxl", spacing: "sm",
                        contents: [
                            {
                                type: "box", layout: "baseline",
                                contents: [
                                    { type: "text", text: "退款金額", color: "#555555", size: "sm" },
                                    { type: "text", text: '$' + refund.amount, color: "#dc2626", size: "lg", weight: "bold", align: "end" }
                                ]
                            },
                            flexRow("退款類型", typeText),
                            method.fullLabel ? flexRow("付款方式", method.fullLabel) : null,
                            data.refundTransactionId ? flexRow("退款編號", lineText(data.refundTransactionId, 64), { size: "xs" }) : null,
                            data.refundedBy ? flexRow("操作者", lineText(data.refundedBy, 100), { size: "xs" }) : null
                        ].filter(Boolean)
                    },
                    info.customerName ? { type: "separator", margin: "xxl" } : null,
                    info.customerName ? {
                        type: "box", layout: "vertical", margin: "lg", spacing: "sm",
                        contents: [
                            { type: "text", text: '客戶: ' + lineText(info.customerName, NAME_MAX), size: "sm", color: "#555555", wrap: true }
                        ]
                    } : null
                ].filter(Boolean)
            }
        }
    };
}

// --- HELPER: 將綠界 RtnCode 對應到語意化里程碑 ---
// 代碼來源：綠界「物流貨態代碼表」（https://developers.ecpay.com.tw/7440.md）。
// 只收「正常配送流程」的代碼；退件、異常、改期等狀態一律回傳 unknown：只通知店主，不寄信給客人。
// 必須與官網 src/lib/logisticsStatus.js 相同（repo 的 logisticsStatus.test.js 會比對），要改請兩邊一起改。
const LOGISTICS_MILESTONE_CODES = {
    cvs: {
        created: ['300', '310', '311', '2001', '2024'],
        shipped: ['2068', '3032', '2030', '3024', '2041', '2027', '2043', '2057', '2058', '2059'],
        arrived: ['2063', '2073', '2098', '3018', '3029'],
        delivered: ['2067', '3022']
    },
    tcat: {
        created: ['300', '310', '311'],
        shipped: ['3001'],
        inTransit: ['3006', '3013', '3014', '3015', '3120'],
        delivered: ['3003']
    },
    post: {
        created: ['300', '310', '311', '320'],
        shipped: ['3301'],
        inTransit: ['3312', '3313'],
        delivered: ['3307', '3308', '3309']
    }
};

const LOGISTICS_MILESTONE_LABELS = {
    cvs: { created: '訂單建立', shipped: '已寄件', arrived: '到店待取', delivered: '已取貨' },
    tcat: { created: '訂單建立', shipped: '已取件', inTransit: '配送中', delivered: '已送達' },
    post: { created: '訂單建立', shipped: '已交寄', inTransit: '投遞中', delivered: '已投遞' }
};

const LOGISTICS_MILESTONE_EMOJI = { created: '🆕', shipped: '📦', inTransit: '🚚', arrived: '🏪', delivered: '✅' };

const LOGISTICS_FAMILY = { UNIMARTC2C: 'cvs', FAMIC2C: 'cvs', HILIFEC2C: 'cvs', OKMARTC2C: 'cvs', TCAT: 'tcat', POST: 'post' };

function classifyLogisticsStatus(subType, rtnCode) {
    const code = clipText(rtnCode, 20);
    const family = typeof subType === 'string' && Object.prototype.hasOwnProperty.call(LOGISTICS_FAMILY, subType)
        ? LOGISTICS_FAMILY[subType] : '';
    const codes = family ? LOGISTICS_MILESTONE_CODES[family] : {};
    const key = Object.keys(codes).filter(function (name) { return codes[name].indexOf(code) !== -1; })[0];
    if (!key) return { key: 'unknown', label: '狀態變更（' + code + '）', emoji: 'ℹ️', brand: brandLabel(subType) };
    return { key: key, label: LOGISTICS_MILESTONE_LABELS[family][key], emoji: LOGISTICS_MILESTONE_EMOJI[key], brand: brandLabel(subType) };
}

const LOGISTICS_BRAND_TEXT = {
    UNIMARTC2C: '7-11 賣貨便',
    FAMIC2C: '全家店到店',
    HILIFEC2C: '萊爾富店到店',
    OKMARTC2C: 'OK 超商店到店',
    TCAT: '黑貓宅急便',
    POST: '中華郵政'
};

function brandLabel(subType) {
    return lookupText(LOGISTICS_BRAND_TEXT, subType) || clipText(subType, 30) || '物流';
}

// --- HELPER: 物流狀態變更 Admin Flex ---
// 物流狀態、門市與託運單號都來自官網的訂單紀錄（info.logistics）；電話只有通知裡有。
function createLogisticsStatusFlex(data, info, milestone) {
    const shipment = info.logistics;
    const customer = customerOf(data);
    const tsStr = formatTaipeiTime(shipment.statusAt, 'MM/dd HH:mm') || formatTaipeiTime(new Date(), 'MM/dd HH:mm');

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
            { type: "text", text: lineText(milestone.brand, 40), color: "#111111", size: "sm", align: "end", flex: 3, wrap: true }
        ]},
        { type: "box", layout: "baseline", contents: [
            { type: "text", text: "狀態", color: "#555555", size: "sm", flex: 2 },
            { type: "text", text: lineText(milestone.label, 60) + '（' + clipText(shipment.message || shipment.status, 100) + '）', color: colorByMilestone, size: "sm", weight: "bold", align: "end", flex: 3, wrap: true }
        ]},
        { type: "box", layout: "baseline", contents: [
            { type: "text", text: "託運單", color: "#555555", size: "sm", flex: 2 },
            { type: "text", text: lineText(shipment.trackingNo, 64), color: "#111111", size: "xs", align: "end", flex: 3, wrap: true }
        ]},
        shipment.storeName ? { type: "box", layout: "baseline", contents: [
            { type: "text", text: "取件門市", color: "#555555", size: "sm", flex: 2 },
            { type: "text", text: lineText(shipment.storeName, 80), color: "#111111", size: "xs", align: "end", flex: 3, wrap: true }
        ]} : null,
        { type: "box", layout: "baseline", contents: [
            { type: "text", text: "更新時間", color: "#555555", size: "sm", flex: 2 },
            { type: "text", text: tsStr, color: "#111111", size: "sm", align: "end", flex: 3 }
        ]},
    ].filter(Boolean);

    const customerRows = [
        info.customerName ? { type: "text", text: '客戶: ' + lineText(info.customerName, NAME_MAX), size: "sm", color: "#555555", wrap: true } : null,
        customer.phone ? { type: "text", text: '電話: ' + lineText(customer.phone, 30), size: "sm", color: "#555555", wrap: true } : null,
    ].filter(Boolean);

    return {
        type: "flex",
        altText: clipText(milestone.emoji + ' [物流] ' + lineText(milestone.label, 60) + ' ' + info.orderId, LINE_ALT_TEXT_MAX),
        contents: {
            type: "bubble",
            body: {
                type: "box", layout: "vertical",
                contents: [
                    { type: "text", text: "LOGISTICS UPDATE", weight: "bold", color: colorByMilestone, size: "sm" },
                    { type: "text", text: milestone.emoji + ' ' + lineText(milestone.label, 60), weight: "bold", size: "xl", margin: "md", wrap: true },
                    { type: "text", text: 'ID: ' + info.orderId, size: "xs", color: "#aaaaaa", wrap: true },
                    { type: "separator", margin: "xxl" },
                    { type: "box", layout: "vertical", margin: "xxl", spacing: "sm", contents: rows },
                    customerRows.length ? { type: "separator", margin: "xxl" } : null,
                    customerRows.length ? { type: "box", layout: "vertical", margin: "lg", spacing: "sm", contents: customerRows } : null,
                ].filter(Boolean)
            }
        }
    };
}

// --- HELPER: 物流里程碑 Email（給客戶）---
// info 是官網查證後回覆的訂單紀錄；信件的每一項內容都用它，不用通知自報的。
function sendLogisticsStatusEmail(info, milestone) {
    const shipment = info.logistics;
    const labelText = clipText(milestone.label, 60);
    const subject = '【BCS 販創所】' + milestone.emoji + ' 訂單 ' + info.orderId + ' ' + labelText;

    const tipByKey = {
        shipped:   '我們已將您的包裹交給物流，請耐心等待。',
        arrived:   '請於 7 天內持身分證件至取件門市領取，逾期將自動退回。',
        delivered: '感謝您的訂購！如商品有任何問題，歡迎透過 LINE 聯繫客服。',
    };
    const tip = Object.prototype.hasOwnProperty.call(tipByKey, milestone.key) ? tipByKey[milestone.key] : '';

    const storeBlock = (milestone.key === 'arrived' && shipment.storeName)
        ? '<div style="background:#fff7ed;border:1px solid #fed7aa;padding:15px;border-radius:5px;margin-top:20px;">'
          + '<h4 style="margin:0 0 10px;color:#c2410c;">🏪 取件門市</h4>'
          + '<p style="margin:5px 0;font-size:14px;"><b>' + htmlText(shipment.storeName, 80) + '</b></p>'
          + (shipment.storeAddress ? '<p style="margin:5px 0;font-size:13px;color:#7c2d12;">' + htmlText(shipment.storeAddress, 200) + '</p>' : '')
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
        + '<h1 style="margin:0;font-size:20px;">' + milestone.emoji + ' ' + escapeHtml(labelText) + '</h1>'
        + '<p style="margin:5px 0 0;opacity:0.9;">' + escapeHtml(info.orderId) + '</p>'
        + '</div>'
        + '<div class="content">'
        + '<p>親愛的 ' + (htmlText(info.customerName, NAME_MAX) || '客戶') + ' 您好，</p>'
        + '<p>您的訂單物流狀態已更新為 <strong>' + escapeHtml(labelText) + '</strong>。' + tip + '</p>'
        + '<div class="info-box">'
        + '<p style="margin:5px 0;font-size:14px;">物流方式：<b>' + htmlText(milestone.brand, 40) + '</b></p>'
        + '<p style="margin:5px 0;font-size:14px;">託運編號：<b style="font-family:monospace;">' + (htmlText(shipment.trackingNo, 64) || '-') + '</b></p>'
        + '<p style="margin:5px 0;font-size:14px;">最新狀態：<b>' + (htmlText(shipment.message, 100) || escapeHtml(labelText)) + '</b></p>'
        + '</div>'
        + storeBlock
        + '<div style="text-align:center;margin-top:30px;">'
        + '<a href="' + escapeHtml(bcsTrackingUrl(info.orderId)) + '" class="btn" style="color:white !important;">📦 查看物流追蹤頁</a>'
        + '</div>'
        + '<p style="margin-top:30px;font-size:13px;color:#888;">如有任何問題，歡迎 <a href="' + BCS_STORE_LINE_URL + '">LINE 聯繫客服</a>。</p>'
        + '</div>'
        + '<div class="footer"><p>此信件為系統自動發送</p><p>比創空間 販創所</p></div>'
        + '</div></body></html>';

    MailApp.sendEmail({
        to: info.email,
        subject: subject,
        htmlBody: body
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

    sendLimitedMail({ to: to, subject: subject, htmlBody: body }, MAIL_RESERVE_ANONYMOUS);
}

// --- HELPER: 課程報名 家長確認信（給留 email 的家長）---
// 報名無法向官網查證，信件可能寄到外人指定的信箱：每個欄位都只留短短一段，網址也不會變成連結。
function sendRegistrationConfirmEmail(data) {
    const subject = '【比創空間 創客世界】報名確認 - ' + unlinkText(clipText(data.courseTitle, 60));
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
        + '<p>親愛的 ' + (htmlText(data.parentName, 30) || '家長') + ' 您好，</p>'
        + '<p>我們已收到您的課程報名，詳細資訊如下：</p>'
        + '<div class="box">'
        + '<h4 style="margin:0 0 10px;color:#16a34a;">📚 報名資訊</h4>'
        + '<p style="margin:5px 0;font-size:14px;">課程：<b>' + (htmlText(data.courseTitle, 60) || '-') + '</b></p>'
        + (data.courseDate ? '<p style="margin:5px 0;font-size:14px;">日期：<b>' + htmlText(data.courseDate, 60) + '</b></p>' : '')
        + (data.childAge ? '<p style="margin:5px 0;font-size:14px;">孩童年齡：<b>' + htmlText(data.childAge, 10) + ' 歲</b></p>' : '')
        + '</div>'
        + '<p style="margin-top:30px;">我們會盡快與您聯繫確認課程細節。若有任何問題，歡迎 <a href="' + BCS_MAKER_LINE_URL + '">LINE 聯繫我們</a>。</p>'
        + '<p>期待與您和孩子一起動手實作！</p>'
        + '</div>'
        + '<div class="footer"><p>此信件為系統自動發送</p><p>比創空間 創客世界</p></div>'
        + '</div></body></html>';

    sendLimitedMail({ to: data.email, subject: subject, htmlBody: body }, MAIL_RESERVE_ANONYMOUS);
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

// 部署後在 GAS 編輯器手動執行一次：確認 GAS 連得到官網的通知查證 API（/api/ecpay?action=verify）。
// 使用不存在的測試訂單，所以官網以 JSON 回覆「查無訂單」（HTTP 404）才是正確結果，
// 代表連線、轉址、API 都正常。執行過程不會寄信，也不會推送 LINE。
const VERIFY_DOWN_EFFECT = '在修好之前，付款成功／退款／物流通知信都不會寄出，訂單確認信也不會列出商品、金額與匯款帳號。';

function testPaymentVerifyConnection() {
    const result = verifyOrderWithSite({
        orderId: 'ORD-000000',
        receipt: '00000000-0000-4000-8000-000000000000',
        customer: { email: 'connection-test@example.invalid' }
    });
    if (result.reason === 'not_found') {
        Logger.log('✅ 連線正常：GAS 可以向 ' + BCS_BASE_URL + ' 查證通知。官網以 JSON 回覆「查無訂單」（測試訂單不存在，這是正常結果）。');
    } else if (result.ok) {
        Logger.log('⚠️ 非預期：測試訂單竟通過查證，請檢查官網 API。');
    } else if (result.reason === 'bad_response') {
        Logger.log('❌ 官網有回應，但不是查證 API 的 JSON 回覆：' + result.detail + '。'
            + '官網可能還沒部署提供 /api/ecpay?action=verify 的版本。' + VERIFY_DOWN_EFFECT);
    } else if (result.reason === 'unreachable') {
        Logger.log('❌ 連不上官網：' + result.detail + '。' + VERIFY_DOWN_EFFECT);
    } else {
        Logger.log('❌ 查證 API 的回覆不如預期：' + result.detail + '（reason=' + result.reason + '）。');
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
