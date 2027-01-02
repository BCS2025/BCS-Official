/**
 * cartItems.js — 購物車品項的整理
 *
 * 購物車存在客人的瀏覽器裡（localStorage），內容可能是好幾天前加入的，會遇到：
 *   - 商品的選項已經移除或改名：舊的選項值對不到加價，也不再是店家做得出來的款式；
 *   - 檔案存不進 localStorage：重新整理頁面、或去超商選店再回來之後，File 只剩下空的 {}；
 *   - 客人同時開著兩個分頁：一個已經結帳，另一個還留著同樣的內容，可能又送出一次。
 *
 * 純函式：不碰 React、DOM 與儲存空間。
 */
import { getFieldDefault, isOfferedOption } from './productPricing.js';

/** 讀回存在瀏覽器裡的購物車。內容不是預期的格式時當作空的，不可以讓整個網站跟著打不開 */
export function parseStoredCart(text) {
    try {
        const saved = JSON.parse(text || '[]');
        return Array.isArray(saved)
            ? saved.filter(item => item !== null && typeof item === 'object' && !Array.isArray(item))
            : [];
    } catch {
        return [];
    }
}

/**
 * 另一個分頁改了購物車之後，這個分頁要換成的內容。
 *
 * 以另一個分頁存下來的為準；沒有變動的品項沿用這個分頁手上的物件，客人已經選好的檔案才不會消失。
 * 完全沒有變動時回傳原本的陣列（不必重新渲染）。
 */
export function mergeStoredCart(current, stored) {
    const merged = stored.map(item => {
        const text = JSON.stringify(item);
        return current.find(own => own._id === item._id && JSON.stringify(own) === text) ?? item;
    });
    const unchanged = merged.length === current.length && merged.every((item, index) => item === current[index]);
    return unchanged ? current : merged;
}

/** 檔案只剩空殼（見檔案開頭的說明）。購物車品項的其他欄位都是文字或數字，不會是物件 */
function isLostFile(value) {
    return value !== null && typeof value === 'object' && !(value instanceof Blob);
}

const fieldsOf = product => (Array.isArray(product?.fields) ? product.fields : []);
const hasLostOption = (field, item) => field.type === 'select' && !isOfferedOption(field, item[field.name]);

/**
 * 這個品項有哪些地方需要客人重新選擇。
 * @returns {{ options: string[], files: string[] }} 欄位名稱（給客人看的）；兩個都是空陣列代表沒有問題
 */
export function findItemIssues(product, item) {
    const fields = fieldsOf(product);
    const isShown = field => typeof field.condition !== 'function' || field.condition(item);
    return {
        options: fields
            .filter(field => hasLostOption(field, item) && isShown(field))
            .map(field => field.label || field.name),
        files: Object.keys(item)
            .filter(name => isLostFile(item[name]))
            .map(name => fields.find(field => field.name === name)?.label || '客製化檔案'),
    };
}

/** 編輯品項時放進表單的內容：失效的選項換成表單的預設值、遺失的檔案清空，其餘照舊 */
export function repairItem(product, item) {
    const repaired = { ...item };
    for (const name of Object.keys(item)) {
        if (isLostFile(item[name])) repaired[name] = null;
    }
    for (const field of fieldsOf(product)) {
        if (hasLostOption(field, item)) repaired[field.name] = getFieldDefault(field);
    }
    return repaired;
}
