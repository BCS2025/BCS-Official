/**
 * paymentService.js — 比創空間金流唯一入口
 *
 * 支援：
 *   - bank_transfer：匯款資訊由 /api/payment/bank-transfer 提供，顯示在感謝頁
 *   - line_pay：走 /api/linepay/* Serverless Functions
 *   - credit_card：綠界 AIO 信用卡一次付清，走 /api/ecpay?action=…
 *
 * 所有付款相關的 API 呼叫都必須經過這個檔案，其他元件不可自行 fetch 金流端點。
 * 金鑰只存在伺服器；這裡拿到的只有「已簽章、要送往綠界的表單欄位」。
 */

export const PAYMENT_METHODS = {
    BANK_TRANSFER: 'bank_transfer',
    LINE_PAY: 'line_pay',
    CREDIT_CARD: 'credit_card',
};

const ECPAY_CHECKOUT_URLS = [
    'https://payment.ecpay.com.tw/Cashier/AioCheckOut/V5',
    'https://payment-stage.ecpay.com.tw/Cashier/AioCheckOut/V5',
];
const PENDING_ORDER_KEY = 'bcs_pending_payment';
const SETTLED_ORDER_KEY = 'bcs_settled_payment';
const PENDING_ORDER_TTL_MS = 24 * 60 * 60 * 1000;
const ORDER_ID_FORMAT = /^ORD-\d{6}$/;
const RECEIPT_FORMAT = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const RECEIPT_HASH_FORMAT = /^#receipt=([^&#]+)$/;

/** 需要線上扣款（會把客人帶離本站付款）的付款方式 */
export function isOnlinePayment(method) {
    return method === PAYMENT_METHODS.LINE_PAY || method === PAYMENT_METHODS.CREDIT_CARD;
}

// 最多等伺服器多久。需要向綠界或 LINE Pay 查詢、請款、退款的動作，伺服器本身最多會執行 60 秒。
const READ_TIMEOUT_MS = 20_000;
const ACTION_TIMEOUT_MS = 65_000;

/**
 * 送出請求並讀完回應，最多等 timeoutMs。沒有上限的話，連線斷在半路時畫面會一直停在「處理中」。
 *
 * 逾時丟出的是一般的 Error，不是 AbortError：呼叫端靠這個差別分辨「客人離開頁面而取消」與「伺服器沒有回應」。
 * 回應不是 JSON 時（例如代管平台自己的頁面），data 為 null。
 */
async function request(url, { signal, timeoutMs = READ_TIMEOUT_MS, ...init } = {}) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; cancel(); }, timeoutMs);
    if (signal?.aborted) cancel();
    signal?.addEventListener('abort', cancel);
    try {
        const res = await fetch(url, { cache: 'no-store', ...init, signal: controller.signal });
        const data = await res.json().catch((error) => {
            if (controller.signal.aborted) throw error;
            return null;
        });
        return { res, data };
    } catch (error) {
        if (timedOut) throw new Error('伺服器沒有回應，可能是網路不穩。');
        throw error;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
    }
}

async function postJson(url, body, { signal, accessToken, timeoutMs } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const { res, data } = await request(url, { method: 'POST', headers, body: JSON.stringify(body), signal, timeoutMs });
    return { res, data: data ?? {} };
}

function failure(data, fallbackMessage, res) {
    const err = new Error(data?.error || fallbackMessage);
    err.code = data?.code || null;
    err.status = res?.status ?? null;
    return err;
}

/** 伺服器回了 200，內容卻不是預期的結果（例如代管平台的頁面）：不可當作成功 */
function incomplete(message, code = null) {
    return failure({ code }, message);
}

const CONFIG_TIMEOUT_MS = 8000;
const CONFIG_RETRY_DELAY_MS = 1500;

async function fetchPaymentConfig(signal) {
    const { res, data } = await request('/api/ecpay?action=config', { signal, timeoutMs: CONFIG_TIMEOUT_MS });
    if (!res.ok || data === null) throw new Error(`payment config ${res.status}`);
    return {
        creditCard: { enabled: data?.creditCard?.enabled === true, test: data?.creditCard?.test === true },
        linePay: { enabled: data?.linePay?.enabled === true, test: data?.linePay?.test === true },
    };
}

/**
 * 目前開放哪些線上付款方式（由伺服器依環境變數決定）。
 * 讀取失敗時隔一下再試一次（手機網路偶爾會掉一個請求）；仍然失敗就當作「未開放」並標示 failed，
 * 結帳頁只會列出銀行轉帳並說明原因，不會讓客人選到無法完成的付款方式。
 *
 * @returns {Promise<{ creditCard: { enabled: boolean, test: boolean }, linePay: { enabled: boolean, test: boolean }, failed?: true }>}
 */
export async function getPaymentConfig(signal) {
    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            return await fetchPaymentConfig(signal);
        } catch {
            if (signal?.aborted || attempt === 2) break;
            await new Promise(resolve => setTimeout(resolve, CONFIG_RETRY_DELAY_MS));
        }
    }
    return { creditCard: { enabled: false, test: false }, linePay: { enabled: false, test: false }, failed: true };
}

/**
 * 送出訂單前，請伺服器用資料庫的售價、優惠碼、運費重算一次，確認與購物車金額一致。
 * 線上付款的訂單若金額不一致，伺服器會拒絕建立付款；先在這裡擋下，避免產生一張付不了的訂單。
 *
 * @returns {Promise<{ ok: true } | { ok: false, reason: string, message: string, expected: number|null }>}
 * @throws 伺服器無法回應時丟出 Error（呼叫端應視為「暫時無法結帳」）
 */
export async function verifyOrderAmount({ items, couponCode, shippingMethod, totalAmount }, signal) {
    const { res, data } = await postJson('/api/ecpay?action=quote', {
        items, couponCode: couponCode || null, shippingMethod, totalAmount,
    }, { signal });
    if (!res.ok || typeof data?.ok !== 'boolean') throw failure(data, '暫時無法確認訂單金額，請稍後再試', res);
    if (data.ok) return { ok: true };
    return {
        ok: false,
        reason: data.reason || 'amount_mismatch',
        message: data.message || '金額無法確認',
        expected: Number.isFinite(data.expected) ? data.expected : null,
    };
}

export async function getBankTransferInfo(orderId, receipt, signal) {
    const { res, data: info } = await postJson('/api/payment/bank-transfer', { orderId, receipt }, { signal });
    if (!res.ok) throw new Error('匯款資訊暫時無法讀取');
    if (!info.bank || !info.account) throw new Error('匯款資料不完整');
    return { bank: info.bank, account: info.account, accountName: info.accountName || null };
}

/**
 * 發起付款
 *
 * @param {object} params
 * @param {string} params.orderId       - 訂單編號（human-readable）
 * @param {string} params.paymentMethod - 'bank_transfer' | 'line_pay' | 'credit_card'
 * @param {string} [params.receipt]     - 訂單憑證（線上付款必填，下單時由 orderService 產生）
 *
 * @returns {Promise<{ method: string, redirectUrl?: string, transactionId?: string, form?: { action: string, fields: object }, test?: boolean }>}
 *   - line_pay：把瀏覽器導向 redirectUrl
 *   - credit_card：用 submitPaymentForm(form) 把瀏覽器帶到綠界付款頁
 *   一般情況請直接用 startOnlinePayment()，它會把這兩步一起做完。
 */
export async function initiatePayment({ orderId, paymentMethod, receipt }) {
    if (paymentMethod === PAYMENT_METHODS.LINE_PAY) {
        const { res, data } = await postJson('/api/linepay/request', { orderId, receipt }, { timeoutMs: ACTION_TIMEOUT_MS });
        if (!res.ok) throw failure(data, `LINE Pay 付款建立失敗（${res.status}）`, res);
        if (typeof data.paymentUrl !== 'string' || !/^https:\/\//i.test(data.paymentUrl)) {
            throw new Error('LINE Pay 未回傳付款網址，請稍後再試');
        }
        return {
            method: PAYMENT_METHODS.LINE_PAY,
            redirectUrl: data.paymentUrl,
            transactionId: data.transactionId,
        };
    }

    if (paymentMethod === PAYMENT_METHODS.CREDIT_CARD) {
        const { res, data } = await postJson('/api/ecpay?action=checkout', { orderId, receipt }, { timeoutMs: ACTION_TIMEOUT_MS });
        if (!res.ok) throw failure(data, `信用卡付款建立失敗（${res.status}）`, res);
        if (!ECPAY_CHECKOUT_URLS.includes(data.action) || !data.fields || typeof data.fields !== 'object') {
            throw new Error('信用卡付款資料不完整，請稍後再試');
        }
        return {
            method: PAYMENT_METHODS.CREDIT_CARD,
            form: { action: data.action, fields: data.fields },
            test: data.test === true,
        };
    }

    return {
        method: PAYMENT_METHODS.BANK_TRANSFER,
    };
}

/**
 * 把瀏覽器帶到綠界付款頁（整頁跳轉的表單 POST）。
 * 綠界禁止用 iframe 內嵌付款頁，所以一定是整頁離開本站；卡號只會輸入在綠界的頁面上。
 */
export function submitPaymentForm({ action, fields }) {
    // 只允許送往綠界的付款網址，即使 API 回應被竄改也不會把資料送到別處
    if (!ECPAY_CHECKOUT_URLS.includes(action)) throw new Error('付款網址不正確');

    const form = document.createElement('form');
    form.method = 'POST';
    form.action = action;
    form.acceptCharset = 'UTF-8';
    form.style.display = 'none';
    for (const [name, value] of Object.entries(fields)) {
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = name;
        input.value = String(value);
        form.appendChild(input);
    }
    document.body.appendChild(form);
    form.submit();
}

/**
 * 訂單建立後，把客人帶去線上付款（LINE Pay 或信用卡）。成功時瀏覽器會離開本站。
 *
 * 離開前先把「訂單編號＋訂單憑證」記在這台裝置：客人從付款頁回來時才查得到付款結果，
 * 付款沒完成時也才能重新付款（同一張訂單，不必重新下單）。
 *
 * @param {object} params
 * @param {string} params.orderId
 * @param {string} params.receipt       訂單憑證（orderService.submitOrder 的回傳值）
 * @param {string} params.paymentMethod 'line_pay' | 'credit_card'
 * @param {number} [params.totalAmount] 只用於結果頁顯示
 * @param {Promise} [params.beforeLeave] 付款建立好之後、離開本站之前要等的事（不可以是會 reject 的 promise）
 * @throws 建立付款失敗時丟出 Error（err.code 可能為 already_paid / amount_mismatch / unavailable 等）
 */
export async function startOnlinePayment({ orderId, receipt, paymentMethod, totalAmount, beforeLeave }) {
    if (!isOnlinePayment(paymentMethod)) throw new Error('這個付款方式不需要線上付款');

    rememberPendingOrder({ orderId, receipt, paymentMethod, totalAmount });

    if (paymentMethod === PAYMENT_METHODS.CREDIT_CARD) {
        const { form } = await initiatePayment({ orderId, paymentMethod, receipt });
        await beforeLeave;
        submitPaymentForm(form);
        return;
    }

    const { redirectUrl } = await initiatePayment({ orderId, paymentMethod, receipt });
    await beforeLeave;
    window.location.assign(redirectUrl);
}

/**
 * 查詢信用卡訂單的付款狀態（只讀本站資料庫）。
 *
 * @returns {Promise<{ orderId: string, paymentStatus: string, orderStatus: string, totalAmount: number, paid: boolean, canRetry: boolean, test: boolean }>}
 */
export async function getCardPaymentStatus({ orderId, receipt, signal }) {
    const { res, data } = await postJson('/api/ecpay?action=status', { orderId, receipt }, { signal });
    if (!res.ok) throw failure(data, '暫時無法查詢付款狀態', res);
    return data;
}

// ─── 付款中的訂單（跨頁面保留訂單憑證）─────────────────────────────────────────
// 客人會離開本站到綠界／LINE Pay 付款，回來時需要「訂單編號＋訂單憑證」才能查付款結果或重新付款。
// 只存在這台裝置的瀏覽器內（一次只記最近一張），24 小時後失效；付款完成後會清除，
// 信用卡訂單則改記到目前的分頁（見 markOrderSettled）。

function storage() {
    try {
        return typeof window !== 'undefined' ? window.localStorage : null;
    } catch {
        return null; // 隱私模式或停用儲存空間
    }
}

export function rememberPendingOrder({ orderId, receipt, paymentMethod, totalAmount }) {
    try {
        storage()?.setItem(PENDING_ORDER_KEY, JSON.stringify({
            orderId, receipt, paymentMethod, totalAmount: totalAmount ?? null, savedAt: Date.now(),
        }));
    } catch { /* 存不了就算了，付款結果仍會以 Email 通知 */ }
}

/**
 * @param {string} [orderId] 指定時，只回傳同一張訂單的紀錄
 * @returns {{ orderId: string, receipt: string, paymentMethod: string, totalAmount: number|null }|null}
 */
export function readPendingOrder(orderId) {
    try {
        const saved = JSON.parse(storage()?.getItem(PENDING_ORDER_KEY) || 'null');
        if (!saved || typeof saved !== 'object') return null;
        if (typeof saved.orderId !== 'string' || !ORDER_ID_FORMAT.test(saved.orderId)) return null;
        if (typeof saved.receipt !== 'string' || !RECEIPT_FORMAT.test(saved.receipt)) return null;
        if (!isOnlinePayment(saved.paymentMethod)) return null;
        const age = Date.now() - saved.savedAt;
        if (!Number.isFinite(age) || age < 0 || age > PENDING_ORDER_TTL_MS) return null;
        if (orderId && saved.orderId !== orderId) return null;
        return {
            orderId: saved.orderId,
            receipt: saved.receipt,
            paymentMethod: saved.paymentMethod,
            totalAmount: Number.isFinite(saved.totalAmount) ? saved.totalAmount : null,
        };
    } catch {
        return null;
    }
}

/**
 * 這台裝置上「付款中的訂單」可能已經改變時通知：另一個分頁付完款或又下了一張訂單，
 * 或瀏覽器從快取還原了離開前的畫面（按「上一頁」）。
 * @returns {() => void} 取消訂閱
 */
export function onPendingOrderChange(listener) {
    const onStorage = (event) => { if (event.key === PENDING_ORDER_KEY || event.key === null) listener(); };
    const onPageShow = (event) => { if (event.persisted) listener(); };
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', onPageShow);
    return () => {
        window.removeEventListener('storage', onStorage);
        window.removeEventListener('pageshow', onPageShow);
    };
}

/** @param {string} [orderId] 指定時，只在記住的是同一張訂單時才清除 */
export function clearPendingOrder(orderId) {
    try {
        if (orderId && !readPendingOrder(orderId)) return;
        storage()?.removeItem(PENDING_ORDER_KEY);
    } catch { /* ignore */ }
}

function tabStorage() {
    try {
        return typeof window !== 'undefined' ? window.sessionStorage : null;
    } catch {
        return null; // 隱私模式或停用儲存空間
    }
}

/**
 * 信用卡訂單已經收款：清掉「付款中」的紀錄，改記在目前這個分頁，關閉分頁就消失。
 *
 * 客人付完款常會切去看簡訊或銀行 App，手機瀏覽器回到分頁時會重新載入。這時若什麼都沒留，
 * 剛付完款的人會看到「找不到付款紀錄」，可能因此再付一次。
 * 與付款中的紀錄分開存放，購物車才不會繼續提醒這張訂單還要付款。
 */
export function markOrderSettled({ orderId, receipt }) {
    try {
        tabStorage()?.setItem(SETTLED_ORDER_KEY, JSON.stringify({ orderId, receipt }));
    } catch { /* 存不了就算了，付款結果仍會以 Email 通知 */ }
    clearPendingOrder(orderId);
}

/**
 * 這個分頁裡已經收款的信用卡訂單。一定要指定訂單編號，而且只回傳同一張。
 * @returns {{ orderId: string, receipt: string, paymentMethod: 'credit_card', totalAmount: null }|null} 形狀與 readPendingOrder 相同
 */
export function readSettledOrder(orderId) {
    try {
        const saved = JSON.parse(tabStorage()?.getItem(SETTLED_ORDER_KEY) || 'null');
        if (typeof saved?.orderId !== 'string' || !ORDER_ID_FORMAT.test(saved.orderId) || saved.orderId !== orderId) return null;
        if (typeof saved.receipt !== 'string' || !RECEIPT_FORMAT.test(saved.receipt)) return null;
        return { orderId: saved.orderId, receipt: saved.receipt, paymentMethod: PAYMENT_METHODS.CREDIT_CARD, totalAmount: null };
    } catch {
        return null;
    }
}

/**
 * 付款後由伺服器導回（或從訂單通知信的「前往付款」連結進來）時，
 * 訂單憑證放在網址的 # 之後（#receipt=…）：不會送到伺服器，也不會進 Referer。
 *
 * 整頁載入時，index.html 最前面的一小段程式會搶在所有分析工具之前，把憑證收進
 * window.__bcsReceipt 並從網址列移除；這裡優先讀那個值，讀不到才直接看網址。
 *
 * 讀取與清除分成兩個函式，是因為 React 在開發模式（StrictMode）會把初始化重複執行一次：
 *   - readReceiptFromUrl()  只讀不改，可重複呼叫（放在 useState 的初始化）
 *   - clearReceiptFromUrl() 清掉暫存與網址列上的憑證，可重複呼叫（放在 useEffect）
 *
 * @returns {string|null} 格式正確的訂單憑證，沒有或格式不對則為 null
 */
export function readReceiptFromUrl() {
    if (typeof window === 'undefined') return null;
    const stashed = window.__bcsReceipt;
    if (typeof stashed === 'string' && RECEIPT_FORMAT.test(stashed)) return stashed;
    const match = RECEIPT_HASH_FORMAT.exec(window.location.hash || '');
    return match && RECEIPT_FORMAT.test(match[1]) ? match[1] : null;
}

/** 清掉暫存與網址列上的 #receipt=…，避免留在瀏覽紀錄、被分享出去或送進分析工具 */
export function clearReceiptFromUrl() {
    if (typeof window === 'undefined') return;
    try {
        delete window.__bcsReceipt;
        if (!RECEIPT_HASH_FORMAT.test(window.location.hash || '')) return;
        window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    } catch { /* ignore */ }
}

/**
 * LINE、Facebook、Instagram 等 App 的內建瀏覽器無法正常完成綠界付款（表單送不出去），
 * 結帳頁用它提醒客人改用 Safari／Chrome 開啟。
 */
export function isInAppBrowser(userAgent) {
    const ua = userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
    return /\bLine\/|FBAN|FBAV|FB_IAB|Instagram|MicroMessenger/i.test(ua || '');
}

/**
 * 確認 LINE Pay 付款（/store/payment/confirm 頁面呼叫）。這一步才會真的請款。
 *
 * @throws 失敗時的 err.code 決定頁面怎麼引導客人：'declined' 等明確失敗才可以重新付款；
 *         'unconfirmed' 或沒有代碼（連線中斷、逾時）代表款項可能已經請款，只能重新確認。
 */
export async function confirmLinePayPayment({ orderId, transactionId }) {
    const { res, data } = await postJson('/api/linepay/confirm', { orderId, transactionId }, { timeoutMs: ACTION_TIMEOUT_MS });
    if (!res.ok) throw failure(data, `LINE Pay 付款確認失敗（${res.status}）`, res);
    return data;
}

/**
 * 後台：LINE Pay 退款（需帶 Supabase access token）。會真的把款項退給客人。
 *
 * @param {object} params
 * @param {string} params.orderId
 * @param {string} params.rowId                訂單列 id（orders.id）
 * @param {number|null} [params.refundAmount]  不填＝全額退款
 * @returns {Promise<{ ok: true, refundAmount: number, isFull: boolean, alreadyRefunded?: boolean, message?: string }>}
 * @throws err.code === 'unconfirmed' 代表可能已經退款：請店主到 LINE Pay 商家後台確認，不可直接重試
 */
export async function refundLinePay({ orderId, rowId, refundAmount, accessToken }) {
    const { res, data } = await postJson('/api/linepay/refund', {
        orderId, rowId, refundAmount: refundAmount ?? null,
    }, { accessToken, timeoutMs: ACTION_TIMEOUT_MS });
    if (!res.ok) throw failure(data, `LINE Pay 退款失敗（${res.status}）`, res);
    if (data.ok !== true) {
        throw incomplete('伺服器的回應不完整，無法確認是否已經退款。請先到 LINE Pay 商家後台確認沒有這筆退款，才能再操作一次。', 'unconfirmed');
    }
    return data;
}

/**
 * 後台：向綠界查詢這張信用卡訂單是否已付款，已付款就補入帳（需帶 Supabase access token）。
 * 用在「客人說刷卡成功，但訂單仍顯示待付款」的情況。綠界會限制查詢頻率，請勿連續呼叫。
 *
 * @param {object} params
 * @param {string} params.orderId            訂單編號（ORD-xxxxxx）
 * @param {string} params.rowId              訂單列 id（orders.id）
 * @param {string} [params.merchantTradeNo]  指定要核對的特店交易編號；不傳就核對最近一次付款嘗試
 * @returns {Promise<{ status: string, message: string, tradeStatus: string|null, paymentStatus: string|null, test: boolean }>}
 */
export async function reconcileCardPayment({ orderId, rowId, merchantTradeNo, accessToken }) {
    const { res, data } = await postJson('/api/ecpay?action=reconcile', {
        orderId, rowId, merchantTradeNo: merchantTradeNo || undefined,
    }, { accessToken, timeoutMs: ACTION_TIMEOUT_MS });
    if (!res.ok) throw failure(data, `向綠界核對失敗（${res.status}）`, res);
    if (typeof data.status !== 'string') throw incomplete('伺服器的回應不完整，沒有核對結果。請稍後再試。');
    return data;
}

/**
 * 後台：以目前的售價、優惠碼、運費重算訂單應付金額，檢查訂單寫入的金額是否合理
 * （訂單金額是客人的瀏覽器寫入的，轉帳訂單出貨前建議核對）。
 *
 * @returns {Promise<{ ok: boolean, stored: number, expected: number|null, reason: string|null, message: string }>}
 */
export async function auditOrderAmount({ orderId, rowId, accessToken }) {
    const { res, data } = await postJson('/api/ecpay?action=audit', { orderId, rowId }, { accessToken });
    if (!res.ok) throw failure(data, `金額核對失敗（${res.status}）`, res);
    if (typeof data.ok !== 'boolean') throw incomplete('伺服器的回應不完整，沒有核對結果。請稍後再試。');
    return data;
}

/**
 * 後台：記錄一筆「已在綠界廠商後台完成」的信用卡退刷（需帶 Supabase access token）。
 * 只更新本站訂單的付款狀態並寄退款通知給客人，不會動到綠界的款項 ——
 * 一定要先在綠界廠商後台退刷成功，再呼叫這裡。
 *
 * @param {object} params
 * @param {string} params.orderId
 * @param {string} params.rowId                 訂單列 id（orders.id）
 * @param {number|null} [params.refundAmount]   本次退款金額；「已付款」的訂單留空＝全額退款
 * @param {boolean} [params.fullyRefunded]      只用於「已部分退款」的訂單：這次退完後是否已全數退還
 * @returns {Promise<{ ok: true, refundAmount: number, isFull: boolean, paymentStatus: string }>}
 */
export async function recordCardRefund({ orderId, rowId, refundAmount, fullyRefunded, accessToken }) {
    const { res, data } = await postJson('/api/ecpay?action=refund', {
        orderId, rowId, refundAmount: refundAmount ?? null, fullyRefunded: fullyRefunded === true,
    }, { accessToken, timeoutMs: ACTION_TIMEOUT_MS });
    if (!res.ok) throw failure(data, `記錄退款失敗（${res.status}）`, res);
    if (data.ok !== true) throw incomplete('伺服器的回應不完整。', 'unconfirmed');
    return data;
}

export function getPaymentStatusLabel(paymentStatus) {
    const labels = {
        pending: '待付款',
        paid: '已付款',
        failed: '付款失敗',
        refunded: '已退款',
        partial_refunded: '部分退款',
    };
    return labels[paymentStatus] ?? '未知';
}

export function getPaymentMethodLabel(method) {
    const labels = {
        bank_transfer: '銀行轉帳',
        line_pay: 'LINE Pay',
        credit_card: '信用卡',
    };
    return labels[method] ?? method;
}
