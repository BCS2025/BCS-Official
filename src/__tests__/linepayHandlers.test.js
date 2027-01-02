import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { createFakeSupabase, createFakeResponse } from './helpers/fakeSupabase.js';

const { db, gas } = vi.hoisted(() => ({ db: { current: null }, gas: { mode: 'ok', sent: [] } }));

// linepay.js 使用真正的程式（簽章、逾時、回應判讀都要測到），只把資料庫與登入驗證換掉
vi.mock('@supabase/supabase-js', () => ({
    createClient: () => new Proxy({}, {
        get: (_target, key) => (key === 'auth'
            ? { getUser: async token => (token === 'admin-token' ? { data: { user: { email: 'admin@bcs.tw' } } } : { data: {}, error: { message: 'bad token' } }) }
            : db.current[key]),
    }),
}));
vi.mock('../../api/logistics/_lib/create-order-core.js', () => ({
    tryAutoCreateLogistics: vi.fn(async () => ({ ok: true, skipped: 'test' })),
}));

import confirmHandler from '../../api/linepay/confirm.js';
import refundHandler from '../../api/linepay/refund.js';
import requestHandler from '../../api/linepay/request.js';
import { checkLinePayRequest, isLinePayRejection, notifyGASServer } from '../../api/_lib/linepay.js';
import { tryAutoCreateLogistics } from '../../api/logistics/_lib/create-order-core.js';
import { listRecordedRefunds } from '../lib/orderNotes.js';

const LIVE_BASE = 'https://api-pay.line.me';
const SANDBOX_BASE = 'https://sandbox-api-pay.line.me';
const GAS_URL = 'https://script.google.test/exec';
const SECRET = 'channel-secret-for-unit-test';

const RECEIPT = '11111111-2222-4333-8444-555555555555';
const ORDER_ID = 'ORD-123456';
const TX = '2026123000123456789'; // 19 位數，超過 JavaScript 整數的精確範圍
const TX2 = '2026123000123456790';

let line; // 模擬 LINE Pay：每個端點要怎麼回

function makeOrder(overrides = {}) {
    return {
        id: RECEIPT,
        order_id: ORDER_ID,
        total_amount: 560,
        items: [{ productId: 'p1', productName: '測試商品', quantity: 1, price: 500 }],
        user_info: { shippingMethod: 'store', email: 'buyer@example.com', name: '王小明' },
        coupon_code: null,
        status: 'pending',
        payment_method: 'line_pay',
        payment_status: 'pending',
        payment_ref: null,
        paid_at: null,
        admin_notes: null,
        cancelled_at: null,
        logistics_sub_type: 'UNIMARTC2C',
        cvs_store_brand: 'UNIMARTC2C',
        ...overrides,
    };
}

function seed(overrides = {}) {
    db.current = createFakeSupabase({
        tables: {
            orders: [makeOrder(overrides)],
            products: [{
                id: 'p1', price: 500, sale_price: null, pricing_logic: null, config_schema: [],
                is_active: true, allowed_shipping_methods: ['store', 'pickup'],
            }],
            shipping_methods: [{ id: 'store', price: 60, free_shipping_threshold: 599, is_active: true }],
            notification_failures: [],
        },
    });
}

const order = () => db.current.tables.orders[0];
const problems = context => db.current.tables.notification_failures.filter(row => row.context === context);
const mails = type => gas.sent.filter(payload => payload.type === type);
const lineCalls = kind => line.calls.filter(call => call.kind === kind);

async function run(handler, body, { method = 'POST', headers = {} } = {}) {
    const res = createFakeResponse();
    await handler({ method, body, headers: { host: 'preview.example.test', 'x-forwarded-proto': 'https', ...headers }, query: {} }, res);
    return res;
}
const request = (body = {}) => run(requestHandler, { orderId: ORDER_ID, receipt: RECEIPT, ...body });
const confirm = (body = {}) => run(confirmHandler, { orderId: ORDER_ID, transactionId: TX, ...body });
const refund = (body = {}, headers = { authorization: 'Bearer admin-token' }) =>
    run(refundHandler, { orderId: ORDER_ID, rowId: RECEIPT, ...body }, { headers });

function useEnv({ live = true } = {}) {
    vi.stubEnv('LINE_PAY_CHANNEL_ID', '1234567890');
    vi.stubEnv('LINE_PAY_CHANNEL_SECRET', SECRET);
    vi.stubEnv('LINE_PAY_API_BASE', live ? LIVE_BASE : SANDBOX_BASE);
    vi.stubEnv('VERCEL_ENV', live ? 'production' : 'preview');
}

/** returnCode → LINE Pay 的回應；也可以是 'timeout'、'http500'、'html' */
function lineResponse(outcome, info) {
    if (outcome === 'timeout') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    if (outcome === 'http500') return { ok: false, status: 500, text: async () => 'Internal Server Error' };
    if (outcome === 'html') return { ok: true, status: 200, text: async () => '<html>maintenance</html>' };
    const text = JSON.stringify({ returnCode: outcome, returnMessage: `message ${outcome}`, ...(info ? { info } : {}) })
        // LINE Pay 的交易編號是「數字」，不是字串
        .replace(/"(transactionId|refundTransactionId)":"(\d+)"/g, '"$1":$2');
    return { ok: true, status: 200, text: async () => text };
}

function installFetchStub() {
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        const href = String(url);
        if (href === GAS_URL) {
            const payload = JSON.parse(init.body);
            if (gas.mode === 'down') throw new TypeError('fetch failed');
            if (gas.mode === 'html') return { ok: true, status: 200, text: async () => '<html>找不到網頁</html>' };
            if (gas.mode === 'error') return { ok: true, status: 200, text: async () => '{"status":"error","message":"boom"}' };
            if (gas.mode.startsWith('undelivered:')) {
                const reason = gas.mode.slice('undelivered:'.length);
                return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'undelivered', reason }) };
            }
            gas.sent.push(payload);
            return { ok: true, status: 200, text: async () => '{"status":"success"}' };
        }

        const { origin, pathname } = new URL(href);
        expect(origin).toBe(process.env.LINE_PAY_API_BASE);
        // 簽章：secret + 路徑 + 內容 + nonce（GET 沒有內容）
        const nonce = init.headers['X-LINE-Authorization-Nonce'];
        const expected = crypto.createHmac('sha256', SECRET).update(SECRET + pathname + (init.body ?? '') + nonce).digest('base64');
        expect(init.headers['X-LINE-Authorization']).toBe(expected);
        expect(init.signal).toBeInstanceOf(AbortSignal);

        const kind = pathname.endsWith('/request') ? 'request'
            : pathname.endsWith('/confirm') ? 'confirm'
                : pathname.endsWith('/refund') ? 'refund'
                    : pathname.endsWith('/check') ? 'check' : 'unknown';
        const transactionId = /\/(\d+)\/(?:confirm|refund|check)$/.exec(pathname)?.[1] ?? null;
        line.calls.push({ kind, method: init.method, transactionId, body: init.body ? JSON.parse(init.body) : null });
        if (line.before) await line.before(kind);
        if (kind === 'request') return lineResponse(line.request, { transactionId: line.nextTransactionId, paymentUrl: { web: 'https://pay.line.test/web', app: 'line://pay' } });
        if (kind === 'confirm') return lineResponse(line.confirm, { orderId: ORDER_ID, transactionId });
        if (kind === 'refund') return lineResponse(line.refund, { refundTransactionId: '2026123000999999999' });
        if (kind === 'check') return lineResponse(line.check);
        throw new Error(`unexpected call ${pathname}`);
    }));
}

beforeEach(() => {
    vi.clearAllMocks();
    useEnv();
    vi.stubEnv('VITE_GAS_WEBHOOK_URL', GAS_URL);
    vi.stubEnv('VITE_SUPABASE_URL', 'https://db.example.test');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service');
    vi.stubEnv('VITE_LOGISTICS_STATUS_WEBHOOK_URL', '');
    vi.stubEnv('ADMIN_EMAILS', '');
    gas.mode = 'ok';
    gas.sent = [];
    line = { request: '0000', confirm: '0000', refund: '0000', check: '0110', nextTransactionId: TX, calls: [], before: null };
    seed();
    installFetchStub();
    for (const level of ['error', 'warn', 'log']) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

// ─── request：建立付款 ─────────────────────────────────────────────────────────

describe('request：建立 LINE Pay 付款', () => {
    it('重算金額後建立付款，並把交易編號（19 位數不失真）綁在訂單上', async () => {
        const res = await request();
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ paymentUrl: 'https://pay.line.test/web', appUrl: 'line://pay', transactionId: TX });
        expect(order().payment_ref).toBe(TX);
        expect(lineCalls('request')[0].body).toMatchObject({ amount: 560, currency: 'TWD', orderId: ORDER_ID });
        expect(lineCalls('request')[0].body.redirectUrls.confirmUrl).toBe(`https://www.bcs.tw/store/payment/confirm?orderId=${ORDER_ID}`);
        expect(JSON.stringify(lineCalls('request')[0].body)).not.toContain(RECEIPT); // 訂單憑證不可交給第三方
        expect(res.headers['cache-control']).toContain('no-store');
    });

    it('Sandbox 的交易編號加上測試標記', async () => {
        useEnv({ live: false });
        await request();
        expect(order().payment_ref).toBe(`TEST-${TX}`);
    });

    it('正式站接到 Sandbox → 不開放（測試付款不會真的收錢）', async () => {
        useEnv({ live: false });
        vi.stubEnv('VERCEL_ENV', 'production');
        const res = await request();
        expect(res.statusCode).toBe(503);
        expect(res.body.code).toBe('unavailable');
        expect(line.calls).toHaveLength(0);
    });

    it.each([
        ['沒有訂單憑證', { receipt: undefined }, 400, 'bad_request'],
        ['憑證格式錯誤', { receipt: 'abc' }, 400, 'bad_request'],
        ['憑證不是這張訂單的', { receipt: '99999999-2222-4333-8444-555555555555' }, 404, 'not_found'],
        ['訂單編號不是字串', { orderId: [ORDER_ID] }, 400, 'bad_request'],
    ])('%s → 拒絕，不呼叫 LINE Pay', async (_name, body, status, code) => {
        const res = await request(body);
        expect(res.statusCode).toBe(status);
        expect(res.body.code).toBe(code);
        expect(line.calls).toHaveLength(0);
    });

    it.each([
        ['已付款', { payment_status: 'paid', status: 'paid' }, 409, 'already_paid'],
        ['已退款', { payment_status: 'refunded', status: 'cancelled' }, 409, 'already_paid'],
        ['已取消', { status: 'cancelled' }, 409, 'order_closed'],
        ['不是 LINE Pay 訂單', { payment_method: 'credit_card' }, 400, 'bad_request'],
    ])('%s → 拒絕', async (_name, overrides, status, code) => {
        seed(overrides);
        const res = await request();
        expect(res.statusCode).toBe(status);
        expect(res.body.code).toBe(code);
        expect(lineCalls('request')).toHaveLength(0);
    });

    it('訂單金額被改小 → 拒絕並通知店主', async () => {
        seed({ total_amount: 1 });
        const res = await request();
        expect(res.body.code).toBe('amount_mismatch');
        expect(lineCalls('request')).toHaveLength(0);
        expect(problems('payment_amount_mismatch')).toHaveLength(1);
        expect(mails('system_alert')).toHaveLength(1);
    });

    it('運費算自取、實際卻要求宅配 → 拒絕', async () => {
        seed({ logistics_sub_type: 'TCAT' });
        expect((await request()).body.code).toBe('amount_mismatch');
        expect(problems('payment_amount_mismatch')[0].payload.reason).toBe('shipping_mismatch');
    });

    it('LINE Pay 拒絕建立付款 → 502，不把原始訊息回給前端', async () => {
        line.request = '1106';
        const res = await request();
        expect(res.statusCode).toBe(502);
        expect(res.body.code).toBe('gateway_error');
        expect(res.body.error).toContain('1106');
        expect(res.body.error).not.toContain('message 1106');
        expect(order().payment_ref).toBeNull();
    });

    it('LINE Pay 說這個訂單編號已經有付款紀錄（1172）→ 先前可能已經付款成功，不可引導客人再付，並通知店主一次', async () => {
        line.request = '1172';
        const res = await request();
        expect(res.statusCode).toBe(409);
        expect(res.body.code).toBe('confirming');
        expect(res.body.error).toContain('先不要重複付款');
        expect(order()).toMatchObject({ payment_status: 'pending', payment_ref: null });
        expect(problems('linepay_order_exists')[0].payload).toMatchObject({ orderId: ORDER_ID, rowId: RECEIPT, amount: 560 });
        expect(mails('system_alert')).toHaveLength(1);
        expect(mails('system_alert')[0].message).toContain('LINE Pay 商家後台');
        await request();
        expect(mails('system_alert')).toHaveLength(1);
    });

    it('訂單上的品名和實際計價的商品不同 → 照常付款，並提醒店主一次', async () => {
        db.current.tables.products[0].name = '木質杯墊';
        expect((await request()).statusCode).toBe(200);
        expect(problems('payment_item_mismatch')[0].payload).toMatchObject({ paymentMethod: 'line_pay', items: [{ stated: '測試商品', actual: '木質杯墊' }] });
        await request();
        expect(mails('system_alert')).toHaveLength(1);
    });

    it.each(['timeout', 'http500', 'html'])('LINE Pay 沒有正常回應（%s）→ 502，訂單不變', async (outcome) => {
        line.request = outcome;
        expect((await request()).statusCode).toBe(502);
        expect(order().payment_ref).toBeNull();
    });

    it('建立付款期間訂單被取消 → 不綁定、請客人重新整理', async () => {
        line.before = async (kind) => { if (kind === 'request') order().status = 'cancelled'; };
        const res = await request();
        expect(res.statusCode).toBe(409);
        expect(res.body.code).toBe('order_changed');
        expect(order().payment_ref).toBeNull();
    });
});

describe('request：重新付款前先確認上一次的結果', () => {
    it('上一次其實已經收款（回應沒送到）→ 直接入帳，不再收第二次', async () => {
        seed({ payment_ref: TX2 });
        line.check = '0123';
        const res = await request();
        expect(res.statusCode).toBe(409);
        expect(res.body.code).toBe('already_paid');
        expect(order()).toMatchObject({ payment_status: 'paid', status: 'paid', payment_ref: TX2 });
        expect(mails('payment_confirmed')).toHaveLength(1);
        expect(lineCalls('request')).toHaveLength(0);
    });

    it.each(['0000', '0110', '0121', '0122', '1150'])('上一次沒有收款（%s）→ 可以重新付款，並換成新的交易編號', async (code) => {
        seed({ payment_ref: TX2 });
        line.check = code;
        expect((await request()).statusCode).toBe(200);
        expect(order().payment_ref).toBe(TX);
    });

    it('查不到狀態、但從來沒有送出請款 → 不可能扣到款，可以重新付款', async () => {
        seed({ payment_ref: TX2 });
        line.check = 'timeout';
        expect((await request()).statusCode).toBe(200);
    });

    it('查不到狀態、而且上次請款沒有明確結果 → 請客人等', async () => {
        seed({ payment_ref: TX2 });
        line.confirm = 'timeout';
        line.check = 'timeout';
        expect((await confirm({ transactionId: TX2 })).body.code).toBe('unconfirmed');

        const blocked = await request();
        expect(blocked.statusCode).toBe(409);
        expect(blocked.body.code).toBe('confirming');
        expect(order().payment_ref).toBe(TX2);

        line.check = '0121'; // 之後查得到了：付款要求已過期，沒有收款
        expect((await request()).statusCode).toBe(200);
    });

    it('請款結果不明、LINE Pay 顯示「已驗證但未請款」→ 可能還在處理，一小時內先請客人等', async () => {
        seed({ payment_ref: TX2 });
        line.confirm = 'timeout';
        line.check = '0110';
        expect((await confirm({ transactionId: TX2 })).body.code).toBe('unconfirmed');
        expect((await request()).body.code).toBe('confirming');
        expect(lineCalls('request')).toHaveLength(0);

        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61 * 60 * 1000 });
        expect((await request()).statusCode).toBe(200);
    });

    it('客人又按了一次「重新確認付款」→ 等待時間從最後一次請款重新算起', async () => {
        const start = Date.now();
        vi.useFakeTimers({ toFake: ['Date'], now: start });
        const at = minutes => vi.setSystemTime(start + minutes * 60 * 1000);
        seed({ payment_ref: TX2 });
        line.confirm = 'timeout';
        line.check = '0110';
        await confirm({ transactionId: TX2 });
        at(50);
        await confirm({ transactionId: TX2 });
        at(100); // 距離第一次請款 100 分鐘，但距離最後一次只有 50 分鐘
        expect((await request()).body.code).toBe('confirming');
        expect(problems('linepay_confirm_unknown')).toHaveLength(1);
        at(111);
        expect((await request()).statusCode).toBe(200);
    });

    it('測試環境的舊交易編號不會拿去查正式 LINE Pay', async () => {
        seed({ payment_ref: `TEST-${TX2}` });
        expect((await request()).statusCode).toBe(200);
        expect(lineCalls('check')).toHaveLength(0);
    });
});

// ─── confirm：付款確認（請款）─────────────────────────────────────────────────

describe('confirm：LINE Pay 付款確認', () => {
    beforeEach(() => seed({ payment_ref: TX }));

    it('請款成功 → 入帳、寄付款確認信、建立物流單', async () => {
        const res = await confirm();
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ success: true, orderId: ORDER_ID, transactionId: TX, totalAmount: 560, test: false });
        expect(order()).toMatchObject({ payment_status: 'paid', status: 'paid', payment_ref: TX });
        expect(lineCalls('confirm')[0]).toMatchObject({ transactionId: TX, body: { amount: 560, currency: 'TWD' } });
        expect(mails('payment_confirmed')).toHaveLength(1);
        expect(mails('payment_confirmed')[0]).toMatchObject({ orderId: ORDER_ID, receipt: RECEIPT, transactionId: TX, paymentMethod: 'line_pay' });
        expect(mails('payment_confirmed')[0].test).toBeUndefined();
        expect(tryAutoCreateLogistics).toHaveBeenCalledTimes(1);
    });

    it('Sandbox 付款 → 標示測試、不建立物流單', async () => {
        useEnv({ live: false });
        seed({ payment_ref: `TEST-${TX}` });
        const res = await confirm();
        expect(res.statusCode).toBe(200);
        expect(res.body.test).toBe(true);
        expect(order()).toMatchObject({ payment_status: 'paid', payment_ref: `TEST-${TX}` });
        expect(mails('payment_confirmed')[0]).toMatchObject({ test: true, transactionId: TX });
        expect(tryAutoCreateLogistics).not.toHaveBeenCalled();
        // 重新整理確認頁時也要看得出來是測試交易，不可顯示成一般的付款成功
        expect((await confirm()).body).toMatchObject({ alreadyPaid: true, test: true });
    });

    it.each([
        ['沒有綁定交易編號（跳過金額核對的訂單）', { payment_ref: null }, {}],
        ['交易編號不是這張訂單的', {}, { transactionId: TX2 }],
        ['訂單編號不存在', {}, { orderId: 'ORD-999999' }],
        ['信用卡訂單', { payment_method: 'credit_card' }, {}],
        ['Sandbox 的付款拿到正式站確認', { payment_ref: `TEST-${TX}` }, {}],
    ])('%s → 409，而且完全不請款', async (_name, overrides, body) => {
        seed({ payment_ref: TX, ...overrides });
        const res = await confirm(body);
        expect(res.statusCode).toBe(409);
        expect(res.body.code).toBe('mismatch');
        // 客人可能已經用另一次付款付清了：先請他確認，不可直接叫他重新下單
        expect(res.body.error).toContain('請先確認是否收到付款確認信');
        expect(res.body.error).not.toContain('重新下單');
        expect(line.calls).toHaveLength(0);
        expect(order().payment_status).toBe('pending');
    });

    it.each([['缺少交易編號', { transactionId: undefined }], ['交易編號格式錯誤', { transactionId: '1/../refund' }], ['訂單編號是物件', { orderId: {} }]])(
        '%s → 400', async (_name, body) => {
            expect((await confirm(body)).statusCode).toBe(400);
            expect(line.calls).toHaveLength(0);
        });

    it('已入帳的訂單重新整理確認頁 → 回報已付款，不再請款也不重複寄信', async () => {
        await confirm();
        const again = await confirm();
        expect(again.body).toEqual({ success: true, orderId: ORDER_ID, alreadyPaid: true, totalAmount: 560, test: false });
        expect(lineCalls('confirm')).toHaveLength(1);
        expect(mails('payment_confirmed')).toHaveLength(1);
    });

    it.each([['已退款', { payment_status: 'refunded', status: 'cancelled' }], ['已取消', { status: 'cancelled' }]])('%s → 不請款', async (_name, overrides) => {
        seed({ payment_ref: TX, ...overrides });
        expect((await confirm()).body.code).toBe('order_closed');
        expect(line.calls).toHaveLength(0);
    });

    it('LINE Pay 明確拒絕、狀態也顯示未收款 → 標記失敗，客人可以重新付款', async () => {
        line.confirm = '1110';
        line.check = '0122';
        const res = await confirm();
        expect(res.statusCode).toBe(502);
        expect(res.body.code).toBe('declined');
        expect(res.body.error).toContain('款項沒有扣除');
        expect(order().payment_status).toBe('failed');
        expect((await request()).statusCode).toBe(200);
    });

    it.each(['timeout', 'http500', 'html', '9000', '1198', '1145', '1172', '1901'])('請款沒有明確結果（%s）、但查詢顯示已收款 → 照樣入帳', async (outcome) => {
        line.confirm = outcome;
        line.check = '0123';
        const res = await confirm();
        expect(res.statusCode).toBe(200);
        expect(order().payment_status).toBe('paid');
        expect(mails('payment_confirmed')).toHaveLength(1);
        expect(problems('linepay_confirm_unknown')).toHaveLength(0);
    });

    it.each(['timeout', 'http500', 'html'])('請款與查詢都沒有結果（%s）→ 維持待付款、通知店主，不可說成付款失敗', async (outcome) => {
        line.confirm = outcome;
        line.check = outcome;
        const res = await confirm();
        expect(res.statusCode).toBe(503);
        expect(res.body.code).toBe('unconfirmed');
        expect(res.body.error).toContain('先不要重複付款');
        expect(order().payment_status).toBe('pending');
        expect(problems('linepay_confirm_unknown')).toHaveLength(1);
        expect(mails('system_alert')).toHaveLength(1);

        // 客人按「重新確認付款」：同一件事不重複通知店主；LINE Pay 恢復後正常入帳
        await confirm();
        expect(mails('system_alert')).toHaveLength(1);
        line.check = '0123';
        expect((await confirm()).statusCode).toBe(200);
        expect(order().payment_status).toBe('paid');
        // 已經入帳，不必再留在店主的待辦清單
        expect(problems('linepay_confirm_unknown')).toHaveLength(0);
    });

    it('入帳後只清掉這筆交易的異常紀錄；清不掉也不影響付款', async () => {
        const record = (context, payload) => db.current.tables.notification_failures.push({ id: db.current.tables.notification_failures.length + 1, context, payload });
        const seedRecords = () => {
            db.current.tables.notification_failures.length = 0;
            record('linepay_confirm_unknown', { transactionId: TX });
            record('linepay_paid_not_recorded', { transactionId: TX });
            record('linepay_order_exists', { rowId: order().id });
            record('linepay_confirm_unknown', { transactionId: TX2 });
            record('linepay_order_exists', { rowId: 'another-order' });
            record('linepay_refund_unknown', { transactionId: TX });
        };
        seedRecords();
        await confirm();
        expect(db.current.tables.notification_failures.map(row => row.id)).toEqual([4, 5, 6]);

        seed({ payment_ref: TX });
        seedRecords();
        db.current.failNext('notification_failures', 'delete');
        expect((await confirm()).statusCode).toBe(200);
        expect(order().payment_status).toBe('paid');
        expect(mails('payment_confirmed')).toHaveLength(2);
    });

    it('請款逾時、狀態還停在「已驗證」→ LINE Pay 可能仍在處理，不可標記失敗', async () => {
        line.confirm = 'timeout';
        line.check = '0110';
        expect((await confirm()).body.code).toBe('unconfirmed');
        expect(order().payment_status).toBe('pending');
    });

    it.each(['1145', '1172', '1902'])('LINE Pay 回覆處理中或暫時錯誤（%s）→ 不可標記失敗，否則客人會再付一次', async (outcome) => {
        line.confirm = outcome;
        line.check = '0110';
        expect((await confirm()).body.code).toBe('unconfirmed');
        expect(order().payment_status).toBe('pending');
        expect(problems('linepay_confirm_unknown')).toHaveLength(1);
    });

    it('請款沒有明確結果時資料庫剛好也讀不到 → 仍要留下紀錄並通知店主', async () => {
        line.confirm = 'timeout';
        line.check = 'timeout';
        line.before = async (kind) => { if (kind === 'confirm') db.current.failNext('orders', 'select'); };
        const res = await confirm();
        expect(res.statusCode).toBe(503);
        expect(res.body.code).toBe('unconfirmed');
        expect(problems('linepay_confirm_unknown')).toHaveLength(1);
        expect(mails('system_alert')).toHaveLength(1);
    });

    it('LINE Pay 說「拒絕」但查不到狀態 → 不下結論', async () => {
        line.confirm = '1110';
        line.check = 'timeout';
        expect((await confirm()).body.code).toBe('unconfirmed');
        expect(order().payment_status).toBe('pending');
    });

    it('兩個分頁同時確認、其中一個先入帳 → 兩邊都顯示已付款，只寄一次信', async () => {
        line.confirm = '1198';
        line.before = async (kind) => {
            if (kind === 'confirm') Object.assign(order(), { payment_status: 'paid', status: 'paid', paid_at: '2026-12-30T00:00:00.000Z' });
        };
        const res = await confirm();
        expect(res.body).toMatchObject({ success: true, alreadyPaid: true });
        expect(mails('payment_confirmed')).toHaveLength(0);
    });

    it('請款成功但寫入訂單失敗 → 客人看到成功、店主收到通知', async () => {
        for (let i = 0; i < 3; i += 1) db.current.failNext('orders', 'update');
        const res = await confirm();
        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
        expect(order().payment_status).toBe('pending');
        expect(problems('linepay_paid_not_recorded')[0].payload).toMatchObject({ transactionId: TX, amount: 560 });
        expect(mails('system_alert')[0].message).toContain('請勿要求客人重新付款');
    });

    it('資料庫只是暫時出錯 → 自動再試，照常入帳', async () => {
        db.current.failNext('orders', 'update');
        await confirm();
        expect(order().payment_status).toBe('paid');
        expect(problems('linepay_paid_not_recorded')).toHaveLength(0);
        expect(mails('payment_confirmed')).toHaveLength(1);
    });

    it('寫入成功但資料庫回應遺失 → 仍算成功，信只寄一次', async () => {
        db.current.loseAckNext('orders', 'update');
        await confirm();
        expect(order().payment_status).toBe('paid');
        expect(problems('linepay_paid_not_recorded')).toHaveLength(0);
        expect(mails('payment_confirmed')).toHaveLength(1);
    });

    it('請款期間店主取消了訂單 → 記錄款項並提醒退款，不出貨、不寄付款成功信', async () => {
        line.before = async (kind) => { if (kind === 'confirm') order().status = 'cancelled'; };
        expect((await confirm()).statusCode).toBe(200);
        expect(order()).toMatchObject({ payment_status: 'paid', status: 'cancelled', payment_ref: TX });
        expect(problems('linepay_paid_after_closed')).toHaveLength(1);
        expect(mails('payment_confirmed')).toHaveLength(0);
        expect(tryAutoCreateLogistics).not.toHaveBeenCalled();
    });

    it('請款期間訂單已由另一筆 LINE Pay 付款入帳 → 視為重複付款', async () => {
        line.before = async (kind) => {
            if (kind === 'confirm') Object.assign(order(), { payment_status: 'paid', status: 'paid', payment_ref: TX2 });
        };
        await confirm();
        expect(order().payment_ref).toBe(TX2);
        expect(problems('linepay_paid_not_recorded')[0].payload).toMatchObject({ transactionId: TX, existingRef: TX2 });
        expect(mails('system_alert')[0].message).toContain('重複付款');
    });

    it('讀不到訂單 → 500 且代碼為「還不確定」，不外洩內部訊息', async () => {
        db.current.failNext('orders', 'select', { message: 'relation "orders" does not exist' });
        const res = await confirm();
        expect(res.statusCode).toBe(500);
        expect(res.body.code).toBe('unconfirmed');
        expect(JSON.stringify(res.body)).not.toContain('relation');
    });
});

// ─── refund：退款 ─────────────────────────────────────────────────────────────

describe('refund：LINE Pay 退款（真的會退錢）', () => {
    const PAID = { payment_status: 'paid', status: 'paid', payment_ref: TX, paid_at: '2026-12-30T00:00:00.000Z' };
    beforeEach(() => seed(PAID));

    it.each([['沒有登入', {}], ['登入無效', { authorization: 'Bearer nope' }]])('%s → 401', async (_name, headers) => {
        expect((await refund({}, headers)).statusCode).toBe(401);
        expect(line.calls).toHaveLength(0);
        expect(order().payment_status).toBe('paid');
    });

    it('全額退款：先把訂單標記為退款再呼叫 LINE Pay，成功後留紀錄並通知客人', async () => {
        let statusWhenCalled = null;
        line.before = async (kind) => { if (kind === 'refund') statusWhenCalled = order().payment_status; };
        const res = await refund();
        expect(res.body).toEqual({ ok: true, refundAmount: 560, isFull: true, refundTransactionId: '2026123000999999999' });
        expect(statusWhenCalled).toBe('refunded');
        expect(lineCalls('refund')[0]).toMatchObject({ transactionId: TX, body: {} }); // 不帶金額＝全額
        expect(order()).toMatchObject({ payment_status: 'refunded', status: 'cancelled' });
        expect(order().cancelled_at).toBeTruthy();
        expect(order().admin_notes).toMatch(/admin@bcs\.tw 執行 LINE Pay 全額退款 \$560\n✅ LINE Pay 退款完成（退款交易編號 2026123000999999999）/);
        expect(listRecordedRefunds(order().admin_notes)).toEqual([560]);
        expect(mails('payment_refunded')[0]).toMatchObject({ receipt: RECEIPT, refundAmount: 560, isFull: true, paymentMethod: 'line_pay' });
    });

    it('部分退款：帶金額、訂單不取消、保留原本的備註', async () => {
        seed({ ...PAID, admin_notes: '客人來電' });
        const res = await refund({ refundAmount: '100' });
        expect(res.body).toMatchObject({ refundAmount: 100, isFull: false });
        expect(lineCalls('refund')[0].body).toEqual({ refundAmount: 100 });
        expect(order()).toMatchObject({ payment_status: 'partial_refunded', status: 'paid' });
        expect(order().admin_notes.startsWith('客人來電\n')).toBe(true);
    });

    it('連點兩次部分退款 → 只退一次', async () => {
        const [a, b] = await Promise.all([refund({ refundAmount: 100 }), refund({ refundAmount: 100 })]);
        expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
        expect(lineCalls('refund')).toHaveLength(1);
        expect(mails('payment_refunded')).toHaveLength(1);
    });

    it.each([0, -1, 1.5, 'abc', '1e3', true, [5]])('金額 %j 不正確 → 拒絕，絕不當成全額退款', async (refundAmount) => {
        expect((await refund({ refundAmount })).statusCode).toBe(400);
        expect(line.calls).toHaveLength(0);
        expect(order().payment_status).toBe('paid');
    });

    it.each([
        ['金額超過訂單', {}, { refundAmount: 561 }, 400],
        ['沒有帶訂單列 id', {}, { rowId: undefined }, 400],
        ['訂單編號與訂單列對不上', {}, { orderId: 'ORD-999999' }, 404],
        ['信用卡訂單', { payment_method: 'credit_card' }, {}, 400],
        ['尚未付款', { payment_status: 'pending' }, {}, 409],
        ['已退款', { payment_status: 'refunded' }, {}, 409],
        ['測試環境的付款', { payment_ref: `TEST-${TX}` }, {}, 409],
        ['沒有交易編號', { payment_ref: null }, {}, 400],
    ])('%s → 拒絕，不呼叫 LINE Pay', async (_name, overrides, body, status) => {
        seed({ ...PAID, ...overrides });
        expect((await refund(body)).statusCode).toBe(status);
        expect(line.calls).toHaveLength(0);
    });

    it('LINE Pay 明確拒絕 → 訂單還原成原本的狀態，並留下原因', async () => {
        line.refund = '1163';
        const res = await refund();
        expect(res.statusCode).toBe(502);
        expect(res.body.code).toBe('declined');
        expect(order()).toMatchObject({ payment_status: 'paid', status: 'paid', cancelled_at: null });
        expect(order().admin_notes).toContain('1163');
        expect(mails('payment_refunded')).toHaveLength(0);
        // 排除原因後可以再操作一次
        line.refund = '0000';
        expect((await refund()).statusCode).toBe(200);
    });

    it('LINE Pay 拒絕、訂單又改不回來 → 通知店主', async () => {
        line.refund = '1163';
        line.before = async (kind) => { if (kind === 'refund') db.current.failNext('orders', 'update'); };
        const res = await refund();
        expect(res.body.code).toBe('declined');
        expect(problems('linepay_refund_unknown')[0].payload.reason).toBe('revert_failed');
        expect(mails('system_alert')).toHaveLength(1);
        expect(order().admin_notes).toMatch(/執行 LINE Pay 全額退款 \$560\n⚠️ LINE Pay 退款失敗（代碼 1163.*），款項沒有退給客人/);
    });

    it.each(['timeout', 'http500', 'html', '9000', '1999'])('沒有明確結果（%s）→ 維持已退款、通知店主確認，不可直接再退一次', async (outcome) => {
        line.refund = outcome;
        const res = await refund({ refundAmount: 100 });
        expect(res.statusCode).toBe(502);
        expect(res.body.code).toBe('unconfirmed');
        expect(res.body.error).toContain('不要在這裡再退一次');
        expect(order().payment_status).toBe('partial_refunded');
        expect(problems('linepay_refund_unknown')).toHaveLength(1);
        expect(mails('payment_refunded')).toHaveLength(0);
        // 訂單備註也要看得出這筆退款還沒確認，日後翻看才不會當成已經退成功
        expect(order().admin_notes).toMatch(/執行 LINE Pay 部分退款 \$100\n⚠️ 上一筆退款沒有收到 LINE Pay 的明確結果/);
        expect(listRecordedRefunds(order().admin_notes)).toEqual([100]);

        line.refund = '0000';
        expect((await refund({ refundAmount: 100 })).statusCode).toBe(409);
        expect(lineCalls('refund')).toHaveLength(1);
    });

    it('LINE Pay 回報先前已退款（1165）→ 標記退款，不再寄信', async () => {
        line.refund = '1165';
        const res = await refund();
        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({ ok: true, alreadyRefunded: true });
        expect(order().payment_status).toBe('refunded');
        expect(mails('payment_refunded')).toHaveLength(0);
    });

    it('資料庫出錯而無法先標記訂單 → 不呼叫 LINE Pay，並通知店主', async () => {
        db.current.failNext('orders', 'update');
        const res = await refund();
        expect(res.statusCode).toBe(500);
        expect(lineCalls('refund')).toHaveLength(0);
        expect(problems('linepay_refund_unknown')[0].payload.reason).toBe('reserve_failed');
    });

    it('退款期間店主改了備註 → 不覆蓋', async () => {
        line.before = async (kind) => { if (kind === 'refund') order().admin_notes = '店主剛寫的備註'; };
        expect((await refund()).statusCode).toBe(200);
        expect(order().admin_notes).toBe('店主剛寫的備註');
    });
});

// ─── 共用函式 ─────────────────────────────────────────────────────────────────

describe('LINE Pay 回應判讀', () => {
    it('暫時錯誤與「重複呼叫」不可當成明確拒絕', () => {
        for (const returnCode of ['1145', '1152', '1172', '1198', '1199', '1900', '1901', '1902', '1909', '1999', '9000', '', undefined, 'abcd']) {
            expect(isLinePayRejection({ httpStatus: 200, data: { returnCode } }), String(returnCode)).toBe(false);
        }
        for (const returnCode of ['1110', '1142', '1150']) expect(isLinePayRejection({ httpStatus: 200, data: { returnCode } }), returnCode).toBe(true);
        expect(isLinePayRejection({ httpStatus: 500, data: { returnCode: '1110' } })).toBe(false);
        expect(isLinePayRejection({ httpStatus: 0, data: {} })).toBe(false);
    });

    it('查詢付款狀態用 GET，看不懂的回應一律是 unknown', async () => {
        line.check = '0123';
        expect(await checkLinePayRequest(TX)).toBe('captured');
        expect(lineCalls('check')[0]).toMatchObject({ method: 'GET', transactionId: TX, body: null });
        for (const outcome of ['timeout', 'http500', 'html', '1104', '9999']) {
            line.check = outcome;
            expect(await checkLinePayRequest(TX), outcome).toBe('unknown');
        }
    });
});

describe('notifyGASServer：通知有沒有真的送出', () => {
    const payload = { type: 'payment_confirmed', orderId: ORDER_ID };

    it('腳本回覆 success 才算送達', async () => {
        expect(await notifyGASServer(payload, 'payment_confirm')).toMatchObject({ ok: true });
        expect(problems('payment_confirm')).toHaveLength(0);
    });

    it.each([['down', 'network_error'], ['html', 'unexpected_response'], ['error', 'script_error']])(
        '通知服務異常（%s）→ 寫進後台的通知失敗紀錄', async (mode, reason) => {
            gas.mode = mode;
            expect(await notifyGASServer(payload, 'payment_confirm')).toMatchObject({ ok: false, reason });
            expect(problems('payment_confirm')[0].payload).toMatchObject({ orderId: ORDER_ID, failureReason: reason });
        });

    it.each([
        ['unverified', 'unverified'], ['mail_failed', 'mail_failed'], ['owner_alert_failed', 'owner_alert_failed'],
        ['something_new', 'unexpected_response'], ['__proto__', 'unexpected_response'],
    ])('腳本回覆沒有送達（%s）→ 照實記錄原因', async (reported, reason) => {
        gas.mode = `undelivered:${reported}`;
        expect(await notifyGASServer(payload, 'payment_confirm')).toMatchObject({ ok: false, reason });
        expect(problems('payment_confirm')[0].payload.failureReason).toBe(reason);
    });

    it('系統提醒被暫停推送時：回報沒有送達，但不重複記錄（異常本身已另有紀錄）', async () => {
        gas.mode = 'undelivered:throttled';
        expect(await notifyGASServer({ type: 'system_alert', message: 'x' }, 'ecpay_duplicate_payment_alert')).toMatchObject({ ok: false, reason: 'throttled' });
        expect(db.current.tables.notification_failures).toEqual([]);
    });

    it('正式站忘了設定網址也要留下紀錄；測試部署則略過', async () => {
        vi.stubEnv('VITE_GAS_WEBHOOK_URL', '');
        expect((await notifyGASServer(payload, 'payment_confirm')).ok).toBe(false);
        expect(problems('payment_confirm')[0].payload.failureReason).toBe('no_webhook_url');

        seed();
        vi.stubEnv('VERCEL_ENV', 'preview');
        await notifyGASServer(payload, 'payment_confirm');
        expect(problems('payment_confirm')).toHaveLength(0);
    });
});
