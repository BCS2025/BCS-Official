/**
 * 以資料庫的售價、優惠碼、運費設定重算訂單應付金額。
 *
 * 為什麼需要：orders.total_amount 與 items[].price 都是瀏覽器寫入的（結帳頁直接 insert），
 * 不能拿來當扣款金額。線上付款（信用卡、LINE Pay）在建立付款前一律先過這一關；
 * 銀行轉帳沒有線上扣款這一步，改由後台訂單的「核對金額」讓店主在出貨前確認。
 *
 * 計價與折扣規則直接載入前端同一份純函式（src/lib），不另寫一套，兩邊不會算出不同數字。
 */
import { findRenamedItem } from '../../src/lib/itemNames.js';
import { findInvalidPricedOption, getPriceCalculator } from '../../src/lib/productPricing.js';
import {
    FALLBACK_SHIPPING_METHODS,
    calculateOrderTotal,
    intersectAllowedShippingMethods,
    isLogisticsConsistent,
} from '../../src/lib/orderTotals.js';
import { PRODUCTS } from '../../src/data/products.js';

// 每一種刻字、每一個對稿檔都各佔一筆：團體訂製（例如一人一個名字的鑰匙圈）會有上百筆，上限要留得夠寬
const MAX_ITEMS = 500;
const MAX_QUANTITY = 100000;
const MAX_ID_LENGTH = 200;

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 商品數量：只接受正整數，或內容是純數字的字串（商品表單的輸入框會送出字串）。
 * 不用 Number() 直接轉：true、[3]、"0x10" 都會變成合法的數字，店主在後台看到的卻是另一個樣子。
 */
function parseQuantity(value) {
    if (typeof value === 'string' ? !/^\d{1,6}$/.test(value) : typeof value !== 'number') return null;
    const quantity = Number(value);
    return Number.isInteger(quantity) && quantity > 0 && quantity <= MAX_QUANTITY ? quantity : null;
}

/**
 * 解讀後台輸入的退款金額。
 *   沒填（undefined／null／空字串）→ { full: true }   全額退款
 *   正整數（數字或純數字字串）      → { amount }
 *   其他任何內容                    → { invalid: true }
 * 之所以這麼嚴格：填錯的金額絕不可以被當成「沒填」而變成全額退款。
 */
export function parseRefundAmount(value) {
    if (value === undefined || value === null || value === '') return { full: true };
    const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
    if (!/^[1-9]\d{0,8}$/.test(text)) return { invalid: true };
    return { amount: Number(text) };
}

/**
 * @param {object} supabase service_role client
 * @param {object} order    orders 的一列（需含 items、user_info、coupon_code、total_amount；
 *                          有 logistics_sub_type／cvs_store_brand 時一併核對配送方式）
 * @returns {Promise<{ ok: boolean, expected?: number, reason?: string, renamedItems?: Array<{ stated: string, actual: string }> }>}
 *   reason        代碼與中文說明見 src/lib/orderTotals.js 的 AMOUNT_REASON_LABELS
 *   renamedItems  金額相符，但訂單上的品名和實際計價的商品不同（說明見 src/lib/itemNames.js）
 * 資料庫讀取失敗會直接 throw（由呼叫端回 5xx，不可當成金額相符）。
 */
export async function checkOrderAmount(supabase, order) {
    const items = Array.isArray(order?.items) ? order.items : [];
    if (items.length === 0) return { ok: false, reason: 'empty_order' };
    if (items.length > MAX_ITEMS) return { ok: false, reason: 'too_many_items' };

    for (const item of items) {
        if (!isPlainObject(item) || typeof item.productId !== 'string'
            || item.productId.length === 0 || item.productId.length > MAX_ID_LENGTH) {
            return { ok: false, reason: 'invalid_item' };
        }
    }

    const ids = [...new Set(items.map(item => item.productId))];
    const { data: products, error: productError } = await supabase
        .from('products')
        .select('id, name, price, sale_price, pricing_logic, config_schema, is_active, allowed_shipping_methods')
        .in('id', ids);
    if (productError) throw productError;

    const pricedItems = [];
    const allowedLists = [];
    const renamedItems = [];
    for (const item of items) {
        const product = (products || []).find(p => p.id === item.productId);
        if (!product || product.is_active === false) return { ok: false, reason: 'product_unavailable' };

        const quantity = parseQuantity(item.quantity);
        if (quantity === null) return { ok: false, reason: 'invalid_quantity' };

        const staticConfig = PRODUCTS.find(p => p.id === product.id);
        if (findInvalidPricedOption(product, item, staticConfig)) return { ok: false, reason: 'invalid_option' };
        const price = getPriceCalculator(product, staticConfig)(item, quantity);
        if (!Number.isFinite(price) || price < 0) return { ok: false, reason: 'invalid_price' };

        pricedItems.push({ productId: item.productId, price });
        allowedLists.push(product.allowed_shipping_methods);
        const renamed = findRenamedItem(item, product.name);
        if (renamed) renamedItems.push(renamed);
    }

    let coupon = null;
    if (order.coupon_code != null && order.coupon_code !== '') {
        if (typeof order.coupon_code !== 'string' || order.coupon_code.length > 64) {
            return { ok: false, reason: 'coupon_invalid' };
        }
        const { data, error } = await supabase.rpc('validate_coupon', { p_code: order.coupon_code });
        if (error) throw error;
        if (!data?.valid) return { ok: false, reason: 'coupon_invalid' };
        coupon = data;
    }

    const { data: methodRows, error: shippingError } = await supabase
        .from('shipping_methods')
        .select('id, price, free_shipping_threshold')
        .eq('is_active', true);
    if (shippingError) throw shippingError;
    // 與前端相同：資料表沒有任何啟用中的物流時，使用同一份後備清單
    const methods = Array.isArray(methodRows) && methodRows.length > 0 ? methodRows : FALLBACK_SHIPPING_METHODS;

    const methodId = isPlainObject(order.user_info) ? order.user_info.shippingMethod : null;
    const shippingMethod = typeof methodId === 'string' ? methods.find(m => m.id === methodId) : null;
    if (!shippingMethod) return { ok: false, reason: 'shipping_unavailable' };

    // 商品層級的物流限制（例如大件商品不可超商取貨），前端會擋，這裡再擋一次
    const allowedIds = intersectAllowedShippingMethods(allowedLists) || [];
    if (!allowedIds.includes(shippingMethod.id)) return { ok: false, reason: 'shipping_not_allowed' };

    // 運費依「配送方式」計算，實際叫件卻依「物流子類型」：兩者不一致就不可收款
    if (!isLogisticsConsistent(shippingMethod.id, order.logistics_sub_type || order.cvs_store_brand)) {
        return { ok: false, reason: 'shipping_mismatch' };
    }

    const { total } = calculateOrderTotal({ items: pricedItems, coupon, shippingMethod });
    if (!Number.isInteger(total) || total < 0) return { ok: false, reason: 'invalid_total', expected: total };
    if (total !== Number(order.total_amount)) return { ok: false, reason: 'amount_mismatch', expected: total };
    return { ok: true, expected: total, ...(renamedItems.length > 0 ? { renamedItems } : {}) };
}
