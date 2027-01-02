/**
 * /api/ecpay?action=…  線上付款的單一 Serverless Function
 *
 * 為什麼所有動作擠在一個檔案、用 ?action= 分流：
 *   Vercel Hobby 方案每次部署最多 12 個 Function，本檔是第 12 個。
 *   用查詢字串分流不需要 vercel.json 的 rewrite —— 本站有「所有路徑 → index.html」的
 *   SPA 規則，路徑若沒對到 Function 會回 200 的 HTML，綠界收不到 1|OK 也不會報錯。
 *
 * 動作一覽：
 *   config     GET   前台：目前開放哪些線上付款方式
 *   quote      POST  前台：送出訂單前，確認購物車金額與伺服器重算一致
 *   checkout   POST  前台：取得送往綠界付款頁的表單欄位
 *   notify     POST  綠界伺服器背景通知（ReturnURL），必須回純文字 1|OK
 *   result     POST  消費者瀏覽器付款後導回（OrderResultURL），處理完轉回結果頁
 *   status     POST  前台：查詢這張訂單的付款狀態（只讀資料庫，不向綠界查詢）
 *   verify     POST  GAS 通知腳本：寄信給客人、推播店主提醒之前，回來查證並取得訂單內容
 *   reconcile  POST  後台（需管理員登入）：向綠界核對付款並補入帳
 *   audit      POST  後台（需管理員登入）：以目前售價重算任一訂單的應付金額
 *   refund     POST  後台（需管理員登入）：記錄已在綠界廠商後台完成的信用卡退刷（不會呼叫綠界）
 */
import { assertAdmin, getLinePayStatus, getSupabaseAdmin, notifyGASServer } from './_lib/linepay.js';
import { checkOrderAmount, parseRefundAmount } from './_lib/order-amount.js';
import { isGenuineAlert, recordProblem, reportRenamedItems } from './_lib/alerts.js';
import {
    appendNote,
    cardRefundNote,
    listRecordedRefunds,
    refundOverTotalText,
    sumRecordedCardRefunds,
    whereNotesUnchanged,
} from '../src/lib/orderNotes.js';
import { getSiteBase } from './_lib/site.js';
import {
    CARD_METHOD,
    ORDER_ID_FORMAT,
    RECEIPT_FORMAT,
    TRADE_NO_FORMAT,
    authenticateNotification,
    buildCheckoutFields,
    createMerchantTradeNo,
    describeUnreadablePayment,
    expandId,
    getCheckoutUrl,
    getEcpayCredentials,
    isTradeFromEnvironment,
    parsePaymentRef,
    resolveCardCheckout,
    tradeAgeMs,
} from './_lib/ecpay-payment.js';
import {
    ORDER_COLUMNS,
    PAID_CLAIM_CONTEXTS,
    PENDING_CONTEXT,
    PaymentNotRecordedError,
    isSettledFor,
    processNotification,
    reconcileOrder,
    reportNotRecorded,
} from './_lib/ecpay-settle.js';
import { PRODUCTS } from '../src/data/products.js';
import { describeRenamedItems, toReadableItem } from '../src/lib/itemNames.js';
import { AMOUNT_REASON_LABELS } from '../src/lib/orderTotals.js';
import { isTestPaymentRef, linePayTransactionId } from '../src/lib/paymentRef.js';

const UUID_FORMAT = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const SETTLED_STATUSES = ['paid', 'refunded', 'partial_refunded'];
const RETRYABLE_STATUSES = ['pending', 'failed'];
const REFUNDABLE_STATUSES = ['paid', 'partial_refunded'];
const BUSY_MESSAGE = '系統忙碌中，請稍後再試';
const MAX_EMAIL_LENGTH = 254;
// 查證通知時多讀的物流欄位；付款流程用不到，所以不放進共用的 ORDER_COLUMNS
const VERIFY_COLUMNS = `${ORDER_COLUMNS}, logistics_id, logistics_status, logistics_message, logistics_status_at, `
    + 'shipment_no, cvs_store_name, cvs_store_address, admin_notes';

// 重新付款前，要不要等上一次付款嘗試的結果：
const RECENT_ATTEMPT_MS = 10 * 1000;             // 剛開的付款頁不可能已經刷完，不必查詢
const UNAVAILABLE_HOLD_MS = 10 * 60 * 1000;      // 綠界暫時查不到時，最多請客人等這麼久
const PENDING_HOLD_MS = 24 * 60 * 60 * 1000;     // 綠界表示「結果待確認」的交易，最多保留這麼久

// 瀏覽器導回時，付款已回報成功但本站尚未入帳的情況：結果頁要顯示「確認中」而不是「重新付款」
const RESULT_STATE_HINTS = {
    unconfirmed: 'processing',
    pending_confirmation: 'processing',
    amount_mismatch: 'processing',
    duplicate_payment: 'duplicate',
};

const RECONCILE_MESSAGES = {
    paid: '已向綠界確認付款成功，訂單已更新為「已付款」。',
    already_paid: '這筆訂單先前已入帳，與綠界紀錄相符。',
    duplicate_payment: '綠界顯示這筆交易已付款，但訂單已由另一筆交易入帳，客人可能重複付款。請到綠界廠商後台確認並退刷其中一筆。',
    unpaid: '綠界顯示這筆交易尚未付款。若客人剛付款，請 10 分鐘後再核對一次。',
    failed: '綠界顯示這筆交易未成立或付款失敗。',
    unknown: '綠界回覆的交易狀態不在已知的代碼裡，系統沒有變更訂單。請到綠界廠商後台確認這筆交易是否已收到款項。',
    mismatch: '綠界的交易金額或訂單識別與本站訂單不符，系統未入帳，請到綠界廠商後台人工確認。',
    no_trade: '這筆訂單沒有刷卡紀錄（客人尚未進入付款頁）。',
    trade_not_for_order: '這個特店交易編號不屬於這張訂單。',
    other_environment: '這筆刷卡是在另一個環境（測試／正式）建立的，無法在這裡核對。BT 開頭的是測試交易，沒有實際收款。',
    unavailable: '暫時無法向綠界查詢，請稍後再試。綠界會限制查詢頻率，請勿連續點擊。',
};

function readBody(req) {
    try {
        return req.body;
    } catch {
        return null; // Vercel 在 JSON 格式錯誤時，讀取 req.body 會直接丟例外
    }
}

function readJson(req) {
    let body = readBody(req);
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch { body = null; }
    }
    return body && typeof body === 'object' && !Array.isArray(body) && !Buffer.isBuffer(body) ? body : {};
}

function toText(value) {
    return typeof value === 'string' ? value : '';
}

function getAction(req) {
    const fromQuery = req.query?.action;
    if (typeof fromQuery === 'string') return fromQuery;
    try {
        return new URL(req.url || '', 'http://localhost').searchParams.get('action') || '';
    } catch {
        return '';
    }
}

function logisticsStatusWebhookUrl(req) {
    return process.env.VITE_LOGISTICS_STATUS_WEBHOOK_URL || `${getSiteBase(req)}/api/logistics/status-webhook`;
}

/** 「訂單編號＋訂單憑證（訂單列 id）」都要是字串且格式正確，才拿去查資料庫 */
function isOrderCapability(orderId, receipt) {
    return typeof orderId === 'string' && ORDER_ID_FORMAT.test(orderId)
        && typeof receipt === 'string' && RECEIPT_FORMAT.test(receipt);
}

async function findOrderByCapability(supabase, orderId, receipt, columns = ORDER_COLUMNS) {
    const { data, error } = await supabase
        .from('orders')
        .select(columns)
        .eq('id', receipt)
        .eq('order_id', orderId)
        .maybeSingle();
    if (error) throw error;
    return data;
}

async function requireAdmin(req, res) {
    try {
        return await assertAdmin(req);
    } catch (err) {
        res.status(err?.status || 401).json({ error: err?.message || '未授權' });
        return null;
    }
}

// ─── config ───────────────────────────────────────────────────────────────────

async function showConfig(req, res) {
    const card = resolveCardCheckout();
    if (!card.credentials && card.reason !== 'flag_off') {
        console.warn(`[ecpay] 信用卡付款設定無效，維持關閉（原因：${card.reason}）`);
    }
    const linePay = getLinePayStatus();
    if (!linePay.enabled && linePay.reason !== 'missing_credentials') {
        console.warn(`[linepay] LINE Pay 設定無效，維持關閉（原因：${linePay.reason}）`);
    }
    return res.status(200).json({
        creditCard: { enabled: !!card.credentials, test: !!card.credentials?.isStage },
        linePay: { enabled: linePay.enabled, test: linePay.enabled && linePay.test },
    });
}

// ─── quote ────────────────────────────────────────────────────────────────────

async function quoteAmount(req, res) {
    const { items, couponCode, shippingMethod, totalAmount } = readJson(req);
    if (!Array.isArray(items) || typeof shippingMethod !== 'string' || !Number.isFinite(Number(totalAmount))) {
        return res.status(400).json({ error: '訂單資料不正確' });
    }
    const check = await checkOrderAmount(getSupabaseAdmin(), {
        items,
        coupon_code: couponCode || null,
        user_info: { shippingMethod },
        total_amount: Number(totalAmount),
    });
    if (check.ok) return res.status(200).json({ ok: true, expected: check.expected });
    return res.status(200).json({
        ok: false,
        reason: check.reason,
        message: AMOUNT_REASON_LABELS[check.reason] || '金額無法確認',
        expected: check.expected ?? null,
    });
}

// ─── checkout ─────────────────────────────────────────────────────────────────

const ALREADY_PAID = { error: '這筆訂單已完成付款，請勿重複付款', code: 'already_paid' };
const STILL_CONFIRMING = {
    error: '上一筆刷卡的結果還在確認中，請稍候幾分鐘再試，先不要重複付款。若一直是這個狀態，請透過官方 LINE 與我們聯繫。',
    code: 'confirming',
};
const NEEDS_REVIEW = {
    error: '上一筆刷卡需要人工確認，我們已通知客服處理。請勿重複付款，並透過官方 LINE 與我們聯繫。',
    code: 'needs_review',
};

/**
 * 綠界已經通知過、但本站還沒有入帳的付款嘗試（店主把紀錄刪除就代表已經處理）。
 * @returns {Promise<Map<string, 'paid'|'pending'>>} 特店交易編號 → 綠界通知的內容（付款成功／結果待確認）
 */
async function findNotifiedAttempts(supabase, credentials, order) {
    const { data, error } = await supabase
        .from('notification_failures')
        .select('context, payload')
        .in('context', [...PAID_CLAIM_CONTEXTS, PENDING_CONTEXT])
        .eq('payload->>rowId', order.id);
    if (error) throw error;

    const attempts = new Map();
    for (const { context, payload } of data || []) {
        const merchantTradeNo = payload?.merchantTradeNo;
        if (!isTradeFromEnvironment(merchantTradeNo, credentials)) continue;
        const age = tradeAgeMs(merchantTradeNo);
        if (context !== PENDING_CONTEXT) attempts.set(merchantTradeNo, 'paid');
        else if (!attempts.has(merchantTradeNo) && age !== null && age < PENDING_HOLD_MS) attempts.set(merchantTradeNo, 'pending');
    }
    return attempts;
}

/**
 * 開新的付款之前，先確認先前的付款嘗試：客人可能其實已經刷卡成功，只是本站還沒有入帳。
 * 確認已付款就直接入帳；結果還不明確就先請客人等，寧可慢一點，也不要讓他付第二次。
 *
 * 要確認的有兩種：
 *   1. 綠界已經通知過、本站卻沒有入帳的每一次嘗試（不一定是最近一次：客人可能開過好幾個付款頁）
 *        通知付款成功  ：錢很可能已經收了，在入帳或店主處理完之前都不可再付
 *        通知結果待確認：最多保留一天，不會永遠卡住
 *   2. 訂單上記錄的最近一次嘗試
 *
 * @returns {Promise<{ blocked?: object, amountConfirmed?: boolean }>}
 *   blocked          不可以開新的付款，內容就是要回給前台的訊息
 *   amountConfirmed  綠界上最近一筆交易的金額與這張訂單相同（代表付款前核對過，不必再依目前售價重算）
 */
async function checkEarlierAttempts(req, supabase, credentials, order) {
    const attempts = await findNotifiedAttempts(supabase, credentials, order);
    const { merchantTradeNo: latest, tradeNo } = parsePaymentRef(order.payment_ref);
    const latestIsOpen = !!latest && !tradeNo && isTradeFromEnvironment(latest, credentials);
    if (latestIsOpen && !attempts.has(latest)) attempts.set(latest, null);

    let amountConfirmed = false;
    for (const [merchantTradeNo, notice] of attempts) {
        const age = tradeAgeMs(merchantTradeNo);
        const isWithin = limit => age !== null && age < limit;
        // 綠界會限制查詢頻率（超過就 30 分鐘不能查），連點付款按鈕時不要每次都查
        if (!notice && isWithin(RECENT_ATTEMPT_MS)) continue;

        const earlier = await reconcileOrder({
            supabase,
            credentials,
            order,
            merchantTradeNo,
            source: 'checkout',
            statusWebhookUrl: logisticsStatusWebhookUrl(req),
        });
        if (['paid', 'already_paid', 'duplicate_payment'].includes(earlier.status)) return { blocked: ALREADY_PAID };
        if (earlier.status === 'mismatch') {
            // 綠界顯示這一筆已扣款，但金額或訂單識別與這張訂單不符：不可再讓客人付一次
            await recordProblem(supabase, 'ecpay_amount_mismatch', {
                orderId: order.order_id,
                rowId: order.id,
                expected: order.total_amount,
                merchantTradeNo,
                source: 'checkout',
            }, `⚠️ 刷卡紀錄與訂單不符，已暫停這張訂單的重新付款\n訂單 ${order.order_id}（應收 $${order.total_amount}）`
                + `先前的刷卡在綠界顯示已付款，但金額或訂單識別不符。\n特店交易編號 ${merchantTradeNo}\n`
                + '請到綠界廠商後台確認這筆交易後人工處理。', { dedupeKey: 'merchantTradeNo' });
            return { blocked: NEEDS_REVIEW };
        }

        // 綠界通知過付款成功，查詢卻不是已付款：兩邊說法不同，要等店主確認
        if (notice === 'paid') return { blocked: STILL_CONFIRMING };
        if (notice === 'pending' && earlier.status !== 'failed') return { blocked: STILL_CONFIRMING };
        // 沒有任何通知、又暫時查不到結果。已經收到失敗通知（payment_status = failed）的不必等
        if (!notice && order.payment_status === 'pending' && isWithin(UNAVAILABLE_HOLD_MS)
            && ['unavailable', 'unknown'].includes(earlier.status)) {
            return { blocked: STILL_CONFIRMING };
        }
        if (merchantTradeNo === latest) amountConfirmed = earlier.amountConfirmed === true;
    }
    // 都沒有付款（尚未付款、交易未成立）→ 可以開新的付款嘗試
    return { amountConfirmed };
}

async function startCheckout(req, res) {
    const { credentials } = resolveCardCheckout();
    if (!credentials) {
        return res.status(503).json({ error: '目前無法使用信用卡付款，請改用其他付款方式', code: 'unavailable' });
    }

    const { orderId, receipt } = readJson(req);
    if (!isOrderCapability(orderId, receipt)) {
        return res.status(400).json({ error: '訂單資料不正確', code: 'bad_request' });
    }

    const supabase = getSupabaseAdmin();
    const order = await findOrderByCapability(supabase, orderId, receipt);
    if (!order || order.payment_method !== CARD_METHOD) {
        return res.status(404).json({ error: '找不到這筆信用卡訂單', code: 'not_found' });
    }
    if (isSettledFor(credentials, order)) return res.status(409).json(ALREADY_PAID);
    if (order.status !== 'pending' || !RETRYABLE_STATUSES.includes(order.payment_status)) {
        return res.status(409).json({ error: '這筆訂單已關閉，無法付款', code: 'order_closed' });
    }

    const earlier = await checkEarlierAttempts(req, supabase, credentials, order);
    if (earlier.blocked) return res.status(409).json(earlier.blocked);

    // 訂單金額是瀏覽器寫入的：送去綠界扣款前，一律用資料庫的售價、優惠碼、運費重算一次。
    // 重新付款且綠界上已有同金額的交易時不必再算：那次付款前已經核對過，
    // 之後優惠碼到期或商品調價，不應該讓已成立的訂單無法完成付款。
    const check = earlier.amountConfirmed
        ? { ok: true, expected: Number(order.total_amount) }
        : await checkOrderAmount(supabase, order);
    if (!check.ok) {
        await recordProblem(supabase, 'payment_amount_mismatch', {
            orderId: order.order_id,
            rowId: order.id,
            paymentMethod: CARD_METHOD,
            stored: order.total_amount,
            expected: check.expected ?? null,
            reason: check.reason,
        }, `⚠️ 訂單金額異常，已拒絕刷卡\n訂單 ${order.order_id} 寫入的金額為 $${order.total_amount}，`
            + `系統依目前售價重算${check.expected != null ? `為 $${check.expected}` : '失敗'}`
            + `（${AMOUNT_REASON_LABELS[check.reason] || check.reason}）。\n可能是售價或優惠剛調整，也可能是金額遭竄改，請確認這筆訂單。`,
        { dedupeKey: 'rowId' });
        return res.status(409).json({
            error: '訂單金額與目前的商品售價、優惠或運費不一致，無法刷卡。請重新下單，或聯絡客服協助。',
            code: 'amount_mismatch',
        });
    }
    if (check.expected < 1) {
        return res.status(400).json({ error: '應付金額為 0 元，無法使用信用卡付款', code: 'zero_amount' });
    }
    await reportRenamedItems(supabase, order, check.renamedItems);

    // 每次付款嘗試都用新的交易編號，並記在訂單上（付款前先寫入，之後才能核對）
    const merchantTradeNo = createMerchantTradeNo(order, credentials);
    const { data: rows, error } = await supabase
        .from('orders')
        .update({ payment_ref: merchantTradeNo, payment_status: 'pending' })
        .eq('id', order.id)
        .eq('status', 'pending')
        .in('payment_status', RETRYABLE_STATUSES)
        .select('id');
    if (error) throw error;
    if (!Array.isArray(rows) || rows.length !== 1) {
        return res.status(409).json({ error: '訂單狀態已變更，請重新整理後再試', code: 'order_changed' });
    }

    const fields = buildCheckoutFields({ credentials, order, merchantTradeNo, siteBase: getSiteBase(req) });
    return res.status(200).json({ action: getCheckoutUrl(credentials), fields, test: credentials.isStage });
}

// ─── notify（ReturnURL）────────────────────────────────────────────────────────

/**
 * 檢查碼正確、卻不是預期格式的付款成功通知：不入帳，但一定要讓店主知道有這筆款項。
 * （測試環境的金鑰是公開的，任何人都簽得出來，不處理）
 */
async function reportUnreadablePayment(body, credentials, reason) {
    const claim = credentials.isStage ? null : describeUnreadablePayment(body, credentials);
    if (!claim) return;
    await recordProblem(getSupabaseAdmin(), 'ecpay_unreadable_notification', { ...claim, reason, source: 'notify' },
        `⚠️ 收到刷卡成功通知，但內容格式與預期不同，系統沒有入帳\n特店交易編號 ${claim.merchantTradeNo || '（未提供）'}／金額 $${claim.amount || '？'}\n`
            + '請到綠界廠商後台確認這筆交易，再到對應的訂單按「向綠界核對付款」。', { dedupeKey: 'merchantTradeNo' });
}

/** 刷卡成功的通知（廠商後台的「模擬付款」不算） */
const claimsPayment = fields => fields.RtnCode === '1' && fields.SimulatePaid !== '1';

/** 付款結果裡經過檢查碼保護的訂單識別；資料庫讀不到時，仍要知道是哪一張訂單 */
function orderFromSignedFields(fields) {
    return { order_id: `ORD-${fields.MerchantTradeNo.slice(2, 8)}`, id: expandId(fields.CustomField1) };
}

/**
 * 刷卡成功的通知已經通過驗證，處理途中卻出錯（通常是資料庫連不上）。
 * 綠界最多只會重送 4 次，全部失敗的話這筆錢就沒有下文，所以第一次失敗就先讓店主知道。
 */
async function reportUnprocessedPayment(credentials, fields, source, err) {
    if (err instanceof PaymentNotRecordedError || credentials.isStage || !claimsPayment(fields)) return;
    let supabase = null;
    try { supabase = getSupabaseAdmin(); } catch { /* 連不上資料庫也要發出告警，不能因此中斷 */ }
    await reportNotRecorded(supabase, {
        order: orderFromSignedFields(fields),
        trade: { merchantTradeNo: fields.MerchantTradeNo, tradeNo: fields.TradeNo, amount: Number(fields.TradeAmt), source },
        reason: 'processing_error',
        status: 'unconfirmed',
    });
}

/** 處理一則已通過驗證的付款結果（背景通知與瀏覽器導回共用） */
async function settleNotification(req, credentials, fields, source) {
    try {
        return await processNotification({
            supabase: getSupabaseAdmin(),
            credentials,
            fields,
            source,
            statusWebhookUrl: logisticsStatusWebhookUrl(req),
        });
    } catch (err) {
        await reportUnprocessedPayment(credentials, fields, source, err);
        throw err;
    }
}

async function receiveNotification(req, res) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    try {
        // 用「金鑰是否有效」而不是「是否開放結帳」判斷：就算暫停刷卡，已付款的通知也要能入帳
        const credentials = getEcpayCredentials();
        if (!credentials) return res.status(503).send('0|Unavailable');

        const body = readBody(req);
        const parsed = authenticateNotification(body, credentials);
        if (!parsed.ok) {
            console.warn('[ecpay/notify] 拒絕未通過驗證的通知：', parsed.reason);
            await reportUnreadablePayment(body, credentials, parsed.reason);
            return res.status(400).send('0|Invalid');
        }

        const outcome = await settleNotification(req, credentials, parsed.fields, 'notify');
        console.log('[ecpay/notify]', {
            merchantTradeNo: parsed.fields.MerchantTradeNo,
            rtnCode: parsed.fields.RtnCode,
            status: outcome.status,
        });
        // 綠界只認「HTTP 200 + 純文字 1|OK」；其他回應會在 5–15 分鐘後重送（每天最多 4 次）
        return res.status(200).send(outcome.retry ? '0|Retry' : '1|OK');
    } catch (err) {
        console.error('[ecpay/notify] 例外：', err);
        return res.status(500).send('0|Error');
    }
}

// ─── result（OrderResultURL）───────────────────────────────────────────────────

function redirectToResult(res, location) {
    res.setHeader('Location', location);
    res.setHeader('Referrer-Policy', 'no-referrer');
    return res.status(303).send('');
}

async function receiveBrowserReturn(req, res) {
    let fallback = '/store/payment/result';
    try {
        const siteBase = getSiteBase(req);
        fallback = `${siteBase}/store/payment/result`;
        if (req.method !== 'POST') return redirectToResult(res, fallback);

        const credentials = getEcpayCredentials();
        if (!credentials) return redirectToResult(res, fallback);

        const parsed = authenticateNotification(readBody(req), credentials);
        if (!parsed.ok) {
            console.warn('[ecpay/result] 導回資料未通過驗證：', parsed.reason);
            return redirectToResult(res, fallback);
        }

        let outcome;
        try {
            outcome = await settleNotification(req, credentials, parsed.fields, 'result');
        } catch (err) {
            // 刷卡結果已經驗證過，只是這時候寫不進資料庫（綠界的背景通知會再試一次）。
            // 結果頁要顯示「確認中」，不可顯示成「尚未付款」而讓客人再付一次。
            console.error('[ecpay/result] 處理失敗：', err);
            outcome = { status: claimsPayment(parsed.fields) ? 'unconfirmed' : 'failed', order: orderFromSignedFields(parsed.fields) };
        }
        console.log('[ecpay/result]', { merchantTradeNo: parsed.fields.MerchantTradeNo, status: outcome.status });

        const order = outcome.order;
        if (!order || !ORDER_ID_FORMAT.test(order.order_id || '') || !UUID_FORMAT.test(order.id || '')) {
            return redirectToResult(res, fallback);
        }
        // 查詢憑證放在 # 之後：不會送到伺服器、不會進 Referer，結果頁讀取後會立刻從網址列移除
        const hint = Object.prototype.hasOwnProperty.call(RESULT_STATE_HINTS, outcome.status)
            ? `&state=${RESULT_STATE_HINTS[outcome.status]}`
            : '';
        return redirectToResult(res, `${fallback}?orderId=${order.order_id}${hint}#receipt=${order.id}`);
    } catch (err) {
        console.error('[ecpay/result] 例外：', err);
        return redirectToResult(res, fallback);
    }
}

// ─── status ───────────────────────────────────────────────────────────────────

async function showStatus(req, res) {
    const { orderId, receipt } = readJson(req);
    if (!isOrderCapability(orderId, receipt)) {
        return res.status(400).json({ error: '訂單資料不正確' });
    }
    const order = await findOrderByCapability(getSupabaseAdmin(), orderId, receipt);
    if (!order || order.payment_method !== CARD_METHOD) {
        return res.status(404).json({ error: '找不到這筆信用卡訂單' });
    }
    const checkout = resolveCardCheckout().credentials;
    return res.status(200).json({
        orderId: order.order_id,
        paymentStatus: order.payment_status,
        orderStatus: order.status,
        totalAmount: order.total_amount,
        paid: order.payment_status === 'paid',
        canRetry: !!checkout && order.status === 'pending' && RETRYABLE_STATUSES.includes(order.payment_status),
        // 看「這筆付款」是不是測試交易；還沒付款時，則看現在開放的是不是測試環境
        test: isTestPaymentRef(order.payment_ref) || !!checkout?.isStage,
    });
}

// ─── verify（GAS 寄信前的查證）─────────────────────────────────────────────────

/**
 * GAS 通知腳本的 webhook 是公開網址，任何人都能對它送出「新訂單」「付款完成」之類的通知。
 * 所以 GAS 把通知只當成「觸發」：寄信給客人之前，會帶「訂單編號＋訂單憑證＋收件信箱」回來問：
 *   - 訂單憑證只有官網後端與下單的客人知道，外人無法替別人的訂單通過查證
 *   - 收件信箱必須與訂單紀錄相同，通知信只會寄給這筆訂單的客人
 *   - 訂單明細、付款狀態、金額、退款金額、交易編號與物流進度，一律以這裡回傳的為準，不採用通知自報的內容
 * 電話、地址與內部備註不回傳：通知信用不到，信件被轉寄後，憑證也可能落到別人手上。
 *
 * 店主提醒（金流異常等）沒有訂單可以核對，改用 alertToken 查證。
 */
async function verifyNotice(req, res) {
    const { orderId, receipt, email, alertToken } = readJson(req);
    if (alertToken !== undefined) return verifyAlert(res, alertToken);

    const recipient = toText(email).trim();
    if (!isOrderCapability(orderId, receipt) || !recipient || recipient.length > MAX_EMAIL_LENGTH) {
        return res.status(400).json({ error: '訂單資料不正確' });
    }
    const supabase = getSupabaseAdmin();
    const order = await findOrderByCapability(supabase, orderId, receipt, VERIFY_COLUMNS);
    if (!order) return res.status(404).json({ error: '查無訂單' });

    const storedEmail = toText(order.user_info?.email).trim();
    if (!storedEmail || storedEmail !== recipient) {
        return res.status(403).json({ error: '收件信箱與訂單不符' });
    }

    const paymentMethod = order.payment_method || 'bank_transfer';
    const settled = SETTLED_STATUSES.includes(order.payment_status);
    let transactionId = null;
    if (settled && paymentMethod === CARD_METHOD) transactionId = parsePaymentRef(order.payment_ref).tradeNo || null;
    if (settled && paymentMethod === 'line_pay') transactionId = linePayTransactionId(order.payment_ref) || null;

    return res.status(200).json({
        orderId: order.order_id,
        recipientVerified: true,
        paymentMethod,
        paymentStatus: order.payment_status,
        orderStatus: order.status,
        paid: order.payment_status === 'paid',
        totalAmount: order.total_amount,
        transactionId,
        paidAt: order.paid_at || null,
        refunds: listRecordedRefunds(order.admin_notes),
        test: isTestPaymentRef(order.payment_ref),
        customerName: toText(order.user_info?.name),
        items: await describeItems(supabase, order.items),
        logistics: describeLogistics(order),
    });
}

/** 信件上的品項：訂單存的是選項代碼（例如 siding: "single"），換成客人看得懂的名稱 */
async function describeItems(supabase, orderItems) {
    const items = Array.isArray(orderItems) ? orderItems : [];
    const ids = [...new Set(items.map(item => item?.productId).filter(id => typeof id === 'string' && id))];
    if (ids.length === 0) return items;

    const { data, error } = await supabase.from('products').select('id, name, config_schema').in('id', ids);
    // 只影響顯示方式：讀不到商品資料時用訂單原本的內容，不可以讓整則通知查證失敗
    if (error) console.warn('[ecpay/verify] 讀不到商品資料，品項以代碼顯示：', error.message);

    const products = new Map((data || []).map(({ id, name, config_schema: schema }) => [id, {
        name,
        fields: Array.isArray(schema) && schema.length > 0 ? schema : PRODUCTS.find(p => p.id === id)?.fields,
    }]));
    return items.map(item => toReadableItem(item, products.get(item?.productId)));
}

/** 只有後端寫得進 logistics_status：還沒有物流單的訂單回傳 null */
function describeLogistics(order) {
    if (!order.logistics_status) return null;
    return {
        subType: order.logistics_sub_type || null,
        status: String(order.logistics_status),
        message: order.logistics_message || null,
        statusAt: order.logistics_status_at || null,
        logisticsId: order.logistics_id || null,
        shipmentNo: order.shipment_no || null,
        storeName: order.cvs_store_name || null,
        storeAddress: order.cvs_store_address || null,
    };
}

async function verifyAlert(res, alertToken) {
    if (!UUID_FORMAT.test(toText(alertToken))) return res.status(400).json({ error: '提醒資料不正確' });
    if (!await isGenuineAlert(getSupabaseAdmin(), alertToken)) return res.status(404).json({ error: '查無這則提醒' });
    return res.status(200).json({ alertVerified: true });
}

// ─── reconcile / audit（後台）──────────────────────────────────────────────────

async function findOrderForAdmin(supabase, body, columns = ORDER_COLUMNS) {
    const { orderId, rowId } = body;
    if (typeof orderId !== 'string' || orderId.length === 0 || orderId.length > 64
        || typeof rowId !== 'string' || !UUID_FORMAT.test(rowId)) {
        return { error: '訂單資料不正確' };
    }
    const { data, error } = await supabase
        .from('orders')
        .select(columns)
        .eq('id', rowId)
        .eq('order_id', orderId)
        .maybeSingle();
    if (error) throw error;
    return { order: data };
}

async function reconcile(req, res) {
    if (!await requireAdmin(req, res)) return undefined;

    const credentials = getEcpayCredentials();
    if (!credentials) return res.status(503).json({ error: '綠界金流尚未設定完成，無法核對' });

    const body = readJson(req);
    const merchantTradeNo = body.merchantTradeNo ? String(body.merchantTradeNo).trim().toUpperCase() : '';
    if (merchantTradeNo && !TRADE_NO_FORMAT.test(merchantTradeNo)) {
        return res.status(400).json({ error: '特店交易編號格式不正確（應為 20 碼以內的英數字）' });
    }

    const supabase = getSupabaseAdmin();
    const found = await findOrderForAdmin(supabase, body);
    if (found.error) return res.status(400).json({ error: found.error });
    if (!found.order) return res.status(404).json({ error: '訂單不存在' });
    if (found.order.payment_method !== CARD_METHOD) {
        return res.status(400).json({ error: '這筆訂單不是信用卡付款' });
    }

    const outcome = await reconcileOrder({
        supabase,
        credentials,
        order: found.order,
        merchantTradeNo: merchantTradeNo || undefined,
        statusWebhookUrl: logisticsStatusWebhookUrl(req),
    });
    return res.status(200).json({
        status: outcome.status,
        message: RECONCILE_MESSAGES[outcome.status] || '核對完成',
        tradeStatus: outcome.tradeStatus || null,
        paymentStatus: outcome.order?.payment_status || null,
        test: credentials.isStage,
    });
}

async function auditAmount(req, res) {
    if (!await requireAdmin(req, res)) return undefined;

    const supabase = getSupabaseAdmin();
    const found = await findOrderForAdmin(supabase, readJson(req));
    if (found.error) return res.status(400).json({ error: found.error });
    if (!found.order) return res.status(404).json({ error: '訂單不存在' });

    const check = await checkOrderAmount(supabase, found.order);
    const renamed = check.renamedItems ?? [];
    let message = `與重算結果不符：${AMOUNT_REASON_LABELS[check.reason] || check.reason}。售價或優惠若在下單後調整過，也會出現不符。`;
    if (check.ok) message = '訂單金額與目前售價、優惠、運費重算的結果一致。';
    if (check.ok && renamed.length > 0) {
        message = `金額一致，但訂單上的品名和商品資料不同。${describeRenamedItems(renamed)}\n`
            + '金額是依「實際計價的商品」計算的。最近沒有改過商品名稱的話，請先向客人確認再出貨，不要照訂單上的品名出貨。';
    }
    return res.status(200).json({
        ok: check.ok && renamed.length === 0,
        stored: found.order.total_amount,
        expected: check.expected ?? null,
        reason: check.reason ?? (renamed.length > 0 ? 'item_renamed' : null),
        message,
    });
}

// ─── refund（後台：記錄信用卡退刷）─────────────────────────────────────────────

/**
 * 信用卡退款是店主到「綠界廠商後台」人工退刷，本站不代為呼叫綠界的退刷 API。
 * 退刷完成後，店主回到後台按「記錄退款」：這裡只更新本站訂單的付款狀態、留下操作紀錄，
 * 並寄退款通知給客人。不會動到綠界的任何款項。
 *
 * 傳入：orderId、rowId、refundAmount（本次退款金額；已付款訂單留空＝全額）、
 *       fullyRefunded（先前已部分退款的訂單，這次退完後是否已全數退還）
 */
async function recordRefund(req, res) {
    const admin = await requireAdmin(req, res);
    if (!admin) return undefined;

    const body = readJson(req);
    const requested = parseRefundAmount(body.refundAmount);
    if (requested.invalid) {
        return res.status(400).json({ error: '退款金額必須是大於 0 的整數；全額退款請留空' });
    }

    const supabase = getSupabaseAdmin();
    const found = await findOrderForAdmin(supabase, body, `${ORDER_COLUMNS}, admin_notes`);
    if (found.error) return res.status(400).json({ error: found.error });
    const order = found.order;
    if (!order) return res.status(404).json({ error: '訂單不存在' });
    if (order.payment_method !== CARD_METHOD) {
        return res.status(400).json({ error: '這筆訂單不是信用卡付款' });
    }
    if (!REFUNDABLE_STATUSES.includes(order.payment_status)) {
        return res.status(409).json({ error: '這筆訂單尚未付款或已全額退款，無法記錄退款' });
    }

    const total = Number(order.total_amount);
    const wasPartial = order.payment_status === 'partial_refunded';
    if (wasPartial && requested.full) {
        return res.status(400).json({ error: '這筆訂單先前已部分退款，請填寫本次退款的金額' });
    }
    const amount = requested.full ? total : requested.amount;
    if (amount > total) {
        return res.status(400).json({ error: '退款金額不可超過訂單金額' });
    }
    const recorded = wasPartial ? sumRecordedCardRefunds(order.admin_notes) : 0;
    if (recorded + amount > total) {
        return res.status(400).json({ error: refundOverTotalText(recorded, total) });
    }
    // 先前已部分退款的訂單：累計剛好等於訂單金額就是全數退還，否則由店主指明（備註可能被編輯過，不能只靠加總）
    const isFull = wasPartial
        ? body.fullyRefunded === true || recorded + amount === total
        : amount === total;

    const updates = {
        payment_status: isFull ? 'refunded' : 'partial_refunded',
        admin_notes: appendNote(order.admin_notes, cardRefundNote({ operator: admin.email || '管理員', amount, isFull, wasPartial })),
    };
    if (isFull) {
        updates.status = 'cancelled';
        updates.cancelled_at = new Date().toISOString();
    }

    // 條件式更新：連點兩次、或兩位管理員同時操作時，只有一次會成功。
    // 第二次以後的部分退款前後都是「部分退款」，只看付款狀態分不出來，所以連備註一起比對。
    const { data: rows, error } = await whereNotesUnchanged(supabase
        .from('orders')
        .update(updates)
        .eq('id', order.id)
        .eq('payment_status', order.payment_status), order.admin_notes)
        .select('id');
    if (error) throw error;
    if (!Array.isArray(rows) || rows.length !== 1) {
        return res.status(409).json({ error: '訂單狀態已變更，請重新整理後再試' });
    }

    try {
        await notifyGASServer({
            type: 'payment_refunded',
            orderId: order.order_id,
            // 訂單憑證：GAS 寄信前會帶它回 /api/ecpay?action=verify 查證這則通知不是偽造的
            receipt: order.id,
            paymentMethod: CARD_METHOD,
            refundAmount: amount,
            isFull,
            refundedBy: admin.email || null,
            refundTransactionId: null,
            customer: order.user_info,
        }, 'payment_refund');
    } catch (notifyErr) {
        console.error('[ecpay/refund] 通知失敗（不影響退款紀錄）：', notifyErr?.message || notifyErr);
    }

    return res.status(200).json({ ok: true, refundAmount: amount, isFull, paymentStatus: updates.payment_status });
}

// ─── 路由 ─────────────────────────────────────────────────────────────────────

const ROUTES = {
    config: { methods: ['GET'], run: showConfig },
    quote: { methods: ['POST'], run: quoteAmount },
    checkout: { methods: ['POST'], run: startCheckout },
    notify: { methods: ['POST'], run: receiveNotification },
    result: { methods: ['POST', 'GET'], run: receiveBrowserReturn },
    status: { methods: ['POST'], run: showStatus },
    verify: { methods: ['POST'], run: verifyNotice },
    reconcile: { methods: ['POST'], run: reconcile },
    audit: { methods: ['POST'], run: auditAmount },
    refund: { methods: ['POST'], run: recordRefund },
};

export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const route = Object.prototype.hasOwnProperty.call(ROUTES, getAction(req)) ? ROUTES[getAction(req)] : null;
    if (!route) return res.status(404).json({ error: 'Not found' });
    if (!route.methods.includes(req.method)) {
        res.setHeader('Allow', route.methods.join(', '));
        return res.status(405).json({ error: 'Method not allowed' });
    }

    try {
        return await route.run(req, res);
    } catch (err) {
        // 不把內部錯誤訊息（資料表名稱、環境變數名稱等）回給呼叫端
        console.error(`[ecpay/${getAction(req)}] 例外：`, err);
        return res.status(500).json({ error: BUSY_MESSAGE });
    }
}
