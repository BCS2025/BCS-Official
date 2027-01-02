import { getSupabaseAdmin, notifyGASServer } from '../_lib/linepay.js';
import { isEarlierMilestone } from '../../src/lib/logisticsStatus.js';
import { verifyCheckMacValue, getLogisticsEnv } from './_lib/check-mac.js';

function plainOk(res) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send('1|OK');
}

function plainErr(res, msg, status = 400) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.status(status).send(`0|${msg}`);
}

/** 綠界的時間是台灣時間 yyyy/MM/dd HH:mm:ss；格式不對回傳 NaN */
function parseUpdateTime(text) {
    const match = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(text);
    return match ? Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}+08:00`) : NaN;
}

/**
 * 沒有收到 1|OK 的通知，綠界會在三天內重送（https://developers.ecpay.com.tw/7420.md），
 * 昨天的「已寄件」可能比今天的「到店待取」更晚送到。
 * 進度比目前早、發生時間也早於目前的紀錄，就是遲到的舊通知，不可以蓋掉新的狀態。
 */
function isOutdated(order, params) {
    return isEarlierMilestone(order.logistics_sub_type, params.RtnCode, order.logistics_status)
        && parseUpdateTime(params.UpdateStatusDate) < Date.parse(order.logistics_status_at);
}

function parseFormBody(req) {
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
    if (typeof req.body === 'string') {
        const out = {};
        for (const [k, v] of new URLSearchParams(req.body)) out[k] = v;
        return out;
    }
    return {};
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return res.status(405).send('Method not allowed');
    }

    const params = parseFormBody(req);
    const logisticsId = params.AllPayLogisticsID;
    const rtnCode = params.RtnCode;
    const rtnMsg = params.RtnMsg || '';

    if (!logisticsId) return plainErr(res, 'missing AllPayLogisticsID');

    let env;
    try {
        env = getLogisticsEnv();
    } catch (err) {
        console.error('[logistics/status-webhook] env 缺失：', err.message);
        return plainErr(res, 'server config error');
    }

    if (!verifyCheckMacValue(params, env.hashKey, env.hashIv, 'md5')) {
        console.error('[logistics/status-webhook] CheckMacValue 驗證失敗', { logisticsId, rtnCode });
        return plainErr(res, 'invalid CheckMacValue');
    }
    // 檢查碼的算法不分大小寫，欄位名稱改成 rtncode 仍會通過驗證、卻讀不到值 →
    // 狀態會被寫成 "undefined"。狀態代碼一定是數字，不是就拒絕
    if (typeof rtnCode !== 'string' || !/^\d{1,10}$/.test(rtnCode) || typeof logisticsId !== 'string') {
        console.error('[logistics/status-webhook] 通知內容格式不正確');
        return plainErr(res, 'invalid RtnCode');
    }

    try {
        const supabase = getSupabaseAdmin();
        const { data: order, error: lookupErr } = await supabase
            .from('orders')
            .select('id, order_id, logistics_status, logistics_status_at, user_info, cvs_store_name, cvs_store_address, logistics_sub_type, shipment_no, payment_no')
            .eq('logistics_id', logisticsId)
            .maybeSingle();
        if (lookupErr) throw lookupErr;
        if (!order) {
            console.warn('[logistics/status-webhook] 找不到對應訂單，仍回 1|OK 以停止重送', { logisticsId });
            return plainOk(res);
        }

        if (String(order.logistics_status) !== rtnCode && !isOutdated(order, params)) {
            const { error: updateErr } = await supabase
                .from('orders')
                .update({
                    logistics_status: rtnCode,
                    logistics_status_at: new Date().toISOString(),
                    logistics_message: rtnMsg,
                })
                .eq('logistics_id', logisticsId);
            // 通知腳本會回來讀訂單上的物流狀態：沒寫進去就先不通知，等綠界重送
            if (updateErr) throw updateErr;

            await notifyGASServer({
                type: 'logistics_status',
                source: 'store',
                orderId: order.order_id,
                // 訂單憑證：GAS 寄信前會帶它回 /api/ecpay?action=verify 查證這則通知不是偽造的
                receipt: order.id,
                logisticsId,
                subType: order.logistics_sub_type || null,
                shipmentNo: order.shipment_no || null,
                paymentNo: order.payment_no || null,
                rtnCode,
                // 上一個狀態：同一個里程碑內的變化（例如寄件 → 物流中心驗收）不必重複寄信給客人
                prevRtnCode: order.logistics_status || null,
                rtnMsg,
                storeName: order.cvs_store_name || null,
                storeAddress: order.cvs_store_address || null,
                customer: {
                    name: order.user_info?.name || null,
                    phone: order.user_info?.cellPhone || order.user_info?.phone || null,
                    email: order.user_info?.email || null,
                },
                ts: new Date().toISOString(),
            }, 'logistics_status').catch((e) => {
                console.error('[logistics/status-webhook] GAS 轉發例外：', e.message);
            });
        }

        return plainOk(res);
    } catch (err) {
        console.error('[logistics/status-webhook] 處理失敗，請綠界稍後重送：', err);
        return plainErr(res, 'temporarily unavailable', 500);
    }
}
