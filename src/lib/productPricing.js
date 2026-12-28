import { calculateKeychainPrice, calculateVariantPrice } from './pricing.js';

export function getBasePrice(dbProduct) {
    return parseInt(dbProduct?.sale_price || dbProduct?.price || 0, 10);
}

/**
 * 依商品資料決定計價函式 (config, qty) => 小計。
 * 前端顯示與後端刷卡前核對金額共用同一份邏輯，避免兩邊算法走鐘。
 *
 * @param {object} dbProduct    - products 表的一列
 * @param {object} staticConfig - src/data/products.js 的舊版設定（沒有就不傳）
 */
export function getPriceCalculator(dbProduct, staticConfig) {
    const basePrice = getBasePrice(dbProduct);
    const hasSchema = Array.isArray(dbProduct?.config_schema) && dbProduct.config_schema.length > 0;

    if (hasSchema && dbProduct.pricing_logic?.type === 'keychain') return calculateKeychainPrice;
    if (hasSchema && dbProduct.pricing_logic?.type === 'variant') {
        return (config, qty) => calculateVariantPrice(basePrice, config, qty, dbProduct.pricing_logic);
    }
    if (staticConfig?.calculatePrice) return staticConfig.calculatePrice;
    return (config, qty) => basePrice * (qty || 0);
}
