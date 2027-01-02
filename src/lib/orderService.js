import { supabase } from './supabaseClient';
import { MESSAGES } from '../constants/messages';

// 訂單編號撞號時，最多總共嘗試幾次（每次都換一組全新的編號與憑證）
const MAX_ORDER_ID_ATTEMPTS = 3;
// Postgres unique_violation
const UNIQUE_VIOLATION = '23505';
// 沒有收到資料庫的答覆時，用「同一組編號與憑證」重送前的等待時間（共會重送兩次）
const RESEND_DELAYS_MS = [1000, 3000];
// 資料庫超過這麼久沒有答覆，就當作沒有收到答覆
const ANSWER_TIMEOUT_MS = 15000;
// 還沒確定結果的下單：暫存在這個分頁，重新整理後再送出同一份內容時沿用同一組編號
const ATTEMPT_STORAGE_KEY = 'bcs_order_attempt';
const ATTEMPT_TTL_MS = 30 * 60 * 1000;
// 2^32 以內、能被 1,000,000 整除的最大上限：超過的亂數丟掉重抽，六位數才會均勻分布
const ORDER_ID_SAMPLE_LIMIT = 4294000000;
const ORDER_ID_COLLISION_MESSAGE = '訂單編號產生失敗，請再按一次送出訂單。';

// crypto.randomUUID 需要 Safari 15.4+ / Chrome 92+ 且 secure context；
// 舊瀏覽器用 getRandomValues 自組 v4 UUID，避免轉帳訂單整單失敗。
export function generateReceiptId() {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * 訂單編號：ORD- 加 6 位亂數（000000–999999）。
 *
 * 舊做法取「現在時間的毫秒數末六碼」，每 17 分鐘左右循環一次、而且外人猜得到。
 * 編號本身不是機密（查詢與付款都還要訂單憑證），但不該能從下單時間推算出來。
 * 直接對 2^32 取餘數會讓小的數字略微常出現，所以超出上限的亂數丟掉重抽（rejection sampling）。
 */
export function generateOrderId() {
    const sample = new Uint32Array(1);
    do {
        crypto.getRandomValues(sample);
    } while (sample[0] >= ORDER_ID_SAMPLE_LIMIT);
    return `ORD-${String(sample[0] % 1000000).padStart(6, '0')}`;
}

// ─── 還沒確定結果的下單 ─────────────────────────────────────────────────────────

let lastAttempt = null; // 瀏覽器禁止使用儲存空間時，至少在同一次造訪內有效

function rememberAttempt(key, ids) {
    if (!key) return;
    lastAttempt = { key, orderId: ids.orderId, receipt: ids.receipt, at: Date.now() };
    try { sessionStorage.setItem(ATTEMPT_STORAGE_KEY, JSON.stringify(lastAttempt)); } catch { /* 不影響下單 */ }
}

function forgetAttempt() {
    lastAttempt = null;
    try { sessionStorage.removeItem(ATTEMPT_STORAGE_KEY); } catch { /* 不影響下單 */ }
}

/** 上一次送出「同一份內容」卻沒有得到結果時，回傳當時用的編號與憑證 */
function recallAttempt(key) {
    if (!key) return null;
    let saved = lastAttempt;
    if (!saved) {
        try { saved = JSON.parse(sessionStorage.getItem(ATTEMPT_STORAGE_KEY)); } catch { saved = null; }
    }
    const age = Date.now() - Number(saved?.at);
    if (saved?.key !== key || !(age >= 0 && age < ATTEMPT_TTL_MS)) return null;
    if (typeof saved.orderId !== 'string' || typeof saved.receipt !== 'string') return null;
    return { orderId: saved.orderId, receipt: saved.receipt };
}

// ─── 寫入訂單 ─────────────────────────────────────────────────────────────────

const isStockError = error => [error?.message, error?.details].some(text => String(text ?? '').includes('check_positive_stock'));

/** 等資料庫答覆；逾時或中斷都回傳成「沒有答覆」（status 0），不會 throw */
async function answerOf(query) {
    let timer;
    const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ error: { message: 'no response in time', code: '' }, status: 0 }), ANSWER_TIMEOUT_MS);
    });
    try {
        return await Promise.race([query, timeout]);
    } catch (error) {
        return { error: error ?? { message: 'unknown error' }, status: 0 };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 判讀寫入結果。重點是分清楚「資料庫說沒有寫入」與「不知道有沒有寫入」：
 * 後者若當成失敗，客人會再送一次，變成兩張訂單、扣兩次庫存。
 *
 *   stored        已寫入。訂單憑證（主鍵 id）是隨機的 UUID，撞到它只可能是自己前一次送出的那一筆；
 *                 資料庫會先檢查主鍵再檢查訂單編號，所以同一筆重送時回報的一定是主鍵重複
 *   number_taken  訂單編號與別人的訂單相同，這一筆沒有寫入
 *   refused       資料庫執行後拒絕（權限、格式、庫存不足…），這一筆沒有寫入
 *   not_accepted  資料庫前面的服務拒收（例如請求太頻繁）；這一次沒有寫入，但無法說明前一次的結果
 *   no_answer     斷線、逾時或伺服器錯誤：可能已經寫入，也可能沒有
 */
function classifyInsert({ error, status }) {
    if (!error) return 'stored';
    const code = String(error.code ?? '');
    if (code === UNIQUE_VIOLATION) {
        const isOwnRow = /orders_pkey|Key \(id\)=/.test(`${error.message ?? ''} ${error.details ?? ''}`);
        return isOwnRow ? 'stored' : 'number_taken';
    }
    if (/^(22|23|42|P0)[0-9A-Z]{3}$/.test(code) || isStockError(error)) return 'refused';
    return status >= 400 && status < 500 && status !== 408 ? 'not_accepted' : 'no_answer';
}

/** 結帳前逐項檢查庫存，讓客人知道是哪一項不夠 */
async function assertStock(items) {
    const { data: shortages, error } = await answerOf(supabase.rpc('validate_cart_stock', { p_cart_items: items }));
    if (error) {
        console.error('Validation RPC Error:', error);
        return; // 檢查服務本身有問題時照常送出，庫存由寫入時的資料庫約束把關
    }
    if (shortages?.length > 0) {
        throw new Error(MESSAGES.ORDER.STOCK_DETAIL(shortages.map(e => `• ${e.product_name}: ${e.reason}`).join('\n')));
    }
}

/**
 * Submits an order to the Supabase 'orders' table.
 *
 * 訂單編號與訂單憑證（訂單列 id）都在這裡產生，呼叫端傳入的 orderId 一律不採用；
 * 後續流程（通知、付款、感謝頁）必須使用回傳值裡的 orderId 與 receipt。
 *
 * 網路中斷時不知道訂單有沒有寫入，所以會用「同一組編號與憑證」重送：若其實已經寫入，
 * 資料庫會回覆憑證重複，就當作成功。仍然沒有答覆時請客人再按一次，
 * 只要內容相同（attemptKey 相同）就繼續沿用同一組，不會多出第二張訂單。
 *
 * @param {object} orderData
 * @param {object} [options]
 * @param {string} [options.attemptKey]  這份訂單內容的識別碼（placeOrder.js 的 describeAttempt）
 */
export async function submitOrder(orderData, { attemptKey } = {}) {
    const earlier = recallAttempt(attemptKey);

    // 1. PRE-FLIGHT CHECK。前一次可能已經寫入（也扣了庫存），這時不可再用剩餘庫存判斷，直接往下確認
    if (!earlier) await assertStock(orderData.items);

    // 2. SUBMIT ORDER
    // 只寫入「公開新增訂單」的資料庫規則允許的欄位（supabase/migrations/20261229_payment_hardening.sql）：
    // 狀態一律是待處理／待付款，付款編號、付款與出貨時間、物流單號、後台備註都不可由瀏覽器寫入。
    // 欄位逐一列出、不展開 orderData，呼叫端多帶的屬性不會被送進資料庫。
    const cvsStore = orderData.cvsStore || null;
    const orderFields = {
        user_info: orderData.customer,
        items: orderData.items,
        total_amount: orderData.totalAmount,
        coupon_code: orderData.couponCode || null,
        discount_amount: orderData.discountAmount || 0,
        status: 'pending',
        payment_method: orderData.paymentMethod || 'bank_transfer',
        payment_status: 'pending',
        // 物流欄位（給綠界建單用）
        logistics_sub_type: orderData.logisticsSubType || null,
        cvs_store_id: cvsStore?.id || null,
        cvs_store_name: cvsStore?.name || null,
        cvs_store_address: cvsStore?.address || null,
        cvs_store_brand: cvsStore?.brand || null,
    };

    // 訂單憑證（訂單列 id）：三種付款方式都需要 —— 查匯款資訊、建立線上付款、查付款狀態都靠它
    const createIds = () => ({ orderId: generateOrderId(), receipt: generateReceiptId() });
    let ids = earlier || createIds();
    let maybeStored = !!earlier; // 這一組編號先前送出過，但不知道結果
    let collisions = 0;
    let resends = 0;

    for (;;) {
        rememberAttempt(attemptKey, ids);
        // 不加 .select()：訪客不能讀回訂單
        const result = await answerOf(
            supabase.from('orders').insert([{ id: ids.receipt, order_id: ids.orderId, ...orderFields }]),
        );
        const outcome = classifyInsert(result);

        if (outcome === 'stored') {
            forgetAttempt();
            return { ...orderData, id: 'submitted', orderId: ids.orderId, receipt: ids.receipt };
        }

        if (outcome === 'number_taken') {
            // 撞號時資料庫整筆拒絕（沒有寫入、也沒有扣庫存），換一組再送是安全的。
            // 只記錄次數：錯誤內容可能帶有撞到的那筆訂單的編號或憑證，不寫進 console。
            collisions += 1;
            console.warn(`[orderService] 訂單編號重複，重新產生（第 ${collisions} 次）`);
            forgetAttempt();
            if (collisions >= MAX_ORDER_ID_ATTEMPTS) throw new Error(ORDER_ID_COLLISION_MESSAGE);
            ids = createIds();
            maybeStored = false;
            continue;
        }

        console.error('Order Submission Error:', result.error);

        if (outcome === 'refused' || (outcome === 'not_accepted' && !maybeStored)) {
            forgetAttempt();
            // Translate DB Constraint Error to User Friendly Message
            throw isStockError(result.error) ? new Error(MESSAGES.ORDER.STOCK_INSUFFICIENT) : result.error;
        }

        maybeStored = true;
        if (resends >= RESEND_DELAYS_MS.length) throw new Error(MESSAGES.ORDER.UNCONFIRMED(ids.orderId));
        await new Promise(resolve => { setTimeout(resolve, RESEND_DELAYS_MS[resends]); });
        resends += 1;
    }
}
