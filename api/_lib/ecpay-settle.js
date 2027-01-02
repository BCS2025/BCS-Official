/**
 * 綠界信用卡付款 — 訂單入帳邏輯
 *
 * 幾條入帳路徑共用同一套規則，重複觸發只會入帳一次：
 *   notify     綠界伺服器背景通知（ReturnURL）
 *   result     消費者瀏覽器付款後導回（OrderResultURL）
 *   reconcile  後台人工「向綠界核對」，以及客人重新付款前的自動核對 → 只看「查詢訂單」的結果
 *
 * 入帳前的把關（任何一項不過就不入帳，並通知店主）：
 *   檢查碼 → 特店編號 → 對應到本站訂單 → 非模擬付款 → RtnCode=1 → 金額相符 → 向綠界查詢交易狀態
 *
 * 正式與測試環境的差別：
 *   測試環境的金鑰是綠界公開的，「檢查碼正確」不代表真的來自綠界。所以測試環境一定要查詢訂單確認過
 *   才入帳，也只接受本站真的為該訂單開過的那一筆；入帳後訂單會帶著測試標記（交易編號 BT 開頭），
 *   不會自動建立物流單，也不會擋住之後的正式付款。
 */
import { isTestPaymentRef } from '../../src/lib/paymentRef.js';
import {
    CARD_METHOD,
    TRADE_NO_FORMAT,
    classifyTrade,
    compactId,
    expandId,
    isTradeFromEnvironment,
    parsePaymentRef,
    queryTrade,
    tradeBelongsToOrder,
} from './ecpay-payment.js';
import { clearProblems, recordProblem } from './alerts.js';
import { notifyGASServer } from './linepay.js';
import { tryAutoCreateLogistics } from '../logistics/_lib/create-order-core.js';

export const ORDER_COLUMNS = 'id, order_id, total_amount, items, user_info, coupon_code, status, payment_method, '
    + 'payment_status, payment_ref, paid_at, logistics_sub_type, cvs_store_brand';

// 已經收過款（含之後退款）的狀態：不可再入帳第二次
const SETTLED_STATUSES = new Set(['paid', 'refunded', 'partial_refunded']);
// 綠界：交易付款結果待確認中，請勿出貨（之後會再通知最終結果）
const RTN_CODE_PENDING = '10300066';
const ORDER_STATUS_LABELS = { pending: '待付款', paid: '已付款', shipped: '已出貨', completed: '已完成', cancelled: '已取消' };
const MAX_CREDIT_ATTEMPTS = 3;

// 綠界已經通知過、但本站還沒有入帳的異常紀錄。有結果之前不可讓客人重新付款（見 api/ecpay.js 的 checkEarlierAttempts）
export const PAID_CLAIM_CONTEXTS = ['ecpay_query_contradiction', 'ecpay_paid_not_recorded', 'ecpay_amount_mismatch']; // 通知說付款成功
export const PENDING_CONTEXT = 'ecpay_pending_confirmation'; // 通知說結果待確認

/** 款項很可能已經收到、但寫不進訂單；丟出之前已經通知過店主，上層不必再通知一次 */
export class PaymentNotRecordedError extends Error {
    constructor(message, cause) {
        super(message, { cause });
        this.name = 'PaymentNotRecordedError';
    }
}

/**
 * 對目前這個環境來說，訂單是否已經收過款。
 * 訂單若只有「測試環境的付款」，對正式環境而言等於沒有收到錢，之後的正式付款仍要能入帳。
 */
export function isSettledFor(credentials, order) {
    if (!SETTLED_STATUSES.has(order.payment_status)) return false;
    return credentials.isStage || !isTestPaymentRef(order.payment_ref);
}

function isSameTrade(order, { merchantTradeNo, tradeNo }) {
    const ref = parsePaymentRef(order.payment_ref);
    return ref.merchantTradeNo === merchantTradeNo || (!!tradeNo && ref.tradeNo === tradeNo);
}

/**
 * 記錄異常並通知店主，同時決定這則通知要怎麼回覆綠界：
 * 紀錄與告警都沒有成功送達時，請綠界稍後重送（不回 1|OK），避免異常從此沒有下文。
 */
async function report(supabase, { status, order, source, context, payload, text }) {
    const { delivered } = await recordProblem(supabase, context, { ...payload, source }, text, { dedupeKey: 'merchantTradeNo' });
    return { status, order, ...(source === 'notify' && !delivered ? { retry: true } : {}) };
}

/**
 * 找出通知對應的訂單。
 *
 * 只認 CustomField1（建立付款時放進去的訂單列 id，受檢查碼保護），
 * 並要求交易編號是這個環境建立的、內嵌的訂單數字也相符；任一對不上就當成「找不到訂單」，不做其他猜測。
 */
export async function findOrderForTrade(supabase, credentials, { customField1, merchantTradeNo }) {
    const id = expandId(customField1);
    if (!id || !isTradeFromEnvironment(merchantTradeNo, credentials)) return null;
    const { data: order, error } = await supabase.from('orders').select(ORDER_COLUMNS).eq('id', id).maybeSingle();
    if (error) throw error;
    if (!order || order.payment_method !== CARD_METHOD) return null;
    if (!tradeBelongsToOrder(merchantTradeNo, order)) return null;
    // 測試環境的通知任何人都簽得出來：只接受訂單上記錄的那一次付款嘗試
    if (credentials.isStage && parsePaymentRef(order.payment_ref).merchantTradeNo !== merchantTradeNo) return null;
    return order;
}

/** 訂單已收過款，又收到一筆付款成功：同一筆交易就忽略，不同筆代表客人被重複扣款 */
async function settledOutcome(supabase, order, trade) {
    if (isSameTrade(order, trade)) return { status: 'already_paid', order };
    const { merchantTradeNo, tradeNo, amount, source } = trade;
    return report(supabase, {
        status: 'duplicate_payment',
        order,
        source,
        context: 'ecpay_duplicate_payment',
        payload: {
            orderId: order.order_id,
            rowId: order.id,
            existingRef: order.payment_ref,
            merchantTradeNo,
            tradeNo,
            amount,
        },
        text: `⚠️ 信用卡重複付款\n訂單 ${order.order_id} 已付款，但又收到一筆成功的刷卡 $${amount}。\n`
            + `重複的那筆：特店交易編號 ${merchantTradeNo}／綠界交易編號 ${tradeNo || '（未提供）'}\n`
            + '請到綠界廠商後台確認後，只退刷重複的那一筆。\n這張訂單仍是有效的已付款訂單，請勿在後台對它按「記錄退款」。',
    });
}

/** 款項確定（或很可能）已經收到，但寫不進訂單：留下紀錄，讓店主知道有這筆錢 */
export function reportNotRecorded(supabase, { order, trade, reason, status }) {
    const { merchantTradeNo, tradeNo, amount, source } = trade;
    return report(supabase, {
        status,
        order,
        source,
        context: 'ecpay_paid_not_recorded',
        payload: { orderId: order.order_id, rowId: order.id, merchantTradeNo, tradeNo: tradeNo || null, amount, reason },
        text: `⚠️ 已收到刷卡款項，但訂單還沒有更新\n訂單 ${order.order_id}（$${amount}）刷卡成功，但系統暫時無法寫入訂單。\n`
            + `特店交易編號 ${merchantTradeNo}\n綠界稍後會重新通知，系統會再試一次。\n`
            + '30 分鐘後訂單若仍不是「已付款」，請到後台訂單按「向綠界核對付款」。請勿要求客人重新付款。',
    });
}

/**
 * 把訂單標記為已付款（只會成功一次），成功的那一次才寄付款確認信、建立物流單。
 *
 * @returns {Promise<{ status: 'paid'|'already_paid'|'duplicate_payment'|'unconfirmed', order: object, retry?: boolean }>}
 */
export async function creditOrder({ supabase, credentials, order, merchantTradeNo, tradeNo, source, statusWebhookUrl, now = new Date() }) {
    const amount = Number(order.total_amount);
    const trade = { merchantTradeNo, tradeNo, amount, source };
    const paidAt = now.toISOString();

    let current = order;
    for (let attempt = 1; ; attempt += 1) {
        if (isSettledFor(credentials, current)) return settledOutcome(supabase, current, trade);

        const wasOpen = current.status === 'pending';
        if (!wasOpen) {
            // 訂單不在「待付款」（已取消，或店主先手動改過狀態）卻收到款項。
            // 先通知店主再寫入：寫入之後，綠界重送的通知只會被當成「已入帳」，沒有第二次通知的機會。
            const statusLabel = ORDER_STATUS_LABELS[current.status] || current.status;
            const told = await report(supabase, {
                status: 'unconfirmed',
                order: current,
                source,
                context: 'ecpay_paid_after_closed',
                payload: {
                    orderId: current.order_id,
                    rowId: current.id,
                    orderStatus: current.status,
                    merchantTradeNo,
                    tradeNo,
                    amount,
                },
                text: `⚠️ 訂單不在「待付款」狀態，但收到刷卡款項\n訂單 ${current.order_id} 目前狀態為「${statusLabel}」，剛收到信用卡付款 $${amount}。\n`
                    + `綠界交易編號 ${tradeNo}\n款項會記在訂單上；系統不會寄付款成功信，也不會自動建立物流單。\n`
                    + '若訂單已取消，請到綠界廠商後台退刷，再到訂單按「記錄退款」；若是您先手動改過訂單狀態，請自行安排出貨。',
            });
            if (told.retry) return told;
        }

        const patch = {
            payment_status: 'paid',
            payment_ref: `${merchantTradeNo}/${tradeNo}`,
            paid_at: paidAt,
            ...(wasOpen ? { status: 'paid' } : {}),
        };

        // 條件式更新＋回傳筆數：兩個通知同時進來時，只有一個會更新到資料列
        const update = supabase.from('orders').update(patch).eq('id', current.id).eq('status', current.status);
        const guarded = SETTLED_STATUSES.has(current.payment_status)
            ? update.eq('payment_status', current.payment_status).eq('payment_ref', current.payment_ref) // 先前只有測試付款
            : update.in('payment_status', ['pending', 'failed']);
        const { data: rows, error } = await guarded.select('id');

        if (error || !Array.isArray(rows) || rows.length !== 1) {
            const { data: latest, error: readError } = await supabase
                .from('orders').select(ORDER_COLUMNS).eq('id', current.id).maybeSingle();

            // 寫入其實成功了，只是資料庫的回應沒有送到（paid_at 是這次處理產生的時間，精確到毫秒）。
            // 只有「回應遺失」才需要這樣判斷；資料庫明確回覆 0 筆更新時，一定是別的請求先入帳了
            const writtenByUs = !!error && !!latest && latest.payment_status === 'paid'
                && latest.payment_ref === patch.payment_ref && Date.parse(latest.paid_at) === now.getTime();
            if (!writtenByUs) {
                if (latest && isSettledFor(credentials, latest)) return settledOutcome(supabase, latest, trade);
                if (error || readError || !latest) {
                    await reportNotRecorded(supabase, { order: current, trade, reason: 'database_error', status: 'unconfirmed' });
                    const cause = error || readError;
                    throw new PaymentNotRecordedError(`訂單 ${current.order_id} 寫入失敗：${cause?.message || '讀取不到訂單'}`, cause);
                }
                // 沒有錯誤也沒有更新到：訂單在這段期間被改動（例如後台剛好取消）→ 依最新狀態重新判斷
                if (attempt >= MAX_CREDIT_ATTEMPTS || Number(latest.total_amount) !== amount) {
                    throw new Error(`訂單 ${current.order_id} 狀態在入帳期間持續變更，請稍後重試`);
                }
                current = latest;
                continue;
            }
        }

        const paidOrder = { ...current, ...patch };
        await clearUnsettledRecords(supabase, merchantTradeNo);
        if (wasOpen) await announcePayment({ supabase, credentials, order: paidOrder, tradeNo, statusWebhookUrl });
        return { status: 'paid', order: paidOrder };
    }
}

/** 這筆交易已經入帳：先前「還沒入帳」的紀錄不必再由店主處理。清不掉也不影響付款結果 */
async function clearUnsettledRecords(supabase, merchantTradeNo) {
    try {
        await clearProblems(supabase, [...PAID_CLAIM_CONTEXTS, PENDING_CONTEXT], 'merchantTradeNo', merchantTradeNo);
    } catch (err) {
        console.error('[ecpay] 異常紀錄清除失敗（不影響付款結果）：', err?.message || err);
    }
}

/** 入帳之後的後續動作：寄付款確認信、建立物流單。失敗都只留紀錄，不影響付款結果 */
async function announcePayment({ supabase, credentials, order, tradeNo, statusWebhookUrl }) {
    const tasks = [
        notifyGASServer({
            type: 'payment_confirmed',
            orderId: order.order_id,
            // 訂單憑證：GAS 寄信前會帶它回 /api/ecpay?action=verify 查證這則通知不是偽造的
            receipt: order.id,
            totalAmount: order.total_amount,
            paymentMethod: CARD_METHOD,
            transactionId: tradeNo,
            paidAt: order.paid_at,
            customer: order.user_info,
            items: order.items,
            ...(credentials.isStage ? { test: true } : {}),
        }, 'payment_confirm'),
    ];
    // 測試環境的付款不是真錢，不可自動建立物流單
    if (!credentials.isStage) {
        tasks.push(tryAutoCreateLogistics(supabase, order.order_id, statusWebhookUrl));
    }
    for (const result of await Promise.allSettled(tasks)) {
        if (result.status === 'rejected') {
            console.error('[ecpay] 付款後續處理失敗（不影響付款結果）：', result.reason?.message || result.reason);
        }
    }
}

/**
 * 處理一則「已通過檢查碼驗證」的付款結果通知。
 *
 * @param {object} params
 * @param {'notify'|'result'} params.source
 * @returns {Promise<{ status: string, order?: object, retry?: boolean }>}
 *   retry=true 表示請綠界稍後重送（不要回 1|OK）
 */
export async function processNotification({ supabase, credentials, fields, source, statusWebhookUrl, deps = {} }) {
    const merchantTradeNo = fields.MerchantTradeNo;
    const notifiedTradeNo = TRADE_NO_FORMAT.test(fields.TradeNo || '') ? fields.TradeNo : '';
    const amount = Number(fields.TradeAmt);
    const claimsPaid = fields.RtnCode === '1';
    const simulated = fields.SimulatePaid === '1';
    const trade = { merchantTradeNo, tradeNo: notifiedTradeNo, amount, source };

    const order = await findOrderForTrade(supabase, credentials, { customField1: fields.CustomField1, merchantTradeNo });
    if (!order) {
        // 測試環境由所有開發者共用、金鑰公開，對不到訂單的通知不必打擾店主
        if (!claimsPaid || simulated || credentials.isStage) return { status: 'unknown_order' };
        return report(supabase, {
            status: 'unknown_order',
            source,
            context: 'ecpay_unknown_order',
            payload: { merchantTradeNo, tradeNo: notifiedTradeNo || null, amount },
            text: `⚠️ 收到刷卡成功通知，但找不到對應訂單\n特店交易編號 ${merchantTradeNo}／綠界交易編號 ${notifiedTradeNo || '（未提供）'}／金額 $${amount}\n`
                + '請到綠界廠商後台確認這筆交易，必要時退刷。',
        });
    }

    // 廠商後台的「模擬付款」：RtnCode 也是 1，但綠界不會撥款，絕不可當成已付款
    if (simulated) return { status: 'simulated', order };

    if (!claimsPaid) {
        if (fields.RtnCode === RTN_CODE_PENDING) {
            if (isSettledFor(credentials, order)) return { status: 'pending_confirmation', order };
            return report(supabase, {
                status: 'pending_confirmation',
                order,
                source,
                context: 'ecpay_pending_confirmation',
                payload: { orderId: order.order_id, rowId: order.id, merchantTradeNo, tradeNo: notifiedTradeNo || null, amount },
                text: `⏳ 刷卡結果待確認，請先不要出貨\n訂單 ${order.order_id}（$${amount}）的刷卡結果，綠界還在確認中。\n`
                    + `特店交易編號 ${merchantTradeNo}\n綠界確認後會再通知系統；若一天後訂單仍是「待付款」，請到後台訂單按「向綠界核對付款」。`,
            });
        }
        // 綠界給了明確的結果：這筆交易先前的「結果待確認」不再擋住客人重新付款
        await clearProblems(supabase, [PENDING_CONTEXT], 'merchantTradeNo', merchantTradeNo);
        // 只有「目前這次付款嘗試」失敗才標記，避免舊的失敗通知蓋掉新的付款嘗試
        if (order.payment_status === 'pending' && order.payment_ref === merchantTradeNo) {
            const { error } = await supabase
                .from('orders')
                .update({ payment_status: 'failed' })
                .eq('id', order.id)
                .eq('payment_status', 'pending')
                .eq('payment_ref', merchantTradeNo);
            if (error) throw error;
            return { status: 'failed', order: { ...order, payment_status: 'failed' } };
        }
        return { status: 'failed', order };
    }

    if (isSettledFor(credentials, order)) return settledOutcome(supabase, order, trade);

    if (amount !== Number(order.total_amount)) {
        return report(supabase, {
            status: 'amount_mismatch',
            order,
            source,
            context: 'ecpay_amount_mismatch',
            payload: {
                orderId: order.order_id,
                rowId: order.id,
                expected: order.total_amount,
                received: amount,
                merchantTradeNo,
                tradeNo: notifiedTradeNo || null,
            },
            text: `⚠️ 刷卡金額與訂單不符，系統未入帳\n訂單 ${order.order_id} 應收 $${order.total_amount}，綠界通知實收 $${amount}。\n`
                + `特店交易編號 ${merchantTradeNo}\n請到綠界廠商後台確認後人工處理。`,
        });
    }

    // 規格 2890：收到付款結果通知時，請呼叫查詢訂單 API 驗證付款結果
    const query = await (deps.queryTrade || queryTrade)(credentials, merchantTradeNo, deps.queryOptions);
    const verdict = query.state === 'ok' ? classifyTrade(query.trade, order) : 'unavailable';
    const askAgain = source === 'notify' ? { retry: true } : {};

    if (verdict === 'unavailable') {
        // 查詢服務暫時連不上（逾時、被限流）：
        //   正式環境的通知有私有金鑰的檢查碼保護，直接採信；否則綠界一限流就全部付款卡住。
        //   測試環境的金鑰是公開的，查不到就不入帳。
        if (credentials.isStage) return { status: 'unconfirmed', order, ...askAgain };
        console.warn('[ecpay] 查詢訂單暫時無法使用，依已驗證的付款結果入帳：', { orderId: order.order_id, source, reason: query.reason });
    } else if (verdict !== 'paid') {
        const outcome = await report(supabase, {
            status: 'unconfirmed',
            order,
            source,
            context: 'ecpay_query_contradiction',
            payload: {
                orderId: order.order_id,
                rowId: order.id,
                merchantTradeNo,
                tradeNo: notifiedTradeNo || null,
                amount,
                queryVerdict: verdict,
                tradeStatus: query.trade?.TradeStatus ?? null,
            },
            text: `⚠️ 刷卡通知與綠界查詢結果不一致，系統未入帳\n訂單 ${order.order_id}（$${amount}）收到付款成功通知，`
                + `但向綠界查詢的交易狀態為「${query.trade?.TradeStatus ?? '未知'}」。\n`
                + '若 30 分鐘後訂單仍未顯示已付款，請到後台訂單按「向綠界核對付款」。',
        });
        return { ...outcome, ...askAgain };
    }

    const queriedTradeNo = verdict === 'paid' && TRADE_NO_FORMAT.test(query.trade.TradeNo || '') ? query.trade.TradeNo : '';
    const tradeNo = queriedTradeNo || notifiedTradeNo;
    if (!tradeNo) {
        const outcome = await reportNotRecorded(supabase, { order, trade, reason: 'missing_trade_no', status: 'unconfirmed' });
        return { ...outcome, ...askAgain };
    }

    return creditOrder({ supabase, credentials, order, merchantTradeNo, tradeNo, source, statusWebhookUrl });
}

/**
 * 直接向綠界查詢這張訂單的交易，確定已付款才入帳（後台人工核對，以及客人重新付款之前）。
 *
 * @param {string} [params.merchantTradeNo] 不傳就用訂單上記錄的最近一次付款嘗試
 * @returns {Promise<{ status: string, order?: object, tradeStatus?: string, reason?: string, amountConfirmed?: boolean }>}
 *   amountConfirmed：交易尚未付款，但綠界上的金額與訂單識別和這張訂單一致
 */
export async function reconcileOrder({ supabase, credentials, order, merchantTradeNo, source = 'reconcile', statusWebhookUrl, deps = {} }) {
    const target = merchantTradeNo || parsePaymentRef(order.payment_ref).merchantTradeNo;
    if (!target || !TRADE_NO_FORMAT.test(target)) return { status: 'no_trade', order };
    if (!tradeBelongsToOrder(target, order)) return { status: 'trade_not_for_order', order };
    if (!isTradeFromEnvironment(target, credentials)) return { status: 'other_environment', order };

    const query = await (deps.queryTrade || queryTrade)(credentials, target, deps.queryOptions);
    if (query.state !== 'ok') return { status: 'unavailable', reason: query.reason, order };

    const verdict = classifyTrade(query.trade, order);
    if (verdict !== 'paid') {
        return {
            status: verdict,
            tradeStatus: String(query.trade.TradeStatus ?? ''),
            order,
            amountConfirmed: Number(query.trade.TradeAmt) === Number(order.total_amount)
                && query.trade.CustomField1 === compactId(order.id),
        };
    }
    if (!TRADE_NO_FORMAT.test(query.trade.TradeNo || '')) return { status: 'unavailable', reason: 'missing_trade_no', order };

    return creditOrder({
        supabase,
        credentials,
        order,
        merchantTradeNo: target,
        tradeNo: query.trade.TradeNo,
        source,
        statusWebhookUrl,
    });
}
