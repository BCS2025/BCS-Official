import crypto from 'node:crypto';
import { generateCheckMacValue, verifyCheckMacValue } from '../logistics/_lib/check-mac.js';
import { notifyGASServer } from './linepay.js';
import { tryAutoCreateLogistics } from '../logistics/_lib/create-order-core.js';
import { getPriceCalculator } from '../../src/lib/productPricing.js';
import { calculateOrderTotal } from '../../src/lib/orderTotals.js';
import { PRODUCTS } from '../../src/data/products.js';

export const CREDIT_CARD = 'credit_card';

const PRODUCTION_BASE_URL = 'https://payment.ecpay.com.tw';
const STAGE_BASE_URL = 'https://payment-stage.ecpay.com.tw';
const RECEIPT_FORMAT = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;

/**
 * 讀取綠界金流設定，缺值或環境配錯時回傳 null。
 *
 * 正式站（VERCEL_ENV=production）禁止使用測試環境：
 * 測試卡號是公開的，若正式站指向 stage，任何人都能用假卡把訂單變成「已付款」。
 */
export function getEcpayPaymentEnv(env = process.env) {
    const merchantId = (env.ECPAY_PAYMENT_MERCHANT_ID || '').trim();
    const hashKey = (env.ECPAY_PAYMENT_HASH_KEY || '').trim();
    const hashIv = (env.ECPAY_PAYMENT_HASH_IV || '').trim();
    const baseUrl = (env.ECPAY_PAYMENT_BASE_URL || '').trim().replace(/\/+$/, '');

    if (!merchantId || !hashKey || !hashIv) {
        return null; // 尚未設定刷卡
    }
    if (baseUrl !== PRODUCTION_BASE_URL && baseUrl !== STAGE_BASE_URL) {
        console.error('[ecpay] ECPAY_PAYMENT_BASE_URL 必須是綠界正式或測試網址');
        return null;
    }
    const isStage = baseUrl === STAGE_BASE_URL;
    if (isStage && env.VERCEL_ENV === 'production') {
        console.error('[ecpay] 正式站不可使用綠界測試環境，刷卡已停用');
        return null;
    }
    return { merchantId, hashKey, hashIv, baseUrl, isStage };
}

/**
 * 前台是否開放刷卡。關閉時只擋新的付款，
 * 已經送到綠界的付款仍會照常入帳，不會收了錢卻沒更新訂單。
 */
export function isCardCheckoutOpen(paymentEnv, env = process.env) {
    return !!paymentEnv && env.ECPAY_PAYMENT_ENABLED === 'true';
}

export function isValidOrderRef({ orderId, receipt } = {}) {
    return typeof orderId === 'string' && /^ORD-\d{6}$/.test(orderId)
        && typeof receipt === 'string' && RECEIPT_FORMAT.test(receipt);
}

/** 綠界 MerchantTradeNo：20 碼內英數字，每次付款嘗試都要不同 */
export function createMerchantTradeNo(orderId, now = Date.now()) {
    const digits = String(orderId).replace(/\D/g, '').slice(-6);
    const random = crypto.randomBytes(1).toString('hex').toUpperCase();
    return `BC${digits}${now.toString(36).toUpperCase()}${random}`.slice(0, 20);
}

export function formatTradeDate(now = Date.now()) {
    const iso = new Date(now + 8 * 3600 * 1000).toISOString(); // 固定用台灣時間
    return `${iso.slice(0, 10).replace(/-/g, '/')} ${iso.slice(11, 19)}`;
}

function buildItemName(items) {
    const names = (items || []).map((item) => {
        const name = String(item.productName || '商品')
            .replace(/[^\p{L}\p{N} ().-]/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 40) || '商品';
        return `${name} x ${Number(item.quantity) || 1}`;
    });
    // 綠界上限 400 字，超過會截斷並造成檢查碼錯誤；這裡以整項為單位提早收尾
    let result = '';
    for (const name of names) {
        const next = result ? `${result}#${name}` : name;
        if (next.length > 180) return `${result}#其他商品`;
        result = next;
    }
    return result || '比創空間商品';
}

export function buildCheckoutFields({ env, order, returnUrl, resultUrl, backUrl, now = Date.now() }) {
    const fields = {
        MerchantID: env.merchantId,
        MerchantTradeNo: createMerchantTradeNo(order.order_id, now),
        MerchantTradeDate: formatTradeDate(now),
        PaymentType: 'aio',
        TotalAmount: String(order.total_amount),
        TradeDesc: '比創空間販創所訂單',
        ItemName: buildItemName(order.items),
        ReturnURL: returnUrl,
        OrderResultURL: resultUrl,
        ClientBackURL: backUrl,
        ChoosePayment: 'Credit',
        EncryptType: '1',
        CustomField1: order.id,
    };
    fields.CheckMacValue = generateCheckMacValue(fields, env.hashKey, env.hashIv, 'sha256');
    return fields;
}

/** 驗證綠界回傳內容確實來自綠界，且屬於本商店 */
export function isAuthenticNotification(params, env) {
    return params?.MerchantID === env.merchantId
        && verifyCheckMacValue(params, env.hashKey, env.hashIv, 'sha256');
}

/**
 * 以資料庫中的售價、優惠碼、運費重算訂單應付金額。
 * orders.total_amount 由瀏覽器寫入，不能直接拿去刷卡。
 *
 * @returns {Promise<{ ok: boolean, expected?: number, reason?: string }>}
 */
export async function checkOrderAmount(supabase, order) {
    const items = Array.isArray(order.items) ? order.items : [];
    if (!items.length) return { ok: false, reason: 'empty_order' };

    const ids = [...new Set(items.map(item => item.productId))];
    const { data: products, error: productError } = await supabase
        .from('products')
        .select('id, price, sale_price, pricing_logic, config_schema, is_active')
        .in('id', ids);
    if (productError) throw productError;

    const pricedItems = [];
    for (const item of items) {
        const product = (products || []).find(p => p.id === item.productId);
        const quantity = Number(item.quantity);
        if (!product || product.is_active === false) return { ok: false, reason: 'product_unavailable' };
        if (!Number.isInteger(quantity) || quantity <= 0) return { ok: false, reason: 'invalid_quantity' };
        const calculate = getPriceCalculator(product, PRODUCTS.find(p => p.id === product.id));
        pricedItems.push({ productId: item.productId, price: calculate(item, quantity) });
    }

    let coupon = null;
    if (order.coupon_code) {
        const { data, error } = await supabase.rpc('validate_coupon', { p_code: order.coupon_code });
        if (error) throw error;
        if (!data?.valid) return { ok: false, reason: 'coupon_invalid' };
        coupon = data;
    }

    const { data: shippingMethod, error: shippingError } = await supabase
        .from('shipping_methods')
        .select('id, price, free_shipping_threshold')
        .eq('id', order.user_info?.shippingMethod || '')
        .eq('is_active', true)
        .maybeSingle();
    if (shippingError) throw shippingError;
    if (!shippingMethod) return { ok: false, reason: 'shipping_unavailable' };

    const { total } = calculateOrderTotal({ items: pricedItems, coupon, shippingMethod });
    if (!Number.isInteger(total) || total <= 0) return { ok: false, reason: 'invalid_total', expected: total };
    if (total !== Number(order.total_amount)) return { ok: false, reason: 'amount_mismatch', expected: total };
    return { ok: true, expected: total };
}

async function recordProblem(supabase, context, payload) {
    console.error(`[ecpay] ${context}`, payload);
    const { error } = await supabase.from('notification_failures').insert([{
        context,
        payload,
        failed_at: new Date().toISOString(),
    }]);
    if (error) console.error('[ecpay] notification_failures 寫入失敗：', error.message);
}

/**
 * 依「已驗證檢查碼」的綠界通知更新訂單。
 * 綠界會重送通知，ReturnURL 與 OrderResultURL 也會各來一次且順序不定，
 * 所以入帳用單一條件式 UPDATE，只有第一個成功的請求會發通知、建物流單。
 */
export async function settleOrder({ supabase, env, params, statusWebhookUrl }) {
    const { data: order, error } = await supabase
        .from('orders')
        .select('id, order_id, items, user_info, total_amount, status, payment_method, payment_status, payment_ref')
        .eq('id', params.CustomField1 || '')
        .maybeSingle();
    if (error) throw error;

    const summary = {
        orderId: order?.order_id || null,
        merchantTradeNo: params.MerchantTradeNo,
        tradeNo: params.TradeNo,
        amount: params.TradeAmt,
        rtnCode: params.RtnCode,
        rtnMsg: params.RtnMsg,
    };

    // 綠界後台的「模擬付款」沒有真的收到錢，不可入帳
    if (params.SimulatePaid === '1') return { outcome: 'simulated', order };

    if (!order || order.payment_method !== CREDIT_CARD) {
        await recordProblem(supabase, 'ecpay_unknown_order', summary);
        return { outcome: 'unknown_order', order: null };
    }

    if (params.RtnCode !== '1') {
        // 10300066 = 交易結果待確認，維持待付款
        if (params.RtnCode !== '10300066') {
            const { error: failError } = await supabase
                .from('orders')
                .update({ payment_status: 'failed' })
                .eq('id', order.id)
                .eq('payment_status', 'pending');
            if (failError) throw failError;
        }
        return { outcome: 'not_paid', order };
    }

    if (Number(params.TradeAmt) !== Number(order.total_amount)) {
        await recordProblem(supabase, 'ecpay_amount_mismatch', { ...summary, orderAmount: order.total_amount });
        return { outcome: 'amount_mismatch', order };
    }

    const paymentRef = `${params.MerchantTradeNo}/${params.TradeNo}`;
    const paidAt = new Date().toISOString();
    const isOpen = order.status === 'pending';
    const { data: updated, error: updateError } = await supabase
        .from('orders')
        .update({
            ...(isOpen ? { status: 'paid' } : {}),
            payment_status: 'paid',
            payment_ref: paymentRef,
            paid_at: paidAt,
        })
        .eq('id', order.id)
        .in('payment_status', ['pending', 'failed'])
        .select('id');
    if (updateError) throw updateError;

    if (!updated?.length) {
        // 沒更新到任何列 = 已入帳。重讀一次，分辨「同一筆重送」與「客人重複刷卡」
        const { data: current, error: readError } = await supabase
            .from('orders').select('payment_ref').eq('id', order.id).maybeSingle();
        if (readError) throw readError;
        if (current?.payment_ref === paymentRef) return { outcome: 'already_paid', order };
        await recordProblem(supabase, 'ecpay_duplicate_payment', { ...summary, firstPayment: current?.payment_ref });
        return { outcome: 'duplicate_payment', order };
    }

    if (!isOpen) {
        // 訂單已取消才收到款項：記錄下來由人工退刷，不自動出貨
        await recordProblem(supabase, 'ecpay_paid_after_closed', { ...summary, orderStatus: order.status });
        return { outcome: 'paid', order };
    }

    await notifyGASServer({
        type: 'payment_confirmed',
        orderId: order.order_id,
        totalAmount: order.total_amount,
        paymentMethod: CREDIT_CARD,
        transactionId: params.TradeNo,
        paidAt,
        customer: order.user_info,
        items: order.items,
    }, 'payment_confirm');

    // 測試環境的付款是假的，不可真的建立物流單
    if (!env.isStage) await tryAutoCreateLogistics(supabase, order.order_id, statusWebhookUrl);

    return { outcome: 'paid', order };
}
