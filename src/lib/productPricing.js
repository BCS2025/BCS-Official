import { calculateKeychainPrice, calculateVariantPrice } from './pricing.js';

/**
 * 商品計價規則的選擇邏輯。
 *
 * 純函式：前端（productService.transformProduct）與後端付款前核對金額共用，
 * 兩邊一定算出同一個數字。此檔會被 Serverless Function 載入，不可 import 瀏覽器或 Supabase 模組。
 */

/** 商品基本售價：有特價用特價，否則用原價 */
export function getBasePrice(dbProduct) {
    return parseInt(dbProduct?.sale_price || dbProduct?.price || 0, 10);
}

/**
 * 商品表單每個欄位一開始的值（ProductForm 用它建立表單）。
 *
 * 下拉選單沒有設定預設值時，帶入第一個選項：否則畫面上看起來選了第一項，實際送出的卻是空字串，
 * 庫存與加價都會對不到。下面檢查加價款式時，也要知道「客人沒有動過」的值長什麼樣子，所以放在這裡共用。
 */
export function getFieldDefault(field) {
    if (field.defaultValue) return field.defaultValue;
    if (field.type === 'select' && field.options?.length > 0) return field.options[0].value;
    return '';
}

/**
 * 選的值是不是商品目前提供的選項。
 *
 * 沒有固定選項的欄位（例如文字欄）一律算是。表單的預設值可能不在選項清單裡（後台設定不一致），
 * 那是客人沒有動過的值，也接受。
 * 只接受單純的文字、數字與布林值：品項是瀏覽器寫入的，["double"] 這種陣列轉成文字後看起來像有效的選項，
 * 計價時卻對不到加價。
 */
export function isOfferedOption(field, value) {
    if (!Array.isArray(field?.options) || field.options.length === 0) return true;
    const chosen = value ?? '';
    if (!['string', 'number', 'boolean'].includes(typeof chosen)) return false;
    const text = String(chosen);
    return field.options.some(option => String(option?.value) === text) || text === String(getFieldDefault(field));
}

function usesConfigSchema(dbProduct) {
    return Array.isArray(dbProduct?.config_schema) && dbProduct.config_schema.length > 0;
}

/**
 * 找出「會影響價格，但選的值不在商品選項裡」的欄位。
 *
 * 計價函式遇到不認得的選項值，會當成「沒有加價」。品項內容是瀏覽器寫入的，
 * 只要把加價款式的值改成店主看得懂、程式卻不認得的寫法，就能用最低價買到加價款式。
 *
 * @param {object} dbProduct      products 表的一列
 * @param {object} config         購物車品項（欄位名稱 → 選的值）
 * @param {object} [staticConfig] src/data/products.js 的舊版設定（沒有就不傳）
 * @returns {string|null} 有問題的欄位名稱；沒有問題回傳 null
 */
export function findInvalidPricedOption(dbProduct, config, staticConfig) {
    const hasSchema = usesConfigSchema(dbProduct);
    const fields = hasSchema ? dbProduct.config_schema : staticConfig?.fields;
    if (!Array.isArray(fields)) return null;

    let pricedFields = [];
    if (hasSchema && dbProduct.pricing_logic?.type === 'variant') {
        pricedFields = Object.entries(dbProduct.pricing_logic.modifiers || {})
            .filter(([, rules]) => rules && typeof rules === 'object'
                && Object.values(rules).some(addOn => typeof addOn === 'number' && addOn !== 0))
            .map(([name]) => name);
    } else if (hasSchema ? dbProduct.pricing_logic?.type === 'keychain' : staticConfig.calculatePrice === calculateKeychainPrice) {
        pricedFields = ['siding'];
    }

    for (const name of pricedFields) {
        if (!isOfferedOption(fields.find(candidate => candidate?.name === name), config?.[name])) return name;
    }
    return null;
}

/**
 * 依商品資料決定計價函式 (config, qty) => 該列總價。
 *
 * @param {object} dbProduct      products 表的一列
 * @param {object} [staticConfig] src/data/products.js 的舊版設定（沒有就不傳）
 */
export function getPriceCalculator(dbProduct, staticConfig) {
    const basePrice = getBasePrice(dbProduct);
    const hasSchema = usesConfigSchema(dbProduct);

    if (hasSchema && dbProduct.pricing_logic?.type === 'keychain') return calculateKeychainPrice;
    if (hasSchema && dbProduct.pricing_logic?.type === 'variant') {
        return (config, qty) => calculateVariantPrice(basePrice, config, qty, dbProduct.pricing_logic);
    }
    if (typeof staticConfig?.calculatePrice === 'function') return staticConfig.calculatePrice;
    return (config, qty) => basePrice * (qty || 0);
}
