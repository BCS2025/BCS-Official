/**
 * LINE Pay 付款 — 訂單入帳邏輯
 *
 * 只在「LINE Pay 已經確定收款」之後呼叫（付款確認成功，或查詢狀態為已完成）。
 * 錢已經收了，所以這裡的原則是：一定要寫進訂單；真的寫不進去，就一定要讓店主知道。
 */
import { toLinePayRef } from '../../src/lib/paymentRef.js';
import { clearProblems, recordProblem } from './alerts.js';
import { notifyGASServer } from './linepay.js';
import { tryAutoCreateLogistics } from '../logistics/_lib/create-order-core.js';

export const LINE_PAY_ORDER_COLUMNS = 'id, order_id, total_amount, items, user_info, coupon_code, status, payment_method, '
    + 'payment_status, payment_ref, paid_at, logistics_sub_type, cvs_store_brand';

const SETTLED_STATUSES = new Set(['paid', 'refunded', 'partial_refunded']);
const ORDER_STATUS_LABELS = { pending: '待付款', paid: '已付款', shipped: '已出貨', completed: '已完成', cancelled: '已取消' };
const MAX_CREDIT_ATTEMPTS = 3;

/**
 * @param {object} params
 * @param {object} params.order          LINE_PAY_ORDER_COLUMNS 的一列
 * @param {string} params.transactionId  LINE Pay 交易編號
 * @param {boolean} params.test          Sandbox（測試）付款：沒有真的收款，不可自動建立物流單
 * @param {'confirm'|'request'} params.source
 * @returns {Promise<{ status: 'paid'|'already_paid'|'not_recorded', order: object }>}
 */
export async function creditLinePayOrder({ supabase, order, transactionId, test, source, statusWebhookUrl, now = new Date() }) {
    const paymentRef = toLinePayRef(transactionId, test);
    const paidAt = now.toISOString();
    let current = order;
    let dbError = null;

    for (let attempt = 1; attempt <= MAX_CREDIT_ATTEMPTS; attempt += 1) {
        if (SETTLED_STATUSES.has(current.payment_status)) {
            if (current.payment_ref === paymentRef) return { status: 'already_paid', order: current };
            break; // 訂單已由另一筆付款入帳 → 這一筆是多收的，交給店主處理
        }

        const wasOpen = current.status === 'pending';
        const patch = {
            payment_status: 'paid',
            payment_ref: paymentRef,
            paid_at: paidAt,
            ...(wasOpen ? { status: 'paid' } : {}),
        };
        const { data: rows, error } = await supabase
            .from('orders')
            .update(patch)
            .eq('id', current.id)
            .eq('status', current.status)
            .in('payment_status', ['pending', 'failed'])
            .select('id');
        dbError = error || null;

        let credited = !error && Array.isArray(rows) && rows.length === 1;
        if (!credited) {
            const { data: latest, error: readError } = await supabase
                .from('orders').select(LINE_PAY_ORDER_COLUMNS).eq('id', current.id).maybeSingle();
            if (readError || !latest) {
                dbError = dbError || readError;
                continue;
            }
            // 寫入其實成功了，只是資料庫的回應沒有送到（paid_at 是這次處理產生的時間，精確到毫秒）。
            // 只有「回應遺失」才需要這樣判斷；資料庫明確回覆 0 筆更新時，一定是別的請求先入帳了
            credited = !!error && latest.payment_status === 'paid' && latest.payment_ref === paymentRef
                && Date.parse(latest.paid_at) === now.getTime();
            if (!credited) {
                current = latest; // 訂單在這段期間被改動 → 依最新狀態重來一次
                continue;
            }
        }

        const paidOrder = { ...current, ...patch };
        await clearUnsettledRecords(supabase, paidOrder, transactionId);
        if (wasOpen) {
            await announcePayment({ supabase, order: paidOrder, transactionId, test, statusWebhookUrl });
        } else {
            const statusLabel = ORDER_STATUS_LABELS[current.status] || current.status;
            await recordProblem(supabase, 'linepay_paid_after_closed', {
                orderId: current.order_id,
                rowId: current.id,
                orderStatus: current.status,
                transactionId,
                amount: current.total_amount,
                source,
            }, `⚠️ 訂單不在「待付款」狀態，但收到 LINE Pay 款項\n訂單 ${current.order_id} 目前狀態為「${statusLabel}」，剛收到 LINE Pay 付款 $${current.total_amount}。\n`
                + `交易編號 ${transactionId}\n款項已記在訂單上；系統沒有寄付款成功信，也沒有自動建立物流單。\n`
                + '若訂單已取消，請到後台對這張訂單執行 LINE Pay 退款；若是您先手動改過訂單狀態，請自行安排出貨。', { dedupeKey: 'transactionId' });
        }
        return { status: 'paid', order: paidOrder };
    }

    const paidByOther = SETTLED_STATUSES.has(current.payment_status);
    await recordProblem(supabase, 'linepay_paid_not_recorded', {
        orderId: current.order_id,
        rowId: current.id,
        transactionId,
        amount: current.total_amount,
        dbError: dbError?.message || null,
        currentPaymentStatus: current.payment_status ?? null,
        existingRef: paidByOther ? current.payment_ref : null,
        source,
    }, paidByOther
        ? `⚠️ LINE Pay 重複付款\n訂單 ${current.order_id} 已由另一筆付款入帳，但又收到一筆 LINE Pay 款項 $${current.total_amount}，交易編號 ${transactionId}。\n`
            + '請到 LINE Pay 商家後台確認後，將這一筆退款。'
        : `⚠️ LINE Pay 已收款，但訂單狀態未更新\n訂單 ${current.order_id}（$${current.total_amount}）已在 LINE Pay 付款成功，`
            + `交易編號 ${transactionId}，但系統寫入訂單失敗。\n請到後台手動將訂單改為已付款並安排出貨，請勿要求客人重新付款。`,
    { dedupeKey: 'transactionId' });
    return { status: 'not_recorded', order: current };
}

/** 這筆交易已經入帳：先前「結果不明、還沒入帳」的紀錄不必再由店主處理。清不掉也不影響付款結果 */
async function clearUnsettledRecords(supabase, order, transactionId) {
    try {
        await clearProblems(supabase, ['linepay_confirm_unknown', 'linepay_paid_not_recorded'], 'transactionId', transactionId);
        await clearProblems(supabase, ['linepay_order_exists'], 'rowId', order.id);
    } catch (err) {
        console.error('[linepay] 異常紀錄清除失敗（不影響付款結果）：', err?.message || err);
    }
}

/** 入帳之後的後續動作：寄付款確認信、建立物流單。失敗都只留紀錄，不影響付款結果 */
async function announcePayment({ supabase, order, transactionId, test, statusWebhookUrl }) {
    const tasks = [
        notifyGASServer({
            type: 'payment_confirmed',
            orderId: order.order_id,
            // 訂單憑證：GAS 寄信前會帶它回 /api/ecpay?action=verify 查證這則通知不是偽造的
            receipt: order.id,
            totalAmount: order.total_amount,
            paymentMethod: 'line_pay',
            transactionId,
            paidAt: order.paid_at,
            customer: order.user_info,
            items: order.items,
            ...(test ? { test: true } : {}),
        }, 'payment_confirm'),
    ];
    if (!test) tasks.push(tryAutoCreateLogistics(supabase, order.order_id, statusWebhookUrl));

    for (const result of await Promise.allSettled(tasks)) {
        if (result.status === 'rejected') {
            console.error('[linepay] 付款後續處理失敗（不影響付款結果）：', result.reason?.message || result.reason);
        }
    }
}
