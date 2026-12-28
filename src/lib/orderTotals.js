/**
 * 訂單金額計算（折扣、運費、總額）。純函式，前端結帳頁與後端刷卡前核對共用。
 * 此檔不可 import 瀏覽器或 Supabase 相關模組，Serverless Function 會直接載入。
 */

/** 指定物流在當前消費金額下是否達到免運門檻（自取 0 元視為不適用） */
export function isMethodFreeShipping(method, itemsTotal) {
    if (!method) return false;
    if (method.price === 0) return false;
    if (method.free_shipping_threshold == null) return false;
    return itemsTotal >= method.free_shipping_threshold;
}

function meetsMinSpend(coupon, itemsTotal) {
    const minSpend = Number(coupon?.min_spend) || 0;
    return minSpend <= 0 || itemsTotal >= minSpend;
}

export function sumItems(items) {
    return (items || []).reduce((sum, item) => sum + item.price, 0);
}

export function calculateDiscount(coupon, items) {
    if (!coupon) return 0;
    const subtotal = sumItems(items);
    if (!meetsMinSpend(coupon, subtotal)) return 0;

    let discount = 0;
    if (coupon.discount_type === 'percentage') {
        const base = coupon.target_type === 'product_specific'
            ? sumItems(items.filter(item => (coupon.target_product_ids || []).includes(item.productId)))
            : subtotal;
        discount = Math.round(base * (Number(coupon.value) / 100));
    } else if (coupon.discount_type === 'fixed_amount') {
        discount = Number(coupon.value);
    }
    // free_shipping 不折商品金額，由運費處理
    return Math.min(discount, subtotal);
}

export function isCouponFreeShipping(coupon, itemsTotal) {
    return coupon?.discount_type === 'free_shipping' && meetsMinSpend(coupon, itemsTotal);
}

export function calculateOrderTotal({ items, coupon = null, shippingMethod }) {
    const itemsTotal = sumItems(items);
    const discount = calculateDiscount(coupon, items);
    const freeShipping = isMethodFreeShipping(shippingMethod, itemsTotal) || isCouponFreeShipping(coupon, itemsTotal);
    const shipping = freeShipping ? 0 : Number(shippingMethod?.price) || 0;
    return { itemsTotal, discount, shipping, total: Math.max(0, itemsTotal - discount + shipping) };
}
