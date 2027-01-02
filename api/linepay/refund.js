import {
    assertAdmin,
    callLinePay,
    getLinePayStatus,
    getSupabaseAdmin,
    isLinePayRejection,
    isLinePaySuccess,
    notifyGASServer,
} from '../_lib/linepay.js';
import { recordProblem } from '../_lib/alerts.js';
import { parseRefundAmount } from '../_lib/order-amount.js';
import { appendNote, linePayRefundNote, whereNotesUnchanged } from '../../src/lib/orderNotes.js';
import { isTestPaymentRef, linePayTransactionId } from '../../src/lib/paymentRef.js';

const UUID_FORMAT = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const ORDER_COLUMNS = 'id, order_id, total_amount, status, payment_method, payment_status, payment_ref, admin_notes, cancelled_at, user_info';
// LINE Pay 官方代碼 1165：這筆交易先前已經退款
const ALREADY_REFUNDED_CODE = '1165';

/**
 * LINE Pay 退款（後台，需管理員登入）。
 *
 * 退款會真的把錢還給客人，而且同一筆交易可以部分退款很多次，所以順序是「先占住訂單，再呼叫 LINE Pay」：
 *   1. 用條件式更新把訂單從「已付款」改成「已退款／部分退款」——連點兩次、或兩位管理員同時操作，
 *      只有一個人能成功，不會退兩次。
 *   2. 呼叫 LINE Pay 退款。明確失敗就把訂單改回來；沒有得到明確結果就維持已退款狀態並通知店主，
 *      由店主到 LINE Pay 商家後台確認。寧可少退、人工補，也不要多退。
 */
export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return res.status(405).json({ error: 'Method not allowed' });
    }

    let user;
    try {
        user = await assertAdmin(req);
    } catch (err) {
        return res.status(err.status || 401).json({ error: err.message || 'Unauthorized' });
    }

    let body = req.body;
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch { body = {}; }
    }
    const { orderId, rowId, refundAmount } = body || {};
    if (typeof orderId !== 'string' || !orderId || orderId.length > 64
        || typeof rowId !== 'string' || !UUID_FORMAT.test(rowId)) {
        return res.status(400).json({ error: '訂單資料不正確，請重新整理後台後再試' });
    }

    // 退款金額：沒填＝全額退款；有填就必須是正整數。
    // （原本只要填錯就會被當成「沒填」而直接全額退款）
    const requested = parseRefundAmount(refundAmount);
    if (requested.invalid) {
        return res.status(400).json({ error: '退款金額必須是大於 0 的整數；要全額退款請留空' });
    }

    const linePay = getLinePayStatus();
    if (!linePay.enabled) {
        return res.status(503).json({ error: 'LINE Pay 尚未設定完成，無法退款', code: 'not_configured' });
    }

    try {
        const supabase = getSupabaseAdmin();
        const { data: order, error } = await supabase
            .from('orders')
            .select(ORDER_COLUMNS)
            .eq('id', rowId)
            .eq('order_id', orderId)
            .maybeSingle();

        if (error) throw error;
        if (!order) return res.status(404).json({ error: '訂單不存在' });
        if (order.payment_method !== 'line_pay') {
            return res.status(400).json({ error: '非 LINE Pay 訂單不可由此退款' });
        }
        if (order.payment_status !== 'paid') {
            return res.status(409).json({ error: '訂單尚未付款或已退款' });
        }
        const transactionId = linePayTransactionId(order.payment_ref);
        if (!/^\d{1,25}$/.test(transactionId)) {
            return res.status(400).json({ error: '訂單缺少 LINE Pay 交易編號，無法退款' });
        }
        if (isTestPaymentRef(order.payment_ref) !== linePay.test) {
            return res.status(409).json({ error: '這筆 LINE Pay 付款是在另一個環境（測試／正式）建立的，無法在這裡退款' });
        }

        const total = Number(order.total_amount);
        const amount = requested.full ? total : requested.amount;
        if (amount > total) {
            return res.status(400).json({ error: '退款金額不可超過訂單金額' });
        }
        const isFull = amount === total;
        const nextStatus = isFull ? 'refunded' : 'partial_refunded';
        const label = `${isFull ? '全額' : '部分'}退款 $${amount}`;
        const reservedNotes = appendNote(order.admin_notes, linePayRefundNote({ operator: user.email, amount, isFull }));

        // 1. 先占住這張訂單：只有把「已付款」成功改掉的那一次，才能繼續呼叫 LINE Pay
        const { data: rows, error: reserveError } = await supabase
            .from('orders')
            .update({
                payment_status: nextStatus,
                admin_notes: reservedNotes,
                ...(isFull ? { status: 'cancelled', cancelled_at: new Date().toISOString() } : {}),
            })
            .eq('id', order.id)
            .eq('payment_status', 'paid')
            .select('id');
        if (reserveError) {
            // 還沒有呼叫 LINE Pay，但無法確定訂單有沒有被改成已退款：不可以接著退款，也不可以沒有下文
            await recordProblem(supabase, 'linepay_refund_unknown', {
                orderId: order.order_id,
                rowId: order.id,
                transactionId,
                refundAmount: amount,
                reason: 'reserve_failed',
            }, `⚠️ LINE Pay 退款沒有送出\n訂單 ${order.order_id} 的${label}因為資料庫暫時有問題而中止，款項還沒有退給客人。\n`
                + '請重新整理後台查看這張訂單：若仍是已付款，可以重新操作；若已顯示為退款，請直接到 LINE Pay 商家後台退款。');
            throw reserveError;
        }
        if (!Array.isArray(rows) || rows.length !== 1) {
            return res.status(409).json({ error: '這筆訂單的付款狀態剛剛已經變更（可能已退款），請重新整理後再確認' });
        }

        // 後續只改這次占住的那一列；備註在這段期間若被別人改過，就不覆蓋
        const appendResult = async (line) => {
            const { error: noteError } = await whereNotesUnchanged(supabase
                .from('orders')
                .update({ admin_notes: appendNote(reservedNotes, line) })
                .eq('id', order.id), reservedNotes);
            if (noteError) console.error('[linepay/refund] 備註更新失敗：', noteError.message);
        };

        // 2. 真正退款
        const result = await callLinePay({
            path: `/v3/payments/${encodeURIComponent(transactionId)}/refund`,
            body: isFull ? {} : { refundAmount: amount },
        });
        const { httpStatus, data } = result;

        if (isLinePaySuccess(result)) {
            const refundTransactionId = data.info?.refundTransactionId ? String(data.info.refundTransactionId) : null;
            await appendResult(`✅ LINE Pay 退款完成（退款交易編號 ${refundTransactionId || '未提供'}）`);
            await notifyGASServer({
                type: 'payment_refunded',
                orderId: order.order_id,
                // 訂單憑證：GAS 寄信前會帶它回 /api/ecpay?action=verify 查證這則通知不是偽造的
                receipt: order.id,
                paymentMethod: 'line_pay',
                refundAmount: amount,
                isFull,
                refundedBy: user.email,
                refundTransactionId,
                customer: order.user_info,
            }, 'payment_refund');
            return res.status(200).json({ ok: true, refundAmount: amount, isFull, refundTransactionId });
        }

        console.error('[linepay/refund] 未完成：', { httpStatus, returnCode: data.returnCode, returnMessage: data.returnMessage });

        if (String(data.returnCode) === ALREADY_REFUNDED_CODE) {
            await appendResult('ℹ️ LINE Pay 回報這筆交易先前已退款，這次沒有再退');
            return res.status(200).json({
                ok: true,
                alreadyRefunded: true,
                refundAmount: amount,
                isFull,
                message: 'LINE Pay 回報這筆交易先前已經退款，這次沒有再退一次。訂單已標記為退款，也沒有寄通知信；請到 LINE Pay 商家後台確認實際退款金額。',
            });
        }

        if (isLinePayRejection(result)) {
            // LINE Pay 明確拒絕 → 沒有退款，把訂單改回原本的狀態
            const reason = `代碼 ${data.returnCode}${data.returnMessage ? `：${String(data.returnMessage).slice(0, 200)}` : ''}`;
            const { data: reverted, error: revertError } = await supabase
                .from('orders')
                .update({
                    payment_status: 'paid',
                    status: order.status,
                    cancelled_at: order.cancelled_at ?? null,
                    admin_notes: appendNote(reservedNotes, `⚠️ LINE Pay 退款失敗（${reason}），訂單狀態已還原`),
                })
                .eq('id', order.id)
                .eq('payment_status', nextStatus)
                .select('id');
            if (revertError || !Array.isArray(reverted) || reverted.length !== 1) {
                await recordProblem(supabase, 'linepay_refund_unknown', {
                    orderId: order.order_id,
                    rowId: order.id,
                    transactionId,
                    refundAmount: amount,
                    returnCode: data.returnCode,
                    reason: 'revert_failed',
                }, `⚠️ LINE Pay 退款失敗，但訂單仍顯示為已退款\n訂單 ${order.order_id} 的${label}被 LINE Pay 拒絕（${reason}），款項沒有退給客人。\n`
                    + '請到 LINE Pay 商家後台完成退款。');
                await appendResult(`⚠️ LINE Pay 退款失敗（${reason}），款項沒有退給客人：請到 LINE Pay 商家後台完成退款`);
            }
            return res.status(502).json({
                error: `LINE Pay 沒有完成退款（${reason}），訂單維持已付款。`,
                code: 'declined',
            });
        }

        // 逾時、連線中斷、LINE Pay 內部錯誤：可能已經退款，不可讓店主再按一次
        await recordProblem(supabase, 'linepay_refund_unknown', {
            orderId: order.order_id,
            rowId: order.id,
            transactionId,
            refundAmount: amount,
            returnCode: data.returnCode ?? null,
            httpStatus,
            reason: 'no_clear_result',
        }, `⚠️ LINE Pay 退款結果不明，請人工確認\n訂單 ${order.order_id} 的${label}沒有得到 LINE Pay 的明確結果。訂單已先標記為退款，避免重複退款。\n`
            + '請到 LINE Pay 商家後台查詢這筆交易：若沒有退款，請直接在商家後台完成退款。');
        await appendResult('⚠️ 上一筆退款沒有收到 LINE Pay 的明確結果，款項可能已退、也可能沒退：請到 LINE Pay 商家後台確認');
        return res.status(502).json({
            error: '沒有收到 LINE Pay 的明確結果，可能已經退款。訂單已先標記為退款；請到 LINE Pay 商家後台確認，不要在這裡再退一次。',
            code: 'unconfirmed',
        });
    } catch (err) {
        console.error('[linepay/refund] 例外：', err);
        return res.status(500).json({
            error: '退款處理發生錯誤。請先重新整理，確認訂單的付款狀態與 LINE Pay 商家後台的紀錄，再決定要不要重試。',
            code: 'unconfirmed',
        });
    }
}
