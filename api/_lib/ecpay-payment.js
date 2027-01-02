/**
 * 綠界 AIO 全方位金流（信用卡一次付清）— 協定層
 *
 * 只處理「跟綠界講話」的部分：環境設定、CheckMacValue、建立付款表單欄位、
 * 驗證付款結果通知、查詢訂單。訂單狀態怎麼變更在 ecpay-settle.js。
 *
 * 規格來源（Source: web_fetch developers.ecpay.com.tw 2026-12-29）：
 *   2858 介接注意事項／2862 產生訂單／2866 信用卡一次付清／2878 付款結果通知／
 *   2890 查詢訂單／2902 檢查碼機制
 *
 * 安全設計重點：
 *   - CheckMacValue 的原文是 k=v 用 & 串接，「值裡面的 & 不會被跳脫」。只要我們簽過的表單
 *     含有外人可控制的文字，對方就能把同一段原文重新切成另一組欄位，湊出一則驗章會過的
 *     「付款成功通知」。因此：送去簽章的欄位一律不放顧客輸入的文字，且值不得含 &；
 *     收到的通知，欄位名稱只能是英數字與底線、值也不得含 &。
 *   - HashKey / HashIV 只存在 Vercel 環境變數，不會出現在前端或版本庫。
 */
import crypto from 'node:crypto';
import { parsePaymentRef } from '../../src/lib/paymentRef.js';
import { ecpayUrlEncode } from '../logistics/_lib/check-mac.js';
import { isProductionDeploy } from './site.js';

export { parsePaymentRef };

export const ECPAY_PROD_BASE = 'https://payment.ecpay.com.tw';
export const ECPAY_STAGE_BASE = 'https://payment-stage.ecpay.com.tw';
export const CARD_METHOD = 'credit_card';

export const ORDER_ID_FORMAT = /^ORD-\d{6}$/;
export const RECEIPT_FORMAT = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
export const TRADE_NO_FORMAT = /^[A-Za-z0-9]{1,20}$/;

// 綠界公開的測試特店（所有開發者共用、金鑰公開），正式站絕不可使用
const PUBLIC_TEST_MERCHANT_IDS = new Set(['3002607', '3002599', '2000132', '2000214', '2000933']);

function parseHttpsOrigin(raw) {
    try {
        const url = new URL(raw);
        if (url.protocol !== 'https:' || url.username || url.password) return null;
        if (url.pathname !== '/' || url.search || url.hash) return null;
        return url.origin;
    } catch {
        return null;
    }
}

/**
 * 讀取並檢查綠界金流的金鑰設定（與「是否開放結帳」的開關無關）。
 *
 * 一律 fail-closed：設定不完整或不合理就回傳 null，寧可暫時不能刷卡，也不要錯收或白送。
 *   - 正式站：只接受正式網址，且不得使用公開測試特店。
 *     （測試環境可以用公開的測試卡號「付款」，正式站若接到測試環境等於免費出貨）
 *   - Preview／本機：只接受測試網址。（正式金鑰不該出現在測試部署）
 *
 * 通知網址（ECPAY_PAYMENT_CALLBACK_BASE_URL）填錯時只標記 callbackBaseInvalid：
 * 不可開新的付款（綠界會通知到錯的地方），但先前已付款的通知與核對仍要能處理。
 *
 * @returns {{ credentials: object|null, reason: string|null }}
 */
export function resolveEcpayCredentials() {
    const merchantId = (process.env.ECPAY_PAYMENT_MERCHANT_ID || '').trim();
    const hashKey = (process.env.ECPAY_PAYMENT_HASH_KEY || '').trim();
    const hashIv = (process.env.ECPAY_PAYMENT_HASH_IV || '').trim();
    const baseUrl = (process.env.ECPAY_PAYMENT_BASE_URL || '').trim().replace(/\/+$/, '');

    if (!/^\d{1,10}$/.test(merchantId) || !hashKey || !hashIv) {
        return { credentials: null, reason: 'missing_credentials' };
    }
    const isStage = baseUrl === ECPAY_STAGE_BASE;
    if (!isStage && baseUrl !== ECPAY_PROD_BASE) return { credentials: null, reason: 'bad_base_url' };

    if (isProductionDeploy()) {
        if (isStage) return { credentials: null, reason: 'stage_in_production' };
        if (PUBLIC_TEST_MERCHANT_IDS.has(merchantId)) return { credentials: null, reason: 'test_merchant_in_production' };
    } else if (!isStage) {
        return { credentials: null, reason: 'live_gateway_outside_production' };
    }

    const rawCallbackBase = (process.env.ECPAY_PAYMENT_CALLBACK_BASE_URL || '').trim();
    const callbackBase = rawCallbackBase ? parseHttpsOrigin(rawCallbackBase) : null;
    const callbackBaseInvalid = !!rawCallbackBase && !callbackBase;

    return { credentials: { merchantId, hashKey, hashIv, baseUrl, isStage, callbackBase, callbackBaseInvalid }, reason: null };
}

function isCheckoutFlagOn() {
    return String(process.env.ECPAY_PAYMENT_ENABLED || '').trim().toLowerCase() === 'true';
}

/**
 * 金鑰設定（給通知、查詢、核對使用）。
 *   - 正式環境：就算暫停刷卡（開關關閉），先前已付款的通知仍要能入帳，所以不看開關。
 *   - 測試環境：金鑰是綠界公開的，任何人都能自己簽出一則「付款成功」通知；
 *     沒有開放測試刷卡的部署一律不處理。
 */
export function getEcpayCredentials() {
    const { credentials } = resolveEcpayCredentials();
    if (credentials?.isStage && !isCheckoutFlagOn()) return null;
    return credentials;
}

/** 是否開放新的刷卡結帳：需要 ECPAY_PAYMENT_ENABLED=true 且金鑰設定有效 */
export function resolveCardCheckout() {
    if (!isCheckoutFlagOn()) return { credentials: null, reason: 'flag_off' };
    const resolved = resolveEcpayCredentials();
    if (resolved.credentials?.callbackBaseInvalid) return { credentials: null, reason: 'bad_callback_base_url' };
    return resolved;
}

// ─── CheckMacValue（SHA256）────────────────────────────────────────────────────

function canonicalize(fields, credentials) {
    const pairs = Object.entries(fields)
        .filter(([key, value]) => key !== 'CheckMacValue' && value !== undefined && value !== null);
    // 依參數名稱 A–Z 排序（不分大小寫）。用字元碼比較而非 localeCompare，結果不受伺服器語系影響
    pairs.sort(([a], [b]) => {
        const x = a.toLowerCase();
        const y = b.toLowerCase();
        return x < y ? -1 : x > y ? 1 : 0;
    });
    const body = pairs.map(([key, value]) => `${key}=${value}`).join('&');
    return `HashKey=${credentials.hashKey}&${body}&HashIV=${credentials.hashIv}`;
}

export function signFields(fields, credentials) {
    const encoded = ecpayUrlEncode(canonicalize(fields, credentials));
    return crypto.createHash('sha256').update(encoded, 'utf8').digest('hex').toUpperCase();
}

/** 驗證檢查碼（固定時間比較，避免從回應時間猜出正確值） */
export function verifySignature(fields, credentials) {
    try {
        const received = Buffer.from(String(fields?.CheckMacValue || '').toUpperCase());
        const expected = Buffer.from(signFields(fields, credentials));
        return received.length === expected.length && crypto.timingSafeEqual(received, expected);
    } catch {
        return false; // 例如值含不成對的 surrogate，encodeURIComponent 會丟例外
    }
}

// ─── 交易編號／時間 ────────────────────────────────────────────────────────────

/** 訂單編號中的 6 碼數字（ORD-123456 → 123456） */
export function orderDigits(orderId) {
    return String(orderId || '').replace(/\D/g, '').slice(-6).padStart(6, '0');
}

/**
 * 產生特店交易編號（MerchantTradeNo）：固定 20 碼英數字，每次付款嘗試都是新的一組。
 *   BC／BT（正式／測試） + 訂單 6 碼 + 毫秒時間（36 進位 8 碼） + 亂數 4 碼
 * 綠界要求永久不可重複，所以同一張訂單重新付款也必須換號。
 */
export function createMerchantTradeNo(order, credentials, now = Date.now()) {
    const stamp = now.toString(36).toUpperCase().padStart(8, '0').slice(-8);
    const random = crypto.randomBytes(2).toString('hex').toUpperCase();
    return `${credentials.isStage ? 'BT' : 'BC'}${orderDigits(order.order_id)}${stamp}${random}`;
}

/** 這個交易編號是不是由目前這個環境（正式／測試）建立的 */
export function isTradeFromEnvironment(merchantTradeNo, credentials) {
    return typeof merchantTradeNo === 'string' && merchantTradeNo.startsWith(credentials.isStage ? 'BT' : 'BC');
}

/** 這次付款嘗試是多久以前建立的（毫秒）；編號裡的時間不合理時回傳 null */
export function tradeAgeMs(merchantTradeNo, now = Date.now()) {
    if (typeof merchantTradeNo !== 'string' || merchantTradeNo.length !== 20) return null;
    const age = now - parseInt(merchantTradeNo.slice(8, 16), 36);
    // 允許一分鐘內的時鐘誤差（不同伺服器的時間可能略有出入）
    return Number.isFinite(age) && age > -60_000 ? Math.max(0, age) : null;
}

/** 交易編號是否屬於這張訂單（第 3–8 碼是訂單數字） */
export function tradeBelongsToOrder(merchantTradeNo, order) {
    return typeof merchantTradeNo === 'string'
        && merchantTradeNo.length === 20
        && merchantTradeNo.slice(2, 8) === orderDigits(order?.order_id);
}

/** 綠界要求 MerchantTradeDate 為台灣時間（UTC+8）yyyy/MM/dd HH:mm:ss */
export function formatTradeDate(date = new Date()) {
    const taipei = new Date(date.getTime() + 8 * 60 * 60 * 1000);
    const pad = n => String(n).padStart(2, '0');
    return `${taipei.getUTCFullYear()}/${pad(taipei.getUTCMonth() + 1)}/${pad(taipei.getUTCDate())} `
        + `${pad(taipei.getUTCHours())}:${pad(taipei.getUTCMinutes())}:${pad(taipei.getUTCSeconds())}`;
}

/** 訂單列 id（UUID）去掉連字號，放進 CustomField1（綠界不建議帶特殊符號） */
export function compactId(id) {
    return String(id || '').replace(/-/g, '').toLowerCase();
}

/** CustomField1 還原成 UUID；格式不對回傳 null */
export function expandId(compact) {
    const hex = String(compact || '').toLowerCase();
    if (!/^[a-f\d]{32}$/.test(hex)) return null;
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ─── 建立付款表單 ──────────────────────────────────────────────────────────────

const UNSAFE_SIGNED_VALUE = /[&<>"'\u0000-\u001f\u007f]/;

/**
 * 組出要 POST 到綠界 /Cashier/AioCheckOut/V5 的欄位（含 CheckMacValue）。
 *
 * 所有欄位都由伺服器產生，不含任何顧客輸入的文字：
 *   - ItemName 用固定短字樣（綠界官方建議），不放商品名稱 → 不會踩到禁用關鍵字、
 *     400 字截斷造成檢查碼錯誤，也不會讓外人影響簽章原文
 *   - ReturnURL / OrderResultURL / ClientBackURL 三者用途不同，必須是不同網址
 *   - 未啟用 NeedExtraPaidInfo（不需要卡號末四碼等資料，少收就少風險）
 *
 * @param {object} params
 * @param {object} params.credentials      getEcpayCredentials() 的結果
 * @param {object} params.order            { id, order_id, total_amount, items }
 * @param {string} params.merchantTradeNo
 * @param {string} params.siteBase         網站對外網址（消費者瀏覽器導回用）
 * @param {Date}   [params.now]
 */
export function buildCheckoutFields({ credentials, order, merchantTradeNo, siteBase, now = new Date() }) {
    const amount = Number(order.total_amount);
    if (!Number.isInteger(amount) || amount <= 0) throw new Error('付款金額必須是正整數');
    if (!ORDER_ID_FORMAT.test(order.order_id)) throw new Error('訂單編號格式不正確');
    if (!TRADE_NO_FORMAT.test(merchantTradeNo)) throw new Error('交易編號格式不正確');

    const itemCount = (Array.isArray(order.items) ? order.items : [])
        .reduce((sum, item) => sum + (Number.isInteger(Number(item?.quantity)) ? Number(item.quantity) : 0), 0);
    const callbackBase = credentials.callbackBase || siteBase;

    const fields = {
        MerchantID: credentials.merchantId,
        MerchantTradeNo: merchantTradeNo,
        MerchantTradeDate: formatTradeDate(now),
        PaymentType: 'aio',
        TotalAmount: String(amount),
        TradeDesc: '比創空間販創所線上訂單',
        ItemName: `販創所商品 ${itemCount} 件 訂單 ${order.order_id}`,
        // 伺服器端背景通知：付款結果以這裡為準，必須回應 1|OK
        ReturnURL: `${callbackBase}/api/ecpay?action=notify`,
        // 消費者瀏覽器付款後被導回的位置（POST）
        OrderResultURL: `${siteBase}/api/ecpay?action=result`,
        // 綠界頁面上「返回商店」按鈕，不帶任何付款結果
        ClientBackURL: `${siteBase}/store/payment/result?orderId=${order.order_id}`,
        ChoosePayment: 'Credit',
        EncryptType: '1',
        CustomField1: compactId(order.id),
    };

    for (const [key, value] of Object.entries(fields)) {
        if (typeof value !== 'string' || value.length === 0 || value.length > 200 || UNSAFE_SIGNED_VALUE.test(value)) {
            throw new Error(`付款欄位 ${key} 含有不允許的內容`);
        }
    }

    fields.CheckMacValue = signFields(fields, credentials);
    return fields;
}

export function getCheckoutUrl(credentials) {
    return `${credentials.baseUrl}/Cashier/AioCheckOut/V5`;
}

// ─── 付款結果通知（ReturnURL / OrderResultURL）──────────────────────────────────

// 規格 2878 目前列出 18 個回傳參數（未啟用 NeedExtraPaidInfo）。這裡不寫死欄位清單：
// 綠界日後若新增回傳欄位，寫死的清單會讓所有付款通知被拒絕、訂單收了款卻不會入帳。
// 改為限制「欄位名稱只能是英數字與底線、值不得含 &」——在這個限制下，一段簽章原文只對應
// 唯一一組欄位，外人無法把同一段原文重新切成另一組欄位來偽造通知，安全性與白名單相同。
const NOTIFICATION_FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const MAX_NOTIFICATION_FIELDS = 80;
const MAX_NOTIFICATION_VALUE_LENGTH = 400;

// 檢查碼的算法會先把整段原文轉成小寫，所以「改變大小寫」不會讓檢查碼失效。
// 判斷付款結果用到的欄位，名稱大小寫必須完全相同：否則把 SimulatePaid 改成 simulatepaid，
// 就能讓「模擬付款」看起來像真的付款。
const DECISIVE_FIELDS = new Map([
    'MerchantID', 'MerchantTradeNo', 'RtnCode', 'TradeNo', 'TradeAmt', 'SimulatePaid', 'CustomField1', 'CheckMacValue',
].map(name => [name.toLowerCase(), name]));

function toFieldEntries(body) {
    if (Buffer.isBuffer(body)) body = body.toString('utf8');
    if (typeof body === 'string') return Array.from(new URLSearchParams(body).entries());
    if (body && typeof body === 'object' && !Array.isArray(body)) return Object.entries(body);
    return null;
}

/**
 * 把收到的表單內容整理成欄位物件，並檢查「長得像不像」一則綠界付款結果通知。
 * 只做格式檢查，尚未驗證檢查碼。
 *
 * @returns {{ ok: true, fields: object } | { ok: false, reason: string }}
 */
export function normalizeNotification(body) {
    const entries = toFieldEntries(body);
    if (!entries || entries.length === 0) return { ok: false, reason: 'empty' };
    if (entries.length > MAX_NOTIFICATION_FIELDS) return { ok: false, reason: 'too_many_fields' };

    const fields = {};
    const seen = new Set();
    for (const [key, value] of entries) {
        if (!NOTIFICATION_FIELD_NAME.test(key)) return { ok: false, reason: 'invalid_field_name' };
        const lowerKey = key.toLowerCase();
        if (seen.has(lowerKey)) return { ok: false, reason: 'duplicate_field' };
        seen.add(lowerKey);
        if (DECISIVE_FIELDS.has(lowerKey) && DECISIVE_FIELDS.get(lowerKey) !== key) {
            return { ok: false, reason: 'recased_field_name' };
        }
        // 同名欄位送兩次時，框架會把值變成陣列 → 一律拒絕
        if (typeof value !== 'string') return { ok: false, reason: 'invalid_value' };
        if (value.length > MAX_NOTIFICATION_VALUE_LENGTH || value.includes('&')) return { ok: false, reason: 'invalid_value' };
        fields[key] = value;
    }

    if (!/^\d{1,10}$/.test(fields.MerchantID || '')) return { ok: false, reason: 'invalid_merchant' };
    if (!TRADE_NO_FORMAT.test(fields.MerchantTradeNo || '')) return { ok: false, reason: 'invalid_trade_no' };
    if (!/^-?\d{1,10}$/.test(fields.RtnCode || '')) return { ok: false, reason: 'invalid_rtn_code' };
    if (!/^\d{1,9}$/.test(fields.TradeAmt || '')) return { ok: false, reason: 'invalid_amount' };
    if (!/^[A-Fa-f\d]{64}$/.test(fields.CheckMacValue || '')) return { ok: false, reason: 'invalid_check_mac' };
    return { ok: true, fields };
}

/** 格式正確、檢查碼正確、而且是發給我們這個特店的通知 */
export function authenticateNotification(body, credentials) {
    const parsed = normalizeNotification(body);
    if (!parsed.ok) return parsed;
    if (!verifySignature(parsed.fields, credentials)) return { ok: false, reason: 'bad_check_mac' };
    if (parsed.fields.MerchantID !== credentials.merchantId) return { ok: false, reason: 'wrong_merchant' };
    // 本站產生的交易編號一律大寫；檢查碼不保護大小寫，先還原成大寫再拿去比對與寫入訂單
    parsed.fields.MerchantTradeNo = parsed.fields.MerchantTradeNo.toUpperCase();
    return parsed;
}

/**
 * 檢查碼正確、特店也對，但內容不是預期格式的「付款成功」通知（例如綠界日後改了欄位格式）。
 * 格式不明的內容不可拿來入帳，但客人可能真的付了錢，所以要讓店主知道，不能無聲無息地丟掉。
 *
 * @returns {{ merchantTradeNo: string, tradeNo: string, amount: string }|null} 不屬於這種情況時回傳 null
 */
export function describeUnreadablePayment(body, credentials) {
    const entries = toFieldEntries(body);
    if (!entries || entries.length === 0 || entries.length > 200) return null;
    const fields = Object.fromEntries(entries.map(([key, value]) => [key, typeof value === 'string' ? value : String(value)]));
    if (fields.RtnCode !== '1' || fields.SimulatePaid === '1' || fields.MerchantID !== credentials.merchantId) return null;
    if (!verifySignature(fields, credentials)) return null;
    const clip = value => String(value ?? '').slice(0, 40);
    // 檢查碼不分大小寫：統一成大寫，同一則通知改變大小寫重送時才認得出來，不會重複通知店主
    return { merchantTradeNo: clip(fields.MerchantTradeNo).toUpperCase(), tradeNo: clip(fields.TradeNo), amount: clip(fields.TradeAmt) };
}

// ─── 查詢訂單（QueryTradeInfo）──────────────────────────────────────────────────

/**
 * 向綠界查詢一筆交易的實際狀態（伺服器對伺服器）。
 *
 * 綠界限制：TimeStamp 僅 3 分鐘內有效；呼叫太頻繁會回 HTTP 403 並需等 30 分鐘，
 * 所以只在「收到付款通知」與「後台人工核對」時呼叫，不開放給前台輪詢。
 *
 * @returns {Promise<{ state: 'ok', trade: object } | { state: 'unavailable', reason: string }>}
 */
export async function queryTrade(credentials, merchantTradeNo, { fetchImpl = fetch, timeoutMs = 5000, now = Date.now() } = {}) {
    if (!TRADE_NO_FORMAT.test(merchantTradeNo || '')) return { state: 'unavailable', reason: 'invalid_trade_no' };

    const params = {
        MerchantID: credentials.merchantId,
        MerchantTradeNo: merchantTradeNo,
        TimeStamp: String(Math.floor(now / 1000)), // Unix 秒（不是毫秒）
    };
    params.CheckMacValue = signFields(params, credentials);

    let res;
    let text;
    try {
        res = await fetchImpl(`${credentials.baseUrl}/Cashier/QueryTradeInfo/V5`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams(params).toString(),
            signal: AbortSignal.timeout(timeoutMs),
        });
        text = await res.text();
    } catch (err) {
        return { state: 'unavailable', reason: err?.name === 'TimeoutError' ? 'timeout' : 'network_error' };
    }
    if (!res.ok) return { state: 'unavailable', reason: `http_${res.status}` };

    // 回應是未經 URL 編碼的 k=v&k=v 純文字；開頭的 BOM、結尾的換行都不屬於內容，留著會讓檢查碼不符
    text = text.replace(/^\uFEFF/, '').trim();

    const trade = {};
    for (const [key, value] of new URLSearchParams(text).entries()) {
        if (Object.prototype.hasOwnProperty.call(trade, key)) return { state: 'unavailable', reason: 'malformed_response' };
        trade[key] = value;
    }
    if (!trade.CheckMacValue || !verifySignature(trade, credentials)) return { state: 'unavailable', reason: 'unverified_response' };
    if (trade.MerchantID !== credentials.merchantId || trade.MerchantTradeNo !== merchantTradeNo) {
        return { state: 'unavailable', reason: 'mismatched_response' };
    }
    return { state: 'ok', trade };
}

// 確定沒有收到款項的交易狀態：10200095 消費者未完成付款、10200047 查無此交易（客人沒有真的進到付款頁）
const FAILED_TRADE_STATUSES = new Set(['10200095', '10200047']);

/**
 * 判讀查詢結果是否足以認定「這張訂單已收到款項」。
 * 不認得的狀態代碼一律是 unknown：不可當成已付款，也不可當成「確定沒付款」而請客人再付一次。
 * @returns {'paid'|'unpaid'|'failed'|'mismatch'|'unknown'}
 */
export function classifyTrade(trade, order) {
    const status = String(trade?.TradeStatus ?? '');
    if (status === '0') return 'unpaid';
    if (FAILED_TRADE_STATUSES.has(status)) return 'failed';
    if (status !== '1') return 'unknown';
    if (Number(trade.TradeAmt) !== Number(order.total_amount)) return 'mismatch';
    if (trade.CustomField1 !== compactId(order.id)) return 'mismatch';
    return 'paid';
}
