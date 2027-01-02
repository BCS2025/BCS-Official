import crypto from 'node:crypto';
import { describeRenamedItems } from '../../src/lib/itemNames.js';
import { notifyGASServer } from './linepay.js';

const MAX_RENAMED_ITEMS_SAVED = 20;
const ALERT_VALID_MS = 10 * 60 * 1000;
// 前台寫不進這幾種分類（見 supabase/migrations/20261229_payment_hardening.sql 的 anon_can_insert）
const SERVER_CONTEXT = /^(ecpay_|linepay_|payment_|logistics_)/;
// 只存進資料庫、不留在伺服器執行紀錄裡的欄位：rowId 就是訂單憑證，拿到它就能查詢與操作那張訂單
const UNLOGGED_KEYS = new Set(['rowId']);

/**
 * notification_failures 裡是否已經有這一類、這個識別值的紀錄。
 * 讀取失敗會直接 throw，由呼叫端決定要怎麼處理。
 *
 * @param {object} [options]
 * @param {number} [options.withinMs]  只看最近這段時間內的紀錄
 */
export async function hasProblemRecord(supabase, context, key, value, { withinMs } = {}) {
    let query = supabase
        .from('notification_failures')
        .select('id')
        .eq('context', context)
        .eq(`payload->>${key}`, String(value));
    if (withinMs) query = query.gte('failed_at', new Date(Date.now() - withinMs).toISOString());
    const { data, error } = await query.limit(1);
    if (error) throw error;
    return Array.isArray(data) && data.length > 0;
}

/**
 * 事情已經有結果：把先前記錄的異常從店主的待辦清單移除（和後台按「已處理，刪除」相同）。
 * 資料庫錯誤會直接 throw，由呼叫端決定要怎麼處理。
 */
export async function clearProblems(supabase, contexts, key, value) {
    const { error } = await supabase
        .from('notification_failures')
        .delete()
        .in('context', contexts)
        .eq(`payload->>${key}`, String(value));
    if (error) throw error;
}

/**
 * 通知腳本收到店主提醒後，帶著 alertToken 回來問「這是官網送的嗎」：
 * 隨機碼要對得上最近由後端寫入的異常紀錄。讀取失敗會直接 throw。
 */
export async function isGenuineAlert(supabase, alertToken) {
    const { data, error } = await supabase
        .from('notification_failures')
        .select('context')
        .eq('payload->>alertToken', alertToken)
        .gte('failed_at', new Date(Date.now() - ALERT_VALID_MS).toISOString())
        .limit(10);
    if (error) throw error;
    return (data ?? []).some(row => SERVER_CONTEXT.test(row.context));
}

/** 同一件事又發生一次：不另外記錄，只更新時間（更新失敗不影響付款處理） */
async function refreshProblemTime(supabase, context, key, value) {
    const { error } = await supabase
        .from('notification_failures')
        .update({ failed_at: new Date().toISOString() })
        .eq('context', context)
        .eq(`payload->>${key}`, String(value));
    if (error) console.error('[payment] notification_failures 更新時間失敗：', error.message);
}

/**
 * 記錄一筆需要店主人工處理的金流異常：
 *   1. 寫入 notification_failures（後台「通知失敗」頁可查）
 *   2. 透過 GAS 推一則 LINE 文字訊息給店主（system_alert）
 *
 * 兩者都失敗也不會 throw：異常紀錄不可反過來影響付款結果的處理。
 * 但呼叫端可以從 delivered 得知「店主是不是真的看得到這件事」；完全沒有送達時，
 * 綠界的通知應該請它稍後重送，而不是回 1|OK 讓事情從此沒有下文。
 *
 * @param {object} supabase     service_role client
 * @param {string} context      識別標籤，例如 'ecpay_duplicate_payment'
 * @param {object} payload      供人工核對的資料（不可放金鑰、卡號或完整的 CheckMacValue）
 * @param {string} [alertText]  要推給店主的文字；不傳就只寫紀錄
 * @param {object} [options]
 * @param {string} [options.dedupeKey]  payload 中的欄位名稱。同一個 context 且該欄位值相同的紀錄
 *                                      已存在時不再重複記錄與通知（綠界通知最多重送 4 次，
 *                                      消費者也可能重新整理導回頁）
 * @param {boolean} [options.refresh]   重複發生時，把先前那筆紀錄的時間更新成現在
 * @returns {Promise<{ recorded: boolean, delivered: boolean }>}
 *   recorded   這次有新增紀錄或發出告警（false＝同一件事先前已經記錄過）
 *   delivered  紀錄與告警至少有一個成功
 */
export async function recordProblem(supabase, context, payload, alertText, { dedupeKey, refresh = false } = {}) {
    if (dedupeKey && payload?.[dedupeKey] != null) {
        try {
            if (await hasProblemRecord(supabase, context, dedupeKey, payload[dedupeKey])) {
                if (refresh) await refreshProblemTime(supabase, context, dedupeKey, payload[dedupeKey]);
                return { recorded: false, delivered: true };
            }
        } catch (err) {
            // 查不到就照常記錄：寧可重複通知，也不要漏掉
            console.error('[payment] notification_failures 查詢失敗：', err.message);
        }
    }

    const loggable = Object.fromEntries(Object.entries(payload ?? {}).filter(([key]) => !UNLOGGED_KEYS.has(key)));
    console.error(`[payment] ${context}`, loggable);
    // 通知腳本的網址是公開的，任何人都能送提醒給它：附上隨機碼，它才能回官網確認這一則是真的
    const alertToken = alertText ? crypto.randomUUID() : null;
    let saved = false;
    try {
        const { error } = await supabase.from('notification_failures').insert([{
            context,
            payload: alertToken ? { ...payload, alertToken } : payload,
            failed_at: new Date().toISOString(),
        }]);
        if (error) console.error('[payment] notification_failures 寫入失敗：', error.message);
        else saved = true;
    } catch (err) {
        console.error('[payment] notification_failures 寫入失敗：', err.message);
    }

    let alerted = false;
    if (alertText) {
        try {
            const alert = { type: 'system_alert', message: alertText, ...(saved && { alertToken }) };
            const result = await notifyGASServer(alert, `${context}_alert`);
            alerted = result?.ok === true;
        } catch (err) {
            console.error('[payment] 店主告警發送失敗：', err.message);
        }
    }
    return { recorded: true, delivered: saved || alerted };
}

/**
 * 訂單上寫的品名和實際計價的商品不同：不擋付款（可能只是店主剛改過商品名稱），但要讓店主在出貨前核對。
 * @param {Array<{ stated: string, actual: string }>} [renamedItems] checkOrderAmount 的結果；沒有就不做任何事
 */
export async function reportRenamedItems(supabase, order, renamedItems) {
    if (!renamedItems?.length) return;
    await recordProblem(supabase, 'payment_item_mismatch', {
        orderId: order.order_id,
        rowId: order.id,
        paymentMethod: order.payment_method,
        amount: order.total_amount,
        items: renamedItems.slice(0, MAX_RENAMED_ITEMS_SAVED),
    }, `⚠️ 訂單上的品名和商品資料不同，出貨前請核對\n訂單 ${order.order_id}（$${order.total_amount}）${describeRenamedItems(renamedItems)}\n`
        + '付款金額是依「實際計價的商品」計算的。最近改過商品名稱的話不必理會；沒有改過，就可能是訂單內容被竄改，請勿照訂單上的品名出貨。',
    { dedupeKey: 'rowId' });
}
