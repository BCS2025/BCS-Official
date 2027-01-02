/**
 * adminOrderActions.js — 後台訂單頁對資料庫的讀寫
 *
 * 後台頁面可能開著好一陣子沒有重新整理，這段期間訂單隨時會被系統改動（客人刷卡成功、退款紀錄寫入備註）。
 * 所以每一次更新都附上「資料庫的內容仍與畫面上相同」的條件：對不上就不更新，改把最新內容交給頁面顯示。
 * 否則店主可能在不知情的情況下，把剛付款的訂單取消，或把系統寫入的退款紀錄蓋掉。
 */
import { SERVER_FAILURE_CONTEXTS, statusChangePatch } from './adminOrderView.js';
import { whereNotesUnchanged } from './orderNotes.js';
import { supabase } from './supabaseClient';

/** 目前登入者的存取權杖，呼叫後台 API 用；登入已過期時丟出錯誤（adminActionErrorMessage 會轉成中文說明） */
export async function getAdminAccessToken() {
    const { data } = await supabase.auth.getSession();
    const token = data?.session?.access_token;
    if (!token) throw Object.assign(new Error('登入已過期，請重新登入後再操作。'), { code: 'session_expired' });
    return token;
}

/** 重新讀取一張訂單；已經被刪除時回傳 null */
export async function fetchOrder(id) {
    const { data, error } = await supabase.from('orders').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    return data;
}

/** 一次讀取多張訂單；已經被刪除的不會出現在結果裡 */
export async function fetchOrders(ids) {
    const { data, error } = await supabase.from('orders').select('*').in('id', ids);
    if (error) throw error;
    return data || [];
}

/** 商品編號 → 目前的商品名稱，用來找出「品名和實際計價的商品不同」的訂單品項 */
export async function fetchProductNames() {
    const { data, error } = await supabase.from('products').select('id, name');
    if (error) throw error;
    return new Map((data || []).map(product => [product.id, product.name]));
}

// 資料庫的 = 比不到 null，要用 is
const whereSame = (query, column, value) => (value == null ? query.is(column, null) : query.eq(column, value));

/**
 * 手動變更訂單狀態。
 *
 * @param {object} order  畫面上看到的那張訂單
 * @returns {Promise<{ updated: boolean, order: object|null }>}
 *   updated=false 表示訂單在畫面載入之後已經被改過，這次沒有更新；order 是目前的最新內容（已被刪除時為 null）
 */
export async function changeOrderStatus(order, newStatus) {
    const patch = statusChangePatch(order, newStatus);
    if (!patch) throw new Error('無法辨識的訂單狀態');

    let query = supabase.from('orders').update(patch).eq('id', order.id);
    query = whereSame(query, 'status', order.status);
    query = whereSame(query, 'payment_status', order.payment_status);
    const { data, error } = await query.select('*');
    if (error) throw error;
    if (Array.isArray(data) && data.length === 1) return { updated: true, order: data[0] };
    return { updated: false, order: await fetchOrder(order.id) };
}

/**
 * 永久刪除訂單。只刪除「還在垃圾桶、付款狀態也與傳入的內容相同」的訂單：
 * 店主按下確定之前若剛好有客人付款成功，連同收款紀錄一起刪掉，就再也無法核對付款或退款。
 *
 * @param {Array<object>} orders fetchOrders 剛讀到的訂單
 * @returns {Promise<Array<object>>} 沒有刪除的訂單（付款狀態已經改變、已經還原，或目前的帳號沒有權限）
 */
export async function deleteOrders(orders) {
    const kept = [];
    for (const paymentStatus of new Set(orders.map(order => order.payment_status ?? null))) {
        const group = orders.filter(order => (order.payment_status ?? null) === paymentStatus);
        const query = supabase.from('orders').delete().in('id', group.map(order => order.id)).eq('is_archived', true);
        const { data, error } = await whereSame(query, 'payment_status', paymentStatus).select('id');
        if (error) throw error;
        const deleted = new Set((data || []).map(row => row.id));
        kept.push(...group.filter(order => !deleted.has(order.id)));
    }
    return kept;
}

/**
 * 儲存內部備註。
 *
 * @param {object} input
 * @param {string} input.id
 * @param {string} input.base   開始編輯時的備註內容（沒有備註為空字串）
 * @param {string} input.draft  要儲存的內容
 * @returns {Promise<{ saved: boolean, order: object|null }>}  saved=false 表示備註在編輯期間已被更新，這次沒有儲存
 */
export async function saveOrderNotes({ id, base, draft }) {
    const latest = await fetchOrder(id);
    if (!latest || (latest.admin_notes ?? '') !== base) return { saved: false, order: latest };

    const update = supabase.from('orders').update({ admin_notes: draft }).eq('id', id);
    const { data, error } = await whereNotesUnchanged(update, latest.admin_notes).select('*');
    if (error) throw error;
    if (Array.isArray(data) && data.length === 1) return { saved: true, order: data[0] };
    return { saved: false, order: await fetchOrder(id) };
}

/**
 * 「通知失敗與異常記錄」最近的紀錄（新的在前）。
 *
 * 只有後端能寫入的分類（金流、物流異常）另外查一次：其他分類任何訪客都寫得進去，
 * 只查「最近 N 筆」的話，大量的垃圾紀錄會把真正的金流異常擠出清單。
 *
 * @returns {Promise<{ records: Array<object>, truncated: boolean }>} truncated＝還有更早的紀錄沒有列出
 */
export async function fetchFailureRecords(limit = 100) {
    const newest = query => query.order('failed_at', { ascending: false }).limit(limit);
    const table = () => supabase.from('notification_failures').select('*');
    const results = await Promise.all([
        newest(table().in('context', SERVER_FAILURE_CONTEXTS)),
        newest(table()),
    ]);
    const failed = results.find(result => result.error);
    if (failed) throw failed.error;

    const lists = results.map(result => result.data || []);
    const byId = new Map(lists.flat().map(record => [record.id, record]));
    const time = record => Date.parse(record.failed_at) || 0;
    return {
        records: [...byId.values()].sort((a, b) => time(b) - time(a)),
        truncated: lists.some(list => list.length >= limit),
    };
}
