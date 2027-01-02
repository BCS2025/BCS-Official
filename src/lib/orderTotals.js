/**
 * 訂單金額規則（折扣、運費、可用物流、總額）。
 *
 * 純函式：結帳頁顯示、送出訂單、後端付款前核對三處共用同一份算法，
 * 避免「畫面顯示的金額」與「實際扣款金額」不一致。
 *
 * 此檔會被 Serverless Function（api/）直接載入，
 * 不可 import 瀏覽器、React 或 Supabase 相關模組，相對路徑 import 必須帶 .js 副檔名。
 */

// shipping_methods 表沒有資料或暫時讀不到時的後備清單（前端顯示與後端核對必須一致）
export const FALLBACK_SHIPPING_METHODS = [
    { id: 'store',  name: '超商店到店', description: '7-11 / 全家 / 萊爾富 / OK，線上選店', icon: 'Store',  price: 60,  free_shipping_threshold: 599,  is_active: true, sort_order: 10 },
    { id: 'tcat',   name: '黑貓宅配',   description: '本島 1–2 天，常溫包裹',                icon: 'Truck',  price: 180, free_shipping_threshold: null, is_active: true, sort_order: 20 },
    { id: 'post',   name: '中華郵政',   description: '郵局包裹，本島 2–3 天',                icon: 'Mail',   price: 80,  free_shipping_threshold: null, is_active: true, sort_order: 30 },
    { id: 'pickup', name: '自取',       description: '全家永康勝華店 / 7-11 北園門市',        icon: 'MapPin', price: 0,   free_shipping_threshold: null, is_active: true, sort_order: 40 },
];

export const DEFAULT_ALLOWED_SHIPPING_METHODS = ['store', 'post', 'pickup'];

/** 金額核對不通過的原因（後端回應、店主告警、後台顯示共用同一份說法） */
export const AMOUNT_REASON_LABELS = {
    empty_order: '訂單沒有商品',
    too_many_items: '商品筆數超過線上付款的上限',
    invalid_item: '商品資料格式不正確',
    invalid_quantity: '商品數量不正確',
    invalid_option: '商品選項不存在或已更新',
    product_unavailable: '商品已下架或不存在',
    invalid_price: '商品價格無法計算',
    coupon_invalid: '優惠碼已失效',
    shipping_unavailable: '配送方式已停用',
    shipping_not_allowed: '商品不支援所選的配送方式',
    shipping_mismatch: '配送方式與物流資料不一致',
    invalid_total: '金額無法計算',
    amount_mismatch: '金額與目前售價不一致',
};

// 每種配送方式會使用的綠界物流子類型；自取不使用物流
const LOGISTICS_SUBTYPES_BY_METHOD = {
    store: ['UNIMARTC2C', 'FAMIC2C', 'HILIFEC2C', 'OKMARTC2C'],
    tcat: ['TCAT'],
    post: ['POST'],
};

/**
 * 訂單的「配送方式」（決定運費）與「物流子類型」（決定實際叫哪一種物流）是否一致。
 * 兩者都是瀏覽器寫入的：選免運費的自取、卻填宅配的物流子類型，就會變成由店家吸收運費出貨。
 *
 * @param {string} method         user_info.shippingMethod
 * @param {string|null} subType   logistics_sub_type 或 cvs_store_brand；沒有物流子類型時不需檢查
 */
export function isLogisticsConsistent(method, subType) {
    if (!subType) return true;
    return Object.prototype.hasOwnProperty.call(LOGISTICS_SUBTYPES_BY_METHOD, method)
        && LOGISTICS_SUBTYPES_BY_METHOD[method].includes(subType);
}

/** 商品沒有設定允許物流時，使用預設清單 */
export function resolveAllowedShippingMethods(list) {
    return Array.isArray(list) && list.length > 0 ? list : DEFAULT_ALLOWED_SHIPPING_METHODS;
}

/**
 * 多個商品「允許物流」的交集。
 * @param {Array<Array<string>|null|undefined>} lists 每個品項一份清單
 * @returns {string[]|null} null = 沒有品項（不限制）；[] = 彼此不相容
 */
export function intersectAllowedShippingMethods(lists) {
    if (!Array.isArray(lists) || lists.length === 0) return null;
    let intersection = null;
    for (const raw of lists) {
        const list = resolveAllowedShippingMethods(raw);
        intersection = intersection === null
            ? new Set(list)
            : new Set(list.filter(id => intersection.has(id)));
        if (intersection.size === 0) break;
    }
    return Array.from(intersection || []);
}

/** 指定物流在當前消費金額下是否達到免運門檻（自取 0 元視為不適用） */
export function isMethodFreeShipping(method, itemsTotal) {
    if (!method) return false;
    if (method.price === 0) return false;
    if (method.free_shipping_threshold == null) return false;
    return itemsTotal >= method.free_shipping_threshold;
}

/** 各品項小計加總（item.price 已是「該列總價」，不是單價） */
export function sumItems(items) {
    return (items || []).reduce((sum, item) => sum + (Number(item?.price) || 0), 0);
}

function meetsMinSpend(coupon, itemsTotal) {
    const minSpend = Number(coupon?.min_spend) || 0;
    return minSpend <= 0 || itemsTotal >= minSpend;
}

/** 優惠碼折抵的商品金額（免運券不折商品金額，由運費處理） */
export function calculateDiscount(coupon, items) {
    if (!coupon) return 0;
    const subtotal = sumItems(items);
    if (!meetsMinSpend(coupon, subtotal)) return 0;

    let discount = 0;
    if (coupon.discount_type === 'percentage') {
        const targetIds = Array.isArray(coupon.target_product_ids) ? coupon.target_product_ids : [];
        const base = coupon.target_type === 'product_specific'
            ? sumItems((items || []).filter(item => targetIds.includes(item.productId)))
            : subtotal;
        discount = Math.round(base * ((Number(coupon.value) || 0) / 100));
    } else if (coupon.discount_type === 'fixed_amount') {
        // 新台幣沒有小數：折抵金額若設定成 99.5，四捨五入後才能算出可以付款的整數總額
        discount = Math.round(Number(coupon.value) || 0);
    }
    return Math.min(Math.max(0, discount), subtotal);
}

/** 免運券是否生效（同樣要達到最低消費） */
export function isCouponFreeShipping(coupon, itemsTotal) {
    return coupon?.discount_type === 'free_shipping' && meetsMinSpend(coupon, itemsTotal);
}

/**
 * 訂單應付總額。
 * @param {object} params
 * @param {Array<{productId: string, price: number}>} params.items
 * @param {object|null} params.coupon          validate_coupon 的回傳值
 * @param {object|null} params.shippingMethod  shipping_methods 的一列（price、free_shipping_threshold）
 */
export function calculateOrderTotal({ items, coupon = null, shippingMethod }) {
    const itemsTotal = sumItems(items);
    const discount = calculateDiscount(coupon, items);
    const freeShipping = isMethodFreeShipping(shippingMethod, itemsTotal) || isCouponFreeShipping(coupon, itemsTotal);
    const shipping = freeShipping ? 0 : (Number(shippingMethod?.price) || 0);
    return { itemsTotal, discount, shipping, freeShipping, total: Math.max(0, itemsTotal - discount + shipping) };
}
