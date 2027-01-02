import { getSupabaseAdmin } from '../_lib/linepay.js';
import { postLogistics } from './_lib/ecpay-client.js';
import { describeLogisticsStatus, logisticsMilestone } from '../../src/lib/logisticsStatus.js';

// refresh 節流：同一訂單在此秒數內重複 refresh，直接回 cache，不再呼叫綠界。
// 設為 25s 與前端 30s polling 對齊（略小以容許時間誤差）。
const THROTTLE_SECONDS = 25;

// 貨件已經交給物流商之後的階段
const HANDED_OVER = new Set(['shipped', 'inTransit', 'arrived', 'delivered']);

/**
 * 回給查詢者的內容。這個端點不需要登入也不需要訂單憑證，所以只提供配送進度與取件門市：
 *   - 不回傳綠界物流編號與寄貨編號（payment_no）。
 *   - 託運編號要等貨件交給物流商之後才回傳。寄出之前的編號是寄件人辦理寄件用的，
 *     只有後台需要；寄出之後它只剩查詢貨態的用途，客人也已經在出貨通知信裡收到。
 *   - 不在正常配送流程內的狀態（退件、異常）一律不回傳，畫面會請客人參考通知信。
 */
export function publicLogisticsView(order) {
    const milestone = logisticsMilestone(order.logistics_sub_type, order.logistics_status);
    const handedOver = HANDED_OVER.has(milestone);
    const notYetShipped = !order.logistics_status || milestone === 'created';
    return {
        order_id: order.order_id,
        logistics_sub_type: order.logistics_sub_type,
        logistics_status: order.logistics_status,
        logistics_status_at: order.logistics_status_at,
        logistics_message: order.logistics_message,
        cvs_store_name: order.cvs_store_name,
        cvs_store_address: order.cvs_store_address,
        shipment_no: handedOver ? (order.shipment_no || null) : null,
        // 給畫面決定「託運編號」那一行怎麼寫：visible 已提供、before_shipping 尚未寄出、withheld 其他狀態不提供
        shipment_no_state: handedOver ? 'visible' : (notYetShipped ? 'before_shipping' : 'withheld'),
    };
}

export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    if (req.method !== 'POST' && req.method !== 'GET') {
        res.setHeader('Allow', 'GET, POST');
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const params = req.method === 'GET' ? (req.query || {}) : (typeof req.body === 'string' ? safeJson(req.body) : (req.body || {}));
    const orderId = params.orderId;
    const refresh = String(params.refresh || '').toLowerCase() === 'true';

    if (typeof orderId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(orderId)) {
        return res.status(400).json({ error: '訂單編號格式不正確' });
    }

    try {
        const supabase = getSupabaseAdmin();
        const { data: order, error } = await supabase
            .from('orders')
            .select('order_id, logistics_id, logistics_sub_type, logistics_status, logistics_status_at, logistics_message, shipment_no, cvs_store_name, cvs_store_address')
            .eq('order_id', orderId)
            .maybeSingle();
        if (error) throw error;
        if (!order) return res.status(404).json({ error: '訂單不存在' });

        if (!order.logistics_id) {
            return res.status(200).json({
                ok: true,
                hasLogisticsOrder: false,
                order: publicLogisticsView(order),
            });
        }

        if (!refresh) {
            return res.status(200).json({ ok: true, hasLogisticsOrder: true, order: publicLogisticsView(order), source: 'cache' });
        }

        // 節流：同一訂單在 THROTTLE_SECONDS 內重複 refresh，直接回 cache，不再打綠界。
        // logistics_checked_at 欄位若尚未建立（migration 未跑），此查詢會回 error → chk 為 null → 視為未節流。
        const { data: chk } = await supabase
            .from('orders')
            .select('logistics_checked_at')
            .eq('order_id', orderId)
            .maybeSingle();
        const lastCheckedMs = chk?.logistics_checked_at ? new Date(chk.logistics_checked_at).getTime() : 0;
        if (lastCheckedMs && (Date.now() - lastCheckedMs) < THROTTLE_SECONDS * 1000) {
            return res.status(200).json({ ok: true, hasLogisticsOrder: true, order: publicLogisticsView(order), source: 'cache', throttled: true });
        }

        const result = await postLogistics('/Helper/QueryLogisticsTradeInfo/V5', {
            AllPayLogisticsID: order.logistics_id,
            TimeStamp: Math.floor(Date.now() / 1000),
        });
        const fields = result.parsed.fields || {};
        const newStatus = fields.LogisticsStatus || fields.RtnCode || order.logistics_status;

        if (newStatus && String(newStatus) !== String(order.logistics_status)) {
            // 查詢結果只有狀態代碼、沒有說明文字：沿用舊說明會與新狀態互相矛盾
            const newMsg = fields.LogisticsStatusMsg || fields.RtnMsg
                || describeLogisticsStatus(order.logistics_sub_type, newStatus);
            const { error: updateErr } = await supabase
                .from('orders')
                .update({
                    logistics_status: String(newStatus),
                    logistics_status_at: new Date().toISOString(),
                    logistics_message: newMsg,
                })
                .eq('order_id', orderId);
            if (updateErr) console.error('[logistics/query-status] update 失敗：', updateErr);
            order.logistics_status = String(newStatus);
            order.logistics_status_at = new Date().toISOString();
            order.logistics_message = newMsg;
        }

        // 記錄本次成功查詢綠界的時間（節流用）。與狀態更新分開寫入，
        // 即使 logistics_checked_at 欄位尚未建立而失敗，也不影響上面的狀態更新與本次回傳。
        await supabase
            .from('orders')
            .update({ logistics_checked_at: new Date().toISOString() })
            .eq('order_id', orderId);

        return res.status(200).json({
            ok: true,
            hasLogisticsOrder: true,
            order: publicLogisticsView(order),
            source: 'fresh',
        });
    } catch (err) {
        console.error('[logistics/query-status] 例外：', err);
        return res.status(500).json({ error: '查詢物流狀態失敗，請稍後再試' });
    }
}

function safeJson(s) {
    try { return JSON.parse(s); } catch { return {}; }
}
