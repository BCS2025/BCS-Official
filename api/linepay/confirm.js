import {
    callLinePay,
    checkLinePayRequest,
    getLinePayStatus,
    getSupabaseAdmin,
    isLinePayRejection,
    isLinePaySuccess,
} from '../_lib/linepay.js';
import { LINE_PAY_ORDER_COLUMNS, creditLinePayOrder } from '../_lib/linepay-settle.js';
import { recordProblem } from '../_lib/alerts.js';
import { getSiteBase } from '../_lib/site.js';
import { isTestPaymentRef, toLinePayRef } from '../../src/lib/paymentRef.js';

// 官方建議付款確認的讀取逾時至少 40 秒；加上之後的狀態查詢，仍在 vercel.json 設定的 60 秒之內
const CONFIRM_TIMEOUT_MS = 40000;
const CHECK_TIMEOUT_MS = 10000;

function alreadyPaidResponse(res, order) {
    return res.status(200).json({
        success: true,
        orderId: order.order_id,
        alreadyPaid: true,
        totalAmount: order.total_amount,
        test: isTestPaymentRef(order.payment_ref),
    });
}

/**
 * LINE Pay 付款確認（消費者從 LINE Pay 導回後，由付款確認頁呼叫）。這一步才會真的請款。
 *
 * 這個端點沒有登入驗證，任何人都能呼叫，所以：
 *   - 只接受「發起付款時綁在訂單上的那個交易編號」（request.js 核對過金額後寫入 payment_ref）。
 *     外人不知道交易編號，就無法對別人的訂單做任何事；沒有綁定交易編號的訂單一律拒絕。
 *   - 交易編號相符後，才會依 LINE Pay 的回應變更付款狀態。
 *
 * 請款之後最怕的是「錢收了，本站卻以為失敗」而請客人再付一次。所以只要 LINE Pay 沒有給明確答案
 * （逾時、內部錯誤、重複呼叫），就再向 LINE Pay 查一次這筆交易的狀態；還是不清楚就維持待付款、
 * 通知店主，並請客人稍後重新確認，絕不引導重新付款。
 */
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
    const { orderId } = body || {};
    const transactionId = String(body?.transactionId ?? '');
    if (typeof orderId !== 'string' || !orderId || orderId.length > 64 || !/^\d{1,25}$/.test(transactionId)) {
        return res.status(400).json({ error: '缺少 orderId 或 transactionId', code: 'bad_request' });
    }

    const linePay = getLinePayStatus();
    if (!linePay.enabled) {
        return res.status(503).json({ error: '目前無法使用 LINE Pay，請稍後再試', code: 'unavailable' });
    }

    try {
        const supabase = getSupabaseAdmin();
        const paymentRef = toLinePayRef(transactionId, linePay.test);
        const readOrder = async () => {
            const { data, error } = await supabase
                .from('orders')
                .select(LINE_PAY_ORDER_COLUMNS)
                .eq('order_id', orderId)
                .eq('payment_ref', paymentRef)
                .maybeSingle();
            if (error) throw error;
            return data;
        };

        // 訂單編號與交易編號必須同時相符；訂單上沒有綁定任何交易編號也一律拒絕。
        // 若放行「沒有綁定」的訂單，有人可以自己寫入一筆金額被竄改的訂單、跳過 request.js 的金額核對，
        // 再拿另一筆小額交易的編號來確認，把它標成已付款。
        // 這裡還沒向 LINE Pay 確認（＝尚未請款），擋下不會扣到客人的錢。
        const order = await readOrder();
        if (!order || order.payment_method !== 'line_pay') {
            return res.status(409).json({
                error: '這次 LINE Pay 付款已經失效（可能已經改用另一次付款），款項沒有扣除。請先確認是否收到付款確認信；若還沒有完成付款，再重新付款。',
                code: 'mismatch',
            });
        }
        if (order.payment_status === 'paid') return alreadyPaidResponse(res, order);
        if (order.payment_status === 'refunded' || order.payment_status === 'partial_refunded') {
            return res.status(409).json({ error: '這筆訂單已退款，無法再次付款', code: 'order_closed' });
        }
        if (order.status !== 'pending') {
            return res.status(409).json({ error: '這筆訂單已關閉，無法付款', code: 'order_closed' });
        }

        const result = await callLinePay({
            path: `/v3/payments/${encodeURIComponent(transactionId)}/confirm`,
            body: { amount: order.total_amount, currency: 'TWD' },
            timeoutMs: CONFIRM_TIMEOUT_MS,
        });

        if (!isLinePaySuccess(result)) {
            const { httpStatus, data } = result;
            console.error('[linepay/confirm] 未確認成功：', {
                httpStatus,
                returnCode: data.returnCode,
                returnMessage: data.returnMessage,
            });

            // 同一筆付款被確認兩次（例如頁面重新整理）時，第二次會收到失敗回應；
            // 若另一次其實已成功入帳，就照「已付款」回覆，不要讓客人以為沒付到。
            // 這裡讀不到訂單也要繼續往下查：請款已經送出，一定要留下紀錄並通知店主
            const latest = await readOrder().catch(() => null);
            if (latest?.payment_status === 'paid') return alreadyPaidResponse(res, latest);

            const state = await checkLinePayRequest(transactionId, { timeoutMs: CHECK_TIMEOUT_MS });
            const declined = ['cancelled', 'failed'].includes(state)
                || (isLinePayRejection(result) && ['not_authorized', 'authorized', 'not_found'].includes(state));

            if (declined) {
                const { error: markError } = await supabase
                    .from('orders')
                    .update({ payment_status: 'failed' })
                    .eq('id', order.id)
                    .eq('payment_status', 'pending')
                    .eq('payment_ref', paymentRef);
                if (markError) console.error('[linepay/confirm] 標記付款失敗時出錯：', markError.message);
                return res.status(502).json({
                    error: `LINE Pay 沒有完成付款${data.returnCode ? `（代碼 ${data.returnCode}）` : ''}，款項沒有扣除，請重新付款。`,
                    code: 'declined',
                });
            }

            if (state !== 'captured') {
                await recordProblem(supabase, 'linepay_confirm_unknown', {
                    orderId: order.order_id,
                    rowId: order.id,
                    transactionId,
                    amount: order.total_amount,
                    returnCode: data.returnCode ?? null,
                    httpStatus,
                    requestState: state,
                }, `⚠️ LINE Pay 付款結果不明，請人工確認\n訂單 ${order.order_id}（$${order.total_amount}）向 LINE Pay 請款時沒有得到明確結果，`
                    + `交易編號 ${transactionId}。\n請到 LINE Pay 商家後台查詢這筆交易：若已付款，請把訂單改為已付款並安排出貨；確認之前請勿請客人重新付款。`,
                // 客人每重新確認一次就會再送出一次請款：更新時間，重新付款前的等待時間才會從最後一次算起
                { dedupeKey: 'transactionId', refresh: true });
                return res.status(503).json({
                    error: '還沒辦法確認這筆 LINE Pay 付款的結果，請稍後再重新確認，先不要重複付款。',
                    code: 'unconfirmed',
                });
            }
            // state === 'captured'：LINE Pay 其實已經收款，照成功處理
        }

        await creditLinePayOrder({
            supabase,
            order,
            transactionId,
            test: linePay.test,
            source: 'confirm',
            statusWebhookUrl: process.env.VITE_LOGISTICS_STATUS_WEBHOOK_URL || `${getSiteBase(req)}/api/logistics/status-webhook`,
        });

        // 款項已收到。即使訂單沒寫成功（已通知店主處理），對客人來說付款就是完成了
        return res.status(200).json({
            success: true,
            orderId: order.order_id,
            transactionId,
            totalAmount: order.total_amount,
            test: linePay.test,
        });
    } catch (err) {
        console.error('[linepay/confirm] 例外：', err);
        return res.status(500).json({
            error: '還沒辦法確認這筆 LINE Pay 付款的結果，請稍後再重新確認，先不要重複付款。',
            code: 'unconfirmed',
        });
    }
}
