/**
 * paymentResultView.js — 付款結果頁的判斷邏輯
 *
 * 純函式：不碰 React、DOM、網路與儲存空間，可以在 Node 裡完整測試。
 * 頁面元件（CardPaymentResultPage／PaymentConfirmPage／PaymentCancelPage）只負責把這裡的結果畫出來。
 *
 * 這裡守住的原則：
 *   - 只有伺服器回報 paid === true 才顯示「付款成功」。瀏覽器從付款頁被導回來，本身不代表任何事。
 *   - 只要款項「可能已經扣了」，就不提供付款按鈕，並提醒「請勿重複付款」。重複扣款是最糟的結果。
 *   - 網址上的 state 提示沒有簽章，任何人都能改；它只能讓畫面變得更保守（不給付款按鈕），
 *     永遠不能讓畫面顯示成已付款。
 *   - 沒有「訂單編號＋訂單憑證」就不顯示任何訂單資料，也不透露某個訂單編號是否存在。
 */
import { PAYMENT_METHODS } from './paymentService';

export const ORDER_ID_FORMAT = /^ORD-\d{6}$/;

// 伺服器把瀏覽器導回結果頁時附在網址上的提示（見 api/ecpay.js 的 RESULT_STATE_HINTS）
export const RESULT_HINTS = Object.freeze({
    PROCESSING: 'processing', // 綠界已回報刷卡結果，但本站還沒能確認入帳
    DUPLICATE: 'duplicate',   // 訂單先前已付款，這次又刷了一筆
});

export const RESULT_VIEWS = Object.freeze({
    LOADING: 'loading',
    PAID: 'paid',
    PROCESSING: 'processing',
    UNPAID: 'unpaid',
    FAILED: 'failed',
    REFUNDED: 'refunded',
    PARTIAL_REFUNDED: 'partial_refunded',
    CLOSED: 'closed',
    REVIEW: 'review',     // 伺服器表示上一筆刷卡需要人工確認
    SETTLING: 'settling', // 伺服器表示這筆訂單已不需付款，正在等最新狀態
    UNKNOWN: 'unknown',
    ERROR: 'error',
});

const PAYMENT_STATUSES = ['pending', 'paid', 'failed', 'refunded', 'partial_refunded'];
const ORDER_STATUSES = ['pending', 'paid', 'shipped', 'completed', 'cancelled'];
const SETTLED_STATUSES = ['paid', 'refunded', 'partial_refunded'];
const HINT_VALUES = Object.values(RESULT_HINTS);

// ─── 網址與訂單憑證 ────────────────────────────────────────────────────────────

/** 網址上的訂單編號：格式不對就當作沒有，不拿去顯示、查詢，也不拿去讀取裝置上的紀錄 */
export function parseOrderId(value) {
    return typeof value === 'string' && ORDER_ID_FORMAT.test(value) ? value : null;
}

/**
 * 解析結果頁的查詢字串。state 只有在帶著合格的訂單編號時才有意義。
 *
 * @param {string|URLSearchParams} search
 * @returns {{ orderId: string|null, hint: 'processing'|'duplicate'|null }}
 */
export function parseResultQuery(search) {
    const params = typeof search?.get === 'function' ? search : new URLSearchParams(search || '');
    const orderId = parseOrderId(params.get('orderId'));
    const state = params.get('state');
    return { orderId, hint: orderId && HINT_VALUES.includes(state) ? state : null };
}

/**
 * 決定這次要用哪一組「訂單編號＋訂單憑證」查詢付款狀態。
 *
 *   1. 網址同時有訂單編號與 # 之後的憑證（付款導回、或從通知信的連結進來）→ 用網址的
 *   2. 否則用這台裝置離開去付款前記下的那張訂單，但必須是信用卡訂單；
 *      網址有訂單編號時還必須是同一張，才不會把別張訂單的資料顯示出來
 *
 * @param {object} input
 * @param {string|null} input.orderId     網址上的訂單編號（已驗證格式）
 * @param {string|null} input.urlReceipt  readReceiptFromUrl() 的結果
 * @param {object|null} input.pending     readPendingOrder(...) 的結果
 * @returns {{ orderId: string, receipt: string, source: 'url'|'device' }|null}
 */
export function resolveCapability({ orderId = null, urlReceipt = null, pending = null } = {}) {
    if (orderId && typeof urlReceipt === 'string' && urlReceipt) {
        return { orderId, receipt: urlReceipt, source: 'url' };
    }
    if (!pending || pending.paymentMethod !== PAYMENT_METHODS.CREDIT_CARD) return null;
    if (!parseOrderId(pending.orderId) || typeof pending.receipt !== 'string' || !pending.receipt) return null;
    if (orderId && pending.orderId !== orderId) return null;
    return { orderId: pending.orderId, receipt: pending.receipt, source: 'device' };
}

/**
 * 憑證是從網址來的：要不要「現在」就記到這台裝置（網址上的 # 會被移除，重新整理後要靠它）。
 *
 * 裝置上只記得住一張訂單。若目前記著的是「另一組」訂單憑證，先不覆蓋 ——
 * 否則任何人丟一個亂編的結果頁連結過來，就能把客人付款中的訂單紀錄擠掉。
 * 這種情況等伺服器確認這組憑證有效之後，才由頁面覆蓋。
 *
 * @returns {{ write: boolean, totalAmount: number|null }}
 */
export function planRememberCapability({ capability, saved }) {
    if (!capability || capability.source !== 'url') return { write: false, totalAmount: null };
    if (!saved) return { write: true, totalAmount: null };
    const same = saved.orderId === capability.orderId && saved.receipt === capability.receipt;
    return same
        ? { write: true, totalAmount: Number.isFinite(saved.totalAmount) ? saved.totalAmount : null }
        : { write: false, totalAmount: null };
}

// ─── 付款狀態 ──────────────────────────────────────────────────────────────────

/**
 * 檢查 getCardPaymentStatus 的回應是否完整、前後一致，並整理成頁面使用的形狀。
 *
 * 回傳 null 表示「不可採信」，頁面會當成暫時查不到：
 *   - API 尚未部署時，本站的 SPA 規則會回 200 的 HTML，gateway 解析後是空物件
 *   - paid 與 paymentStatus 互相矛盾時，寧可不顯示，也不要誤報已付款
 *
 * @returns {{ orderId: string, paymentStatus: string, orderStatus: string, totalAmount: number|null,
 *             paid: boolean, canRetry: boolean, test: boolean }|null}
 */
export function normalizeCardStatus(raw, orderId) {
    if (!raw || typeof raw !== 'object') return null;
    if (!parseOrderId(raw.orderId) || raw.orderId !== orderId) return null;
    if (!PAYMENT_STATUSES.includes(raw.paymentStatus) || !ORDER_STATUSES.includes(raw.orderStatus)) return null;
    if (typeof raw.paid !== 'boolean' || raw.paid !== (raw.paymentStatus === 'paid')) return null;

    const open = raw.orderStatus === 'pending' && ['pending', 'failed'].includes(raw.paymentStatus);
    return {
        orderId: raw.orderId,
        paymentStatus: raw.paymentStatus,
        orderStatus: raw.orderStatus,
        totalAmount: Number.isFinite(raw.totalAmount) && raw.totalAmount >= 0 ? raw.totalAmount : null,
        paid: raw.paid,
        // 即使伺服器的旗標有誤，也不會對已收款或已關閉的訂單顯示付款按鈕
        canRetry: raw.canRetry === true && open,
        test: raw.test === true,
    };
}

/**
 * 查詢付款狀態失敗時該怎麼處理。
 * @returns {'aborted'|'not_found'|'unavailable'}
 *   aborted     離開頁面時主動取消的請求，忽略
 *   not_found   這組憑證查不到信用卡訂單（404），或格式被伺服器拒絕（400）→ 顯示「找不到紀錄」
 *   unavailable 網路或伺服器暫時有問題 → 保留憑證，讓客人稍後重新查詢
 */
export function classifyStatusError(err) {
    if (err?.name === 'AbortError') return 'aborted';
    if (err?.status === 404 || err?.status === 400) return 'not_found';
    return 'unavailable';
}

/** 已經收過款（含之後退款）：不可能再付款 */
export function isSettled(status) {
    return !!status && SETTLED_STATUSES.includes(status.paymentStatus);
}

/**
 * 狀態不會再因為「等一下」而改變，可以停止自動查詢。
 * 訂單已取消但網址提示「綠界回報過刷卡結果」時還不算：款項仍可能入帳，要繼續查。
 */
export function isFinalStatus(status, hint = null) {
    if (!status) return false;
    if (isSettled(status)) return true;
    return status.orderStatus === 'cancelled' && !hint;
}

// ─── 自動查詢的節奏 ────────────────────────────────────────────────────────────

const POLL_FAST_MS = 3000;
const POLL_SLOW_MS = 6000;
const POLL_SLOW_AFTER_MS = 30 * 1000;
const POLL_LIMIT_MS = 20 * 1000;
const POLL_LIMIT_WITH_HINT_MS = 120 * 1000;
const POLL_MAX_FAILURES = 3;

/**
 * 這次查詢結束後，隔多久再查一次；回傳 null 表示停止自動查詢。
 *
 *   一般情況：每 3 秒一次，最多約 20 秒（付款通知通常幾秒內就到）
 *   有提示（綠界已回報刷卡結果）：前 30 秒每 3 秒、之後每 6 秒，最多約 2 分鐘
 *
 * 狀態端點只讀本站資料庫、不會去問綠界，所以這個頻率不會觸發綠界的查詢限制。
 *
 * @param {object} input
 * @param {string|null} input.hint       網址提示
 * @param {object|null} input.status     這次查到的狀態（查詢失敗為 null）
 * @param {number} input.elapsedMs       這一輪查詢開始到現在的毫秒數
 * @param {number} input.failures        連續查詢失敗的次數
 * @param {boolean} input.manual         客人按「重新查詢」觸發的單次查詢
 * @returns {number|null}
 */
export function nextPollDelay({ hint = null, status = null, elapsedMs = 0, failures = 0, manual = false } = {}) {
    if (manual) return null;
    if (isFinalStatus(status, hint)) return null;
    if (failures >= POLL_MAX_FAILURES) return null;
    const limit = hint ? POLL_LIMIT_WITH_HINT_MS : POLL_LIMIT_MS;
    const delay = hint && elapsedMs >= POLL_SLOW_AFTER_MS ? POLL_SLOW_MS : POLL_FAST_MS;
    return elapsedMs + delay <= limit ? delay : null;
}

// ─── 「綠界回報過刷卡結果」的提示，在這台裝置上保留一段時間 ──────────────────────
// 提示只在伺服器導回的那個網址上。客人若按上一頁、被結帳頁帶回結果頁，或改從通知信的連結進來，
// 網址上就沒有提示了，頁面會以為「單純還沒付款」而顯示付款按鈕。所以把提示記在裝置上 30 分鐘：
// 這段時間內不論從哪裡進到結果頁，都不會引導客人再付一次。

export const HINT_MEMO_TTL_MS = 30 * 60 * 1000;

export function encodeHintMemo({ orderId, hint, now }) {
    return JSON.stringify({ orderId, hint, savedAt: now });
}

/** @returns {{ orderId: string, hint: string }|null} 格式不對或超過保留時間回傳 null */
export function decodeHintMemo(raw, now) {
    try {
        const memo = JSON.parse(raw || 'null');
        if (!memo || typeof memo !== 'object') return null;
        if (!parseOrderId(memo.orderId) || !HINT_VALUES.includes(memo.hint)) return null;
        const age = now - memo.savedAt;
        if (!Number.isFinite(age) || age < 0 || age > HINT_MEMO_TTL_MS) return null;
        return { orderId: memo.orderId, hint: memo.hint };
    } catch {
        return null;
    }
}

/** 這次造訪要採用的提示：網址上的優先，否則用裝置上記著、屬於同一張訂單的 */
export function resolveHint({ orderId, urlHint = null, memo = null }) {
    if (HINT_VALUES.includes(urlHint)) return urlHint;
    return memo && orderId && memo.orderId === orderId ? memo.hint : null;
}

// ─── 畫面 ──────────────────────────────────────────────────────────────────────

const DO_NOT_REPAY = '請勿重複付款。';
const CONTACT_WITH_ORDER_ID = '如有疑問，請透過官方 LINE 與我們聯繫，並提供訂單編號。';
const RECHECK_BEFORE_PAY = '若您剛剛已完成刷卡，請先按「重新查詢」，不要重複付款。';
const NEEDS_REVIEW_FALLBACK = '上一筆刷卡需要人工確認，我們已通知客服處理。請勿重複付款，並透過官方 LINE 與我們聯繫。';

const DUPLICATE_NOTICE = Object.freeze({
    title: '這次刷卡是重複付款，多付的款項會退還給您',
    text: '這筆訂單先前已經付款完成，您這次的刷卡是多付的一筆。系統已通知店家，我們會主動把多刷的款項退回原信用卡，您不需要再操作。'
        + CONTACT_WITH_ORDER_ID,
});

const PAID_TEXT = {
    shipped: '我們已收到這筆訂單的信用卡付款，商品已經出貨，物流進度請見下方。',
    completed: '我們已收到這筆訂單的信用卡付款，訂單已完成，謝謝您的支持。',
    default: '我們已收到這筆訂單的信用卡付款。付款成功通知信會寄到您下單時填寫的 Email，接下來將為您安排製作與出貨。',
};

function buildView(fields) {
    return {
        view: null,
        tone: 'muted',          // success | progress | pending | danger | warning | info | muted
        title: '',
        paragraphs: [],
        caution: null,          // 以醒目樣式顯示的提醒（多半是「請勿重複付款」）
        notice: null,           // { title, text }：需要特別說明的情況（重複付款）
        statusLine: null,       // 查詢進行中的一行狀態文字
        spinning: false,        // 大圖示是否轉圈
        showSummary: false,     // 是否顯示訂單編號／金額／付款方式
        amountLabel: '訂單金額',
        canPay: false,
        payLabel: null,
        payWarning: null,
        showPayFeedback: false, // 是否顯示上一次按付款按鈕的結果訊息
        canRecheck: false,
        rechecking: false,
        showTracking: false,
        stale: false,           // 最近一次查詢失敗，畫面是前一次的結果
        ...fields,
    };
}

function unknownView() {
    return buildView({
        view: RESULT_VIEWS.UNKNOWN,
        tone: 'muted',
        title: '找不到這台裝置上的付款紀錄',
        paragraphs: [
            '我們無法在這台裝置上確認是哪一筆訂單，所以沒有顯示付款結果。這不代表付款失敗。',
            '請開啟訂單確認信，點選信中的「前往付款」連結，就能查看這筆訂單的付款狀態，或完成付款。'
                + '如果您剛從 LINE、Facebook 等 App 改用 Safari 或 Chrome，請在瀏覽器裡重新開啟信中的連結。',
            '也可以透過官方 LINE 與我們聯繫，並提供訂單編號。',
        ],
        caution: '如果您已經完成刷卡，請勿重複付款；付款成功後會收到通知信。',
    });
}

function loadingView() {
    return buildView({
        view: RESULT_VIEWS.LOADING,
        tone: 'progress',
        title: '正在查詢付款狀態',
        paragraphs: ['請稍候，馬上為您顯示這筆訂單的付款狀態。'],
        spinning: true,
    });
}

function errorView({ busy }) {
    return buildView({
        view: RESULT_VIEWS.ERROR,
        tone: 'warning',
        title: '暫時無法查詢付款狀態',
        paragraphs: ['可能是網路不穩，或系統正在忙碌。這不代表付款失敗，付款結果也會以 Email 通知您。'],
        caution: '請勿重複付款，請稍後再按「重新查詢」。',
        statusLine: busy ? '正在重新查詢…' : null,
        canRecheck: true,
        rechecking: busy,
    });
}

function paidView(status, duplicateNotice) {
    const testNote = status.test ? ['這是測試環境的交易，不會實際扣款。'] : [];
    if (status.orderStatus === 'cancelled') {
        // 訂單取消後才收到款項：伺服器不會寄付款成功信、也不會建立物流單，畫面不可承諾出貨
        return buildView({
            view: RESULT_VIEWS.PAID,
            tone: 'warning',
            title: '已收到款項，但訂單先前已取消',
            paragraphs: [
                '我們已收到這筆信用卡付款，但這筆訂單在付款完成前已經取消。系統已通知店家，我們會盡快與您聯繫，為您辦理退款或恢復訂單。',
                ...testNote,
            ],
            caution: DO_NOT_REPAY,
            notice: duplicateNotice,
            showSummary: true,
            amountLabel: '付款金額',
        });
    }
    return buildView({
        view: RESULT_VIEWS.PAID,
        tone: 'success',
        title: '付款成功',
        paragraphs: [PAID_TEXT[status.orderStatus] || PAID_TEXT.default, ...testNote],
        notice: duplicateNotice,
        showSummary: true,
        amountLabel: '付款金額',
        showTracking: true,
    });
}

function refundedView(status, duplicateNotice) {
    const partial = status.paymentStatus === 'partial_refunded';
    return buildView({
        view: partial ? RESULT_VIEWS.PARTIAL_REFUNDED : RESULT_VIEWS.REFUNDED,
        tone: 'info',
        title: partial ? '此訂單已部分退款' : '此訂單已退款',
        paragraphs: [
            partial
                ? '這筆訂單已辦理部分退款，退款會退回原本刷卡的信用卡，實際入帳時間依發卡銀行的作業而定。'
                : '這筆訂單的信用卡款項已辦理退款，會退回原本刷卡的信用卡，實際入帳時間依發卡銀行的作業而定。',
            CONTACT_WITH_ORDER_ID,
        ],
        notice: duplicateNotice,
        showSummary: true,
    });
}

function processingView(status, { polling, rechecking }) {
    const cancelled = status.orderStatus === 'cancelled';
    let paragraphs;
    if (cancelled) {
        // 已取消的訂單就算入帳也不會寄付款成功信，不可沿用一般的說明
        paragraphs = polling
            ? [
                '這筆訂單已經取消，但我們收到了這筆訂單的刷卡結果，正在與綠界確認，本頁會自動更新。',
                '如果確認已經扣款，店家會主動與您聯繫退款。',
            ]
            : [
                '這筆訂單已經取消，刷卡結果仍在確認中。如果確認已經扣款，店家會主動與您聯繫退款。',
                '如果 10 分鐘後仍沒有消息，請透過官方 LINE 與我們聯繫，並提供訂單編號。',
            ];
    } else {
        paragraphs = polling
            ? [
                '我們正在與綠界確認這筆刷卡的結果，通常一分鐘內完成，本頁會自動更新。',
                '確認完成後，付款成功通知信會寄到您下單時填寫的 Email。',
            ]
            : [
                '這筆刷卡仍在確認中，需要的時間比平常久一些。確認結果會以 Email 通知您。',
                '如果 10 分鐘後仍未收到通知，請透過官方 LINE 與我們聯繫，並提供訂單編號。',
            ];
    }
    return buildView({
        view: RESULT_VIEWS.PROCESSING,
        tone: 'progress',
        title: '付款確認中',
        paragraphs,
        caution: DO_NOT_REPAY,
        spinning: polling,
        showSummary: true,
        canRecheck: !polling,
        rechecking,
    });
}

function closedView() {
    return buildView({
        view: RESULT_VIEWS.CLOSED,
        tone: 'muted',
        title: '此訂單已取消',
        paragraphs: [
            '這筆訂單已經取消，無法再付款。如果仍想購買，歡迎重新下單。',
            '如果您已經刷卡，或對訂單狀態有疑問，請透過官方 LINE 與我們聯繫，並提供訂單編號。',
        ],
        showSummary: true,
    });
}

function reviewView(message, { busy }) {
    const text = message || NEEDS_REVIEW_FALLBACK;
    return buildView({
        view: RESULT_VIEWS.REVIEW,
        tone: 'warning',
        title: '付款需要人工確認',
        paragraphs: [text],
        // 伺服器的說明通常已經包含這句話，沒有才補上
        caution: text.includes('請勿重複付款') ? null : DO_NOT_REPAY,
        showSummary: true,
        canRecheck: true,
        rechecking: busy,
    });
}

function settlingView({ busy }) {
    return buildView({
        view: RESULT_VIEWS.SETTLING,
        tone: 'progress',
        title: '這筆訂單不需要再付款',
        paragraphs: ['系統顯示這筆訂單已經完成付款程序，正在為您更新付款狀態。如果畫面沒有更新，請按「重新查詢」。'],
        caution: DO_NOT_REPAY,
        spinning: busy,
        showSummary: true,
        canRecheck: true,
        rechecking: busy,
    });
}

/** 還沒收到款項、也沒有任何「可能已扣款」的跡象：尚未付款／付款未成功 */
function openView(status, { busy }) {
    const failed = status.paymentStatus === 'failed';
    const common = {
        view: failed ? RESULT_VIEWS.FAILED : RESULT_VIEWS.UNPAID,
        tone: failed ? 'danger' : 'pending',
        title: failed ? '付款未成功' : '尚未完成付款',
        statusLine: busy ? '正在確認付款狀態…' : null,
        showSummary: true,
        amountLabel: '應付金額',
        showPayFeedback: true,
        canRecheck: true,
        rechecking: busy,
    };

    if (status.orderStatus !== 'pending') {
        // 沒有刷卡紀錄，但店家已手動把訂單往下處理（例如客人改用其他方式付款）
        return buildView({
            ...common,
            tone: 'muted',
            title: '此訂單目前無法線上付款',
            paragraphs: [
                '這筆訂單沒有信用卡付款紀錄，但店家已經在處理這筆訂單，所以無法在這裡付款。',
                '如果您已用其他方式付款，就不需要再付一次。若有任何疑問，請透過官方 LINE 與我們聯繫，並提供訂單編號。',
            ],
            amountLabel: '訂單金額',
        });
    }

    if (!status.canRetry) {
        return buildView({
            ...common,
            paragraphs: [
                failed ? '這次刷卡沒有完成，訂單仍為您保留。' : '這筆訂單還沒有收到信用卡付款，訂單已為您保留。',
                '目前暫時無法使用信用卡付款。請稍後回到本頁按「重新查詢」，或透過官方 LINE 與我們聯繫，由我們協助您完成付款。',
            ],
        });
    }

    return buildView({
        ...common,
        paragraphs: failed
            ? [
                '這次刷卡沒有完成，可能是發卡銀行未核准、3D 驗證未通過，或付款過程中取消了。訂單仍為您保留，您可以重新刷卡。',
                '提醒您：目前僅接受國內發行的信用卡，一次付清。',
            ]
            : ['這筆訂單還沒有收到信用卡付款，訂單已為您保留。完成付款後，我們才會開始安排製作與出貨。'],
        canPay: true,
        payLabel: failed ? '重新刷卡付款' : '前往刷卡付款',
        payWarning: RECHECK_BEFORE_PAY,
    });
}

/**
 * 依「目前知道的一切」決定結果頁要顯示什麼。
 *
 * @param {object} input
 * @param {boolean} input.hasCapability  有沒有可用的「訂單編號＋訂單憑證」
 * @param {object|null} input.status     normalizeCardStatus() 的結果；還沒查到為 null
 * @param {string|null} input.hint       resolveHint() 的結果
 * @param {'not_found'|'unavailable'|null} input.error  最近一次查詢的失敗原因
 * @param {'polling'|'rechecking'|'idle'} input.activity  自動查詢中／客人按了重新查詢／沒有在查
 * @param {{ kind: 'needs_review'|'settled', message?: string|null }|null} input.payLock
 *        這次造訪中，伺服器已明確表示不可再付款（見 describeCardStartError）
 */
export function deriveResultView({
    hasCapability = false,
    status = null,
    hint = null,
    error = null,
    activity = 'idle',
    payLock = null,
} = {}) {
    if (!hasCapability || error === 'not_found') return unknownView();

    const polling = activity === 'polling';
    const busy = activity !== 'idle';
    if (!status) return error ? errorView({ busy }) : loadingView();
    // paid 與 paymentStatus 互相矛盾的狀態不可採信（正常情況 normalizeCardStatus 已經先擋下）
    if (status.paid !== (status.paymentStatus === 'paid')) return errorView({ busy });

    const duplicateNotice = hint === RESULT_HINTS.DUPLICATE ? DUPLICATE_NOTICE : null;
    let view;
    if (status.paid) {
        view = paidView(status, duplicateNotice);
    } else if (isSettled(status)) {
        view = refundedView(status, duplicateNotice);
    } else if (hint) {
        // 綠界回報過這張訂單的刷卡結果，但還沒入帳：不論狀態是待付款或失敗，都不可引導再付一次
        view = processingView(status, { polling, rechecking: activity === 'rechecking' });
    } else if (status.orderStatus === 'cancelled') {
        view = closedView();
    } else if (payLock?.kind === 'needs_review') {
        view = reviewView(payLock.message, { busy });
    } else if (payLock?.kind === 'settled') {
        view = settlingView({ busy });
    } else {
        view = openView(status, { busy });
    }
    return { ...view, stale: error === 'unavailable' };
}

// ─── 錯誤訊息 ──────────────────────────────────────────────────────────────────

const CJK = /[\u3400-\u9fff]/;
const MAX_MESSAGE_LENGTH = 200;

/**
 * 可以直接給客人看的錯誤訊息。
 *
 * 伺服器回的訊息已經是寫給客人看的中文；瀏覽器自己丟的錯誤（Failed to fetch、Load failed…）
 * 是英文的技術訊息，不可原樣顯示，改用呼叫端提供的說法。
 */
export function customerMessage(err, fallback, { maxLength = MAX_MESSAGE_LENGTH } = {}) {
    const message = typeof err?.message === 'string' ? err.message.trim() : '';
    return message && message.length <= maxLength && CJK.test(message) ? message : fallback;
}

const STILL_CONFIRMING_FALLBACK = '上一筆付款的結果還在確認中，請稍候幾分鐘再試，先不要重複付款。';

/**
 * 信用卡：按下付款按鈕後建立付款失敗，該怎麼反應。
 *
 * @returns {{ lock: { kind: 'needs_review'|'settled', message: string|null }|null,
 *             feedback: { tone: 'warning'|'error', text: string }|null }}
 *   lock      這次造訪不再顯示付款按鈕
 *   feedback  顯示在付款按鈕附近的訊息
 */
export function describeCardStartError(err) {
    switch (err?.code) {
        case 'already_paid':
            // 伺服器確認這張訂單已收過款：不顯示嚇人的錯誤，交給重新查詢顯示最新狀態
            return { lock: { kind: 'settled', message: null }, feedback: null };
        case 'needs_review':
            return { lock: { kind: 'needs_review', message: customerMessage(err, NEEDS_REVIEW_FALLBACK) }, feedback: null };
        case 'confirming':
            // 上一次刷卡還沒有明確結果：先等，不要引導客人馬上再付一次
            return {
                lock: null,
                feedback: { tone: 'warning', text: customerMessage(err, STILL_CONFIRMING_FALLBACK) },
            };
        case 'unavailable':
            // 伺服器的說法是「請改用其他付款方式」，但已成立的訂單無法更換付款方式，這裡改用符合現況的說明
            return {
                lock: null,
                feedback: {
                    tone: 'warning',
                    text: '目前暫時無法使用信用卡付款，訂單已為您保留。請稍後再試，或透過官方 LINE 與我們聯繫。',
                },
            };
        default:
            return {
                lock: null,
                feedback: { tone: 'error', text: customerMessage(err, '暫時無法建立付款，請確認網路連線後再試一次。') },
            };
    }
}

/**
 * 這台裝置上記著的、同一張 LINE Pay 訂單（有它才能重新前往 LINE Pay 付款）。
 * 訂單編號不合格、不是同一張訂單、或不是 LINE Pay 訂單都回傳 null。
 */
export function linePayRetryTarget(pending, orderId) {
    if (!parseOrderId(orderId) || !pending) return null;
    if (pending.orderId !== orderId || pending.paymentMethod !== PAYMENT_METHODS.LINE_PAY) return null;
    if (typeof pending.receipt !== 'string' || !pending.receipt) return null;
    return pending;
}

/**
 * LINE Pay：重新前往付款失敗，該顯示什麼。
 * @returns {{ settled: boolean, tone: 'info'|'warning'|'error', text: string }}
 *   settled=true 表示伺服器回報訂單已付款，頁面不應再提供付款按鈕
 */
export function describeLinePayStartError(err) {
    const message = typeof err?.message === 'string' ? err.message : '';
    if (err?.code === 'already_paid' || (err?.status === 409 && /已付款|已完成付款/.test(message))) {
        return {
            settled: true,
            tone: 'info',
            text: '系統顯示這筆訂單已經付款，請勿重複付款。如有疑問，請透過官方 LINE 與我們聯繫，並提供訂單編號。',
        };
    }
    if (err?.code === 'confirming') {
        return { settled: false, tone: 'warning', text: customerMessage(err, STILL_CONFIRMING_FALLBACK) };
    }
    if (err?.status === 503) {
        // 伺服器的說法是「請改用其他付款方式」，但已成立的訂單無法更換付款方式
        return {
            settled: false,
            tone: 'warning',
            text: '目前暫時無法使用 LINE Pay，請稍後再試。若想改用其他付款方式，請重新下單，或透過官方 LINE 與我們聯繫。',
        };
    }
    return {
        settled: false,
        tone: 'error',
        text: customerMessage(err, '暫時無法前往 LINE Pay，請確認網路連線後再試一次。'),
    };
}

// api/linepay/confirm.js 確定「這次沒有請款」時才會回的代碼
const CONFIRM_DEFINITE_CODES = ['declined', 'mismatch', 'order_closed', 'bad_request'];

/**
 * LINE Pay：付款確認（請款）失敗，該顯示什麼。
 *
 * 關鍵在分辨「伺服器明確表示沒有請款」與「不知道有沒有請款」：
 *   rejected     伺服器回了明確的代碼 → 沒有扣款；canRetry 表示同一張訂單可以重新付款
 *   unconfirmed  其他所有情況（連不上、逾時、伺服器錯誤、看不懂的回應）→ 款項可能已經請款，
 *                只能重新確認，不可引導重新付款
 *
 * @returns {{ kind: 'rejected'|'unconfirmed', title: string, message: string, canRetry: boolean }}
 */
export function describeLinePayConfirmError(err) {
    const message = customerMessage(err, null);
    if (!message || !CONFIRM_DEFINITE_CODES.includes(err?.code)) {
        return {
            kind: 'unconfirmed',
            title: '暫時無法確認付款結果',
            message: '我們還沒辦法確認這筆 LINE Pay 付款的結果，可能是網路不穩或系統忙碌。請按「重新確認付款」；在結果出來之前，請勿重新付款。',
            canRetry: false,
        };
    }
    return { kind: 'rejected', title: '付款沒有完成', message, canRetry: err.code !== 'order_closed' };
}
