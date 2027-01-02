/**
 * placeOrder.js — 送出訂單的流程（不含畫面）
 *
 * 「核對金額 → 上傳檔案 → 建立訂單 → 通知 → 前往付款」的順序集中在 placeOrder()。
 * 會碰到外部的動作（網路、資料庫、導頁）全部由呼叫端傳入，所以每一種失敗情況都能在測試裡重現；
 * 實際傳入的是 useOrderSubmit.js 裡的那一組。
 *
 * 順序有意義，修改前請先想過：
 *   1. 線上付款先請伺服器核對金額，不通過就不建立訂單 —— 不留下付不了款的訂單，也不白傳檔案。
 *      銀行轉帳不經過這一步：就算付款相關的 API 全部故障，店家仍然收得到轉帳訂單。
 *   2. 訂單建立成功之後，不論通知或付款頁有沒有成功，都以「訂單已成立」處理。
 *      這時若讓客人看到「送出失敗」，他會再送一次，變成兩張訂單。
 *   3. 離開本站去付款之前，先等訂單通知交給網路（有時間上限），否則瀏覽器換頁時可能把它取消，
 *      店家收不到新訂單通知、客人也收不到附有「前往付款」連結的確認信。
 */
import { getProofItems } from './cartHelpers';
import { ONLINE_PAYMENT_UNREACHABLE, describeQuoteRejection, toQuoteItems } from './checkoutFlow';
import { isOnlinePayment } from './paymentService';
import { calculateLeadDays, getEstimatedShipDate } from './utils';

/** 離開本站前，最多等通知多久（從訂單成立起算，與建立付款同時進行） */
export const NOTIFY_WAIT_MS = 2500;

/** 對應綠界的物流子類型：超商依選店結果、黑貓 TCAT、郵局 POST；自取不建立物流單 */
function logisticsSubTypeOf(customer) {
    switch (customer.shippingMethod) {
        case 'store': return customer.cvsStoreBrand || null;
        case 'tcat': return 'TCAT';
        case 'post': return 'POST';
        default: return null;
    }
}

/**
 * 組出要寫進資料庫、也要寄給通知腳本的訂單內容（不含訂單編號與訂單憑證，那兩個由 orderService 產生）。
 * 欄位名稱是與 google_script_v2.js 的約定，不可任意更改。
 */
export function buildOrderData({ items, customer, products, summary, paymentMethod, now = new Date() }) {
    // 對稿三值化：沒有需要對稿的商品 → 'na'；有 → 沿用客人的選擇（預設 yes）
    const hasProofItems = getProofItems(items, products).length > 0;
    const needProof = hasProofItems ? (customer.needProof || 'yes') : 'na';
    const totalQuantity = items.reduce((sum, item) => sum + parseInt(item.quantity || 0, 10), 0);
    const isHomeShipping = customer.shippingMethod === 'tcat' || customer.shippingMethod === 'post';

    return {
        timestamp: now.toISOString(),
        estimatedDate: customer.shippingMethod === 'pickup'
            ? customer.pickupDate
            : getEstimatedShipDate(calculateLeadDays(totalQuantity)),
        customer: {
            ...customer,
            needProof,
            shippingCost: summary.shipping,
            address: isHomeShipping
                ? `${customer.city || ''}${customer.district || ''}${customer.address || ''}`
                : customer.address,
            // 後端建立物流單時讀的是 cellPhone
            cellPhone: customer.phone,
        },
        items,
        totalAmount: summary.total,
        couponCode: summary.couponCode,
        discountAmount: summary.discount,
        totalQuantity,
        status: 'pending',
        paymentMethod,
        logisticsSubType: logisticsSubTypeOf(customer),
        cvsStore: customer.shippingMethod === 'store' ? {
            id: customer.cvsStoreId,
            name: customer.cvsStoreName,
            address: customer.cvsStoreAddress,
            brand: customer.cvsStoreBrand,
        } : null,
    };
}

/** 53 位元雜湊（cyrb53）：只用來比較兩份內容是否相同，不是安全用途 */
function hashText(text) {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ code, 2654435761);
        h2 = Math.imul(h2 ^ code, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * 「同一次下單」的識別碼：商品、訂購資料、金額、付款方式都相同，就會得到同一個值。
 * 送出後沒有收到結果、客人再按一次時，orderService 靠它沿用同一組訂單編號，避免成立兩張訂單。
 * 它會暫存在瀏覽器裡，所以只保留雜湊值，不含任何個人資料。
 */
export function describeAttempt({ cart, customer, summary, paymentMethod }) {
    const text = JSON.stringify([cart, customer, summary.total, summary.couponCode, paymentMethod], (key, value) => {
        if (key === '_id') return undefined; // 購物車列的流水號，刪掉再加回同一項商品會不同
        return value instanceof File ? [value.name, value.size, value.lastModified] : value;
    });
    return hashText(text);
}

/** 把品項裡的檔案上傳，換成網址；客人選擇稍後補檔的對稿檔不上傳 */
async function uploadItemFiles(cart, uploadFile) {
    return Promise.all(cart.map(async (item) => {
        const uploaded = { ...item };
        for (const [key, value] of Object.entries(item)) {
            if (!(value instanceof File)) continue;
            if (key === 'proofFile' && item.proofFileLater === true) {
                uploaded[key] = null;
                continue;
            }
            uploaded[key] = await uploadFile(value, item);
            uploaded[`${key}_filename`] = value.name;
        }
        return uploaded;
    }));
}

/** 等到完成或逾時（傳進來的 promise 不可以是會 reject 的） */
function settleWithin(promise, ms) {
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, ms); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 訂單成立之後的附帶工作：失敗只記錄，不影響已經成立的訂單 */
async function followUp(label, action) {
    try {
        await action();
    } catch (error) {
        console.error(`${label} failed:`, error);
    }
}

/**
 * @param {object} input
 * @param {Array<object>} input.cart        已用目前售價重新計價的購物車（refreshCart 的 items）
 * @param {object} input.customer
 * @param {Array<object>} input.products
 * @param {object} input.shippingMethod     shipping_methods 的一列
 * @param {object} input.summary            summarizeCheckout() 的結果
 * @param {string} input.paymentMethod
 *
 * @param {object} actions
 * @param {Function} actions.verifyOrderAmount   paymentService.verifyOrderAmount
 * @param {Function} actions.uploadFile          (file, item) => 網址
 * @param {Function} actions.createOrder         orderService.submitOrder：(訂單內容, { attemptKey }) => { orderId, receipt }
 * @param {Function} actions.notifyOrder         (order) => Promise：寄出新訂單通知
 * @param {Function} actions.checkLowStock       () => Promise：檢查庫存並視需要通知店家
 * @param {Function} actions.startOnlinePayment  paymentService.startOnlinePayment（beforeLeave 完成後才會離開本站）
 * @param {Function} actions.onPlaced            訂單成立的當下呼叫（清空購物車、保存訂單資訊）
 *
 * @returns {Promise<
 *   | { status: 'blocked', message: string }                       訂單沒有建立，請客人先處理
 *   | { status: 'placed', placed: object }                         銀行轉帳：訂單已成立
 *   | { status: 'leaving', placed: object }                        瀏覽器正要前往付款頁
 *   | { status: 'payment_not_started', placed: object, error: Error } 訂單已成立，但付款頁沒有開啟成功
 * >}
 * @throws 上傳檔案或建立訂單失敗時丟出 Error。訂單沒有建立，或不確定有沒有建立（訊息會請客人直接再按一次）
 */
export async function placeOrder({ cart, customer, products, shippingMethod, summary, paymentMethod }, actions) {
    const online = isOnlinePayment(paymentMethod);

    if (online) {
        let quote;
        try {
            quote = await actions.verifyOrderAmount({
                items: toQuoteItems(cart),
                couponCode: summary.couponCode,
                shippingMethod: shippingMethod.id,
                totalAmount: summary.total,
            });
        } catch (error) {
            console.error('Failed to verify the order amount:', error);
            return { status: 'blocked', message: ONLINE_PAYMENT_UNREACHABLE };
        }
        if (!quote.ok) return { status: 'blocked', message: describeQuoteRejection(quote) };
    }

    const items = await uploadItemFiles(cart, actions.uploadFile);
    const orderData = buildOrderData({ items, customer, products, summary, paymentMethod });

    const { orderId, receipt } = await actions.createOrder(orderData, {
        attemptKey: describeAttempt({ cart, customer, summary, paymentMethod }),
    });

    // ── 從這裡開始訂單已經成立，任何失敗都不可以往外丟 ──
    const placed = {
        orderId,
        receipt,
        needProof: orderData.customer.needProof,
        estimatedDate: orderData.estimatedDate,
        totalAmount: orderData.totalAmount,
        paymentMethod,
        hasLateUpload: items.some(item => item.proofFileLater === true),
        paymentError: null,
    };
    const notified = followUp('Order notification', () => actions.notifyOrder({ ...orderData, orderId, receipt }));
    followUp('Low stock check', actions.checkLowStock);
    actions.onPlaced(placed);

    if (!online) return { status: 'placed', placed };

    try {
        await actions.startOnlinePayment({
            orderId,
            receipt,
            paymentMethod,
            totalAmount: placed.totalAmount,
            beforeLeave: settleWithin(notified, NOTIFY_WAIT_MS),
        });
    } catch (error) {
        return { status: 'payment_not_started', placed, error };
    }
    return { status: 'leaving', placed };
}
