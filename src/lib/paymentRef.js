/**
 * orders.payment_ref（付款交易編號）的格式。
 *
 *   信用卡   付款前「特店交易編號」，入帳後「特店交易編號/綠界交易編號」
 *            特店交易編號 BC 開頭＝正式環境、BT 開頭＝綠界測試環境
 *   LINE Pay 「LINE Pay 交易編號」；Sandbox（測試）的交易前面加上 TEST-
 *
 * 為什麼測試交易一定要標記：Vercel Preview 與正式站目前共用同一個資料庫。測試付款沒有真的收到錢，
 * 若寫進訂單後看起來和真的付款一樣，後台就可能把沒付錢的訂單拿去出貨。
 *
 * 純函式：後端（api/）與後台畫面共用同一份判斷，不可 import 瀏覽器或 Supabase 模組。
 */

export const LINE_PAY_TEST_PREFIX = 'TEST-';

export function parsePaymentRef(paymentRef) {
    const [merchantTradeNo = '', tradeNo = ''] = String(paymentRef ?? '').split('/');
    return { merchantTradeNo, tradeNo };
}

/** 這個交易編號是不是測試環境的付款（沒有實際收款） */
export function isTestPaymentRef(paymentRef) {
    const text = String(paymentRef ?? '');
    return text.startsWith('BT') || text.startsWith(LINE_PAY_TEST_PREFIX);
}

/** LINE Pay 交易編號 → 寫進訂單的格式 */
export function toLinePayRef(transactionId, test) {
    return `${test ? LINE_PAY_TEST_PREFIX : ''}${transactionId}`;
}

/** 訂單上的 LINE Pay 紀錄 → LINE Pay 的交易編號（去掉測試標記） */
export function linePayTransactionId(paymentRef) {
    const text = String(paymentRef ?? '');
    return text.startsWith(LINE_PAY_TEST_PREFIX) ? text.slice(LINE_PAY_TEST_PREFIX.length) : text;
}
