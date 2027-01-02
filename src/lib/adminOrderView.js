/**
 * adminOrderView.js — 後台頁面用的純函式（訂單管理、通知失敗與異常記錄、後台登入）
 *
 * 為什麼獨立成一個檔案：
 *   - 訂單的 items / user_info，以及通知紀錄的 context / payload，都是「訪客的瀏覽器直接寫進
 *     資料庫」的內容，型別與內容都不可信。直接拿來畫畫面，一筆惡意資料（例如 name 是物件、
 *     shippingMethod 是 "__proto__"、檔案連結是 javascript:）就能讓整個後台白畫面，或誘導店主
 *     點到釣魚連結。這裡先把資料整理成「一定是字串／數字／陣列」，頁面只負責排版。
 *   - 退款金額、手動改訂單狀態這類「按錯會動到錢」的判斷集中在這裡，才能用單元測試釘住。
 *
 * 不可 import React、Supabase 或任何瀏覽器 API（測試在純 Node 環境執行）。
 * 這裡也不放任何 CSS class：顏色由頁面依 tone / kind 決定。
 */
import { describeRenamedItems, findRenamedItem } from './itemNames.js';
import { refundOverTotalText, sumRecordedCardRefunds } from './orderNotes.js';
import { AMOUNT_REASON_LABELS } from './orderTotals.js';
import { isTestPaymentRef, linePayTransactionId, parsePaymentRef } from './paymentRef.js';
import { getPaymentMethodLabel, getPaymentStatusLabel } from './paymentService.js';
import { formatCurrency } from './pricing.js';

// ─── 共用小工具 ───────────────────────────────────────────────────────────────

const DEFAULT_TEXT_LIMIT = 200;
// 會改變文字顯示方向的隱形字元：拿掉，避免惡意資料讓後台的文字「看起來」是別的內容
const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

/** 只讀物件「自己的」屬性：key 來自資料時，__proto__／constructor 不會讀到原型上的東西 */
function own(object, key) {
    return isPlainObject(object) && hasOwn(object, key) ? object[key] : undefined;
}

/**
 * 把任何值變成可以安全顯示的字串。
 * React 遇到物件型別的子節點會直接丟例外（整頁白畫面），所以資料庫 JSON 裡的值一律先過這一關。
 * 物件以 JSON 文字顯示（不呼叫 String()：{"toString":1} 這種資料會讓 String() 丟例外）。
 */
export function toText(value, maxLength = DEFAULT_TEXT_LIMIT) {
    let text = '';
    if (typeof value === 'string') {
        text = value;
    } else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
        text = String(value);
    } else if (value !== null && typeof value === 'object') {
        try {
            text = JSON.stringify(value) ?? '';
        } catch {
            text = '（無法顯示的資料）';
        }
    }
    text = text.replace(BIDI_CONTROLS, '').trim();
    if (text.length <= maxLength) return text;
    let cut = text.slice(0, maxLength);
    // 不要把一個字（surrogate pair）切成兩半
    if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
    return `${cut}…`;
}

/** 查對照表時只認表格自己的 key（"__proto__"、"constructor" 一律當作查不到） */
export function lookupLabel(map, key) {
    return typeof key === 'string' && isPlainObject(map) && hasOwn(map, key) ? map[key] : null;
}

function toAmount(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string' && /^-?\d{1,12}(\.\d+)?$/.test(value.trim())) return Number(value.trim());
    return null;
}

/** 金額文字；不是數字時明講「金額不明」，不顯示 NaN 或 $0 誤導店主 */
export function moneyText(value) {
    const amount = toAmount(value);
    return amount === null ? '（金額不明）' : formatCurrency(amount);
}

// ─── 訂單內容（items / user_info）──────────────────────────────────────────────

export const MAX_ITEMS_SHOWN = 100;
const MAX_SPECS_SHOWN = 40;
const FILENAME_SUFFIX = '_filename';
const ITEM_HIDDEN_KEYS = new Set(['productId', 'productName', '_id', 'price', 'quantity', 'image', 'proofFileLater']);
const IMAGE_EXTENSIONS = new Set(['PNG', 'JPG', 'JPEG', 'GIF', 'WEBP', 'SVG']);

const SHIPPING_LABELS = {
    store: '超商店到店',
    tcat: '黑貓宅配',
    post: '中華郵政',
    pickup: '自取',
};

const PROOF_LABELS = { yes: '需要對稿，請先傳設計稿給客人確認', no: '不需對稿' };

const LOGISTICS_BRAND_LABELS = {
    UNIMARTC2C: '7-11 賣貨便',
    FAMIC2C: '全家店到店',
    HILIFEC2C: '萊爾富店到店',
    OKMARTC2C: 'OK 超商店到店',
    TCAT: '黑貓宅急便',
    POST: '中華郵政',
};

export const ORDER_STATUS_LABELS = {
    pending: '待付款',
    paid: '已付款',
    shipped: '已出貨',
    completed: '已完成',
    cancelled: '已取消',
};

/** 訂單品項：一定回傳陣列，且每一筆都是物件（格式不對的品項會被略過，見 itemsNotice） */
export function safeItems(order) {
    const items = order?.items;
    return Array.isArray(items) ? items.filter(isPlainObject) : [];
}

/** 訂單的客戶資料：一定回傳物件 */
export function safeUserInfo(order) {
    const info = order?.user_info;
    return isPlainObject(info) ? info : {};
}

/** 品項資料有問題時要給店主看的提示；沒問題回傳 null */
export function itemsNotice(order) {
    const raw = order?.items;
    if (!Array.isArray(raw)) {
        return '這張訂單的商品資料格式異常，無法顯示品項。請先向客人確認訂購內容，不要直接出貨。';
    }
    if (raw.length === 0) return '這張訂單沒有任何品項。';
    const valid = raw.filter(isPlainObject).length;
    const notes = [];
    if (valid < raw.length) notes.push(`有 ${raw.length - valid} 筆品項的資料格式異常，沒有列出。`);
    if (valid > MAX_ITEMS_SHOWN) notes.push(`品項共 ${valid} 筆，只顯示前 ${MAX_ITEMS_SHOWN} 筆。`);
    return notes.length > 0 ? notes.join('') : null;
}

/**
 * 該列品項的金額。
 * item.price 在加入購物車時就已經是「單價 × 數量」的該列總價（ProductForm 以
 * product.calculatePrice(formData, quantity) 寫入；orderTotals.sumItems 也是直接加總 price），
 * 所以這裡不可再乘一次數量。
 */
export function lineTotal(item) {
    return isPlainObject(item) ? toAmount(item.price) ?? 0 : 0;
}

/**
 * 客人上傳的檔案都放在本站的 Supabase 上傳空間。訂單內容是訪客寫入的，
 * 連結可以被改成任何網址；只有指向上傳空間的網址才提供點擊與預覽。
 */
export function storageOrigins(supabaseUrl) {
    try {
        const url = new URL(String(supabaseUrl || ''));
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return [];
        const origins = [url.origin];
        // supabase-js 的 useNewHostname 選項會把上傳空間換成 <專案>.storage.supabase.co
        const hosted = /^([a-z0-9-]+)\.supabase\.(co|in|red)$/.exec(url.hostname);
        if (hosted) origins.push(`${url.protocol}//${hosted[1]}.storage.supabase.${hosted[2]}`);
        return origins;
    } catch {
        return [];
    }
}

/**
 * 判斷一個「應該是網址」的值能不能放進 href / src。
 * 只接受 http(s) 的絕對網址（javascript:、data: 等一律不接受），並標示是否指向可信任的來源。
 *
 * @returns {{ href: string, trusted: boolean }|null}
 */
export function classifyUrl(value, trustedOrigins = []) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text || text.length > 2048) return null;
    let url;
    try {
        url = new URL(text);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    return { href: url.href, trusted: Array.isArray(trustedOrigins) && trustedOrigins.includes(url.origin) };
}

function describeFile(filename, rawUrl, trustedOrigins) {
    const dot = filename.lastIndexOf('.');
    const rawExt = dot >= 0 ? filename.slice(dot + 1) : '';
    const ext = /^[A-Za-z0-9]{1,8}$/.test(rawExt) ? rawExt.toUpperCase() : 'FILE';
    const link = classifyUrl(rawUrl, trustedOrigins);
    return {
        filename,
        ext,
        href: link?.trusted ? link.href : null,
        previewUrl: link?.trusted && IMAGE_EXTENSIONS.has(ext) ? link.href : null,
        // 不是本站上傳空間的網址：只顯示文字，不給點擊
        blockedUrl: link && !link.trusted ? toText(link.href, 300) : null,
    };
}

/**
 * 把一筆品項整理成頁面可以直接顯示的資料（全部是字串、數字或布林）。
 *
 * @param {object} item
 * @param {string[]} [trustedOrigins]              storageOrigins() 的結果
 * @param {Map<string, string>|null} [productNames] 商品編號 → 商品資料的名稱（fetchProductNames 的結果）；沒有就不比對品名
 */
export function describeItem(item, trustedOrigins = [], productNames = null) {
    const source = isPlainObject(item) ? item : {};
    const specs = [];
    const files = [];
    let hiddenSpecs = 0;

    for (const [key, value] of Object.entries(source)) {
        if (key.endsWith(FILENAME_SUFFIX)) {
            const filename = toText(value, 120);
            const rawUrl = own(source, key.slice(0, -FILENAME_SUFFIX.length));
            if (filename && rawUrl) files.push(describeFile(filename, rawUrl, trustedOrigins));
            continue;
        }
        if (ITEM_HIDDEN_KEYS.has(key)) continue;
        // 有對應的 _filename → 這個欄位是檔案網址，由檔案區塊顯示
        if (own(source, `${key}${FILENAME_SUFFIX}`)) continue;
        if (value === null || value === undefined || value === '') continue;
        if (specs.length >= MAX_SPECS_SHOWN) {
            hiddenSpecs += 1;
            continue;
        }
        specs.push({ key: toText(key, 40), value: toText(value, 200) });
    }

    const image = classifyUrl(source.image, trustedOrigins);
    return {
        name: toText(source.productName, 120) || toText(source.productId, 120) || '（未命名品項）',
        // 訂單上的品名和實際計價的商品不同時，實際商品的名稱（相同或無從比對時為 null）
        actualName: findRenamedItem(source, productNames?.get(source.productId))?.actual ?? null,
        quantityText: toText(source.quantity, 12) || '—',
        total: lineTotal(source),
        imageUrl: image?.trusted ? image.href : null,
        specs,
        hiddenSpecs,
        files,
        proofFileLater: source.proofFileLater === true,
    };
}

/** 客戶資訊區塊要顯示的欄位（全部是字串） */
export function describeCustomer(order) {
    const info = safeUserInfo(order);
    const shippingMethod = typeof info.shippingMethod === 'string' ? info.shippingMethod : '';
    return {
        name: toText(info.name, 60),
        phone: toText(info.phone, 30),
        email: toText(info.email, 120),
        shippingMethod,
        shippingLabel: lookupLabel(SHIPPING_LABELS, shippingMethod) || toText(info.shippingMethod, 40) || '—',
        pickupLocation: toText(info.pickupLocation, 80),
        pickupDate: toText(info.pickupDate, 20),
        pickupTime: toText(info.pickupTime, 40),
        // 客人選的對稿方式；沒有需要對稿的商品時（na）不顯示
        proofText: info.needProof === 'na' ? '' : lookupLabel(PROOF_LABELS, info.needProof) || toText(info.needProof, 20),
        zipCode: toText(info.zipCode, 10),
        address: toText(info.address, 200),
    };
}

export function logisticsBrandLabel(subType) {
    return lookupLabel(LOGISTICS_BRAND_LABELS, subType) || toText(subType, 40) || '—';
}

export function orderStatusLabel(status) {
    return lookupLabel(ORDER_STATUS_LABELS, status) || toText(status, 20) || '未知';
}

/**
 * 訂單金額明細。全部是訂單上「客人的瀏覽器寫入」的數字，只供對照；
 * 是否正確要按「核對金額」由伺服器用資料庫的售價重算。
 *
 * @returns {{ itemsTotal: number, discount: number, couponCode: string, shipping: number|null, total: number|null }}
 *   shipping 為 null 表示訂單沒有記錄運費
 */
export function orderBreakdown(order) {
    const itemsTotal = safeItems(order).reduce((sum, item) => sum + lineTotal(item), 0);
    return {
        itemsTotal,
        discount: toAmount(order?.discount_amount) ?? 0,
        couponCode: toText(order?.coupon_code, 64),
        shipping: toAmount(safeUserInfo(order).shippingCost),
        total: toAmount(order?.total_amount),
    };
}

// ─── 付款資訊 ─────────────────────────────────────────────────────────────────

const PAYMENT_METHODS = ['bank_transfer', 'line_pay', 'credit_card'];
const PAYMENT_STATUSES = ['pending', 'paid', 'failed', 'refunded', 'partial_refunded'];
// 款項（至少一部分）還在店家手上的付款狀態
const MONEY_HELD_STATUSES = ['paid', 'partial_refunded'];
// 曾經收過款的付款狀態
const SETTLED_STATUSES = ['paid', 'refunded', 'partial_refunded'];

/** @returns {'bank_transfer'|'line_pay'|'credit_card'|null} 沒有值視為銀行轉帳（資料庫預設值）；看不懂的值回傳 null */
export function normalizePaymentMethod(order) {
    const method = order?.payment_method;
    if (method === null || method === undefined || method === '') return 'bank_transfer';
    return PAYMENT_METHODS.includes(method) ? method : null;
}

/** @returns {'pending'|'paid'|'failed'|'refunded'|'partial_refunded'|null} 沒有值視為待付款；看不懂的值回傳 null */
export function normalizePaymentStatus(order) {
    const status = order?.payment_status;
    if (status === null || status === undefined || status === '') return 'pending';
    return PAYMENT_STATUSES.includes(status) ? status : null;
}

function isOnlineMethod(method) {
    return method === 'credit_card' || method === 'line_pay';
}

// paymentService 的對照表對 "__proto__" 這類 key 會回傳物件，所以只拿確認過的值去查
export function paymentMethodLabel(order) {
    const method = normalizePaymentMethod(order);
    return method ? getPaymentMethodLabel(method) : `未知（${toText(order?.payment_method, 30)}）`;
}

export function paymentStatusLabel(order) {
    const status = normalizePaymentStatus(order);
    return status ? getPaymentStatusLabel(status) : `未知（${toText(order?.payment_status, 30)}）`;
}

function referenceText(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
    return typeof value === 'string' ? toText(value, 80) : '';
}

/**
 * 解讀 orders.payment_ref（格式說明見 paymentRef.js）。test=true 代表測試環境的交易，沒有實際收款。
 *
 * @returns {{ merchantTradeNo: string|null, tradeNo: string|null, test: boolean } | { transactionId: string|null, test: boolean } | {}}
 */
export function describePaymentRef(order) {
    const method = order?.payment_method;
    const ref = referenceText(order?.payment_ref);
    if (method === 'credit_card') {
        const { merchantTradeNo, tradeNo } = parsePaymentRef(ref);
        return {
            merchantTradeNo: merchantTradeNo.trim() || null,
            tradeNo: tradeNo.trim() || null,
            test: isTestPaymentRef(ref),
        };
    }
    if (method === 'line_pay') {
        return { transactionId: linePayTransactionId(ref) || null, test: isTestPaymentRef(ref) };
    }
    return {};
}

/**
 * 訂單列表上的付款小標籤。
 * 銀行轉帳只顯示付款方式：它的付款狀態是店主手動改狀態時才記錄的，舊訂單不準，列表上顯示反而誤導。
 *
 * @returns {{ text: string, tone: 'neutral'|'waiting'|'success'|'danger'|'muted', test: boolean }}
 */
export function paymentBadge(order) {
    const method = normalizePaymentMethod(order);
    if (!isOnlineMethod(method)) {
        return { text: paymentMethodLabel(order), tone: method ? 'neutral' : 'danger', test: false };
    }
    const status = normalizePaymentStatus(order);
    const tones = { pending: 'waiting', paid: 'success', failed: 'danger', refunded: 'muted', partial_refunded: 'muted' };
    return {
        text: `${paymentMethodLabel(order)}・${paymentStatusLabel(order)}`,
        tone: lookupLabel(tones, status) || 'danger',
        test: describePaymentRef(order).test === true,
    };
}

// ─── 手動變更訂單狀態 ──────────────────────────────────────────────────────────

const ORDER_STATUSES = ['pending', 'paid', 'shipped', 'completed', 'cancelled'];
// orders 表只有這幾個狀態時間欄位（沒有 pending_at，寫入會被 Supabase 拒絕）
const STATUS_TIMESTAMP_COLUMNS = {
    paid: 'paid_at',
    shipped: 'shipped_at',
    completed: 'completed_at',
    cancelled: 'cancelled_at',
};

/** 把狀態改成「已付款」之後，後台會不會自動向綠界建立物流單（自取、已建單的不會） */
export function willCreateLogistics(order) {
    return !order?.logistics_id && !!(order?.logistics_sub_type || order?.cvs_store_brand);
}

/**
 * 店主要把「信用卡／LINE Pay」訂單手動改成「已付款」，但系統並沒有收到款項時的提醒文字。
 * 線上付款成功時系統會自己改狀態；手動改通常代表誤會（客人其實沒付成功），所以先講清楚。
 * 店主仍可以選擇繼續（例如客人改用其他方式付款）。
 *
 * @returns {string|null} 不需要提醒時回傳 null（銀行轉帳、或線上付款已入帳）
 */
export function manualPaidWarning(order) {
    const method = normalizePaymentMethod(order);
    if (!isOnlineMethod(method)) return null;
    const status = normalizePaymentStatus(order);
    if (status === 'paid') return null;

    const intro = `這張訂單的付款方式是「${paymentMethodLabel(order)}」，系統記錄的付款狀態是「${paymentStatusLabel(order)}」，不是「已付款」。`;
    const closing = '手動改為「已付款」只會變更訂單狀態，不會改變付款狀態。';
    if (status === 'refunded') {
        return [intro, '這筆款項已經全額退還給客人。', `只有確定已用其他方式收到款項時，才需要手動修改。${closing}`].join('\n');
    }
    if (status === 'partial_refunded') {
        return [intro, '這筆款項已有一部分退還給客人。', closing].join('\n');
    }
    return [
        intro,
        '線上付款成功時，系統會自動把訂單改為「已付款」，通常不需要手動修改。',
        method === 'credit_card'
            ? '客人若表示已刷卡成功：請按「取消」，到訂單詳情按「向綠界核對付款」。'
            : '客人若表示已付款：請按「取消」，先到 LINE Pay 商家後台確認這筆交易。',
        `只有確定已用其他方式收到款項時（例如客人改用匯款），才需要手動修改。${closing}`,
    ].join('\n');
}

/**
 * 手動變更訂單狀態時要寫入資料庫的欄位。
 *
 * 付款狀態（payment_status）的規則：
 *   - 信用卡／LINE Pay：只由伺服器依金流結果寫入，這裡一律不碰。
 *   - 銀行轉帳：沒有自動對帳，店主把訂單改為「已付款」就是唯一的入帳紀錄，
 *     所以改為「已付款」時一併記為已付款；改回「待付款」時一併改回（否則客人的訂單完成頁
 *     會查不到匯款資訊，付款區塊也會顯示錯誤的狀態）。
 *
 * @returns {object|null} 狀態代碼不認得時回傳 null（呼叫端不可送出更新）
 */
export function statusChangePatch(order, newStatus, now = new Date()) {
    if (!ORDER_STATUSES.includes(newStatus)) return null;

    const stamp = now.toISOString();
    const method = normalizePaymentMethod(order);
    const paymentStatus = normalizePaymentStatus(order);
    const patch = { status: newStatus };

    if (newStatus === 'paid') {
        // 已經收過款的訂單，paid_at 是實際收款時間，不可被「這次改狀態的時間」蓋掉
        const alreadySettled = SETTLED_STATUSES.includes(paymentStatus) && !!order?.paid_at;
        if (!alreadySettled) patch.paid_at = stamp;
        if (method === 'bank_transfer' && paymentStatus === 'pending') patch.payment_status = 'paid';
    } else if (newStatus === 'pending') {
        if (method === 'bank_transfer' && paymentStatus === 'paid') {
            patch.payment_status = 'pending';
            patch.paid_at = null;
        }
    } else {
        patch[STATUS_TIMESTAMP_COLUMNS[newStatus]] = stamp;
    }
    return patch;
}

/** 手動變更訂單狀態前，確認視窗要顯示的文字：會發生什麼事、不會發生什麼事 */
export function statusChangeConfirmText(order, newStatus) {
    const method = normalizePaymentMethod(order);
    const paymentStatus = normalizePaymentStatus(order);
    const amount = moneyText(order?.total_amount);
    const sections = [
        `確定要把訂單 ${toText(order?.order_id, 40)} 的狀態從「${orderStatusLabel(order?.status)}」改為「${orderStatusLabel(newStatus)}」嗎？`,
    ];

    if (newStatus === 'paid') {
        const warning = manualPaidWarning(order);
        if (warning) sections.push(`【請先確認】\n${warning}`);
        if (method === 'bank_transfer' && paymentStatus === 'pending') {
            sections.push(`這是銀行轉帳訂單，請先確認已收到匯款 ${amount}。\n按「確定」後，付款狀態會一併記為「已付款」。`);
        }
        if (willCreateLogistics(order)) {
            sections.push('按「確定」後，系統會自動向綠界建立物流單。');
        }
    } else if (newStatus === 'pending') {
        if (method === 'bank_transfer' && paymentStatus === 'paid') {
            sections.push('按「確定」後，付款狀態會一併改回「待付款」。');
        } else if (isOnlineMethod(method) && MONEY_HELD_STATUSES.includes(paymentStatus)) {
            sections.push(`這張訂單已線上收款，付款狀態不會改變（仍是「${paymentStatusLabel(order)}」）。`);
        }
    } else if (newStatus === 'shipped' || newStatus === 'completed') {
        if (isOnlineMethod(method) && !MONEY_HELD_STATUSES.includes(paymentStatus)) {
            const reason = paymentStatus === 'refunded' ? '款項已全額退還給客人' : '還沒有收到款項';
            sections.push(`【請先確認】\n這張訂單的付款方式是「${paymentMethodLabel(order)}」，系統記錄的付款狀態是「${paymentStatusLabel(order)}」，${reason}。請確認後再出貨。`);
        } else if (describePaymentRef(order).test) {
            sections.push('【請注意】\n這張訂單的付款是測試環境的交易，沒有實際收款，請勿出貨。');
        } else if (method === 'bank_transfer' && paymentStatus === 'pending' && order?.status === 'pending') {
            sections.push(`提醒：這張銀行轉帳訂單目前是「待付款」，請確認已收到匯款 ${amount} 再出貨。`);
        }
    } else if (newStatus === 'cancelled' && MONEY_HELD_STATUSES.includes(paymentStatus)) {
        if (method === 'credit_card') {
            sections.push('【請注意】\n這張訂單已用信用卡收款。改為「已取消」不會退款：請到綠界廠商後台退刷，再到訂單詳情按「記錄退款」（全額退款時系統會自動把訂單改為已取消）。');
        } else if (method === 'line_pay') {
            sections.push(paymentStatus === 'paid'
                ? '【請注意】\n這張訂單已用 LINE Pay 收款。改為「已取消」不會退款：要退款請到訂單詳情按「LINE Pay 退款」（全額退款時系統會自動把訂單改為已取消）。'
                : '【請注意】\n這張訂單已用 LINE Pay 收款並部分退款。改為「已取消」不會退還其餘款項，請到 LINE Pay 商家後台處理。');
        } else if (method === 'bank_transfer') {
            sections.push('【請注意】\n這張訂單已記為收到匯款。改為「已取消」不會退款，請自行把款項匯還給客人。');
        }
    }
    return sections.join('\n\n');
}

// ─── 退款／核對的輸入檢查 ──────────────────────────────────────────────────────

// 與伺服器 parseRefundAmount 相同：1 開頭的純數字，最多 9 位。
// 不用 Number() 判斷，因為 Number('1e3')、Number('0x10')、Number(' 12 ') 都會被當成合法數字。
const REFUND_AMOUNT_FORMAT = /^[1-9]\d{0,8}$/;
const INVALID_AMOUNT_MESSAGE = '退款金額請輸入大於 0 的整數（半形數字，不要加逗號、小數點或其他符號）。';

/**
 * 解讀店主輸入的退款金額。
 * @returns {{ full: true } | { amount: number } | { invalid: true }}  留空 = 全額
 */
export function parseRefundAmountInput(value) {
    if (value === null || value === undefined) return { full: true };
    const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : null;
    if (text === null) return { invalid: true };
    if (text === '') return { full: true };
    if (!REFUND_AMOUNT_FORMAT.test(text)) return { invalid: true };
    return { amount: Number(text) };
}

/**
 * LINE Pay 退款金額檢查（這個退款會真的把錢退給客人，送出前先擋掉填錯的金額）。
 * @returns {{ ok: true, refundAmount: number|null, displayAmount: number|null } | { ok: false, error: string }}
 */
export function checkLinePayRefundInput(order, value) {
    const parsed = parseRefundAmountInput(value);
    if (parsed.invalid) return { ok: false, error: `${INVALID_AMOUNT_MESSAGE}全額退款請留空。` };
    const total = toAmount(order?.total_amount);
    if (parsed.full) return { ok: true, refundAmount: null, displayAmount: total };
    if (total !== null && parsed.amount > total) {
        return { ok: false, error: `退款金額不可超過訂單金額 ${moneyText(total)}。` };
    }
    return { ok: true, refundAmount: parsed.amount, displayAmount: parsed.amount };
}

/**
 * 「記錄信用卡退款」送出前的檢查，並整理成要傳給 recordCardRefund 的參數。
 *
 *   已付款的訂單      ：金額留空＝全額；填的金額等於訂單金額也算全額。
 *   已部分退款的訂單  ：一定要填「本次」金額，並由店主指明這次退完後是否已全數退還
 *                       （先前的退款只記在可以編輯的備註裡，不能只靠加總判斷；
 *                       但加總剛好等於訂單金額時一定是全數退還，超過則一定有誤）。
 * 判斷方式與伺服器相同，確認視窗寫的結果才會和實際發生的一致。
 *
 * @param {object} order
 * @param {{ amountText?: string, fullyRefunded?: boolean|null }} input
 * @returns {{ ok: true, refundAmount: number|null, fullyRefunded: boolean, isFull: boolean, displayAmount: number|null }
 *          | { ok: false, error: string }}
 */
export function buildCardRefundRequest(order, { amountText, fullyRefunded } = {}) {
    if (normalizePaymentMethod(order) !== 'credit_card') {
        return { ok: false, error: '這張訂單不是信用卡付款，不能在這裡記錄退款。' };
    }
    const paymentStatus = normalizePaymentStatus(order);
    if (!MONEY_HELD_STATUSES.includes(paymentStatus)) {
        return { ok: false, error: '這張訂單尚未付款或已全額退款，無法記錄退款。' };
    }

    const parsed = parseRefundAmountInput(amountText);
    if (parsed.invalid) return { ok: false, error: INVALID_AMOUNT_MESSAGE };

    const wasPartial = paymentStatus === 'partial_refunded';
    if (wasPartial && parsed.full) {
        return { ok: false, error: '這張訂單先前已部分退款，請填寫「本次」退款的金額。' };
    }
    const total = toAmount(order?.total_amount);
    if (!parsed.full && total !== null && parsed.amount > total) {
        return { ok: false, error: `退款金額不可超過訂單金額 ${moneyText(total)}。` };
    }
    const recorded = wasPartial ? sumRecordedCardRefunds(order?.admin_notes) : 0;
    if (wasPartial && total !== null && recorded + parsed.amount > total) {
        return { ok: false, error: refundOverTotalText(recorded, total) };
    }
    if (wasPartial && fullyRefunded !== true && fullyRefunded !== false) {
        return { ok: false, error: '請選擇這次退完之後，這張訂單是否已經全數退還。' };
    }

    return {
        ok: true,
        refundAmount: parsed.full ? null : parsed.amount,
        fullyRefunded: wasPartial && fullyRefunded === true,
        isFull: wasPartial
            ? fullyRefunded === true || recorded + parsed.amount === total
            : parsed.full || parsed.amount === total,
        displayAmount: parsed.full ? total : parsed.amount,
    };
}

/**
 * 這次退款的說法。分次退完的最後一次，金額不等於訂單金額，不能寫成「全額退款 $280」。
 * order 是「記錄之前」的訂單。
 */
function refundText(order, isFull, amountText) {
    if (!isFull) return `部分退款 ${amountText}`;
    return normalizePaymentStatus(order) === 'partial_refunded'
        ? `退款 ${amountText}（連同先前的退款，已全數退還）`
        : `全額退款 ${amountText}`;
}

/** 能不能在這張訂單「記錄退款」：信用卡訂單，而且款項（至少一部分）還沒退還 */
export function canRecordCardRefund(order) {
    return normalizePaymentMethod(order) === 'credit_card' && MONEY_HELD_STATUSES.includes(normalizePaymentStatus(order));
}

/** 「記錄信用卡退款」最後一道確認視窗的文字 */
export function cardRefundConfirmText(order, request) {
    const amount = request.displayAmount === null ? '全額' : moneyText(request.displayAmount);
    return [
        '請再確認一次：',
        `訂單 ${toText(order?.order_id, 40)}（訂單金額 ${moneyText(order?.total_amount)}）\n您已經在綠界廠商後台完成退刷：${refundText(order, request.isFull, amount)}`,
        [
            '按「確定」後，系統會：',
            request.isFull
                ? '・把付款狀態改為「已退款」，訂單狀態改為「已取消」'
                : '・把付款狀態改為「部分退款」（訂單狀態不變）',
            '・在內部備註加上一行退款紀錄',
            '・寄退款通知信給客人',
        ].join('\n'),
        '如果您退刷的是「重複付款」的那一筆，請按「取消」：這張訂單仍是有效的已付款訂單，不需要記錄退款。',
        '這個動作不會退任何款項。',
    ].join('\n\n');
}

/** 「記錄退款」成功後要顯示的內容（order 是記錄之前的訂單） */
export function describeRefundResult(result, order = null) {
    return {
        tone: 'success',
        message: `已記錄${refundText(order, result?.isFull === true, moneyText(result?.refundAmount))}。`,
        details: ['系統會寄退款通知信給客人；如果沒有寄出，會列在「通知失敗與異常記錄」。'],
    };
}

/**
 * 「批次永久刪除」的確認文字。
 * 已線上收款的訂單一旦刪除，就無法再核對付款或記錄退款，要先讓店主知道。
 */
export function batchDeleteConfirmText(orders) {
    const list = Array.isArray(orders) ? orders : [];
    const held = list.filter(order => isOnlineMethod(normalizePaymentMethod(order))
        && MONEY_HELD_STATUSES.includes(normalizePaymentStatus(order)));
    const sections = [`⚠️ 危險操作：確定要永久刪除這 ${list.length} 筆訂單嗎？（刪除後無法復原）`];
    if (held.length > 0) {
        const ids = held.slice(0, 5).map(order => toText(order.order_id, 40)).join('、');
        sections.push(`【請注意】其中 ${held.length} 筆已經用信用卡或 LINE Pay 收款（${ids}${held.length > 5 ? '…' : ''}）。\n`
            + '刪除不會退款給客人，而且之後就無法在這裡核對付款或記錄退款。建議留在垃圾桶即可。');
    }
    return sections.join('\n\n');
}

/**
 * 「向綠界核對付款」的特店交易編號（選填）。
 * 本站產生的編號固定是 20 碼大寫英數字；先在這裡擋掉打錯的，避免白白消耗綠界的查詢額度。
 *
 * @returns {{ ok: true, merchantTradeNo: string|undefined } | { ok: false, error: string }}
 */
export function checkMerchantTradeNoInput(value) {
    const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
    if (text === '') return { ok: true, merchantTradeNo: undefined };
    if (!/^[A-Z0-9]{20}$/.test(text)) {
        return { ok: false, error: '特店交易編號是 20 碼英數字（BC 或 BT 開頭）。請確認後重新輸入，或留空核對最近一次付款。' };
    }
    return { ok: true, merchantTradeNo: text };
}

const RECONCILE_TONES = {
    paid: 'success',
    already_paid: 'success',
    duplicate_payment: 'danger',
    mismatch: 'danger',
    unpaid: 'neutral',
    failed: 'neutral',
    no_trade: 'neutral',
    trade_not_for_order: 'warning',
    other_environment: 'warning',
    unavailable: 'warning',
    unknown: 'warning',
};

/**
 * 「向綠界核對付款」的結果，整理成畫面要顯示的文字。
 *
 * @param {object} result       reconcileCardPayment 的回傳值
 * @param {object|null} [order] 核對後重新讀取的訂單（有的話，附上目前的實際狀態）
 * @returns {{ tone: 'success'|'danger'|'warning'|'neutral', message: string, details: string[] }}
 */
export function describeReconcileResult(result, order = null) {
    const details = [];
    const tradeStatus = toText(result?.tradeStatus, 20);
    if (tradeStatus) details.push(`綠界交易狀態代碼：${tradeStatus}`);
    if (order) {
        details.push(`目前訂單狀態「${orderStatusLabel(order.status)}」／付款狀態「${paymentStatusLabel(order)}」。`);
    }
    if (result?.test === true) details.push('這次查詢的是綠界測試環境（沒有實際款項）。');
    return {
        tone: lookupLabel(RECONCILE_TONES, result?.status) || 'neutral',
        message: toText(result?.message, 400) || '核對完成。',
        details,
    };
}

/**
 * 「核對金額」的結果，整理成畫面要顯示的文字。
 * @returns {{ ok: boolean, storedText: string, expectedText: string, message: string }}
 */
export function describeAuditResult(result) {
    const expected = toAmount(result?.expected);
    return {
        ok: result?.ok === true,
        storedText: moneyText(result?.stored),
        expectedText: expected === null ? '無法計算' : formatCurrency(expected),
        message: toText(result?.message, 800),
    };
}

/**
 * 後台動作失敗時要顯示的訊息。
 * paymentService 丟出的錯誤帶有 err.status（HTTP 狀態碼）與伺服器的中文訊息。
 */
export function adminActionErrorMessage(err, fallback = '操作失敗，請稍後再試。') {
    const status = typeof err?.status === 'number' ? err.status : null;
    if (err?.code === 'session_expired' || status === 401) return '登入已過期，請重新登入後再操作。';
    if (status === 403) return '這個帳號沒有管理員權限，無法執行這個操作。';
    // fetch 連不上時丟的是 TypeError，訊息是英文（Failed to fetch），不直接給店主看
    if (status === null && err?.name === 'TypeError') return '網路連線失敗，請確認網路後再試。';
    return toText(err?.message, 300) || fallback;
}

/**
 * 這次失敗之後，「伺服器到底有沒有做完」是不是無法確定。
 * 連線中斷、逾時或伺服器 5xx 時，請求可能其實已經處理完成；
 * 此時不可以叫店主直接重試（例如部分退款會被記錄兩次、客人收到兩封退款通知）。
 */
export function isOutcomeUnknown(err) {
    // 伺服器自己說得出結果時以它為準：declined／not_configured＝確定沒有退款，unconfirmed＝可能已經退款
    if (['session_expired', 'declined', 'not_configured'].includes(err?.code)) return false;
    if (err?.code === 'unconfirmed') return true;
    const status = typeof err?.status === 'number' ? err.status : null;
    return status === null || status >= 500;
}

/** LINE Pay 退款沒有成功時要顯示的訊息：可能其實已經退款時，一定要先叫店主去確認，不可直接重試 */
export function linePayRefundErrorText(err) {
    const message = adminActionErrorMessage(err);
    if (!isOutcomeUnknown(err)) return `退款沒有完成：${message}`;
    if (err?.code === 'unconfirmed') return message;
    return `${message}\n\n退款可能其實已經送出。請先看這張訂單的付款狀態，並到 LINE Pay 商家後台確認沒有這筆退款，才能再操作一次。`;
}

// ─── 通知失敗與異常記錄 ────────────────────────────────────────────────────────

// 這幾個開頭的分類只有後端能寫入（見 supabase/migrations/20261229_payment_hardening.sql）；
// 其他分類是訪客的瀏覽器寫入的，內容未經驗證。
const SERVER_ONLY_CONTEXT = /^(ecpay_|linepay_|payment_|logistics_)/;
const ALERT_SUFFIX = '_alert';

// holdsPayment：這筆紀錄存在期間，系統會擋下該訂單重新刷卡；刪除就代表已經處理，客人可以再付一次
//   （規則在 api/ecpay.js 的 checkEarlierAttempts）
const FAILURE_CONTEXTS = {
    ecpay_duplicate_payment: {
        kind: 'payment',
        label: '信用卡重複付款',
        meaning: '同一張訂單收到第二筆成功的刷卡，客人被重複扣款。',
        advice: '到綠界廠商後台找到下方「特店交易編號」的那一筆並退刷。訂單本身仍是已付款，這筆退刷不要在訂單按「記錄退款」。',
    },
    ecpay_paid_after_closed: {
        kind: 'payment',
        label: '訂單已關閉卻收到刷卡款項',
        meaning: '訂單不在「待付款」狀態（已取消，或您先手動改過狀態）時收到了刷卡款項；系統只把款項記在訂單上，沒有寄付款成功信，也沒有建立物流單。',
        advice: '訂單若已取消：到綠界廠商後台退刷，再回該訂單按「記錄退款」。若是您先手動改過狀態：款項已入帳，請自行安排出貨。',
    },
    ecpay_unknown_order: {
        kind: 'payment',
        label: '刷卡成功但找不到訂單',
        meaning: '綠界通知有一筆刷卡成功，但系統對不到任何訂單，這筆款項沒有記在任何訂單上。',
        advice: '到綠界廠商後台用下方的「特店交易編號」查這筆交易；確認不是本站訂單的款項後退刷。',
    },
    ecpay_amount_mismatch: {
        kind: 'payment',
        holdsPayment: true,
        label: '刷卡金額與訂單不符',
        meaning: '綠界回報的金額或訂單識別與訂單不一致，系統沒有入帳，這張訂單也暫停重新付款。',
        advice: '到綠界廠商後台確認這筆交易實際收到的金額，再決定退刷或聯絡客人；處理完成前請勿出貨。',
    },
    ecpay_query_contradiction: {
        kind: 'payment',
        holdsPayment: true,
        label: '付款通知與綠界查詢結果不一致',
        meaning: '收到付款成功通知，但向綠界查詢時這筆交易不是「已付款」。系統先不入帳，這張訂單也暫停重新付款。',
        advice: '30 分鐘後若訂單仍不是已付款，到該訂單按「向綠界核對付款」；確認已付款之前請勿出貨。在綠界廠商後台確定沒有收款的話，刪除這筆紀錄，客人就能重新付款。',
    },
    ecpay_pending_confirmation: {
        kind: 'payment',
        holdsPayment: true,
        label: '刷卡結果待確認',
        meaning: '綠界表示這筆刷卡的結果還在確認中，系統先不入帳，也暫停這張訂單重新刷卡（最多一天）。',
        advice: '先不要出貨。綠界確認後會自動更新訂單；一天後訂單若仍是「待付款」，到該訂單按「向綠界核對付款」。',
    },
    ecpay_paid_not_recorded: {
        kind: 'payment',
        holdsPayment: true,
        label: '已收到刷卡款項，訂單還沒更新',
        meaning: '刷卡已成功，但系統當下無法把付款寫進訂單，這張訂單也暫停重新付款。綠界會重新通知，多半會自動補上，補上之後這筆紀錄會自動消失。',
        advice: '30 分鐘後訂單若仍不是「已付款」，到該訂單按「向綠界核對付款」。請勿要求客人重新付款。',
    },
    ecpay_unreadable_notification: {
        kind: 'payment',
        label: '刷卡成功通知的格式與預期不同',
        meaning: '收到一則來自綠界的刷卡成功通知，但內容格式和系統預期的不同，所以沒有自動入帳。',
        advice: '到綠界廠商後台用「特店交易編號」確認這筆交易，再到對應的訂單按「向綠界核對付款」；並請聯絡網站維護人員。',
    },
    payment_amount_mismatch: {
        kind: 'payment',
        label: '訂單金額異常，已拒絕線上付款',
        meaning: '訂單寫入的金額與系統依目前售價、優惠、運費重算的結果不同，系統拒絕了這次信用卡／LINE Pay 付款，客人沒有被扣款。',
        advice: '到該訂單按「核對金額」確認。若是售價或優惠剛調整過，請客人重新下單；若金額明顯被改過，請勿出貨。',
    },
    payment_item_mismatch: {
        kind: 'payment',
        label: '訂單上的品名和商品資料不同',
        meaning: '訂單寫的品名和系統實際計價的商品不同（兩個名稱見下方）。系統照常收款，金額是依實際計價的商品計算的。',
        advice: '最近改過商品名稱的話不必理會。沒有改過，就可能是訂單內容被竄改：到該訂單按「核對金額」確認，出貨前先聯絡客人，不要照訂單上的品名出貨。',
    },
    linepay_paid_not_recorded: {
        kind: 'payment',
        label: 'LINE Pay 已收款，訂單沒有更新',
        meaning: '客人已在 LINE Pay 付款成功，但訂單沒有寫成已付款，系統也沒有寄付款成功信、沒有建立物流單。',
        advice: '先到 LINE Pay 商家後台確認這筆交易，再把訂單手動改為「已付款」並安排出貨；請勿要求客人重新付款。',
    },
    linepay_paid_after_closed: {
        kind: 'payment',
        label: '訂單已關閉卻收到 LINE Pay 款項',
        meaning: '訂單不在「待付款」狀態（已取消，或您先手動改過狀態）時收到了 LINE Pay 款項；系統只把款項記在訂單上，沒有寄付款成功信，也沒有建立物流單。',
        advice: '先到 LINE Pay 商家後台確認這筆交易。訂單若已取消：到該訂單按「LINE Pay 退款」。若是您先手動改過狀態：款項已入帳，請自行安排出貨。',
    },
    linepay_confirm_unknown: {
        kind: 'payment',
        label: 'LINE Pay 付款結果不明',
        meaning: '向 LINE Pay 請款時沒有得到明確結果，款項可能已經收到，也可能沒有。訂單維持「待付款」，並暫停重新付款；之後查到已收款並入帳時，這筆紀錄會自動消失。',
        advice: '到 LINE Pay 商家後台查詢下方的交易編號：已付款就把訂單手動改為「已付款」並安排出貨；確認之前請勿請客人重新付款。',
    },
    linepay_order_exists: {
        kind: 'payment',
        label: 'LINE Pay 已有這張訂單的付款紀錄',
        meaning: '客人要重新付款時，LINE Pay 表示這個訂單編號已經有付款紀錄，但官網的訂單還沒有入帳。系統沒有建立新的付款。',
        advice: '到 LINE Pay 商家後台用訂單編號查詢：已付款就把訂單手動改為「已付款」並安排出貨；確定沒有付款，請客人重新下單。',
    },
    linepay_refund_unknown: {
        kind: 'payment',
        label: 'LINE Pay 退款需要人工確認',
        meaning: '執行 LINE Pay 退款時，系統無法確定款項有沒有退給客人，或訂單狀態與實際退款不一致（原因見下方）。',
        advice: '請勿直接再按一次退款。先到 LINE Pay 商家後台查詢這筆交易；沒有退款的話，直接在商家後台完成退款。',
    },
    logistics_create_failed: {
        kind: 'logistics',
        label: '物流單建立失敗',
        meaning: '訂單已付款，但系統沒有拿到綠界物流單（原因見下方的錯誤訊息）。',
        advice: '先到綠界物流後台確認這張訂單「沒有」託運單，避免重複建單；確認沒有後，把訂單狀態改回「待付款」再改為「已付款」，系統會重新建立。收件資料有誤時請聯絡客人，並直接到綠界物流後台建立託運單。',
    },
    payment_confirm: {
        kind: 'notification',
        label: '付款成功通知可能未送出',
        meaning: '訂單已付款並完成入帳，但系統沒有收到「通知已送出」的回覆，付款成功通知（給客人的信與給您的 LINE）可能沒有送出。',
        advice: '先看您的 LINE 有沒有收到這張訂單的付款通知；沒有的話，請自行通知客人。款項已入帳，不需要再核對付款。',
    },
    payment_refund: {
        kind: 'notification',
        label: '退款通知可能未送出',
        meaning: '退款已記錄在訂單上，但系統沒有收到「通知已送出」的回覆，給客人的退款通知信可能沒有寄出。',
        advice: '自行通知客人退款金額；請勿重複退款，也不要重複記錄退款。',
    },
    logistics_status: {
        kind: 'notification',
        label: '物流狀態通知可能未送出',
        meaning: '物流狀態已更新在訂單上，但系統沒有收到「通知已送出」的回覆，狀態通知（例如到店取貨通知）可能沒有寄出。',
        advice: '到「訂單管理」查看這張訂單最新的物流訊息，必要時自行通知客人。',
    },
    order_notify: {
        kind: 'notification',
        label: '新訂單通知未送出',
        meaning: '訂單已成立，但新訂單通知（給您的 LINE 與給客人的訂單確認信）沒有送出。',
        advice: '到「訂單管理」找到這張訂單確認內容，並自行聯絡客人（銀行轉帳訂單請提供匯款資訊）。',
    },
    custom_quote: {
        kind: 'notification',
        label: '客製報價通知未送出',
        meaning: '客人送出了客製報價需求，但通知沒有送到您手上。',
        advice: '依下方資料中的聯絡方式與需求內容，直接回覆客人。',
    },
    inquiry: {
        kind: 'notification',
        label: '客服詢問通知未送出',
        meaning: '客人從官網送出了詢問，但通知沒有送到您手上。',
        advice: '依下方資料中的聯絡方式回覆客人。',
    },
    low_stock_alert: {
        kind: 'notification',
        label: '庫存警報未送出',
        meaning: '原料庫存低於安全量的提醒沒有送到 LINE。',
        advice: '到「原料庫存」確認下方列出的品項並補貨。',
    },
    registration_notify: {
        kind: 'notification',
        label: '課程報名通知未送出',
        meaning: '課程報名已成立，但報名通知沒有送出。',
        advice: '到「報名管理」確認這筆報名，並自行聯絡家長。',
    },
    webhook: {
        kind: 'notification',
        label: '通知未送出',
        meaning: '有一則通知沒有成功送出。',
        advice: '依下方資料的內容人工處理。',
    },
};
// 舊版程式用過的分類名稱
FAILURE_CONTEXTS.registration = FAILURE_CONTEXTS.registration_notify;

/** 只有後端能寫入的分類（含各自的「告警未送達」）：後台要另外讀取，不可被訪客寫入的紀錄擠出清單 */
export const SERVER_FAILURE_CONTEXTS = Object.keys(FAILURE_CONTEXTS)
    .filter(context => SERVER_ONLY_CONTEXT.test(context))
    .flatMap(context => [context, `${context}${ALERT_SUFFIX}`]);

const UNTRUSTED_NOTE = '這類紀錄是訪客的瀏覽器寫入的，內容未經驗證。請以「訂單管理」等後台資料為準，不要只憑這裡的內容匯款、退款或出貨。';

/**
 * 「通知失敗與異常記錄」每一種分類的說明。
 *
 * @param {string} context notification_failures.context
 * @returns {{ kind: 'payment'|'logistics'|'notification', label: string, meaning: string, advice: string,
 *             untrustedNote: string|null, holdsPayment?: boolean }}
 *   kind：payment＝金流異常（要優先處理）、logistics＝物流異常、notification＝通知沒有送出
 *   label：這是什麼事；meaning：發生了什麼；advice：店主該做什麼
 */
export function failureContextInfo(context) {
    const key = typeof context === 'string' ? context : '';
    const untrustedNote = SERVER_ONLY_CONTEXT.test(key) ? null : UNTRUSTED_NOTE;

    const known = lookupLabel(FAILURE_CONTEXTS, key);
    if (known) return { ...known, untrustedNote };

    // 金流異常除了寫紀錄，還會推一則 LINE 告警給店主；告警沒送出時會多一筆「<分類>_alert」
    if (key.endsWith(ALERT_SUFFIX)) {
        const base = lookupLabel(FAILURE_CONTEXTS, key.slice(0, -ALERT_SUFFIX.length));
        if (base) {
            return {
                kind: base.kind,
                label: `告警未送達：${base.label}`,
                meaning: `「${base.label}」的 LINE 告警沒有送到您的手機（告警內容見下方資料）。`,
                advice: `依告警內容處理。同一時間應該還有一筆「${base.label}」的紀錄，兩筆是同一件事。`,
                untrustedNote,
            };
        }
    }

    if (/^(ecpay_|linepay_|payment_)/.test(key)) {
        return {
            kind: 'payment',
            label: '金流異常（未分類）',
            meaning: '系統記錄了一筆尚未分類的金流異常。',
            advice: '先到綠界或 LINE Pay 後台確認下方資料中的交易，再聯絡網站維護人員；確認之前請勿出貨或退款。',
            untrustedNote,
        };
    }
    if (key.startsWith('logistics_')) {
        return {
            kind: 'logistics',
            label: '物流異常（未分類）',
            meaning: '系統記錄了一筆尚未分類的物流異常。',
            advice: '到綠界物流後台確認下方資料中的訂單，再聯絡網站維護人員。',
            untrustedNote,
        };
    }
    return {
        kind: 'notification',
        label: '其他紀錄',
        meaning: '系統沒有這個分類的說明。',
        advice: '依下方資料的內容判斷如何處理；不確定時請聯絡網站維護人員。',
        untrustedNote,
    };
}

const MAX_PAYLOAD_CHARS = 20000;

const FACT_SOURCE_LABELS = {
    notify: '綠界伺服器通知',
    result: '客人付款後導回',
    reconcile: '後台核對付款',
    checkout: '客人重新付款時',
    request: '客人重新付款時',
    confirm: '客人從 LINE Pay 導回後',
    admin_create_order: '後台建立物流單',
};

// 異常紀錄裡的 reason（查不到就顯示原始代碼）
const PROBLEM_REASON_LABELS = {
    ...AMOUNT_REASON_LABELS,
    database_error: '資料庫暫時無法寫入',
    missing_trade_no: '綠界沒有提供交易編號',
    reserve_failed: '資料庫暫時有問題，退款沒有送出',
    processing_error: '處理付款通知時系統出錯',
    revert_failed: 'LINE Pay 拒絕退款，但訂單狀態沒有改回來',
    no_clear_result: 'LINE Pay 沒有回覆明確結果',
};

// 通知沒有送出的原因（notifyGASServer 寫入的 failureReason）
const NOTIFY_FAILURE_LABELS = {
    timeout: '通知服務沒有在時限內回應（通知可能已經送出）',
    network_error: '連不上通知服務',
    script_error: '通知腳本執行失敗',
    unexpected_response: '通知服務的回應不正常（部署網址可能已失效或需要重新授權）',
    no_webhook_url: '伺服器沒有設定通知服務的網址',
    unverified: '通知腳本無法向官網查證這筆訂單，所以沒有寄信給客人（LINE 會另有一則說明）',
    mail_failed: '給客人的通知信寄不出去（常見原因是 Google 帳號當天的寄信額度用完）',
    owner_alert_failed: '給您的 LINE 推播與備援信件都沒有送出（客人的通知信已寄出）',
};

function notifyFailureText(reason) {
    const http = /^http_(\d{3})$/.exec(typeof reason === 'string' ? reason : '');
    if (http) return `通知服務回應錯誤（HTTP ${http[1]}）`;
    return lookupLabel(NOTIFY_FAILURE_LABELS, reason) || toText(reason, 60);
}

function failureFacts(context, payload) {
    if (!isPlainObject(payload)) return [];
    const facts = [];
    const add = (label, value) => {
        if (value) facts.push({ label, value });
    };
    const text = (key, max = 80) => toText(own(payload, key), max);
    const amount = key => {
        const value = own(payload, key);
        return value === null || value === undefined || value === '' ? '' : toAmount(value) === null ? toText(value, 30) : moneyText(value);
    };

    add('訂單編號', text('orderId', 40));
    const customer = own(payload, 'customer');
    add('客人', toText(own(customer, 'name'), 40) || text('customerName', 40) || text('parentName', 40) || text('name', 40));
    add('金額', amount('amount'));
    add('訂單金額', amount('totalAmount'));
    add('訂單寫入金額', amount('stored'));
    add(context === 'payment_amount_mismatch' ? '系統重算金額' : '訂單應收金額', amount('expected'));
    add('綠界回報金額', amount('received'));
    add('退款金額', amount('refundAmount'));
    add('特店交易編號', text('merchantTradeNo', 40));
    add('綠界交易編號', text('tradeNo', 40));
    add('訂單已入帳的交易', text('existingRef', 60));
    add(context.startsWith('linepay_') ? 'LINE Pay 交易編號' : '交易編號', text('transactionId', 40));
    add('退款交易編號', text('refundTransactionId', 40));
    const orderStatus = own(payload, 'orderStatus');
    add('訂單狀態', orderStatus ? orderStatusLabel(orderStatus) : '');
    const reason = own(payload, 'reason');
    add('原因', lookupLabel(PROBLEM_REASON_LABELS, reason) || toText(reason, 60));
    if (context === 'payment_item_mismatch' && Array.isArray(own(payload, 'items'))) {
        add('品名', describeRenamedItems(own(payload, 'items')));
    }
    add('未送出原因', notifyFailureText(own(payload, 'failureReason')));
    const source = own(payload, 'source');
    add('來源', lookupLabel(FACT_SOURCE_LABELS, source) || toText(source, 40));
    add('錯誤訊息', text('error', 300));
    add('內容', text('message', 300));
    return facts;
}

// 通知腳本查證提醒用的隨機碼，對店主沒有意義
const withoutAlertToken = (key, value) => (key === 'alertToken' ? undefined : value);

function payloadText(payload) {
    let text = '';
    try {
        text = typeof payload === 'string' ? payload : JSON.stringify(payload, withoutAlertToken, 2) ?? '';
    } catch {
        text = '（無法顯示的資料）';
    }
    if (text.length <= MAX_PAYLOAD_CHARS) return text;
    return `${text.slice(0, MAX_PAYLOAD_CHARS)}\n…（內容過長，只顯示前 ${MAX_PAYLOAD_CHARS} 個字）`;
}

/**
 * 把一筆 notification_failures 整理成頁面可以直接顯示的資料（全部是字串或字串陣列）。
 * payload 一律當成純文字顯示，絕不當成 HTML。
 */
export function describeFailure(record) {
    const context = typeof record?.context === 'string' ? record.context : '';
    return {
        ...failureContextInfo(context),
        contextText: toText(context, 60) || '（未標示分類）',
        facts: failureFacts(context, record?.payload),
        payloadText: payloadText(record?.payload),
    };
}

const FAILURE_KIND_ORDER = ['payment', 'logistics', 'notification'];

/**
 * 把讀出來的紀錄整理成頁面要用的順序：金流異常在最前面，同一類維持原本的順序（最新的在前）。
 * @returns {Array<{ id: *, failedAt: string|null, info: ReturnType<typeof describeFailure> }>}
 */
export function sortFailures(records) {
    const list = (Array.isArray(records) ? records : [])
        .map(record => ({ id: record?.id, failedAt: record?.failed_at ?? null, info: describeFailure(record) }));
    return FAILURE_KIND_ORDER.flatMap(kind => list.filter(item => item.info.kind === kind));
}

const RELEASES_PAYMENT_NOTE = '系統會因為這類紀錄暫停訂單重新付款；刪除之後，客人就能在該訂單再付一次。請先在綠界廠商後台確認那筆刷卡沒有收款，或已經退刷。';

/** 「已處理，刪除」的確認文字（item 是 sortFailures 的一筆） */
export function deleteFailureConfirmText(item) {
    const note = item?.info?.holdsPayment ? `\n\n【請先確認】${RELEASES_PAYMENT_NOTE}` : '';
    return `確定已經處理完成，要刪除這筆紀錄嗎？${note}`;
}

/** 「全部清除」的確認文字 */
export function clearFailuresConfirmText(items) {
    const problems = items.filter(item => item.info.kind !== 'notification').length;
    const sections = [`確定要清除這 ${items.length} 筆紀錄嗎？（清除後無法復原）`];
    if (problems > 0) {
        sections.push(`【請先確認】其中 ${problems} 筆是金流或物流異常。清除只會刪掉紀錄，不會處理問題；請確認每一筆都已經處理完成。`);
    }
    if (items.some(item => item.info.holdsPayment)) sections.push(RELEASES_PAYMENT_NOTE);
    return sections.join('\n\n');
}

// ─── 後台登入 ─────────────────────────────────────────────────────────────────

/**
 * 登入失敗時顯示的訊息。
 * 不直接顯示 Supabase 的原始訊息：像「Email not confirmed」會讓外人知道這個帳號存在。
 * 帳號或密碼任何一個不對，一律是同一句話。
 */
export function loginErrorMessage(err) {
    const status = typeof err?.status === 'number' ? err.status : null;
    if (status === 429) return '嘗試次數過多，請稍候幾分鐘再試。';
    if (status !== null && status >= 400 && status < 500) return '登入失敗，請確認帳號與密碼是否正確。';
    return '目前無法連線到登入服務，請稍後再試。';
}
