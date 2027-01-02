/**
 * cartStorage.js — 購物車存在瀏覽器（localStorage）裡的讀寫
 *
 * 客人可能同時開著兩個分頁，兩邊共用同一份購物車。這裡記得「這個分頁最後一次讀到或寫入的內容」，
 * 只有購物車真的在這個分頁有變動才寫入。剛讀回來的內容不可以再寫回去：
 * 另一個分頁若在這一瞬間又改過，它的變更會被舊內容蓋掉，商品就憑空消失了。
 */
import { parseStoredCart } from './cartItems.js';

const STORAGE_KEY = 'cart';

/** @param {() => Storage} [getStorage]  瀏覽器停用儲存空間時，連取用 localStorage 都會丟出錯誤 */
export function createCartStorage(getStorage = () => window.localStorage) {
    let known = null; // 這個分頁最後一次讀到或寫入的內容

    return {
        key: STORAGE_KEY,

        /** 讀回購物車；瀏覽器停用儲存空間時為 null */
        read() {
            try {
                const cart = parseStoredCart(getStorage().getItem(STORAGE_KEY));
                known = JSON.stringify(cart);
                return cart;
            } catch {
                return null;
            }
        },

        /** 購物車有變動時寫入；內容和最後一次讀到或寫入的相同就不動作 */
        save(cart) {
            const text = JSON.stringify(cart);
            if (text === known) return;
            known = text;
            try {
                getStorage().setItem(STORAGE_KEY, text);
            } catch { /* 存不了就算了：購物車在這次造訪仍然有效 */ }
        },
    };
}
