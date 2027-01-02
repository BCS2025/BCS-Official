import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { isProductionDeploy } from './site.js';

export const LINE_PAY_PROD_BASE = 'https://api-pay.line.me';
export const LINE_PAY_SANDBOX_BASE = 'https://sandbox-api-pay.line.me';

const LINE_PAY_DISABLED_MESSAGES = {
    missing_credentials: 'LINE Pay 環境變數未設定（需要 LINE_PAY_CHANNEL_ID / LINE_PAY_CHANNEL_SECRET）',
    bad_api_base: 'LINE_PAY_API_BASE 只能是 LINE Pay 的正式或 Sandbox 網址',
    sandbox_in_production: 'LINE Pay 仍是 Sandbox（測試）設定，正式站已停用。請將 LINE_PAY_API_BASE 設為 https://api-pay.line.me 並換成正式的 Channel ID／Secret',
};

/**
 * LINE Pay 目前能不能用。
 *
 * 正式站一律拒絕 Sandbox：Sandbox 的「付款」不會真的扣款，
 * 正式站若還接著 Sandbox，訂單會被標成已付款並自動建立物流單，等於免費出貨。
 * 沒設定 LINE_PAY_API_BASE 時預設是 Sandbox，所以正式站必須明確設定正式網址才會啟用。
 */
export function getLinePayStatus() {
    const channelId = (process.env.LINE_PAY_CHANNEL_ID || '').trim();
    const channelSecret = (process.env.LINE_PAY_CHANNEL_SECRET || '').trim();
    let apiBase = (process.env.LINE_PAY_API_BASE || LINE_PAY_SANDBOX_BASE).trim();
    while (apiBase.endsWith('/')) apiBase = apiBase.slice(0, -1);
    const test = apiBase !== LINE_PAY_PROD_BASE;

    let reason = null;
    if (!channelId || !channelSecret) reason = 'missing_credentials';
    else if (apiBase !== LINE_PAY_PROD_BASE && apiBase !== LINE_PAY_SANDBOX_BASE) reason = 'bad_api_base';
    else if (test && isProductionDeploy()) reason = 'sandbox_in_production';

    return { enabled: reason === null, test, reason, channelId, channelSecret, apiBase };
}

export function getLinePayEnv() {
    const status = getLinePayStatus();
    if (!status.enabled) throw new Error(LINE_PAY_DISABLED_MESSAGES[status.reason]);
    const merchantDeviceProfileId = process.env.LINE_PAY_MERCHANT_DEVICE_PROFILE_ID || null;
    return {
        channelId: status.channelId,
        channelSecret: status.channelSecret,
        apiBase: status.apiBase,
        merchantDeviceProfileId,
    };
}

export function getSupabaseAdmin() {
    const url = process.env.VITE_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    // 不再 fallback 成 anon key：若沒設 service_role key，寧可明確報錯，
    // 也不要默默用 anon 權限跑後端（RLS 開啟後 anon 會讀不到 orders）。
    if (!url || !key) {
        throw new Error('Supabase 後端環境變數未設定（需要 VITE_SUPABASE_URL 與 SUPABASE_SERVICE_ROLE_KEY）');
    }
    return createClient(url, key, { auth: { persistSession: false } });
}

function sign({ channelSecret, path, payload, nonce }) {
    const message = channelSecret + path + payload + nonce;
    return crypto.createHmac('sha256', channelSecret).update(message).digest('base64');
}

/**
 * 呼叫 LINE Pay Online API v3。
 *
 * 逾時或連不上時不會 throw，而是回 httpStatus 0：呼叫端必須把它當成「不知道結果」，
 * 不可當成「失敗」——LINE Pay 可能已經處理完成，只是回應沒有送到。
 *
 * 官方建議的讀取逾時（developers-pay.line.me/online-api-v3）：付款確認至少 40 秒，其餘至少 20 秒。
 *
 * @returns {Promise<{ httpStatus: number, data: object }>}
 */
export async function callLinePay({ method = 'POST', path, body, timeoutMs = 20000 }) {
    const { channelId, channelSecret, apiBase, merchantDeviceProfileId } = getLinePayEnv();
    const nonce = crypto.randomUUID();
    // 簽章原文與實際送出的內容必須一字不差；GET 沒有內容，簽章原文就只有路徑
    const payload = method === 'GET' ? '' : JSON.stringify(body ?? {});
    const signature = sign({ channelSecret, path, payload, nonce });

    const headers = {
        'Content-Type': 'application/json',
        'X-LINE-ChannelId': channelId,
        'X-LINE-Authorization-Nonce': nonce,
        'X-LINE-Authorization': signature,
    };
    if (merchantDeviceProfileId) headers['X-LINE-MerchantDeviceProfileId'] = merchantDeviceProfileId;

    let httpStatus;
    let text;
    try {
        const res = await fetch(`${apiBase}${path}`, {
            method,
            headers,
            ...(method === 'GET' ? {} : { body: payload }),
            signal: AbortSignal.timeout(timeoutMs),
        });
        httpStatus = res.status;
        text = await res.text();
    } catch (err) {
        console.error('[linepay] 沒有收到 LINE Pay 的回應：', { method, reason: err?.name || 'network_error' });
        return { httpStatus: 0, data: {} };
    }

    let data = null;
    try {
        // transactionId 是 19 位數，超過 JavaScript 整數的精確範圍；直接 JSON.parse 會被
        // 四捨五入成「另一個號碼」。先把它改成字串再解析，才能拿來綁定訂單與退款。
        data = JSON.parse(text.replace(/"(transactionId|refundTransactionId)"\s*:\s*(\d+)/g, '"$1":"$2"'));
    } catch { /* non-JSON response */ }
    return { httpStatus, data: data && typeof data === 'object' ? data : {} };
}

// 收到這些代碼時，無法判斷 LINE Pay 有沒有處理完成：
//   1145 付款處理中、1152 重複的交易、1172 已有相同訂單編號的交易紀錄、1198 重複呼叫、
//   1199 處理中發生內部錯誤、190X 暫時錯誤、1999 退款 API 註明可以重試的錯誤、9000 內部錯誤
const UNCLEAR_LINE_PAY_CODES = /^(1145|1152|1172|1198|1199|190\d|1999|9000)$/;

/** LINE Pay 回報成功 */
export function isLinePaySuccess({ httpStatus, data }) {
    return httpStatus === 200 && data?.returnCode === '0000';
}

/** LINE Pay 明確拒絕了這次要求（而不是「不知道有沒有完成」） */
export function isLinePayRejection({ httpStatus, data }) {
    const code = String(data?.returnCode ?? '');
    return httpStatus === 200 && /^\d{4}$/.test(code) && code !== '0000' && !UNCLEAR_LINE_PAY_CODES.test(code);
}

const LINE_PAY_REQUEST_STATES = {
    '0000': 'not_authorized',
    '0110': 'authorized',
    '0121': 'cancelled',
    '0122': 'failed',
    '0123': 'captured',
    1150: 'not_found',
};

/**
 * 查詢一次付款要求目前的狀態（GET /v3/payments/requests/{transactionId}/check）。
 *
 * @returns {Promise<'not_authorized'|'authorized'|'cancelled'|'failed'|'captured'|'not_found'|'unknown'>}
 *   not_authorized 客人還沒在 LINE Pay 完成驗證；authorized 已驗證但尚未請款；
 *   captured 已經收款；unknown 查不到結果（連線問題或設定錯誤），不可當成「沒付款」
 */
export async function checkLinePayRequest(transactionId, { timeoutMs = 20000 } = {}) {
    const { httpStatus, data } = await callLinePay({
        method: 'GET',
        path: `/v3/payments/requests/${encodeURIComponent(transactionId)}/check`,
        timeoutMs,
    });
    const code = String(data.returnCode ?? '');
    if (httpStatus === 200 && Object.prototype.hasOwnProperty.call(LINE_PAY_REQUEST_STATES, code)) {
        return LINE_PAY_REQUEST_STATES[code];
    }
    console.error('[linepay] 查詢付款狀態失敗：', { httpStatus, returnCode: data.returnCode, returnMessage: data.returnMessage });
    return 'unknown';
}

export async function assertAdmin(req) {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) throw { status: 401, message: '缺少授權 Token' };
    const token = authHeader.slice(7);

    const url = process.env.VITE_SUPABASE_URL;
    const anonKey = process.env.VITE_SUPABASE_ANON_KEY;
    if (!url || !anonKey) throw { status: 500, message: '伺服器未設定 Supabase 環境變數' };

    const authClient = createClient(url, anonKey, { auth: { persistSession: false } });
    const { data, error } = await authClient.auth.getUser(token);
    if (error || !data?.user) throw { status: 401, message: '登入狀態無效，請重新登入' };

    // 第二道鎖：除了「是有效登入者」外，再確認是「管理員 Email」。
    // 即使未來不慎開啟公開註冊，非白名單帳號也無法呼叫後台 API。
    // 預設白名單可由 Vercel 環境變數 ADMIN_EMAILS（逗號分隔）覆寫。
    const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'admin@bcs.tw,stella@bcs.tw')
        .split(',')
        .map(e => e.trim().toLowerCase())
        .filter(Boolean);
    const userEmail = (data.user.email || '').toLowerCase();
    if (!ADMIN_EMAILS.includes(userEmail)) {
        throw { status: 403, message: '此帳號無管理員權限' };
    }

    return data.user;
}

const GAS_TIMEOUT_MS = 20000;

// 通知腳本回覆「沒有送達」（status:'undelivered'）時附上的原因
const GAS_UNDELIVERED_REASONS = new Set([
    'unverified',         // 腳本無法向官網查證這則通知，所以沒有寄信給客人
    'mail_failed',        // 給客人的信寄不出去
    'owner_alert_failed', // 給店主的 LINE 與備援信都沒有送出
    'throttled',          // 短時間內的系統提醒太多，暫停推送
]);

function undeliveredReason(reply) {
    if (reply?.status === 'undelivered' && GAS_UNDELIVERED_REASONS.has(reply.reason)) return reply.reason;
    return reply?.status === 'error' ? 'script_error' : 'unexpected_response';
}

async function recordUndelivered(payload, context, failureReason) {
    try {
        const { error } = await getSupabaseAdmin().from('notification_failures').insert([{
            context,
            payload: { ...payload, failureReason },
            failed_at: new Date().toISOString(),
        }]);
        if (error) console.error('[gas] notification_failures 寫入也失敗：', error.message);
    } catch (dbErr) {
        console.error('[gas] notification_failures 寫入也失敗：', dbErr.message);
    }
}

/**
 * 送一則通知給 GAS 通知腳本（由它寄信給客人、推 LINE 給店主）。
 *
 * 只有「HTTP 成功，而且腳本回覆 status:'success'」才算送達：
 * GAS 腳本執行失敗、部署過期或權限不足時，Google 一樣可能回 HTTP 200，內容卻是一頁 HTML 錯誤訊息。
 * 其餘情況一律寫進 notification_failures，讓店主在後台看得到「這則通知可能沒有送出」。
 * 唯一的例外是 throttled：只會發生在系統提醒，而提醒的內容呼叫端（recordProblem）已經另外寫了紀錄。
 *
 * @returns {Promise<{ ok: boolean, reason?: string, status?: number|null }>}
 */
export async function notifyGASServer(payload, context) {
    const url = process.env.VITE_GAS_WEBHOOK_URL;
    if (!url) {
        console.warn('[gas] VITE_GAS_WEBHOOK_URL 未設定，略過通知', { context });
        // Preview／本機本來就可能沒有設定；正式站漏設則每一則通知都會消失，必須留下紀錄
        if (isProductionDeploy()) await recordUndelivered(payload, context, 'no_webhook_url');
        return { ok: false, reason: 'no_webhook_url' };
    }

    let reason;
    let status = null;
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(GAS_TIMEOUT_MS),
        });
        status = res.status;
        const text = await res.text();
        if (!res.ok) {
            reason = `http_${res.status}`;
        } else {
            let reply = null;
            try { reply = JSON.parse(text); } catch { /* 不是 JSON，視為沒有送達 */ }
            if (reply?.status === 'success') return { ok: true, status };
            reason = undeliveredReason(reply);
        }
    } catch (err) {
        reason = err?.name === 'TimeoutError' ? 'timeout' : 'network_error';
    }

    console.error(`[gas] 通知未確認送達（${context}）：`, reason);
    if (reason !== 'throttled') await recordUndelivered(payload, context, reason);
    return { ok: false, reason, status };
}

export function buildPackagesFromItems(items, totalAmount) {
    const products = (items || []).map((item, idx) => {
        const name = item.productName || item.productId || `商品${idx + 1}`;
        const quantity = Number(item.quantity) || 1;
        const lineTotal = Number(item.price) || 0;
        const unitPrice = Math.round(lineTotal / quantity);
        return {
            id: String(item.productId || `p${idx}`),
            name: String(name).slice(0, 100),
            quantity,
            price: unitPrice,
        };
    });

    const productsTotal = products.reduce((sum, p) => sum + p.price * p.quantity, 0);
    const packageAmount = Math.max(productsTotal, 0);
    const shippingDelta = totalAmount - packageAmount;

    // 折扣金額大於運費時，商品明細加總會超過應付金額；LINE Pay 要求兩者相等，否則整筆被拒絕。
    // 這種情況改送「一筆訂單總額」，完整明細以訂單確認信為準。
    if (shippingDelta < 0) {
        return [{
            id: 'bcs-pkg-1',
            amount: totalAmount,
            name: '比創空間・販創所',
            products: [{ id: 'order-total', name: '販創所訂單（已含優惠折抵）', quantity: 1, price: totalAmount }],
        }];
    }

    return [{
        id: 'bcs-pkg-1',
        amount: packageAmount + Math.max(0, shippingDelta),
        name: '比創空間・販創所',
        products: shippingDelta > 0
            ? [...products, { id: 'shipping', name: '運費', quantity: 1, price: shippingDelta }]
            : products,
    }];
}
