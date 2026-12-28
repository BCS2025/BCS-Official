/**
 * 綠界信用卡付款。所有動作合併成一個 Serverless Function（網址由 vercel.json 對應），
 * 因為 Vercel Hobby 方案每次部署最多 12 個 Function，加上這個剛好用滿。
 *
 *   GET  /api/ecpay/config    前台查詢是否開放刷卡
 *   POST /api/ecpay/checkout  核對金額並產生綠界付款表單
 *   POST /api/ecpay/return    綠界伺服器付款通知（ReturnURL）
 *   POST /api/ecpay/result    客人付款後由瀏覽器帶回（OrderResultURL）
 *   POST /api/ecpay/status    付款結果頁查詢訂單狀態
 */
import { getSupabaseAdmin } from './_lib/linepay.js';
import { deriveBaseUrl, getStatusWebhookUrl } from './logistics/_lib/url-helpers.js';
import {
    CREDIT_CARD,
    buildCheckoutFields,
    checkOrderAmount,
    getEcpayPaymentEnv,
    isCardCheckoutOpen,
    isAuthenticNotification,
    isValidOrderRef,
    settleOrder,
} from './_lib/ecpay-payment.js';

const AMOUNT_ERRORS = {
    product_unavailable: '訂單中有商品已下架，請重新下單。',
    coupon_invalid: '優惠碼已失效，請重新下單。',
    shipping_unavailable: '所選的配送方式目前無法使用，請重新下單。',
};

function parseBody(req) {
    if (req.body && typeof req.body === 'object') return req.body;
    if (typeof req.body !== 'string') return {};
    try { return JSON.parse(req.body); } catch { return Object.fromEntries(new URLSearchParams(req.body)); }
}

function resultPageUrl(baseUrl, order) {
    const query = order ? `?orderId=${encodeURIComponent(order.order_id)}` : '';
    // 訂單憑證放在 # 之後，不會進伺服器紀錄或分析工具
    const hash = order ? `#receipt=${order.id}` : '';
    return `${baseUrl}/store/payment/result${query}${hash}`;
}

async function findCardOrder(supabase, { orderId, receipt }) {
    const { data, error } = await supabase
        .from('orders')
        .select('id, order_id, items, user_info, total_amount, coupon_code, status, payment_status')
        .eq('id', receipt)
        .eq('order_id', orderId)
        .eq('payment_method', CREDIT_CARD)
        .maybeSingle();
    if (error) throw error;
    return data;
}

function config(req, res) {
    const env = getEcpayPaymentEnv();
    const enabled = isCardCheckoutOpen(env);
    return res.status(200).json({ enabled, test: enabled && env.isStage });
}

async function checkout(req, res) {
    const env = getEcpayPaymentEnv();
    if (!isCardCheckoutOpen(env)) return res.status(503).json({ error: '信用卡付款暫時停用，請改用其他付款方式。' });

    const ref = parseBody(req);
    if (!isValidOrderRef(ref)) return res.status(400).json({ error: '訂單資料不完整，請重新下單。' });

    const supabase = getSupabaseAdmin();
    const order = await findCardOrder(supabase, ref);
    if (!order) return res.status(404).json({ error: '查無此訂單。' });
    if (order.payment_status === 'paid') return res.status(409).json({ error: '此訂單已完成付款，請勿重複付款。' });
    if (order.status !== 'pending') return res.status(409).json({ error: '此訂單已關閉，請重新下單。' });

    const amount = await checkOrderAmount(supabase, order);
    if (!amount.ok) {
        console.error('[ecpay/checkout] 金額核對未通過：', {
            orderId: order.order_id, reason: amount.reason, expected: amount.expected, actual: order.total_amount,
        });
        return res.status(409).json({ error: AMOUNT_ERRORS[amount.reason] || '商品價格已更新，請清空購物車後重新下單。' });
    }

    const baseUrl = deriveBaseUrl(req);
    const callbackBase = (process.env.ECPAY_PAYMENT_CALLBACK_BASE_URL || baseUrl).replace(/\/+$/, '');
    return res.status(200).json({
        action: `${env.baseUrl}/Cashier/AioCheckOut/V5`,
        fields: buildCheckoutFields({
            env,
            order,
            returnUrl: `${callbackBase}/api/ecpay/return`,
            resultUrl: `${baseUrl}/api/ecpay/result`,
            backUrl: `${baseUrl}/store/payment/result?orderId=${encodeURIComponent(order.order_id)}`,
        }),
    });
}

async function returnNotification(req, res) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    const env = getEcpayPaymentEnv();
    const params = parseBody(req);
    if (!env || !isAuthenticNotification(params, env)) {
        console.error('[ecpay/return] 檢查碼驗證失敗或缺少綠界設定');
        return res.status(400).send('0|CheckMacValue Error');
    }
    try {
        const { outcome } = await settleOrder({
            supabase: getSupabaseAdmin(), env, params, statusWebhookUrl: getStatusWebhookUrl(req),
        });
        console.log('[ecpay/return]', params.MerchantTradeNo, outcome);
        return res.status(200).send('1|OK');
    } catch (err) {
        // 不回 1|OK，綠界會在 5–15 分鐘後重送
        console.error('[ecpay/return] 處理失敗，等待綠界重送：', err.message);
        return res.status(500).send('0|Error');
    }
}

async function customerResult(req, res) {
    const env = getEcpayPaymentEnv();
    const params = parseBody(req);
    let order = null;
    if (env && isAuthenticNotification(params, env)) {
        try {
            ({ order } = await settleOrder({
                supabase: getSupabaseAdmin(), env, params, statusWebhookUrl: getStatusWebhookUrl(req),
            }));
        } catch (err) {
            // 入帳以 ReturnURL 為準，這裡失敗仍把客人帶回結果頁
            console.error('[ecpay/result] 處理失敗：', err.message);
        }
    } else {
        console.error('[ecpay/result] 檢查碼驗證失敗或缺少綠界設定');
    }
    res.setHeader('Location', resultPageUrl(deriveBaseUrl(req), order));
    return res.status(303).end();
}

async function status(req, res) {
    const ref = parseBody(req);
    if (!isValidOrderRef(ref)) return res.status(400).json({ error: '訂單資料不完整。' });
    const order = await findCardOrder(getSupabaseAdmin(), ref);
    if (!order) return res.status(404).json({ error: '查無此訂單。' });
    return res.status(200).json({
        orderId: order.order_id,
        totalAmount: order.total_amount,
        paymentStatus: order.payment_status,
        canRetry: order.status === 'pending' && order.payment_status !== 'paid',
    });
}

const ROUTES = {
    config: ['GET', config],
    checkout: ['POST', checkout],
    return: ['POST', returnNotification],
    result: ['POST', customerResult],
    status: ['POST', status],
};

export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    const route = Object.hasOwn(ROUTES, req.query?.action) ? ROUTES[req.query.action] : null;
    if (!route) return res.status(404).json({ error: 'Not found' });
    const [method, run] = route;
    if (req.method !== method) {
        res.setHeader('Allow', method);
        return res.status(405).json({ error: 'Method not allowed' });
    }
    try {
        return await run(req, res);
    } catch (err) {
        console.error(`[ecpay/${req.query.action}] 例外：`, err);
        return res.status(500).json({ error: '系統忙碌中，請稍後再試。' });
    }
}
