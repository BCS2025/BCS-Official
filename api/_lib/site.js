import { SITE_ORIGIN } from '../../src/lib/seoPolicy.js';
import { deriveBaseUrl } from '../logistics/_lib/url-helpers.js';

/** 是否為 Vercel 正式站（Preview／本機開發一律回 false） */
export function isProductionDeploy() {
    return process.env.VERCEL_ENV === 'production';
}

/**
 * 網站對外網址（不含結尾斜線），用來組金流導回／通知網址。
 *
 * 正式站固定回傳 https://www.bcs.tw，不看 request 的 Host header：
 *   1. Host 可由呼叫端任意指定，拿來組付款導回網址等於讓外人決定客人付完款被帶去哪裡
 *   2. bcs.tw（無 www）會 307 轉址到 www，金流伺服器端的通知不一定會跟著轉址
 * Preview／本機只會接測試金流，才允許跟著當次部署的網址走。
 */
export function getSiteBase(req) {
    if (isProductionDeploy()) return SITE_ORIGIN;
    const url = new URL(deriveBaseUrl(req));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new Error('無法判斷網站網址');
    }
    return url.origin;
}
