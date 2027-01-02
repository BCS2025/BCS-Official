/**
 * 綠界物流狀態代碼 → 配送進度。
 *
 * 只收「正常配送流程」的代碼。退件、異常、改期等狀態不在表內（回傳 null）：
 * 畫面直接顯示物流商的訊息，不硬套進度，也不寄「已寄件／到店待取」之類的信給客人。
 *
 * 來源：綠界「物流貨態代碼表」（https://developers.ecpay.com.tw/7440.md）與
 *       「物流狀態通知」（https://developers.ecpay.com.tw/7420.md）。
 * google_script_v2.js 的 LOGISTICS_MILESTONE_CODES 必須與這裡相同（logisticsStatus.test.js 會比對）。
 */
export const LOGISTICS_MILESTONE_CODES = {
    // 超商店到店：7-11 用 2xxx、全家與 OK 用 3xxx、萊爾富兩種都有
    cvs: {
        created: ['300', '310', '311', '2001', '2024'],
        shipped: ['2068', '3032', '2030', '3024', '2041', '2027', '2043', '2057', '2058', '2059'],
        arrived: ['2063', '2073', '2098', '3018', '3029'],
        delivered: ['2067', '3022'],
    },
    tcat: {
        created: ['300', '310', '311'],
        shipped: ['3001'],
        inTransit: ['3006', '3013', '3014', '3015', '3120'],
        delivered: ['3003'],
    },
    post: {
        created: ['300', '310', '311', '320'],
        shipped: ['3301'],
        inTransit: ['3312', '3313'],
        delivered: ['3307', '3308', '3309'],
    },
};

export const LOGISTICS_MILESTONE_LABELS = {
    cvs: { created: '訂單建立', shipped: '已寄件', arrived: '到店待取', delivered: '已取貨' },
    tcat: { created: '訂單建立', shipped: '已取件', inTransit: '配送中', delivered: '已送達' },
    post: { created: '訂單建立', shipped: '已交寄', inTransit: '投遞中', delivered: '已投遞' },
};

const FAMILY_BY_SUBTYPE = new Map([
    ['UNIMARTC2C', 'cvs'],
    ['FAMIC2C', 'cvs'],
    ['HILIFEC2C', 'cvs'],
    ['OKMARTC2C', 'cvs'],
    ['TCAT', 'tcat'],
    ['POST', 'post'],
]);

/** @returns {'cvs'|'tcat'|'post'|null} */
export function logisticsFamily(subType) {
    return FAMILY_BY_SUBTYPE.get(subType) ?? null;
}

/** @returns {'created'|'shipped'|'inTransit'|'arrived'|'delivered'|null} null = 不在正常配送流程內 */
export function logisticsMilestone(subType, code) {
    const family = logisticsFamily(subType);
    if (!family) return null;
    const entry = Object.entries(LOGISTICS_MILESTONE_CODES[family]).find(([, codes]) => codes.includes(String(code)));
    return entry ? entry[0] : null;
}

const PROGRESS = ['created', 'shipped', 'inTransit', 'arrived', 'delivered'];

/** 新狀態在正常配送流程中，是否比目前的狀態更早；任一個不在流程內就無法比較，回傳 false */
export function isEarlierMilestone(subType, code, currentCode) {
    const next = PROGRESS.indexOf(logisticsMilestone(subType, code));
    return next !== -1 && next < PROGRESS.indexOf(logisticsMilestone(subType, currentCode));
}

/** 主動查詢綠界時只拿得到狀態代碼、沒有說明文字，用這裡的說法補上 */
export function describeLogisticsStatus(subType, code) {
    const milestone = logisticsMilestone(subType, code);
    if (milestone) return LOGISTICS_MILESTONE_LABELS[logisticsFamily(subType)][milestone];
    return `物流狀態已更新（代碼 ${code}），詳情請至物流商官方查詢`;
}
