/**
 * checkoutFlow.js — 結帳頁的判斷邏輯
 *
 * 純函式：不碰 React、DOM、網路與儲存空間，可以在 Node 裡完整測試。
 *
 * 購物車畫面、送出前的確認視窗、寫進訂單的金額，全部取自這裡的 summarizeCheckout()，
 * 三處一定是同一個數字。金額規則本身在 orderTotals.js，伺服器在扣款前也用同一份規則核對，
 * 所以這裡不可以另外寫一套折扣或運費的算法。
 */
import { findItemIssues } from './cartItems.js';
import { calculateOrderTotal, isCouponFreeShipping, isMethodFreeShipping } from './orderTotals.js';
import { PAYMENT_METHODS, getPaymentMethodLabel } from './paymentService';
import { formatCurrency } from './pricing.js';

// ─── 購物車 ────────────────────────────────────────────────────────────────────

/** 數量欄位來自輸入框，是字串；整理成正整數，不合理的內容回傳 null */
function toQuantity(value) {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    const quantity = Number(value);
    return Number.isInteger(quantity) && quantity > 0 ? quantity : null;
}

/** 該列總價；計價規則設定有誤而算不出來時回傳 null（不可讓整個購物車頁面跟著掛掉） */
function priceOf(product, item, quantity) {
    try {
        const price = product.calculatePrice(item, quantity);
        return Number.isFinite(price) && price >= 0 ? price : null;
    } catch {
        return null;
    }
}

/**
 * 用目前的商品資料重新計價。
 *
 * 購物車存在客人的瀏覽器裡，內容可能是好幾天前加入的，期間售價或加價款式可能已經調整。
 * 伺服器在線上付款前會用目前售價核對；購物車若停在舊價格，客人會一直無法付款，
 * 而銀行轉帳則會用過期的價格成立訂單。
 *
 * 商品資料還沒載入時（products 是空的）一律維持原樣；商品已下架的品項也維持原樣，另外列在 unavailable。
 * 選項已經失效、或檔案遺失的品項列在 needsEdit，要請客人重新選擇之後才能結帳。
 *
 * @param {Array<object>} cart
 * @param {Array<object>} products fetchProducts() 的結果（只含上架中的商品）
 * @returns {{
 *   items: Array<object>, priceChanged: boolean, unavailable: Array<object>,
 *   needsEdit: Array<{ item: object, options: string[], files: string[] }>,
 * }}
 */
export function refreshCart(cart, products) {
    const catalogue = Array.isArray(products) ? products : [];
    const unavailable = [];
    const needsEdit = [];
    let priceChanged = false;

    const items = (cart || []).map(item => {
        const product = catalogue.find(p => p.id === item.productId);
        if (!product) {
            if (catalogue.length > 0) unavailable.push(item);
            return item;
        }
        const issues = findItemIssues(product, item);
        if (issues.options.length > 0 || issues.files.length > 0) needsEdit.push({ item, ...issues });
        if (issues.options.length > 0) return item; // 重新選擇之前算不出正確的價格

        const quantity = toQuantity(item.quantity);
        const price = quantity === null ? null : priceOf(product, item, quantity);
        if (price === null) return item;

        if (price !== item.price) priceChanged = true;
        const productName = product.name || item.productName; // 商品可能在加入購物車之後改過名稱
        const isUpToDate = price === item.price && quantity === item.quantity && productName === item.productName;
        return isUpToDate ? item : { ...item, productName, quantity, price };
    });

    return { items, priceChanged, unavailable, needsEdit };
}

/** 請客人重新選擇的說明（refreshCart 的 needsEdit 裡的一筆） */
export function describeNeedsEdit({ item, options, files }) {
    const names = labels => `「${labels.join('」、「')}」`;
    const reasons = [];
    if (options.length > 0) reasons.push(`${names(options)}的選項已經更新，請重新選擇`);
    if (files.length > 0) reasons.push(`${names(files)}需要重新選擇檔案（離開或重新整理頁面後，瀏覽器不會保留您選的檔案）`);
    return `「${item.productName}」：${reasons.join('；')}。`;
}

/**
 * 還不能送出訂單的原因，顯示在送出按鈕下方；可以送出時為 null。
 *
 * @param {object} input
 * @param {'loading'|'failed'|'ready'} input.catalogue  商品資料。沒有它就無法確認目前的售價，不可以結帳
 * @param {boolean} input.cartNeedsAction               購物車上方有必須先處理的提醒
 * @param {boolean} input.formComplete                  訂購資料已填寫完整
 */
export function describeCheckoutBlocker({ catalogue, cartNeedsAction, formComplete }) {
    if (catalogue === 'loading') return '正在載入商品資料，請稍候…';
    if (catalogue !== 'ready') return '商品資料暫時無法載入，沒辦法確認目前的售價。請重新整理頁面後再送出訂單。';
    if (cartNeedsAction) return '請先處理上方購物車的提醒，再送出訂單';
    if (!formComplete) return '請填寫完整的訂購資訊以送出訂單';
    return null;
}

// ─── 金額 ──────────────────────────────────────────────────────────────────────

/**
 * 結帳金額摘要。
 *
 * @param {object} input
 * @param {Array<object>} input.cart            購物車品項（price 是該列總價）
 * @param {object|null} input.coupon            validate_coupon 的回傳值
 * @param {object|null} input.shippingMethod    shipping_methods 的一列；還沒載入時為 null
 * @returns {{
 *   itemsTotal: number, discount: number, shipping: number, total: number,
 *   freeShippingReason: 'threshold'|'coupon'|null,
 *   couponApplies: boolean, couponCode: string|null, couponShortfall: number,
 * }}
 *   couponCode 只有在優惠碼真的改變了金額時才有值，也只有這時才寫進訂單 ——
 *   否則一張沒有作用的優惠碼過期之後，會讓伺服器核對金額時拒絕這張訂單付款。
 */
export function summarizeCheckout({ cart, coupon = null, shippingMethod = null }) {
    const { itemsTotal, discount, shipping, total } = calculateOrderTotal({ items: cart, coupon, shippingMethod });

    // 運費本來就是 0（自取）時，沒有「免運」可言
    let freeShippingReason = null;
    if (Number(shippingMethod?.price) > 0) {
        if (isMethodFreeShipping(shippingMethod, itemsTotal)) freeShippingReason = 'threshold';
        else if (isCouponFreeShipping(coupon, itemsTotal)) freeShippingReason = 'coupon';
    }

    const couponApplies = discount > 0 || freeShippingReason === 'coupon';
    const minSpend = Number(coupon?.min_spend) || 0;
    return {
        itemsTotal,
        discount,
        shipping,
        total,
        freeShippingReason,
        couponApplies,
        couponCode: couponApplies ? (coupon.code || null) : null,
        couponShortfall: Math.max(0, minSpend - itemsTotal),
    };
}

/**
 * 已套用的優惠碼目前的效果，顯示在優惠碼欄位旁。
 * @returns {{ applied: boolean, text: string }|null} 沒有套用優惠碼時為 null
 */
export function describeCoupon(coupon, summary) {
    if (!coupon) return null;
    if (summary.couponShortfall > 0) {
        return { applied: false, text: `再消費 ${formatCurrency(summary.couponShortfall)} 即可使用優惠碼 ${coupon.code}` };
    }
    if (summary.discount > 0) return { applied: true, text: `已折抵 ${formatCurrency(summary.discount)}` };
    if (summary.freeShippingReason === 'coupon') return { applied: true, text: '已折抵運費' };
    return {
        applied: false,
        text: coupon.discount_type === 'free_shipping'
            ? '這張訂單的運費已經是 0 元，不需要使用免運優惠碼'
            : '購物車內沒有適用這個優惠碼的商品',
    };
}

/**
 * 送去給伺服器核對金額的品項。檔案不會影響價格（計價只看數量與選項），改成 null，
 * 也避免把客人的檔案內容送到不需要它的地方。
 */
export function toQuoteItems(cart) {
    return (cart || []).map(item => Object.fromEntries(
        Object.entries(item).map(([key, value]) => [key, value instanceof Blob ? null : value]),
    ));
}

// ─── 付款方式 ──────────────────────────────────────────────────────────────────

const METHOD_OPTIONS = {
    [PAYMENT_METHODS.BANK_TRANSFER]: {
        title: '銀行轉帳',
        hint: '送出訂單後顯示匯款資訊，3 天內完成轉帳',
    },
    [PAYMENT_METHODS.CREDIT_CARD]: {
        title: '信用卡（一次付清）',
        hint: '送出訂單後前往綠界科技（ECPay）付款頁刷卡，不加收手續費，限國內發行的信用卡；本站不會取得或儲存您的卡號',
    },
    [PAYMENT_METHODS.LINE_PAY]: {
        title: 'LINE Pay',
        hint: '送出訂單後導向 LINE Pay 即時付款',
    },
};

/**
 * 結帳頁可以選的付款方式。
 *
 * 銀行轉帳永遠提供；線上付款由伺服器決定是否開放（getPaymentConfig），還沒讀到或讀取失敗時不列出，失敗時另外說明。
 * 信用卡不設最低或最高金額、也不加收手續費（綠界特約商店規定）；唯一的例外是應付金額不到 1 元，
 * 金流無法建立 0 元的交易。
 *
 * @param {object} input
 * @param {object|null} input.config  getPaymentConfig() 的結果；還沒讀到為 null
 * @param {number} input.total        應付總額
 * @returns {{ options: Array<{ method: string, title: string, hint: string, test: boolean }>, note: string|null }}
 */
export function listPaymentOptions({ config = null, total }) {
    const online = [
        [PAYMENT_METHODS.CREDIT_CARD, config?.creditCard],
        [PAYMENT_METHODS.LINE_PAY, config?.linePay],
    ].filter(([, state]) => state?.enabled === true);
    const payable = total >= 1;

    const options = [[PAYMENT_METHODS.BANK_TRANSFER, null], ...(payable ? online : [])]
        .map(([method, state]) => ({ method, ...METHOD_OPTIONS[method], test: state?.test === true }));
    let note = null;
    if (!payable && online.length > 0) {
        note = '這張訂單的應付金額是 0 元，不需要線上付款，直接送出訂單即可。';
    } else if (payable && config?.failed === true) {
        // 不說明的話，原本要刷卡或用 LINE Pay 的客人會以為本站不提供
        note = '暫時無法載入線上付款方式。您可以重新整理頁面再試，或先選擇銀行轉帳。';
    }
    return { options, note };
}

/** 送出訂單按鈕的文字 */
export function submitLabel(paymentMethod) {
    if (paymentMethod === PAYMENT_METHODS.CREDIT_CARD) return '送出訂單並前往刷卡';
    if (paymentMethod === PAYMENT_METHODS.LINE_PAY) return '送出並前往 LINE Pay';
    return '確認送出訂單';
}

/** 送出訂單前的確認視窗內容 */
export function buildConfirmMessage({ summary, paymentMethod, shippingMethod }) {
    const label = paymentMethod === PAYMENT_METHODS.CREDIT_CARD
        ? METHOD_OPTIONS[PAYMENT_METHODS.CREDIT_CARD].title
        : getPaymentMethodLabel(paymentMethod);
    const lines = [
        '確定要送出訂單嗎？',
        '',
        `付款方式: ${label}`,
        `商品總計: ${formatCurrency(summary.itemsTotal)}`,
    ];
    if (summary.discount > 0) lines.push(`優惠折抵: -${formatCurrency(summary.discount)}`);
    if (summary.freeShippingReason === 'threshold') {
        lines.push(`運費: 免運 (滿$${shippingMethod.free_shipping_threshold}活動)`);
    } else if (summary.freeShippingReason === 'coupon') {
        lines.push('運費: 免運 (優惠碼)');
    } else if (summary.shipping > 0) {
        lines.push(`運費: ${formatCurrency(summary.shipping)}`);
    }
    lines.push('----------------', `總金額: ${formatCurrency(summary.total)}`);
    if (paymentMethod === PAYMENT_METHODS.CREDIT_CARD) {
        lines.push('', '送出後將前往綠界科技（ECPay）的付款頁輸入信用卡資料');
    } else if (paymentMethod === PAYMENT_METHODS.LINE_PAY) {
        lines.push('', '送出後將導向 LINE Pay 付款頁面');
    }
    return lines.join('\n');
}

// ─── 無法付款時 ────────────────────────────────────────────────────────────────

export const ONLINE_PAYMENT_UNREACHABLE = '目前無法使用線上付款，訂單還沒有送出。\n\n請稍後再試，或改選「銀行轉帳」送出訂單。';

// 伺服器核對金額不通過時，告訴客人「接下來要做什麼」（代碼見 orderTotals.js 的 AMOUNT_REASON_LABELS）
const QUOTE_ADVICE = {
    empty_order: '購物車是空的，請重新整理頁面後再試。',
    too_many_items: '購物車的商品筆數超過線上付款的上限，請改選「銀行轉帳」送出訂單，或透過官方 LINE 與我們聯繫。',
    invalid_quantity: '購物車內有商品的數量不正確，請編輯該商品的數量後再送出。',
    invalid_option: '購物車內有商品的選項已經更新，請編輯該商品、重新選擇選項後再送出。',
    product_unavailable: '購物車內有商品已經下架，請移除後再送出。',
    coupon_invalid: '優惠碼已經失效，請移除優惠碼後再送出。',
    shipping_unavailable: '您選的運送方式目前暫停使用，請重新整理頁面，改選其他運送方式。',
    shipping_not_allowed: '購物車內有商品不支援您選的運送方式，請改選其他運送方式。',
    amount_mismatch: '商品售價、優惠或運費剛剛有更新，請重新整理頁面，確認最新金額後再送出。',
};

/** 送出前的金額核對沒有通過：訂單還沒建立，說明原因與下一步 */
export function describeQuoteRejection({ reason, message, expected }) {
    const advice = QUOTE_ADVICE[reason]
        || `系統無法確認訂單金額（${message || '原因不明'}），請重新整理頁面後再試，或透過官方 LINE 與我們聯繫。`;
    const amount = reason === 'amount_mismatch' && Number.isFinite(expected)
        ? `\n目前應付金額為 ${formatCurrency(expected)}。`
        : '';
    return `訂單還沒有送出。\n\n${advice}${amount}`;
}

/** 查看付款狀態、或繼續付款的頁面（訂單已成立，但客人還沒付款或從付款頁按了上一頁） */
export function pendingPaymentRoute({ orderId, paymentMethod }) {
    const page = paymentMethod === PAYMENT_METHODS.LINE_PAY ? 'cancel' : 'result';
    return `/store/payment/${page}?orderId=${encodeURIComponent(orderId)}`;
}

/**
 * 訂單已成立，但付款頁沒有開啟成功時要去的頁面。
 *   信用卡   → 付款結果頁（可以重新刷卡）
 *   LINE Pay → 訂單完成頁（顯示原因與重新付款按鈕）
 */
export function paymentFailureRoute(placed) {
    return placed.paymentMethod === PAYMENT_METHODS.CREDIT_CARD ? pendingPaymentRoute(placed) : '/store/thank-you';
}
