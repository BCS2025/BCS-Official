import { supabase } from './supabaseClient';
import { Truck, MapPin, Store, Mail } from 'lucide-react';
import {
    FALLBACK_SHIPPING_METHODS,
    DEFAULT_ALLOWED_SHIPPING_METHODS,
    intersectAllowedShippingMethods,
    isMethodFreeShipping,
} from './orderTotals.js';

// 圖示對應：DB 存字串，前端在這層解析回 lucide component。
// 新增 icon 時要同步在 DB 種子裡填入字串、並在這裡映射。
const ICON_MAP = {
    Store,
    Truck,
    Mail,
    MapPin,
};

// 後備清單、預設允許物流、免運判斷都是純規則，與後端付款前核對共用（src/lib/orderTotals.js），
// 這裡只轉出，不可另寫一份。後備清單之所以保留：Supabase 冷啟動或網路斷線時，前台至少能渲染結帳流程。
export { FALLBACK_SHIPPING_METHODS, DEFAULT_ALLOWED_SHIPPING_METHODS, isMethodFreeShipping };

/**
 * 將 DB row 轉成前端使用格式（icon 字串 → component）
 */
function transformMethod(row) {
    return {
        ...row,
        iconComponent: ICON_MAP[row.icon] || Store,
    };
}

/**
 * 撈出全部物流（含未啟用，給後台用）
 */
export async function fetchAllShippingMethods() {
    const { data, error } = await supabase
        .from('shipping_methods')
        .select('*')
        .order('sort_order', { ascending: true });
    if (error) throw error;
    return (data || []).map(transformMethod);
}

/**
 * 撈出啟用中的物流（給前台結帳用）
 * 失敗時回傳 fallback，避免阻擋下單流程。
 */
export async function fetchActiveShippingMethods() {
    try {
        const { data, error } = await supabase
            .from('shipping_methods')
            .select('*')
            .eq('is_active', true)
            .order('sort_order', { ascending: true });
        if (error) throw error;
        if (!data || data.length === 0) return FALLBACK_SHIPPING_METHODS.map(transformMethod);
        return data.map(transformMethod);
    } catch (err) {
        console.error('[shippingService] fetchActiveShippingMethods failed, using fallback:', err);
        return FALLBACK_SHIPPING_METHODS.map(transformMethod);
    }
}

/**
 * 計算購物車內所有商品「允許物流」的交集。
 * - cart 為空 → 回傳所有 method id（無限制）
 * - 任一商品缺欄位 → 視為使用預設清單 DEFAULT_ALLOWED_SHIPPING_METHODS
 */
export function getAllowedShippingMethodIds(cart, products) {
    if (!Array.isArray(cart) || cart.length === 0) return null; // null = 無限制
    return intersectAllowedShippingMethods(
        cart.map(item => products.find(p => p.id === item.productId)?.allowedShippingMethods)
    );
}

/**
 * 取得當前選擇物流的免運門檻（null = 此物流不適用免運活動）
 */
export function getFreeShippingThreshold(methodId, methods) {
    const m = methods.find(x => x.id === methodId);
    return m?.free_shipping_threshold ?? null;
}
