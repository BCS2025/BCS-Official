import {
    buildPackagesFromItems,
    callLinePay,
    checkLinePayRequest,
    getLinePayStatus,
    getSupabaseAdmin,
    isLinePaySuccess,
} from '../_lib/linepay.js';
import { LINE_PAY_ORDER_COLUMNS, creditLinePayOrder } from '../_lib/linepay-settle.js';
import { checkOrderAmount } from '../_lib/order-amount.js';
import { hasProblemRecord, recordProblem, reportRenamedItems } from '../_lib/alerts.js';
import { getSiteBase } from '../_lib/site.js';
import { AMOUNT_REASON_LABELS } from '../../src/lib/orderTotals.js';
import { isTestPaymentRef, linePayTransactionId, toLinePayRef } from '../../src/lib/paymentRef.js';

const SETTLED_STATUSES = ['paid', 'refunded', 'partial_refunded'];
const RETRYABLE_STATUSES = ['pending', 'failed'];
const RECEIPT_FORMAT = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const TRANSACTION_ID_FORMAT = /^\d{1,25}$/;
// LINE Pay 已經有相同訂單編號的付款紀錄
const ORDER_EXISTS_CODE = '1172';

// 上次請款沒有得到明確結果時，最多請客人等多久才能再開新的付款。
//   authorized：客人已驗證、LINE Pay 還沒請款——我們送出的請款可能還在處理，等一小時就足夠
//   unknown   ：連狀態都查不到
const UNCLEAR_CONFIRM_HOLD_MS = { authorized: 60 * 60 * 1000, unknown: 24 * 60 * 60 * 1000 };

const ALREADY_PAID = { error: '訂單已付款，請勿重複付款', code: 'already_paid' };

/**
 * 重新付款前，先確認「上一次 LINE Pay 付款」的結果。
 * LINE Pay 只有在付款確認（confirm）時才會真的請款；若那一次請款成功、但回應沒有送到本站，
 * 訂單會停在待付款，直接再開一筆就會重複收款。
 *
 * @returns {Promise<object|null>} 不可以開新的付款時，回傳要給前台的訊息；可以付款回傳 null
 */
async function checkPreviousAttempt(req, supabase, order, test) {
    if (!order.payment_ref || isTestPaymentRef(order.payment_ref) !== test) return null;
    const transactionId = linePayTransactionId(order.payment_ref);
    if (!TRANSACTION_ID_FORMAT.test(transactionId)) return null;

    const state = await checkLinePayRequest(transactionId);
    if (state === 'captured') {
        await creditLinePayOrder({
            supabase,
            order,
            transactionId,
            test,
            source: 'request',
            statusWebhookUrl: process.env.VITE_LOGISTICS_STATUS_WEBHOOK_URL || `${getSiteBase(req)}/api/logistics/status-webhook`,
        });
        return ALREADY_PAID;
    }
    // 只有「上次請款沒有拿到明確結果」才需要請客人等：從來沒有送出請款的交易不可能扣到款，
    // 不必因為客人中途離開、或查詢服務暫時有問題就擋住付款。
    const withinMs = UNCLEAR_CONFIRM_HOLD_MS[state];
    if (withinMs && order.payment_status === 'pending'
        && await hasProblemRecord(supabase, 'linepay_confirm_unknown', 'transactionId', transactionId, { withinMs })) {
        return { error: '上一筆 LINE Pay 付款的結果還在確認中，請稍候幾分鐘再試，先不要重複付款。', code: 'confirming' };
    }
    return null;
}

export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return res.status(405).json({ error: 'Method not allowed' });
    }

    let body = req.body;
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch { body = {}; }
    }
    const { orderId, receipt } = body || {};
    if (typeof orderId !== 'string' || !orderId || orderId.length > 64) {
        return res.status(400).json({ error: '缺少 orderId', code: 'bad_request' });
    }
    // 訂單憑證（下單時由客人的瀏覽器產生的訂單列 id）：只有下單的人知道。
    // 沒有它，外人只要猜到訂單編號就能替別人的訂單反覆建立 LINE Pay 交易、把原本的付款擠掉。
    if (typeof receipt !== 'string' || !RECEIPT_FORMAT.test(receipt)) {
        return res.status(400).json({ error: '訂單資料不正確，請重新整理頁面後再試', code: 'bad_request' });
    }

    // 正式站仍是 Sandbox 設定、或金鑰沒設：不建立付款（原因見 getLinePayStatus 的說明）
    const linePay = getLinePayStatus();
    if (!linePay.enabled) {
        return res.status(503).json({ error: '目前無法使用 LINE Pay，請改用其他付款方式', code: 'unavailable' });
    }

    try {
        const supabase = getSupabaseAdmin();
        const { data: order, error } = await supabase
            .from('orders')
            .select(LINE_PAY_ORDER_COLUMNS)
            .eq('id', receipt)
            .eq('order_id', orderId)
            .maybeSingle();

        if (error) throw error;
        if (!order) return res.status(404).json({ error: '訂單不存在', code: 'not_found' });
        if (order.payment_method !== 'line_pay') {
            return res.status(400).json({ error: '此訂單不是 LINE Pay 付款方式', code: 'bad_request' });
        }
        if (SETTLED_STATUSES.includes(order.payment_status)) return res.status(409).json(ALREADY_PAID);
        if (order.status !== 'pending' || !RETRYABLE_STATUSES.includes(order.payment_status)) {
            return res.status(409).json({ error: '這筆訂單已關閉，無法付款', code: 'order_closed' });
        }

        const blocked = await checkPreviousAttempt(req, supabase, order, linePay.test);
        if (blocked) return res.status(409).json(blocked);

        // 訂單金額是瀏覽器寫入的：向 LINE Pay 請款前，用資料庫的售價、優惠碼、運費重算一次
        const check = await checkOrderAmount(supabase, order);
        if (!check.ok) {
            await recordProblem(supabase, 'payment_amount_mismatch', {
                orderId: order.order_id,
                rowId: order.id,
                paymentMethod: 'line_pay',
                stored: order.total_amount,
                expected: check.expected ?? null,
                reason: check.reason,
            }, `⚠️ 訂單金額異常，已拒絕 LINE Pay 付款\n訂單 ${order.order_id} 寫入的金額為 $${order.total_amount}，`
                + `系統依目前售價重算${check.expected != null ? `為 $${check.expected}` : '失敗'}`
                + `（${AMOUNT_REASON_LABELS[check.reason] || check.reason}）。\n`
                + '可能是售價或優惠剛調整，也可能是金額遭竄改，請確認這筆訂單。', { dedupeKey: 'rowId' });
            return res.status(409).json({
                error: '訂單金額與目前的商品售價、優惠或運費不一致，無法付款。請重新下單，或聯絡客服協助。',
                code: 'amount_mismatch',
            });
        }
        if (check.expected < 1) {
            return res.status(400).json({ error: '應付金額為 0 元，無法使用 LINE Pay 付款', code: 'zero_amount' });
        }
        await reportRenamedItems(supabase, order, check.renamedItems);

        // 導回網址用固定的站台網址，不從 request 的 Host header 推導
        const siteUrl = getSiteBase(req);
        const result = await callLinePay({
            path: '/v3/payments/request',
            body: {
                amount: order.total_amount,
                currency: 'TWD',
                orderId: order.order_id,
                packages: buildPackagesFromItems(order.items, order.total_amount),
                redirectUrls: {
                    confirmUrl: `${siteUrl}/store/payment/confirm?orderId=${encodeURIComponent(order.order_id)}`,
                    cancelUrl: `${siteUrl}/store/payment/cancel?orderId=${encodeURIComponent(order.order_id)}`,
                },
            },
        });
        const { httpStatus, data } = result;

        if (!isLinePaySuccess(result)) {
            // 建立付款要求不會扣款，失敗直接請客人重試即可。LINE Pay 的原始訊息只留在伺服器紀錄
            console.error('[linepay/request] 失敗：', {
                httpStatus,
                returnCode: data.returnCode,
                returnMessage: data.returnMessage,
            });
            if (String(data.returnCode) === ORDER_EXISTS_CODE) {
                // 先前的付款可能其實成功了，只是本站沒有收到結果：不可引導客人再付一次
                await recordProblem(supabase, 'linepay_order_exists', {
                    orderId: order.order_id,
                    rowId: order.id,
                    amount: order.total_amount,
                    transactionId: linePayTransactionId(order.payment_ref) || null,
                }, `⚠️ LINE Pay 已有這張訂單的付款紀錄，請人工確認\n訂單 ${order.order_id}（$${order.total_amount}）在官網還沒有入帳，`
                    + '但客人要重新付款時，LINE Pay 表示這個訂單編號已經有付款紀錄。\n'
                    + '請到 LINE Pay 商家後台用訂單編號查詢：已付款就把訂單改為已付款並安排出貨；確定沒有付款，請客人重新下單。',
                { dedupeKey: 'rowId' });
                return res.status(409).json({
                    error: 'LINE Pay 顯示這張訂單已經有付款紀錄，請先不要重複付款。我們已收到通知，也可以透過官方 LINE 與我們聯繫確認。',
                    code: 'confirming',
                });
            }
            return res.status(502).json({
                error: `LINE Pay 暫時無法建立付款${data.returnCode ? `（代碼 ${data.returnCode}）` : ''}，請稍後再試，或透過官方 LINE 與我們聯繫。`,
                code: 'gateway_error',
            });
        }

        const transactionId = String(data.info?.transactionId ?? '');
        const paymentUrl = data.info?.paymentUrl?.web;
        if (!TRANSACTION_ID_FORMAT.test(transactionId) || typeof paymentUrl !== 'string' || !/^https:\/\//i.test(paymentUrl)) {
            console.error('[linepay/request] 回應缺少交易編號或付款網址');
            return res.status(502).json({ error: 'LINE Pay 回應不完整，請稍後再試', code: 'gateway_error' });
        }

        // 把這次的交易編號綁在訂單上：之後的付款確認只接受同一個號碼，
        // 外人就算猜到訂單編號，也無法拿別的交易編號來變更這張訂單。
        const { data: rows, error: bindError } = await supabase
            .from('orders')
            .update({ payment_ref: toLinePayRef(transactionId, linePay.test), payment_status: 'pending' })
            .eq('id', order.id)
            .eq('status', 'pending')
            .in('payment_status', RETRYABLE_STATUSES)
            .select('id');
        if (bindError) throw bindError;
        if (!Array.isArray(rows) || rows.length !== 1) {
            return res.status(409).json({ error: '訂單狀態已變更，請重新整理後再試', code: 'order_changed' });
        }

        return res.status(200).json({
            paymentUrl,
            appUrl: data.info.paymentUrl.app,
            transactionId,
        });
    } catch (err) {
        console.error('[linepay/request] 例外：', err);
        return res.status(500).json({ error: '建立 LINE Pay 付款請求失敗，請稍後再試', code: 'server_error' });
    }
}
