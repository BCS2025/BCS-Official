/**
 * itemNames.js — 訂單上的品名與選項 ↔ 商品資料的名稱
 *
 * 訂單內容是瀏覽器寫入的，付款金額卻只依商品編號（productId）計算：有人可以付便宜商品的錢，
 * 把品名寫成昂貴的商品。店主出貨看的是品名，所以兩者不同時一定要提醒。
 * 店主自己改過商品名稱時也會不同，因此只提醒、不擋付款。
 *
 * 純函式：伺服器（api/）、結帳與後台頁面共用，不可 import 瀏覽器、React 或 Supabase 相關模組。
 */

const MAX_NAME_LENGTH = 60;
const MAX_LISTED = 3;

/** 比對與顯示用的名稱：控制字元、隱形字元與連續空白都當成一個空白 */
function cleanName(value) {
    return typeof value === 'string' ? value.replace(/[\p{C}\s]+/gu, ' ').trim() : '';
}

function shortName(value) {
    return Array.from(cleanName(value)).slice(0, MAX_NAME_LENGTH).join('') || '（無法顯示的名稱）';
}

/**
 * @param {object} item         訂單的一筆品項
 * @param {string} productName  商品資料的名稱
 * @returns {{ stated: string, actual: string }|null} 訂單寫的名稱與實際計價商品的名稱；相同或無從比對時為 null
 */
export function findRenamedItem(item, productName) {
    const actual = cleanName(productName);
    const stated = item?.productName;
    // 訂單沒有寫品名時，後台與通知會改顯示商品編號，不會誤導
    if (!actual || stated == null || stated === '' || cleanName(stated) === actual) return null;
    return { stated: shortName(stated), actual: shortName(actual) };
}

/**
 * 給通知信與 LINE 通知看的品項：選項的代碼換成客人選的名稱，品名採用商品資料的名稱。
 *
 * @param {object} item
 * @param {{ name?: string, fields?: Array<object> }|null|undefined} product  找不到商品時原樣回傳品項
 */
export function toReadableItem(item, product) {
    if (!product) return item;
    const fields = Array.isArray(product.fields) ? product.fields : [];
    const readable = Object.fromEntries(Object.entries(item).map(([key, value]) => {
        const options = fields.find(field => field?.name === key)?.options;
        const option = Array.isArray(options) ? options.find(entry => entry?.value === value) : null;
        return [key, option?.label ?? value];
    }));
    return product.name ? { ...readable, productName: product.name } : readable;
}

/** 品名不同的說明（店主告警、後台「核對金額」與異常記錄共用） */
export function describeRenamedItems(items) {
    const list = Array.isArray(items) ? items : [];
    const lines = list.slice(0, MAX_LISTED)
        .map(entry => `訂單寫「${shortName(entry?.stated)}」，實際計價的商品是「${shortName(entry?.actual)}」`);
    if (list.length > MAX_LISTED) lines.push(`另有 ${list.length - MAX_LISTED} 項`);
    return `${lines.join('；')}。`;
}
