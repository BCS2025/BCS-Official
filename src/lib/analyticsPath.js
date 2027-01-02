/**
 * analyticsPath.js — 送給分析工具（GA4）的頁面網址，送出前先在這裡去識別化
 *
 * 為什麼需要：
 *   付款結果頁、物流追蹤頁的網址帶有訂單編號；付款導回時 # 之後還有訂單憑證（等同這張訂單的密碼）；
 *   超商選店回到購物車時，網址上有客人選的取貨門市與地址。這些資料一旦送進分析工具，
 *   就會留在第三方的報表與匯出檔裡，收不回來。
 *
 * 規則：
 *   1. 永遠不帶 # 之後的內容
 *   2. 私人頁面（付款、物流追蹤、訂單完成、購物車、後台）整段查詢字串都不要
 *   3. 其他頁面保留查詢字串（行銷活動的 utm_* 要留著），但拿掉可識別訂單或個人的參數
 *
 * 純函式（不碰 window／document），由 useGA4PageView 呼叫，也方便單元測試。
 */

// 查詢字串整段捨棄的頁面。比對時只認完整的路徑區段（/store/track 不會誤中 /store/tracking）。
const PRIVATE_PATH_PREFIXES = [
    '/store/payment',
    '/store/track',
    '/store/thank-you',
    // 綠界超商選店完成後，會帶著門市代號、名稱、地址回到購物車
    '/store/cart',
];

// 其他頁面一律移除的參數名稱（比對時不分大小寫）
const SENSITIVE_PARAMS = new Set(['receipt', 'orderid', 'order_id', 'transactionid', 'token', 'email', 'phone']);

// 參數名稱不在上面的清單，但內容本身就是訂單憑證（UUID）、訂單編號或 Email 時也一併移除：
// 日後若有人把這些資料放進別的參數名稱，不會因為清單沒更新而外流。
const SENSITIVE_CONTENT = [
    /[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}/i,
    /ORD-\d{6}/i,
    /[^\s@]+@[^\s@]+\.[^\s@]+/,
];

function safeDecode(text) {
    try {
        return decodeURIComponent(text);
    } catch {
        return null; // 編碼不完整（例如結尾多一個 %）
    }
}

/** 去掉 ? 與 # 之後的內容，並確保以 / 開頭 */
function cleanPathname(pathname) {
    const path = String(pathname ?? '').replace(/[?#].*$/s, '');
    return path.startsWith('/') ? path : `/${path}`;
}

/**
 * 這個路徑是不是私人頁面（查詢字串整段不送）。
 *
 * React Router 比對路由時不分大小寫，也接受結尾斜線與 %xx 編碼，
 * 所以這裡用同樣寬鬆的方式比對，避免 /Store/Payment/Result 這類寫法漏掉。
 */
export function isPrivatePath(pathname) {
    const cleaned = cleanPathname(pathname);
    const path = (safeDecode(cleaned) ?? cleaned)
        .toLowerCase()
        .replace(/\/{2,}/g, '/')
        .replace(/(.)\/+$/, '$1');
    if (path.startsWith('/admin')) return true;
    return PRIVATE_PATH_PREFIXES.some(prefix => path === prefix || path.startsWith(`${prefix}/`));
}

function isSensitivePair(pair) {
    const separator = pair.indexOf('=');
    // 查詢字串裡的 + 代表空白
    const name = safeDecode((separator === -1 ? pair : pair.slice(0, separator)).replace(/\+/g, ' '));
    const value = separator === -1 ? '' : safeDecode(pair.slice(separator + 1).replace(/\+/g, ' '));
    // 解不開的參數無法判斷內容，寧可不送
    if (name === null || value === null) return true;
    if (SENSITIVE_PARAMS.has(name.trim().toLowerCase())) return true;
    return SENSITIVE_CONTENT.some(pattern => pattern.test(name) || pattern.test(value));
}

/** 保留下來的參數維持原本的順序與編碼，只把敏感的拿掉 */
function publicQuery(search) {
    const query = String(search ?? '').replace(/#.*$/s, '').replace(/^\?/, '');
    const kept = query.split('&').filter(pair => pair !== '' && !isSensitivePair(pair));
    return kept.length > 0 ? `?${kept.join('&')}` : '';
}

/**
 * 組出可以安全送給分析工具的頁面位置。
 *
 * @param {object} location
 * @param {string} location.origin    例如 https://www.bcs.tw
 * @param {string} location.pathname  例如 /store/payment/result
 * @param {string} [location.search]  例如 ?orderId=ORD-123456（有沒有開頭的 ? 都可以）
 * @returns {{ page_location: string, page_path: string }}
 */
export function analyticsPage({ origin, pathname, search } = {}) {
    const path = cleanPathname(pathname);
    const pagePath = isPrivatePath(path) ? path : `${path}${publicQuery(search)}`;
    const base = String(origin ?? '').replace(/[?#].*$/s, '').replace(/\/+$/, '');
    return { page_location: `${base}${pagePath}`, page_path: pagePath };
}
