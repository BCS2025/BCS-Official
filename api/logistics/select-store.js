import { buildAutoSubmitForm, buildPayload } from './_lib/ecpay-client.js';
import { getLogisticsEnv } from './_lib/check-mac.js';
import { getReplyUrl } from './_lib/url-helpers.js';

const VALID_SUBTYPES = new Set(['UNIMARTC2C', 'FAMIC2C', 'HILIFEC2C', 'OKMARTC2C']);

export default async function handler(req, res) {
    if (req.method !== 'GET' && req.method !== 'POST') {
        res.setHeader('Allow', 'GET, POST');
        return res.status(405).send('Method not allowed');
    }

    const params = req.method === 'GET' ? (req.query || {}) : (req.body || {});
    const subType = String(params.subType || params.LogisticsSubType || 'UNIMARTC2C').toUpperCase();
    const isCollection = String(params.isCollection || 'N').toUpperCase() === 'Y' ? 'Y' : 'N';
    // 交易編號會進入送往綠界的簽章原文，只接受英數字；其他內容一律改用系統產生的編號
    const requestedTradeNo = typeof params.merchantTradeNo === 'string' ? params.merchantTradeNo : '';
    const merchantTradeNo = /^[A-Za-z0-9]{1,20}$/.test(requestedTradeNo)
        ? requestedTradeNo
        : `MAP${Date.now().toString().slice(-13)}`;

    if (!VALID_SUBTYPES.has(subType)) {
        // 不把使用者傳入的內容放進回應（原本會原樣輸出，可被用來在本站網域執行惡意指令碼）
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.status(400).send('不支援的超商類型（僅支援 C2C 賣貨便：UNIMARTC2C / FAMIC2C / HILIFEC2C / OKMARTC2C）');
    }

    let env;
    try {
        env = getLogisticsEnv();
    } catch (err) {
        console.error('[logistics/select-store] env 缺失:', err.message);
        return res.status(500).send('伺服器設定錯誤');
    }

    const replyUrl = getReplyUrl(req);

    let payload;
    try {
        payload = buildPayload({
            MerchantTradeNo: merchantTradeNo,
            LogisticsType: 'CVS',
            LogisticsSubType: subType,
            IsCollection: isCollection,
            ServerReplyURL: replyUrl,
        });
    } catch (err) {
        console.error('[logistics/select-store] buildPayload 失敗:', err);
        return res.status(500).send('產生選店表單失敗');
    }

    const html = buildAutoSubmitForm(`${env.baseUrl}/Express/map`, payload, {
        title: '前往綠界選擇超商門市…',
    });

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(html);
}
