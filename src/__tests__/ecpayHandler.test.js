import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createFakeSupabase, createFakeResponse } from './helpers/fakeSupabase.js';

vi.mock('../../api/_lib/linepay.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getSupabaseAdmin: vi.fn(),
    notifyGASServer: vi.fn(async () => ({ ok: true })),
    assertAdmin: vi.fn(),
}));
vi.mock('../../api/logistics/_lib/create-order-core.js', () => ({
    tryAutoCreateLogistics: vi.fn(async () => ({ ok: true, skipped: 'test' })),
}));

import handler from '../../api/ecpay.js';
import { assertAdmin, getSupabaseAdmin, notifyGASServer } from '../../api/_lib/linepay.js';
import { tryAutoCreateLogistics } from '../../api/logistics/_lib/create-order-core.js';
import { compactId, signFields } from '../../api/_lib/ecpay-payment.js';

// 綠界官方公開的測試特店（任何人都查得到，不是正式金鑰）
const STAGE = { merchantId: '3002607', hashKey: 'pwFHCqoQZGmho4w6', hashIv: 'EkRm7iFT261dpevs' };
const STAGE_BASE = 'https://payment-stage.ecpay.com.tw';
const LIVE = { merchantId: '1234567', hashKey: 'LiveKeyForUnitTest', hashIv: 'LiveIvForUnitTest' };
const LIVE_BASE = 'https://payment.ecpay.com.tw';

const RECEIPT = '11111111-2222-4333-8444-555555555555';
const ORDER_ID = 'ORD-123456';
const TRADE_NO = '2612290000000001';

let db;
let active; // 目前測試使用的綠界金鑰
let queryMode; // 模擬綠界「查詢訂單」的回應（unpaid、paid…，或 status:<狀態代碼>）

function useEnv(credentials, baseUrl, vercelEnv, enabled = 'true') {
    active = credentials;
    vi.stubEnv('ECPAY_PAYMENT_ENABLED', enabled);
    vi.stubEnv('ECPAY_PAYMENT_MERCHANT_ID', credentials.merchantId);
    vi.stubEnv('ECPAY_PAYMENT_HASH_KEY', credentials.hashKey);
    vi.stubEnv('ECPAY_PAYMENT_HASH_IV', credentials.hashIv);
    vi.stubEnv('ECPAY_PAYMENT_BASE_URL', baseUrl);
    vi.stubEnv('ECPAY_PAYMENT_CALLBACK_BASE_URL', '');
    vi.stubEnv('VERCEL_ENV', vercelEnv);
}

function makeOrder(overrides = {}) {
    return {
        id: RECEIPT,
        order_id: ORDER_ID,
        total_amount: 560,
        items: [{ productId: 'p1', productName: '測試商品', quantity: 1, price: 500 }],
        user_info: { shippingMethod: 'store', email: 'buyer@example.com', name: '王小明' },
        coupon_code: null,
        status: 'pending',
        payment_method: 'credit_card',
        payment_status: 'pending',
        payment_ref: null,
        paid_at: null,
        ...overrides,
    };
}

function seed(orderOverrides = {}, extraTables = {}) {
    db = createFakeSupabase({
        tables: {
            orders: [makeOrder(orderOverrides)],
            products: [{
                id: 'p1', price: 500, sale_price: null, pricing_logic: null, config_schema: [],
                is_active: true, allowed_shipping_methods: ['store', 'post', 'pickup'],
            }],
            shipping_methods: [
                { id: 'store', price: 60, free_shipping_threshold: 599, is_active: true },
                { id: 'pickup', price: 0, free_shipping_threshold: null, is_active: true },
            ],
            notification_failures: [],
            ...extraTables,
        },
        rpc: { validate_coupon: () => ({ valid: false, reason: '無效或已過期的優惠碼' }) },
    });
    getSupabaseAdmin.mockReturnValue(db);
    return db;
}

async function call(action, { method = 'POST', body, headers = {} } = {}) {
    const req = {
        method,
        query: { action },
        url: `/api/ecpay?action=${action}`,
        headers: { host: 'preview.example.test', 'x-forwarded-proto': 'https', ...headers },
        body,
    };
    const res = createFakeResponse();
    await handler(req, res);
    return res;
}

const order = () => db.tables.orders[0];
const alerts = () => notifyGASServer.mock.calls.filter(([payload]) => payload.type === 'system_alert');
const confirmations = () => notifyGASServer.mock.calls.filter(([payload]) => payload.type === 'payment_confirmed');
const problems = context => db.tables.notification_failures.filter(row => row.context === context);

/** 把現在時間往後推（只影響 Date，不影響計時器）。重新付款的規則看的是「上一次嘗試是多久以前」 */
function later(ms) {
    const target = Date.now() + ms;
    if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(target);
}
const MINUTE = 60 * 1000;
const checkout = () => call('checkout', { body: { orderId: ORDER_ID, receipt: RECEIPT } });

/** 先走一次 checkout，取得伺服器產生的交易編號 */
async function startPayment() {
    // 重新付款時伺服器會先向綠界查上一次嘗試的結果；這個輔助函式一律模擬「上一次還沒付款」
    const modeBefore = queryMode;
    queryMode = 'unpaid';
    const res = await call('checkout', { body: { orderId: ORDER_ID, receipt: RECEIPT } });
    queryMode = modeBefore;
    expect(res.statusCode).toBe(200);
    return res.body.fields.MerchantTradeNo;
}

/** 組出一則「綠界簽過章」的付款結果通知 */
function notification(merchantTradeNo, overrides = {}, credentials = active) {
    const fields = {
        MerchantID: credentials.merchantId,
        MerchantTradeNo: merchantTradeNo,
        StoreID: '',
        RtnCode: '1',
        RtnMsg: '交易成功',
        TradeNo: TRADE_NO,
        TradeAmt: '560',
        PaymentDate: '2026/12/29 12:00:00',
        PaymentType: 'Credit_CreditCard',
        PaymentTypeChargeFee: '15',
        TradeDate: '2026/12/29 11:59:00',
        SimulatePaid: '0',
        CustomField1: compactId(RECEIPT),
        CustomField2: '',
        CustomField3: '',
        CustomField4: '',
        ...overrides,
    };
    fields.CheckMacValue = signFields(fields, credentials);
    return fields;
}

/** 模擬綠界 QueryTradeInfo：回傳未經 URL 編碼的 k=v&k=v 文字（與實測相同） */
function installQueryStub() {
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        expect(String(url)).toMatch(/\/Cashier\/QueryTradeInfo\/V5$/);
        if (queryMode === 'down') throw new Error('network down');
        if (queryMode === 'http403') return { ok: false, status: 403, text: async () => 'Forbidden' };
        const merchantTradeNo = new URLSearchParams(init.body).get('MerchantTradeNo');
        const found = queryMode !== 'notfound';
        const trade = {
            CustomField1: found ? compactId(RECEIPT) : '',
            CustomField2: '', CustomField3: '', CustomField4: '',
            HandlingCharge: '0',
            ItemName: found ? `販創所商品 1 件 訂單 ${ORDER_ID}` : '',
            MerchantID: active.merchantId,
            MerchantTradeNo: merchantTradeNo,
            PaymentDate: queryMode === 'paid' ? '2026/12/29 12:00:00' : '',
            PaymentType: queryMode === 'paid' ? 'Credit_CreditCard' : '',
            PaymentTypeChargeFee: '0',
            StoreID: '',
            TradeAmt: queryMode === 'wrong_amount' ? '1' : found ? '560' : '0',
            TradeDate: found ? '2026/12/29 11:59:00' : '',
            TradeNo: found ? TRADE_NO : '',
            TradeStatus: queryMode.startsWith('status:') ? queryMode.slice('status:'.length)
                : queryMode === 'notfound' ? '10200047' : queryMode === 'unpaid' ? '0' : '1',
        };
        trade.CheckMacValue = signFields(trade, active);
        const text = Object.entries(trade).map(([key, value]) => `${key}=${value}`).join('&');
        return { ok: true, status: 200, text: async () => text };
    }));
}

beforeEach(() => {
    vi.clearAllMocks();
    useEnv(STAGE, STAGE_BASE, 'preview');
    vi.stubEnv('LINE_PAY_CHANNEL_ID', '');
    vi.stubEnv('LINE_PAY_CHANNEL_SECRET', '');
    vi.stubEnv('VITE_LOGISTICS_STATUS_WEBHOOK_URL', '');
    queryMode = 'paid';
    installQueryStub();
    seed();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('路由', () => {
    it('未知的 action 回 404，方法不對回 405', async () => {
        expect((await call('nope')).statusCode).toBe(404);
        expect((await call('__proto__')).statusCode).toBe(404);
        const res = await call('checkout', { method: 'GET' });
        expect(res.statusCode).toBe(405);
        expect(res.headers.allow).toBe('POST');
    });

    it('所有回應都禁止快取', async () => {
        const res = await call('config', { method: 'GET' });
        expect(res.headers['cache-control']).toContain('no-store');
    });
});

describe('config：哪些線上付款開放', () => {
    it('測試部署＋測試金鑰 → 信用卡開放且標示為測試', async () => {
        const res = await call('config', { method: 'GET' });
        expect(res.body.creditCard).toEqual({ enabled: true, test: true });
    });

    it('開關沒開 → 關閉', async () => {
        useEnv(STAGE, STAGE_BASE, 'preview', 'false');
        expect((await call('config', { method: 'GET' })).body.creditCard.enabled).toBe(false);
    });

    it('正式站接到測試環境 → 關閉（測試卡號可以免費「付款」）', async () => {
        useEnv(STAGE, STAGE_BASE, 'production');
        expect((await call('config', { method: 'GET' })).body.creditCard.enabled).toBe(false);
    });

    it('正式站用公開測試特店 → 關閉', async () => {
        useEnv(STAGE, LIVE_BASE, 'production');
        expect((await call('config', { method: 'GET' })).body.creditCard.enabled).toBe(false);
    });

    it('測試部署不可接正式金流', async () => {
        useEnv(LIVE, LIVE_BASE, 'preview');
        expect((await call('config', { method: 'GET' })).body.creditCard.enabled).toBe(false);
    });

    it('網址不是綠界的兩個官方網址 → 關閉', async () => {
        useEnv(STAGE, 'https://payment-stage.ecpay.com.tw.evil.example', 'preview');
        expect((await call('config', { method: 'GET' })).body.creditCard.enabled).toBe(false);
    });

    it('正式站＋正式金鑰 → 開放且非測試', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        expect((await call('config', { method: 'GET' })).body.creditCard).toEqual({ enabled: true, test: false });
    });

    it('LINE Pay：正式站仍是 Sandbox 設定時回報未開放', async () => {
        vi.stubEnv('LINE_PAY_CHANNEL_ID', 'id');
        vi.stubEnv('LINE_PAY_CHANNEL_SECRET', 'secret');
        vi.stubEnv('LINE_PAY_API_BASE', '');
        expect((await call('config', { method: 'GET' })).body.linePay).toEqual({ enabled: true, test: true });

        useEnv(LIVE, LIVE_BASE, 'production');
        expect((await call('config', { method: 'GET' })).body.linePay.enabled).toBe(false);

        vi.stubEnv('LINE_PAY_API_BASE', 'https://api-pay.line.me');
        expect((await call('config', { method: 'GET' })).body.linePay).toEqual({ enabled: true, test: false });
    });
});

describe('checkout：建立付款', () => {
    it('回傳送往綠界的已簽章欄位，並把交易編號記在訂單上', async () => {
        const res = await call('checkout', { body: { orderId: ORDER_ID, receipt: RECEIPT } });
        expect(res.statusCode).toBe(200);
        expect(res.body.action).toBe(`${STAGE_BASE}/Cashier/AioCheckOut/V5`);
        expect(res.body.test).toBe(true);

        const { fields } = res.body;
        expect(fields.MerchantTradeNo).toMatch(/^BT123456[A-Z0-9]{12}$/);
        expect(fields.TotalAmount).toBe('560');
        expect(fields.ChoosePayment).toBe('Credit');
        expect(fields.EncryptType).toBe('1');
        expect(fields.CustomField1).toBe(compactId(RECEIPT));
        expect(fields.MerchantTradeDate).toMatch(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/);
        expect(fields.CheckMacValue).toBe(signFields(fields, STAGE));
        expect(new Set([fields.ReturnURL, fields.OrderResultURL, fields.ClientBackURL]).size).toBe(3);
        expect(fields.ReturnURL).toBe('https://preview.example.test/api/ecpay?action=notify');
        expect(fields).not.toHaveProperty('NeedExtraPaidInfo');
        expect(order().payment_ref).toBe(fields.MerchantTradeNo);
    });

    it('簽章欄位不含任何顧客可控制的文字（商品名稱、姓名）', async () => {
        seed({
            items: [{ productId: 'p1', productName: 'x&RtnCode=1&SimulatePaid=0', quantity: 1, price: 500 }],
            user_info: { shippingMethod: 'store', name: 'a&TradeAmt=1' },
        });
        const { fields } = (await call('checkout', { body: { orderId: ORDER_ID, receipt: RECEIPT } })).body;
        for (const value of Object.values(fields)) {
            expect(value).not.toContain('&');
            expect(value).not.toContain('RtnCode');
        }
        expect(fields.ItemName).toBe(`販創所商品 1 件 訂單 ${ORDER_ID}`);
    });

    it('每次付款嘗試都換新的交易編號', async () => {
        queryMode = 'unpaid';
        const first = await startPayment();
        const second = await startPayment();
        expect(second).not.toBe(first);
        expect(order().payment_ref).toBe(second);
    });

    it('第一次付款不向綠界查詢；重新付款前會先查上一次的結果', async () => {
        await startPayment();
        expect(fetch).not.toHaveBeenCalled();
        later(MINUTE);
        await startPayment();
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('連點付款按鈕不會每次都去查綠界（查太多次會被停權 30 分鐘）', async () => {
        await startPayment();
        for (let i = 0; i < 5; i += 1) await startPayment();
        expect(fetch).not.toHaveBeenCalled();
    });

    it('重新付款時發現上一次其實已刷卡成功 → 直接入帳，不再開新的付款（避免重複扣款）', async () => {
        const first = await startPayment();
        later(MINUTE);
        queryMode = 'paid';
        const res = await checkout();

        expect(res.statusCode).toBe(409);
        expect(res.body.code).toBe('already_paid');
        expect(order()).toMatchObject({ payment_status: 'paid', status: 'paid', payment_ref: `${first}/${TRADE_NO}` });
        expect(confirmations()).toHaveLength(1);
    });

    it.each(['notfound', 'unpaid'])('上一次付款沒有完成（%s）→ 可以重新付款', async (mode) => {
        const first = await startPayment();
        later(MINUTE);
        queryMode = mode;
        const res = await checkout();
        expect(res.statusCode).toBe(200);
        expect(res.body.fields.MerchantTradeNo).not.toBe(first);
        expect(order().payment_status).toBe('pending');
    });

    it.each(['down', 'http403', 'status:10200050'])('上一次的結果查不到或看不懂（%s）→ 先請客人等，10 分鐘後才放行', async (mode) => {
        const first = await startPayment();
        later(MINUTE);
        queryMode = mode;
        const blocked = await checkout();
        expect(blocked.statusCode).toBe(409);
        expect(blocked.body.code).toBe('confirming');
        expect(blocked.body.error).toContain('先不要重複付款');
        expect(order().payment_ref).toBe(first);

        later(10 * MINUTE);
        expect((await checkout()).statusCode).toBe(200);
    });

    it('上一次已明確失敗時，查不到也可以立刻重新付款', async () => {
        const mtn = await startPayment();
        await call('notify', { body: notification(mtn, { RtnCode: '10100058' }) });
        expect(order().payment_status).toBe('failed');
        later(MINUTE);
        queryMode = 'down';
        expect((await checkout()).statusCode).toBe(200);
    });

    it('上一次刷卡「結果待確認」→ 一天內不可再付，之後才放行', async () => {
        const mtn = await startPayment();
        await call('notify', { body: notification(mtn, { RtnCode: '10300066' }) });
        queryMode = 'unpaid';
        later(60 * MINUTE);
        expect((await checkout()).body.code).toBe('confirming');
        later(23 * 60 * MINUTE);
        expect((await checkout()).statusCode).toBe(200);
    });

    it('訂單上的品名和實際計價的商品不同 → 照常付款，並提醒店主一次', async () => {
        db.tables.products[0].name = '木質杯墊';
        expect((await checkout()).statusCode).toBe(200);
        expect(problems('payment_item_mismatch')[0].payload).toMatchObject({
            orderId: ORDER_ID, rowId: RECEIPT, items: [{ stated: '測試商品', actual: '木質杯墊' }],
        });
        expect(alerts()).toHaveLength(1);
        expect(alerts()[0][0].message).toContain('木質杯墊');
        await checkout();
        expect(alerts()).toHaveLength(1);
    });

    it('品名相同 → 不提醒', async () => {
        db.tables.products[0].name = '測試商品';
        await checkout();
        expect(problems('payment_item_mismatch')).toHaveLength(0);
    });

    it('下單後優惠或運費調整 → 已核對過金額的訂單仍可重新付款；但金額被改過的不行', async () => {
        await startPayment();
        db.tables.shipping_methods[0].price = 80; // 重算會變成 580
        later(MINUTE);
        queryMode = 'unpaid';
        const retry = await checkout();
        expect(retry.statusCode).toBe(200);
        expect(retry.body.fields.TotalAmount).toBe('560');

        // 綠界上的交易金額是 560；訂單金額若事後變成別的數字，就要重新核對
        order().total_amount = 100;
        later(MINUTE);
        expect((await checkout()).body.code).toBe('amount_mismatch');
    });

    it('訂單只有測試環境的付款嘗試時，正式站不會拿測試編號去查正式綠界', async () => {
        await startPayment();
        useEnv(LIVE, LIVE_BASE, 'production');
        later(MINUTE);
        expect((await checkout()).statusCode).toBe(200);
        expect(fetch).not.toHaveBeenCalled();
    });

    it('上一次刷卡在綠界已付款但金額不符 → 暫停重新付款並通知店主', async () => {
        const first = await startPayment();
        later(MINUTE);
        queryMode = 'wrong_amount';
        const res = await checkout();

        expect(res.statusCode).toBe(409);
        expect(res.body.code).toBe('needs_review');
        expect(order()).toMatchObject({ payment_status: 'pending', payment_ref: first });
        expect(problems('ecpay_amount_mismatch')).toHaveLength(1);
        expect(alerts()).toHaveLength(1);
    });

    it('訂單金額被改小 → 拒絕刷卡並通知店主（只通知一次）', async () => {
        seed({ total_amount: 1 });
        const res = await call('checkout', { body: { orderId: ORDER_ID, receipt: RECEIPT } });
        expect(res.statusCode).toBe(409);
        expect(res.body.code).toBe('amount_mismatch');
        expect(order().payment_ref).toBeNull();
        expect(problems('payment_amount_mismatch')).toHaveLength(1);
        expect(alerts()).toHaveLength(1);

        await call('checkout', { body: { orderId: ORDER_ID, receipt: RECEIPT } });
        expect(alerts()).toHaveLength(1);
    });

    it('運費算自取、實際卻要求宅配 → 拒絕付款', async () => {
        seed({ total_amount: 500, user_info: { shippingMethod: 'pickup' }, logistics_sub_type: 'TCAT' });
        const res = await checkout();
        expect(res.body.code).toBe('amount_mismatch');
        expect(problems('payment_amount_mismatch')[0].payload.reason).toBe('shipping_mismatch');
    });

    it('品項單價被改掉但總額看似合理 → 仍以資料庫售價為準', async () => {
        seed({ items: [{ productId: 'p1', quantity: 3, price: 500 }], total_amount: 560 });
        const res = await call('checkout', { body: { orderId: ORDER_ID, receipt: RECEIPT } });
        expect(res.statusCode).toBe(409);
    });

    it.each([
        ['查詢憑證不符', { orderId: ORDER_ID, receipt: '99999999-2222-4333-8444-555555555555' }, 404],
        ['訂單編號格式錯誤', { orderId: 'ORD-1', receipt: RECEIPT }, 400],
        ['憑證格式錯誤', { orderId: ORDER_ID, receipt: 'abc' }, 400],
        ['沒有內容', undefined, 400],
    ])('%s → 拒絕', async (_name, body, status) => {
        expect((await call('checkout', { body })).statusCode).toBe(status);
    });

    it.each([
        ['不是信用卡訂單', { payment_method: 'bank_transfer' }, 404],
        ['已付款', { payment_status: 'paid', status: 'paid' }, 409],
        ['已退款', { payment_status: 'refunded', status: 'cancelled' }, 409],
        ['已取消', { status: 'cancelled' }, 409],
    ])('%s → 拒絕', async (_name, overrides, status) => {
        seed(overrides);
        expect((await call('checkout', { body: { orderId: ORDER_ID, receipt: RECEIPT } })).statusCode).toBe(status);
    });

    it('刷卡未開放時回 503', async () => {
        useEnv(STAGE, STAGE_BASE, 'preview', 'false');
        expect((await call('checkout', { body: { orderId: ORDER_ID, receipt: RECEIPT } })).statusCode).toBe(503);
    });

    it('正式站的導回網址固定為 www.bcs.tw，不受 Host header 影響', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const res = await call('checkout', {
            body: { orderId: ORDER_ID, receipt: RECEIPT },
            headers: { host: 'evil.example', 'x-forwarded-host': 'evil.example' },
        });
        expect(res.statusCode).toBe(200);
        const { fields } = res.body;
        expect(fields.MerchantTradeNo.startsWith('BC123456')).toBe(true);
        expect(fields.ReturnURL).toBe('https://www.bcs.tw/api/ecpay?action=notify');
        expect(fields.OrderResultURL).toBe('https://www.bcs.tw/api/ecpay?action=result');
        expect(fields.ClientBackURL).toBe(`https://www.bcs.tw/store/payment/result?orderId=${ORDER_ID}`);
    });

    it('可用環境變數另外指定伺服器通知網址（只影響 ReturnURL）', async () => {
        vi.stubEnv('ECPAY_PAYMENT_CALLBACK_BASE_URL', 'https://callback.example.test');
        const { fields } = (await call('checkout', { body: { orderId: ORDER_ID, receipt: RECEIPT } })).body;
        expect(fields.ReturnURL).toBe('https://callback.example.test/api/ecpay?action=notify');
        expect(fields.OrderResultURL).toBe('https://preview.example.test/api/ecpay?action=result');
    });

    it('資料庫錯誤不會把內部訊息回給前端', async () => {
        db.failNext('orders', 'select', { message: 'relation "orders" does not exist' });
        const res = await call('checkout', { body: { orderId: ORDER_ID, receipt: RECEIPT } });
        expect(res.statusCode).toBe(500);
        expect(JSON.stringify(res.body)).not.toContain('relation');
    });
});

describe('notify：綠界伺服器通知', () => {
    it('付款成功 → 入帳、寄確認信，回 1|OK', async () => {
        const mtn = await startPayment();
        const res = await call('notify', { body: notification(mtn) });

        expect(res.statusCode).toBe(200);
        expect(res.body).toBe('1|OK');
        expect(res.headers['content-type']).toContain('text/plain');
        expect(order()).toMatchObject({ payment_status: 'paid', status: 'paid', payment_ref: `${mtn}/${TRADE_NO}` });
        expect(order().paid_at).toBeTruthy();
        expect(confirmations()).toHaveLength(1);
        expect(confirmations()[0][0]).toMatchObject({
            orderId: ORDER_ID, paymentMethod: 'credit_card', transactionId: TRADE_NO, totalAmount: 560, test: true,
        });
        // 測試環境的付款不是真錢，不可自動建立物流單
        expect(tryAutoCreateLogistics).not.toHaveBeenCalled();
    });

    it('正式環境付款成功才會自動建立物流單', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        const res = await call('notify', { body: notification(mtn) });
        expect(res.body).toBe('1|OK');
        expect(tryAutoCreateLogistics).toHaveBeenCalledTimes(1);
        expect(tryAutoCreateLogistics.mock.calls[0][1]).toBe(ORDER_ID);
        expect(tryAutoCreateLogistics.mock.calls[0][2]).toBe('https://www.bcs.tw/api/logistics/status-webhook');
        expect(confirmations()[0][0]).not.toHaveProperty('test');
    });

    it('同一則通知重送 → 仍回 1|OK，但不重複寄信', async () => {
        const mtn = await startPayment();
        await call('notify', { body: notification(mtn) });
        const again = await call('notify', { body: notification(mtn) });
        expect(again.body).toBe('1|OK');
        expect(confirmations()).toHaveLength(1);
    });

    it('兩則通知同時進來 → 只入帳一次', async () => {
        const mtn = await startPayment();
        const [a, b] = await Promise.all([
            call('notify', { body: notification(mtn) }),
            call('notify', { body: notification(mtn) }),
        ]);
        expect([a.body, b.body]).toEqual(['1|OK', '1|OK']);
        expect(confirmations()).toHaveLength(1);
    });

    it('正式站關閉刷卡開關後，先前已付款的通知仍然能入帳', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        vi.stubEnv('ECPAY_PAYMENT_ENABLED', 'false');
        expect((await call('notify', { body: notification(mtn) })).body).toBe('1|OK');
        expect(order().payment_status).toBe('paid');
    });

    it('測試環境的金鑰是公開的：沒有開放測試刷卡的部署，一律不處理通知', async () => {
        const mtn = await startPayment();
        vi.stubEnv('ECPAY_PAYMENT_ENABLED', 'false');
        expect((await call('notify', { body: notification(mtn) })).statusCode).toBe(503);
        expect(order().payment_status).toBe('pending');
    });

    it('寫入成功但資料庫回應遺失 → 仍算入帳成功，確認信只寄一次', async () => {
        const mtn = await startPayment();
        db.loseAckNext('orders', 'update');
        expect((await call('notify', { body: notification(mtn) })).body).toBe('1|OK');
        expect(order().payment_status).toBe('paid');
        expect(confirmations()).toHaveLength(1);
        expect(problems('ecpay_paid_not_recorded')).toHaveLength(0);
    });

    it('檢查碼錯誤 → 400，訂單不變', async () => {
        const mtn = await startPayment();
        const forged = { ...notification(mtn), TradeAmt: '560', CheckMacValue: 'A'.repeat(64) };
        const res = await call('notify', { body: forged });
        expect(res.statusCode).toBe(400);
        expect(res.body).toBe('0|Invalid');
        expect(order().payment_status).toBe('pending');
    });

    it('通知內容被改過（金額）→ 檢查碼不符', async () => {
        const mtn = await startPayment();
        const res = await call('notify', { body: { ...notification(mtn), TradeAmt: '1' } });
        expect(res.statusCode).toBe(400);
    });

    it('用別組金鑰簽的通知 → 拒絕', async () => {
        const mtn = await startPayment();
        const res = await call('notify', { body: notification(mtn, {}, { ...STAGE, hashKey: 'AttackerKey00000' }) });
        expect(res.statusCode).toBe(400);
    });

    it('特店編號不是本店 → 拒絕', async () => {
        const mtn = await startPayment();
        const body = notification(mtn, { MerchantID: '9999999' });
        expect((await call('notify', { body })).statusCode).toBe(400);
    });

    it('綠界日後新增回傳欄位（有簽章）→ 照常入帳，不會整批拒絕', async () => {
        const mtn = await startPayment();
        const fields = { ...notification(mtn), NewFieldFromEcpay: 'x' };
        fields.CheckMacValue = signFields(fields, STAGE);
        expect((await call('notify', { body: fields })).body).toBe('1|OK');
        expect(order().payment_status).toBe('paid');
    });

    it('多塞一個沒簽章的欄位 → 檢查碼不符', async () => {
        const mtn = await startPayment();
        const res = await call('notify', { body: { ...notification(mtn), Extra: 'x' } });
        expect(res.statusCode).toBe(400);
        expect(order().payment_status).toBe('pending');
    });

    it.each(['a=b', 'x&y', '__proto__', '1abc', 'RtnCode '])('欄位名稱含特殊字元（%s）→ 拒絕', async (name) => {
        const mtn = await startPayment();
        const fields = { ...notification(mtn) };
        Object.defineProperty(fields, name, { value: 'x', enumerable: true });
        fields.CheckMacValue = signFields(fields, STAGE);
        expect((await call('notify', { body: fields })).statusCode).toBe(400);
    });

    it('把自己拿到的付款表單當成通知送回來 → 拒絕', async () => {
        const { fields } = (await call('checkout', { body: { orderId: ORDER_ID, receipt: RECEIPT } })).body;
        const res = await call('notify', { body: fields });
        expect(res.statusCode).toBe(400);
        expect(order().payment_status).toBe('pending');
    });

    it('值裡夾帶 & 企圖重新切割簽章原文 → 拒絕', async () => {
        const mtn = await startPayment();
        const fields = notification(mtn, { RtnCode: '0', RtnMsg: 'x&RtnCode=1' });
        expect((await call('notify', { body: fields })).statusCode).toBe(400);
    });

    it('把 SimulatePaid 改成 simulatepaid（檢查碼不分大小寫）→ 拒絕，模擬付款不可變成真的付款', async () => {
        const mtn = await startPayment();
        const fields = { ...notification(mtn, { SimulatePaid: '1' }), simulatepaid: '1' };
        delete fields.SimulatePaid;
        const res = await call('notify', { body: fields });
        expect(res.statusCode).toBe(400);
        expect(order().payment_status).toBe('pending');
    });

    it('正式環境：簽章正確、但格式與預期不同的付款成功通知 → 不入帳，但通知店主（只通知一次）', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        const body = notification(mtn, { TradeAmt: '560.0' });
        expect((await call('notify', { body })).statusCode).toBe(400);
        await call('notify', { body });
        expect(order().payment_status).toBe('pending');
        expect(problems('ecpay_unreadable_notification')).toHaveLength(1);
        expect(problems('ecpay_unreadable_notification')[0].payload).toMatchObject({ merchantTradeNo: mtn, reason: 'invalid_amount' });
        expect(alerts()).toHaveLength(1);

        // 沒有正確簽章的亂數資料不會打擾店主
        await call('notify', { body: { ...body, MerchantTradeNo: 'BC123456ZZZZZZZZ0000' } });
        expect(alerts()).toHaveLength(1);
    });

    it('同名欄位重複（值變成陣列）→ 拒絕', async () => {
        const mtn = await startPayment();
        const res = await call('notify', { body: { ...notification(mtn), RtnCode: ['0', '1'] } });
        expect(res.statusCode).toBe(400);
    });

    it('字串格式的表單內容也能解析', async () => {
        const mtn = await startPayment();
        const body = new URLSearchParams(notification(mtn)).toString();
        expect((await call('notify', { body })).body).toBe('1|OK');
        expect(order().payment_status).toBe('paid');
    });

    it('模擬付款（SimulatePaid=1）不可當成已付款', async () => {
        const mtn = await startPayment();
        const res = await call('notify', { body: notification(mtn, { SimulatePaid: '1' }) });
        expect(res.body).toBe('1|OK');
        expect(order().payment_status).toBe('pending');
        expect(confirmations()).toHaveLength(0);
    });

    it('付款失敗（RtnCode≠1）→ 標記這次嘗試失敗，可重新付款', async () => {
        const mtn = await startPayment();
        const res = await call('notify', { body: notification(mtn, { RtnCode: '10100058', RtnMsg: '付款失敗' }) });
        expect(res.body).toBe('1|OK');
        expect(order()).toMatchObject({ payment_status: 'failed', status: 'pending' });

        const retry = await startPayment();
        expect(order()).toMatchObject({ payment_status: 'pending', payment_ref: retry });
    });

    it('舊的失敗通知不會蓋掉新的付款嘗試', async () => {
        const first = await startPayment();
        await startPayment();
        await call('notify', { body: notification(first, { RtnCode: '10100058' }) });
        expect(order().payment_status).toBe('pending');
    });

    it('已付款的訂單不會被之後的失敗通知改回失敗', async () => {
        const mtn = await startPayment();
        await call('notify', { body: notification(mtn) });
        await call('notify', { body: notification(mtn, { RtnCode: '10100058' }) });
        expect(order().payment_status).toBe('paid');
    });

    it('待確認（10300066）不變更訂單', async () => {
        const mtn = await startPayment();
        const res = await call('notify', { body: notification(mtn, { RtnCode: '10300066' }) });
        expect(res.body).toBe('1|OK');
        expect(order().payment_status).toBe('pending');
    });

    it('通知金額與訂單不符 → 不入帳並通知店主', async () => {
        const mtn = await startPayment();
        const res = await call('notify', { body: notification(mtn, { TradeAmt: '10' }) });
        expect(res.body).toBe('1|OK');
        expect(order().payment_status).toBe('pending');
        expect(problems('ecpay_amount_mismatch')).toHaveLength(1);
        expect(alerts()).toHaveLength(1);
    });

    it('綠界查詢顯示尚未付款 → 不入帳、請綠界重送，重送時不重複通知店主', async () => {
        const mtn = await startPayment();
        queryMode = 'unpaid';
        const res = await call('notify', { body: notification(mtn) });
        expect(res.statusCode).toBe(200);
        expect(res.body).toBe('0|Retry');
        expect(order().payment_status).toBe('pending');
        expect(alerts()).toHaveLength(1);

        await call('notify', { body: notification(mtn) });
        expect(problems('ecpay_query_contradiction')).toHaveLength(1);
        expect(alerts()).toHaveLength(1);

        // 綠界狀態更新後的重送會正常入帳
        queryMode = 'paid';
        expect((await call('notify', { body: notification(mtn) })).body).toBe('1|OK');
        expect(order().payment_status).toBe('paid');
    });

    it.each(['notfound', 'wrong_amount'])('綠界查詢結果矛盾（%s）→ 不入帳', async (mode) => {
        const mtn = await startPayment();
        queryMode = mode;
        expect((await call('notify', { body: notification(mtn) })).body).toBe('0|Retry');
        expect(order().payment_status).toBe('pending');
    });

    it.each(['down', 'http403'])('查詢服務暫時無法使用（%s）→ 正式環境依已驗證的通知入帳', async (mode) => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        queryMode = mode;
        expect((await call('notify', { body: notification(mtn) })).body).toBe('1|OK');
        expect(order().payment_status).toBe('paid');
    });

    it('查詢服務暫時無法使用 → 測試環境不入帳（公開金鑰簽得出任何通知），請綠界重送', async () => {
        const mtn = await startPayment();
        queryMode = 'down';
        expect((await call('notify', { body: notification(mtn) })).body).toBe('0|Retry');
        expect(order().payment_status).toBe('pending');
    });

    it('通知與查詢都沒有綠界交易編號 → 不入帳、通知店主並請綠界重送', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        queryMode = 'down';
        expect((await call('notify', { body: notification(mtn, { TradeNo: '' }) })).body).toBe('0|Retry');
        expect(order().payment_status).toBe('pending');
        expect(problems('ecpay_paid_not_recorded')[0].payload.reason).toBe('missing_trade_no');
    });

    it('金額不符、但紀錄與告警都送不出去 → 請綠界重送，不可沒有下文', async () => {
        const mtn = await startPayment();
        db.failNext('notification_failures', 'insert');
        notifyGASServer.mockResolvedValueOnce({ ok: false });
        expect((await call('notify', { body: notification(mtn, { TradeAmt: '1' }) })).body).toBe('0|Retry');
        expect((await call('notify', { body: notification(mtn, { TradeAmt: '1' }) })).body).toBe('1|OK');
        expect(problems('ecpay_amount_mismatch')).toHaveLength(1);
    });

    it('訂單先前只有測試付款 → 正式付款仍能入帳，並提醒店主', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        // 正式付款進行中時，有人在 Preview 用測試卡付了同一張訂單
        Object.assign(order(), { payment_status: 'paid', status: 'paid', payment_ref: 'BT123456ABCDEFGH1234/2612290000000099' });
        expect((await call('notify', { body: notification(mtn) })).body).toBe('1|OK');
        expect(order().payment_ref).toBe(`${mtn}/${TRADE_NO}`);
        expect(problems('ecpay_duplicate_payment')).toHaveLength(0);
        expect(problems('ecpay_paid_after_closed')).toHaveLength(1);
    });

    it('同一張訂單第二筆成功交易 → 視為重複付款，通知店主退刷', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const first = await startPayment();
        const second = await startPayment();
        await call('notify', { body: notification(second) });
        const res = await call('notify', { body: notification(first, { TradeNo: '2612290000000002' }) });

        expect(res.body).toBe('1|OK');
        expect(order().payment_ref).toBe(`${second}/${TRADE_NO}`);
        expect(problems('ecpay_duplicate_payment')).toHaveLength(1);
        expect(confirmations()).toHaveLength(1);
        expect(alerts()).toHaveLength(1);
    });

    it('已取消的訂單收到款項 → 記錄款項並通知店主，不寄付款成功信、不出貨', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        order().status = 'cancelled';
        const res = await call('notify', { body: notification(mtn) });

        expect(res.body).toBe('1|OK');
        expect(order()).toMatchObject({ payment_status: 'paid', status: 'cancelled' });
        expect(problems('ecpay_paid_after_closed')).toHaveLength(1);
        expect(confirmations()).toHaveLength(0);
        expect(tryAutoCreateLogistics).not.toHaveBeenCalled();
    });

    it('關閉的訂單收到款項、但店主通知不到 → 先不入帳，請綠界重送', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        order().status = 'cancelled';
        db.failNext('notification_failures', 'insert');
        notifyGASServer.mockResolvedValueOnce({ ok: false });
        expect((await call('notify', { body: notification(mtn) })).body).toBe('0|Retry');
        expect(order().payment_status).toBe('pending');

        expect((await call('notify', { body: notification(mtn) })).body).toBe('1|OK');
        expect(order().payment_status).toBe('paid');
        expect(problems('ecpay_paid_after_closed')).toHaveLength(1);
    });

    it('找不到對應訂單 → 通知店主，回 1|OK 停止重送', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        const res = await call('notify', { body: notification(mtn, { CustomField1: 'f'.repeat(32) }) });
        expect(res.body).toBe('1|OK');
        expect(order().payment_status).toBe('pending');
        expect(problems('ecpay_unknown_order')).toHaveLength(1);
    });

    it('測試環境：對不到訂單、或不是目前這次付款嘗試的通知 → 忽略，不打擾店主', async () => {
        const first = await startPayment();
        await startPayment();
        expect((await call('notify', { body: notification(first) })).body).toBe('1|OK');
        expect((await call('notify', { body: notification('BT123456AAAAAAAA0000') })).body).toBe('1|OK');
        expect(order().payment_status).toBe('pending');
        expect(alerts()).toHaveLength(0);
    });

    it('交易編號與訂單不相符（別張訂單的交易）→ 不入帳', async () => {
        await startPayment();
        const res = await call('notify', { body: notification('BT999999ABCDEFGH1234') });
        expect(res.body).toBe('1|OK');
        expect(order().payment_status).toBe('pending');
    });

    it('寫入訂單失敗 → 回 500 讓綠界稍後重送', async () => {
        const mtn = await startPayment();
        db.failNext('orders', 'update', { message: 'db down' });
        const res = await call('notify', { body: notification(mtn) });
        expect(res.statusCode).toBe(500);
        expect(res.body).toBe('0|Error');
        expect(order().payment_status).toBe('pending');
        // 款項已經收到，店主要看得到這件事；重送後入帳成功
        expect(problems('ecpay_paid_not_recorded')[0].payload.reason).toBe('database_error');
        expect((await call('notify', { body: notification(mtn) })).body).toBe('1|OK');
        expect(order().payment_status).toBe('paid');
        expect(confirmations()).toHaveLength(1);
    });

    it('金鑰未設定 → 503', async () => {
        vi.stubEnv('ECPAY_PAYMENT_HASH_KEY', '');
        expect((await call('notify', { body: {} })).statusCode).toBe(503);
    });
});

describe('checkout：綠界通知過、本站卻還沒入帳的付款，有結果之前不可以再付一次', () => {
    /** 刷卡成功的通知送到了，但綠界的查詢結果還不是「已付款」 */
    async function contradictedPayment(merchantTradeNo) {
        queryMode = 'unpaid';
        expect((await call('notify', { body: notification(merchantTradeNo) })).body).toBe('0|Retry');
        expect(problems('ecpay_query_contradiction')).toHaveLength(1);
    }

    beforeEach(() => useEnv(LIVE, LIVE_BASE, 'production'));

    it('通知說付款成功 → 不論過多久都擋下；店主確認沒有收款並刪除紀錄後才放行', async () => {
        const mtn = await startPayment();
        await contradictedPayment(mtn);
        for (const wait of [MINUTE, 60 * MINUTE, 3 * 24 * 60 * MINUTE]) {
            later(wait);
            const blocked = await checkout();
            expect(blocked.statusCode).toBe(409);
            expect(blocked.body.code).toBe('confirming');
        }
        expect(order().payment_ref).toBe(mtn);

        db.tables.notification_failures.length = 0;
        expect((await checkout()).statusCode).toBe(200);
    });

    it('之後綠界查得到付款了 → 重新付款時直接入帳，異常紀錄自動清掉', async () => {
        const mtn = await startPayment();
        await contradictedPayment(mtn);
        later(MINUTE);
        queryMode = 'paid';
        expect((await checkout()).body.code).toBe('already_paid');
        expect(order()).toMatchObject({ payment_status: 'paid', payment_ref: `${mtn}/${TRADE_NO}` });
        expect(db.tables.notification_failures).toHaveLength(0);
        expect(confirmations()).toHaveLength(1);
    });

    it('客人開過兩個付款頁、付款的是第一個 → 一樣擋下，不能只看最近一次', async () => {
        const first = await startPayment();
        const second = await startPayment();
        await contradictedPayment(first);
        later(MINUTE);
        expect((await checkout()).body.code).toBe('confirming');
        expect(order().payment_ref).toBe(second);

        queryMode = 'paid';
        expect((await checkout()).body.code).toBe('already_paid');
        expect(order().payment_ref).toBe(`${first}/${TRADE_NO}`);
    });

    it('金額不符的付款 → 店主處理之前不可以再付', async () => {
        const mtn = await startPayment();
        await call('notify', { body: notification(mtn, { TradeAmt: '10' }) });
        expect(problems('ecpay_amount_mismatch')).toHaveLength(1);
        later(60 * MINUTE);
        queryMode = 'unpaid';
        expect((await checkout()).body.code).toBe('confirming');
        queryMode = 'wrong_amount';
        expect((await checkout()).body.code).toBe('needs_review');
        expect(problems('ecpay_amount_mismatch')).toHaveLength(1);
    });

    it('結果待確認：綠界查到這筆交易不成立 → 立刻可以重新付款', async () => {
        const mtn = await startPayment();
        await call('notify', { body: notification(mtn, { RtnCode: '10300066' }) });
        later(MINUTE);
        queryMode = 'unpaid';
        expect((await checkout()).body.code).toBe('confirming');
        queryMode = 'status:10200095';
        expect((await checkout()).statusCode).toBe(200);
    });

    it('結果待確認，之後綠界通知失敗 → 紀錄清掉、可以重新付款', async () => {
        const mtn = await startPayment();
        await call('notify', { body: notification(mtn, { RtnCode: '10300066' }) });
        expect(problems('ecpay_pending_confirmation')).toHaveLength(1);
        await call('notify', { body: notification(mtn, { RtnCode: '10100058' }) });
        expect(problems('ecpay_pending_confirmation')).toHaveLength(0);
        expect(order().payment_status).toBe('failed');
        later(MINUTE);
        queryMode = 'down';
        expect((await checkout()).statusCode).toBe(200);
    });

    it('清除待確認紀錄時資料庫出錯 → 請綠界重送失敗通知，否則客人要等一天才能再付', async () => {
        const mtn = await startPayment();
        await call('notify', { body: notification(mtn, { RtnCode: '10300066' }) });
        const failure = notification(mtn, { RtnCode: '10100058' });
        db.failNext('notification_failures', 'delete');
        expect((await call('notify', { body: failure })).statusCode).toBe(500);
        expect((await call('notify', { body: failure })).body).toBe('1|OK');
        expect(problems('ecpay_pending_confirmation')).toHaveLength(0);
    });

    it('同一個付款頁先失敗、再刷一次變成待確認 → 照樣擋下', async () => {
        const mtn = await startPayment();
        await call('notify', { body: notification(mtn, { RtnCode: '10100058' }) });
        await call('notify', { body: notification(mtn, { RtnCode: '10300066' }) });
        expect(problems('ecpay_pending_confirmation')).toHaveLength(1);
        later(MINUTE);
        queryMode = 'unpaid';
        expect((await checkout()).body.code).toBe('confirming');
    });

    it('別張訂單的紀錄、測試環境的紀錄都不影響這張訂單', async () => {
        const context = 'ecpay_query_contradiction';
        db.tables.notification_failures.push(
            { id: 1, context, payload: { rowId: '99999999-2222-4333-8444-555555555555', merchantTradeNo: 'BC123456MJQK8A5C0F1E' } },
            { id: 2, context, payload: { rowId: RECEIPT, merchantTradeNo: 'BT123456MJQK8A5C0F1E' } },
            { id: 3, context, payload: { rowId: RECEIPT } },
        );
        expect((await checkout()).statusCode).toBe(200);
        expect(fetch).not.toHaveBeenCalled();
    });

    it('讀不到異常紀錄 → 不開新的付款', async () => {
        db.failNext('notification_failures', 'select');
        expect((await checkout()).statusCode).toBe(500);
        expect(order().payment_ref).toBeNull();
    });
});

describe('notify：刷卡成功、但處理途中系統出錯', () => {
    it('讀不到訂單 → 請綠界重送，而且第一次就通知店主；重送成功後紀錄自動清掉', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        db.failNext('orders', 'select');
        const res = await call('notify', { body: notification(mtn) });
        expect(res.statusCode).toBe(500);
        expect(problems('ecpay_paid_not_recorded')[0].payload).toMatchObject({
            orderId: ORDER_ID, rowId: RECEIPT, merchantTradeNo: mtn, tradeNo: TRADE_NO, amount: 560, reason: 'processing_error', source: 'notify',
        });
        expect(alerts()).toHaveLength(1);
        expect(alerts()[0][0].message).toContain('請勿要求客人重新付款');

        db.failNext('orders', 'select');
        await call('notify', { body: notification(mtn) });
        expect(alerts()).toHaveLength(1);

        expect((await call('notify', { body: notification(mtn) })).body).toBe('1|OK');
        expect(order().payment_status).toBe('paid');
        expect(problems('ecpay_paid_not_recorded')).toHaveLength(0);
    });

    it('資料庫完全連不上 → 仍會發出告警', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        getSupabaseAdmin.mockImplementation(() => { throw new Error('missing env'); });
        const res = await call('notify', { body: notification(mtn) });
        expect(res.statusCode).toBe(500);
        expect(res.body).toBe('0|Error');
        expect(alerts()).toHaveLength(1);
        expect(alerts()[0][0].message).toContain(ORDER_ID);
    });

    it('瀏覽器導回時出錯 → 一樣記錄，客人看到「確認中」', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        db.failNext('orders', 'select');
        const res = await call('result', { body: notification(mtn) });
        expect(res.headers.location).toContain('&state=processing#receipt=');
        expect(problems('ecpay_paid_not_recorded')[0].payload).toMatchObject({ reason: 'processing_error', source: 'result' });
    });

    it('寫入訂單失敗時已經通知過 → 不會再通知第二次', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        db.failNext('orders', 'update');
        expect((await call('notify', { body: notification(mtn) })).statusCode).toBe(500);
        expect(problems('ecpay_paid_not_recorded')).toHaveLength(1);
        expect(problems('ecpay_paid_not_recorded')[0].payload.reason).toBe('database_error');
        expect(alerts()).toHaveLength(1);
    });

    it.each([
        ['刷卡失敗的通知', { RtnCode: '10100058' }, LIVE],
        ['廠商後台的模擬付款', { SimulatePaid: '1' }, LIVE],
        ['測試環境（任何人都簽得出來）', {}, STAGE],
    ])('%s → 不打擾店主', async (_name, overrides, credentials) => {
        if (credentials === LIVE) useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        db.failNext('orders', 'select');
        expect((await call('notify', { body: notification(mtn, overrides) })).statusCode).toBe(500);
        expect(alerts()).toHaveLength(0);
        expect(db.tables.notification_failures).toHaveLength(0);
    });
});

describe('result：消費者瀏覽器導回', () => {
    it('向綠界查詢確認已付款 → 入帳並導回結果頁（憑證放在 # 之後）', async () => {
        const mtn = await startPayment();
        const res = await call('result', { body: notification(mtn) });
        expect(res.statusCode).toBe(303);
        expect(res.headers.location).toBe(`https://preview.example.test/store/payment/result?orderId=${ORDER_ID}#receipt=${RECEIPT}`);
        expect(res.headers['referrer-policy']).toBe('no-referrer');
        expect(order().payment_status).toBe('paid');
        expect(confirmations()).toHaveLength(1);
    });

    it('正式環境查詢服務無法使用 → 依檢查碼入帳（伺服器通知可能被擋，這是客人唯一的入帳機會）', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        queryMode = 'http403';
        const res = await call('result', { body: notification(mtn) });
        expect(res.headers.location).toBe(`https://www.bcs.tw/store/payment/result?orderId=${ORDER_ID}#receipt=${RECEIPT}`);
        expect(order().payment_status).toBe('paid');
    });

    it('資料庫暫時無法使用 → 仍帶著訂單導回，顯示確認中（不可顯示成尚未付款）', async () => {
        const mtn = await startPayment();
        db.failNext('orders', 'select');
        const res = await call('result', { body: notification(mtn) });
        expect(res.statusCode).toBe(303);
        expect(res.headers.location)
            .toBe(`https://preview.example.test/store/payment/result?orderId=${ORDER_ID}&state=processing#receipt=${RECEIPT}`);

        db.failNext('orders', 'select');
        const failed = await call('result', { body: notification(mtn, { RtnCode: '10100058' }) });
        expect(failed.headers.location).not.toContain('state=');
    });

    it('測試環境查詢服務無法使用 → 不入帳', async () => {
        const mtn = await startPayment();
        queryMode = 'down';
        const res = await call('result', { body: notification(mtn) });
        expect(res.statusCode).toBe(303);
        expect(order().payment_status).toBe('pending');
        expect(alerts()).toHaveLength(0);
        // 付款已回報成功但尚未入帳：結果頁要顯示「確認中」，不可引導客人再付一次
        expect(res.headers.location)
            .toBe(`https://preview.example.test/store/payment/result?orderId=${ORDER_ID}&state=processing#receipt=${RECEIPT}`);
    });

    it('查詢顯示尚未付款 → 不入帳', async () => {
        const mtn = await startPayment();
        queryMode = 'unpaid';
        const res = await call('result', { body: notification(mtn) });
        expect(order().payment_status).toBe('pending');
        expect(res.headers.location).toContain('&state=processing#receipt=');
    });

    it('待確認（10300066）的導回 → 結果頁顯示確認中', async () => {
        const mtn = await startPayment();
        const res = await call('result', { body: notification(mtn, { RtnCode: '10300066' }) });
        expect(res.headers.location).toContain('&state=processing#receipt=');
        expect(order().payment_status).toBe('pending');
    });

    it('訂單已由另一筆交易入帳 → 導回時標示重複付款', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const first = await startPayment();
        const second = await startPayment();
        await call('notify', { body: notification(second) });
        const res = await call('result', { body: notification(first, { TradeNo: '2612290000000002' }) });
        expect(res.headers.location).toContain(`orderId=${ORDER_ID}&state=duplicate#receipt=${RECEIPT}`);
        expect(problems('ecpay_duplicate_payment')).toHaveLength(1);
    });

    it('付款成功入帳的導回不帶 state', async () => {
        const mtn = await startPayment();
        const res = await call('result', { body: notification(mtn) });
        expect(res.headers.location).not.toContain('state=');
    });

    it('伺服器通知已先入帳 → 導回時不重複處理', async () => {
        const mtn = await startPayment();
        await call('notify', { body: notification(mtn) });
        const res = await call('result', { body: notification(mtn) });
        expect(res.headers.location).toContain(`#receipt=${RECEIPT}`);
        expect(confirmations()).toHaveLength(1);
    });

    it('未通過驗證的內容 → 導回一般結果頁，不帶任何訂單資訊', async () => {
        const mtn = await startPayment();
        const res = await call('result', { body: { ...notification(mtn), CheckMacValue: 'B'.repeat(64) } });
        expect(res.statusCode).toBe(303);
        expect(res.headers.location).toBe('https://preview.example.test/store/payment/result');
        expect(order().payment_status).toBe('pending');
    });

    it('直接用 GET 開啟 → 導回一般結果頁', async () => {
        const res = await call('result', { method: 'GET' });
        expect(res.statusCode).toBe(303);
        expect(res.headers.location).toBe('https://preview.example.test/store/payment/result');
    });

    it('付款失敗的導回也帶回訂單，讓客人可以重新付款', async () => {
        const mtn = await startPayment();
        const res = await call('result', { body: notification(mtn, { RtnCode: '10100058' }) });
        expect(res.headers.location).toContain(`orderId=${ORDER_ID}#receipt=${RECEIPT}`);
        expect(order().payment_status).toBe('failed');
    });
});

describe('status：付款狀態查詢', () => {
    it('憑訂單編號＋查詢憑證回傳狀態', async () => {
        const res = await call('status', { body: { orderId: ORDER_ID, receipt: RECEIPT } });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            orderId: ORDER_ID, paymentStatus: 'pending', orderStatus: 'pending',
            totalAmount: 560, paid: false, canRetry: true, test: true,
        });
    });

    it('已付款後不可再重試', async () => {
        const mtn = await startPayment();
        await call('notify', { body: notification(mtn) });
        const res = await call('status', { body: { orderId: ORDER_ID, receipt: RECEIPT } });
        expect(res.body).toMatchObject({ paid: true, canRetry: false, paymentStatus: 'paid' });
    });

    it('正式站看到只有測試付款的訂單 → 標示為測試', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        seed({ payment_status: 'paid', status: 'paid', payment_ref: 'BT123456ABCDEFGH1234/2612290000000099' });
        expect((await call('status', { body: { orderId: ORDER_ID, receipt: RECEIPT } })).body.test).toBe(true);
        seed({ payment_status: 'paid', status: 'paid', payment_ref: 'BC123456ABCDEFGH1234/2612290000000099' });
        expect((await call('status', { body: { orderId: ORDER_ID, receipt: RECEIPT } })).body.test).toBe(false);
    });

    it('憑證不符或不是信用卡訂單 → 404；不向綠界查詢', async () => {
        const wrong = await call('status', { body: { orderId: ORDER_ID, receipt: '99999999-2222-4333-8444-555555555555' } });
        expect(wrong.statusCode).toBe(404);
        seed({ payment_method: 'line_pay' });
        expect((await call('status', { body: { orderId: ORDER_ID, receipt: RECEIPT } })).statusCode).toBe(404);
        expect(fetch).not.toHaveBeenCalled();
    });
});

describe('reconcile／audit：後台工具', () => {
    it('未登入管理員 → 拒絕，且不會查詢綠界', async () => {
        assertAdmin.mockRejectedValue({ status: 401, message: '缺少授權 Token' });
        const res = await call('reconcile', { body: { orderId: ORDER_ID, rowId: RECEIPT } });
        expect(res.statusCode).toBe(401);
        expect(fetch).not.toHaveBeenCalled();
        expect((await call('audit', { body: { orderId: ORDER_ID, rowId: RECEIPT } })).statusCode).toBe(401);
    });

    it('綠界顯示已付款但訂單未更新 → 補入帳', async () => {
        assertAdmin.mockResolvedValue({ email: 'admin@bcs.tw' });
        const mtn = await startPayment();
        const res = await call('reconcile', { body: { orderId: ORDER_ID, rowId: RECEIPT } });
        expect(res.statusCode).toBe(200);
        expect(res.body.status).toBe('paid');
        expect(order()).toMatchObject({ payment_status: 'paid', payment_ref: `${mtn}/${TRADE_NO}` });
        expect(confirmations()).toHaveLength(1);

        const again = await call('reconcile', { body: { orderId: ORDER_ID, rowId: RECEIPT } });
        expect(again.body.status).toBe('already_paid');
        expect(confirmations()).toHaveLength(1);
    });

    it('綠界顯示未付款 → 不入帳', async () => {
        assertAdmin.mockResolvedValue({ email: 'admin@bcs.tw' });
        await startPayment();
        queryMode = 'unpaid';
        const res = await call('reconcile', { body: { orderId: ORDER_ID, rowId: RECEIPT } });
        expect(res.body.status).toBe('unpaid');
        expect(order().payment_status).toBe('pending');
    });

    it('綠界回覆沒見過的狀態代碼 → 不變更訂單，請店主到綠界廠商後台確認', async () => {
        assertAdmin.mockResolvedValue({ email: 'admin@bcs.tw' });
        await startPayment();
        queryMode = 'status:10200050';
        const res = await call('reconcile', { body: { orderId: ORDER_ID, rowId: RECEIPT } });
        expect(res.body).toMatchObject({ status: 'unknown', tradeStatus: '10200050', paymentStatus: 'pending' });
        expect(res.body.message).toContain('綠界廠商後台');
    });

    it('可指定較早的交易編號核對，但必須屬於這張訂單', async () => {
        assertAdmin.mockResolvedValue({ email: 'admin@bcs.tw' });
        const first = await startPayment();
        await startPayment();
        const other = await call('reconcile', { body: { orderId: ORDER_ID, rowId: RECEIPT, merchantTradeNo: 'BT999999ABCDEFGH1234' } });
        expect(other.body.status).toBe('trade_not_for_order');
        const bad = await call('reconcile', { body: { orderId: ORDER_ID, rowId: RECEIPT, merchantTradeNo: 'x&y=1' } });
        expect(bad.statusCode).toBe(400);

        const res = await call('reconcile', { body: { orderId: ORDER_ID, rowId: RECEIPT, merchantTradeNo: first } });
        expect(res.body.status).toBe('paid');
        expect(order().payment_ref).toBe(`${first}/${TRADE_NO}`);
    });

    it('交易編號可以輸入小寫；測試編號不會拿去查正式綠界', async () => {
        assertAdmin.mockResolvedValue({ email: 'admin@bcs.tw' });
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        const other = await call('reconcile', { body: { orderId: ORDER_ID, rowId: RECEIPT, merchantTradeNo: 'BT123456ABCDEFGH1234' } });
        expect(other.body.status).toBe('other_environment');
        expect(fetch).not.toHaveBeenCalled();
        const res = await call('reconcile', { body: { orderId: ORDER_ID, rowId: RECEIPT, merchantTradeNo: mtn.toLowerCase() } });
        expect(res.body.status).toBe('paid');
    });

    it('尚未進入付款頁的訂單沒有可核對的交易', async () => {
        assertAdmin.mockResolvedValue({ email: 'admin@bcs.tw' });
        const res = await call('reconcile', { body: { orderId: ORDER_ID, rowId: RECEIPT } });
        expect(res.body.status).toBe('no_trade');
        expect(fetch).not.toHaveBeenCalled();
    });

    it('audit：回報訂單金額是否與重算一致', async () => {
        assertAdmin.mockResolvedValue({ email: 'admin@bcs.tw' });
        const ok = await call('audit', { body: { orderId: ORDER_ID, rowId: RECEIPT } });
        expect(ok.body).toMatchObject({ ok: true, stored: 560, expected: 560 });

        seed({ total_amount: 1, payment_method: 'bank_transfer' });
        const bad = await call('audit', { body: { orderId: ORDER_ID, rowId: RECEIPT } });
        expect(bad.body).toMatchObject({ ok: false, stored: 1, expected: 560, reason: 'amount_mismatch' });
    });

    it('audit：金額相符但品名不同 → 列為不符，寫出兩個名稱', async () => {
        assertAdmin.mockResolvedValue({ email: 'admin@bcs.tw' });
        db.tables.products[0].name = '木質杯墊';
        const res = await call('audit', { body: { orderId: ORDER_ID, rowId: RECEIPT } });
        expect(res.body).toMatchObject({ ok: false, stored: 560, expected: 560, reason: 'item_renamed' });
        expect(res.body.message).toContain('訂單寫「測試商品」，實際計價的商品是「木質杯墊」');
        expect(alerts()).toHaveLength(0); // 店主自己在看，不必再推播
    });
});

describe('refund：後台記錄信用卡退刷', () => {
    const PAID = { payment_status: 'paid', status: 'paid', payment_ref: 'BT123456MABCDEFG0001/2612290000000001', paid_at: '2026-12-29T04:00:00.000Z' };
    const refunds = () => notifyGASServer.mock.calls.filter(([payload]) => payload.type === 'payment_refunded');
    const record = body => call('refund', { body: { orderId: ORDER_ID, rowId: RECEIPT, ...body } });

    beforeEach(() => {
        assertAdmin.mockResolvedValue({ email: 'admin@bcs.tw' });
        seed(PAID);
    });

    it('未登入管理員 → 拒絕，訂單不變', async () => {
        assertAdmin.mockRejectedValue({ status: 401, message: '缺少授權 Token' });
        expect((await record({})).statusCode).toBe(401);
        expect(order().payment_status).toBe('paid');
        expect(refunds()).toHaveLength(0);
    });

    it('金額留空 → 全額退款：訂單取消、留下紀錄、通知客人，且完全不呼叫綠界', async () => {
        const res = await record({});
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ ok: true, refundAmount: 560, isFull: true, paymentStatus: 'refunded' });
        expect(order()).toMatchObject({ payment_status: 'refunded', status: 'cancelled' });
        expect(order().cancelled_at).toBeTruthy();
        expect(order().admin_notes).toMatch(/admin@bcs\.tw 記錄信用卡全額退款 \$560/);
        expect(order().payment_ref).toBe(PAID.payment_ref);
        expect(refunds()).toHaveLength(1);
        expect(refunds()[0][0]).toMatchObject({
            orderId: ORDER_ID, receipt: RECEIPT, paymentMethod: 'credit_card', refundAmount: 560, isFull: true,
        });
        expect(fetch).not.toHaveBeenCalled();
    });

    it('部分退款 → 訂單不取消；保留原本的備註', async () => {
        seed({ ...PAID, admin_notes: '客人來電' });
        const res = await record({ refundAmount: '100' });
        expect(res.body).toMatchObject({ refundAmount: 100, isFull: false, paymentStatus: 'partial_refunded' });
        expect(order()).toMatchObject({ payment_status: 'partial_refunded', status: 'paid' });
        expect(order().admin_notes).toMatch(/^客人來電\n.*部分退款 \$100/);
    });

    it('金額等於訂單金額 → 視為全額退款', async () => {
        expect((await record({ refundAmount: 560 })).body.isFull).toBe(true);
        expect(order().status).toBe('cancelled');
    });

    it.each([0, -5, 1.5, 'abc', '1e3', ' ', true, [5], { amount: 5 }, '0100'])('金額 %j 不是正整數 → 拒絕，絕不當成全額退款', async (refundAmount) => {
        const res = await record({ refundAmount });
        expect(res.statusCode).toBe(400);
        expect(order().payment_status).toBe('paid');
        expect(refunds()).toHaveLength(0);
    });

    it('金額超過訂單金額 → 拒絕', async () => {
        expect((await record({ refundAmount: 561 })).statusCode).toBe(400);
        expect(order().payment_status).toBe('paid');
    });

    it('已部分退款的訂單：要填本次金額，並由店主指明是否已全數退還', async () => {
        seed({ ...PAID, payment_status: 'partial_refunded' });
        expect((await record({})).statusCode).toBe(400);

        const more = await record({ refundAmount: 50 });
        expect(more.body).toMatchObject({ isFull: false, paymentStatus: 'partial_refunded' });
        expect(order().status).toBe('paid');

        const last = await record({ refundAmount: 410, fullyRefunded: true });
        expect(last.body).toMatchObject({ isFull: true, paymentStatus: 'refunded' });
        expect(order()).toMatchObject({ payment_status: 'refunded', status: 'cancelled' });
        expect(refunds()).toHaveLength(2);
    });

    it('部分退款累計：不可超過訂單金額；剛好退完就是全額退款', async () => {
        await record({ refundAmount: 500 });
        const tooMuch = await record({ refundAmount: 61 });
        expect(tooMuch.statusCode).toBe(400);
        expect(tooMuch.body.error).toContain('$500');
        expect(order().payment_status).toBe('partial_refunded');
        expect(refunds()).toHaveLength(1);

        const rest = await record({ refundAmount: 60 });
        expect(rest.body).toMatchObject({ isFull: true, paymentStatus: 'refunded' });
        expect(order().status).toBe('cancelled');
        // 分次退完的最後一次：備註寫本次金額，並說明已全數退還，不寫成「全額退款 $60」
        expect(order().admin_notes).toMatch(/記錄信用卡部分退款 \$500（於綠界廠商後台退刷）\n.*記錄信用卡退款 \$60（於綠界廠商後台退刷；連同先前的退款已全數退還）$/);
    });

    it.each([['沒有備註', null], ['有備註', '客人來電'], ['備註很長（只比對開頭與結尾）', '長'.repeat(3000)]])(
        '已部分退款的訂單連點兩次記錄退款（%s）→ 紀錄不會互相覆蓋', async (_name, notes) => {
            seed({ ...PAID, payment_status: 'partial_refunded', admin_notes: notes });
            const [a, b] = await Promise.all([record({ refundAmount: 50 }), record({ refundAmount: 50 })]);
            expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
            expect(refunds()).toHaveLength(1);
            expect(order().admin_notes.match(/部分退款 \$50/g)).toHaveLength(1);
        });

    it.each([
        ['尚未付款', { payment_status: 'pending', status: 'pending', payment_ref: null }, 409],
        ['已全額退款', { payment_status: 'refunded', status: 'cancelled' }, 409],
        ['不是信用卡訂單', { payment_method: 'line_pay' }, 400],
    ])('%s → 不可記錄退款', async (_name, overrides, status) => {
        seed({ ...PAID, ...overrides });
        expect((await record({})).statusCode).toBe(status);
        expect(refunds()).toHaveLength(0);
    });

    it('訂單編號與訂單列對不上 → 404', async () => {
        const res = await call('refund', { body: { orderId: 'ORD-999999', rowId: RECEIPT } });
        expect(res.statusCode).toBe(404);
        expect(order().payment_status).toBe('paid');
    });

    it('兩位管理員同時操作 → 只有一位成功', async () => {
        db.onUpdate('orders', () => { order().payment_status = 'refunded'; });
        const res = await record({});
        expect(res.statusCode).toBe(409);
        expect(refunds()).toHaveLength(0);
    });

    it('通知寄送失敗不影響退款紀錄', async () => {
        notifyGASServer.mockRejectedValueOnce(new Error('GAS down'));
        const res = await record({});
        expect(res.statusCode).toBe(200);
        expect(order().payment_status).toBe('refunded');
    });

    it('退款後 GAS 回來查證會看到已退款', async () => {
        await record({});
        const res = await call('verify', { body: { orderId: ORDER_ID, receipt: RECEIPT, email: 'buyer@example.com' } });
        expect(res.body).toMatchObject({ paymentStatus: 'refunded', paid: false, paymentMethod: 'credit_card', refunds: [560] });
    });

    it('分次退款：查證時依序回傳每一次的金額，但不回傳備註的其他內容', async () => {
        seed({ ...PAID, admin_notes: '客人來電：不要讓客人看到這一句' });
        const verified = async () => (await call('verify', { body: { orderId: ORDER_ID, receipt: RECEIPT, email: 'buyer@example.com' } })).body;
        expect((await verified()).refunds).toEqual([]);
        await record({ refundAmount: 100 });
        expect(await verified()).toMatchObject({ paymentStatus: 'partial_refunded', refunds: [100] });
        await record({ refundAmount: 460 });
        const last = await verified();
        expect(last).toMatchObject({ paymentStatus: 'refunded', refunds: [100, 460] });
        expect(JSON.stringify(last)).not.toMatch(/admin@bcs\.tw|不要讓客人看到|admin_notes/);
    });

    it('寄出退款通知時，查證已經查得到這次的金額（先寫入紀錄才通知）', async () => {
        let seen = null;
        notifyGASServer.mockImplementationOnce(async (payload) => {
            const { body } = await call('verify', { body: { orderId: payload.orderId, receipt: payload.receipt, email: 'buyer@example.com' } });
            seen = body.refunds;
            return { ok: true };
        });
        await record({ refundAmount: 120 });
        expect(seen).toEqual([120]);
    });
});

describe('verify：通知信寄送前的查證（GAS 呼叫）', () => {
    const EMAIL = 'buyer@example.com';

    it('付款通知帶有訂單憑證，供 GAS 回來查證', async () => {
        const mtn = await startPayment();
        await call('notify', { body: notification(mtn) });
        expect(confirmations()[0][0].receipt).toBe(RECEIPT);
    });

    it('已付款的信用卡訂單 → 回傳資料庫中的付款狀態、金額與交易編號', async () => {
        const mtn = await startPayment();
        await call('notify', { body: notification(mtn) });
        const res = await call('verify', { body: { orderId: ORDER_ID, receipt: RECEIPT, email: EMAIL } });
        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({
            orderId: ORDER_ID,
            recipientVerified: true,
            paymentMethod: 'credit_card',
            paymentStatus: 'paid',
            orderStatus: 'paid',
            paid: true,
            totalAmount: 560,
            transactionId: TRADE_NO,
            test: true,
        });
        expect(res.body.paidAt).toBeTruthy();
    });

    it('尚未付款 → paid 為 false、不回傳交易編號（偽造的「付款完成」通知過不了查證）', async () => {
        await startPayment();
        const res = await call('verify', { body: { orderId: ORDER_ID, receipt: RECEIPT, email: EMAIL } });
        expect(res.body).toMatchObject({ paid: false, paymentStatus: 'pending', transactionId: null });
    });

    it('正式環境的交易不標示為測試', async () => {
        useEnv(LIVE, LIVE_BASE, 'production');
        const mtn = await startPayment();
        await call('notify', { body: notification(mtn) });
        const res = await call('verify', { body: { orderId: ORDER_ID, receipt: RECEIPT, email: EMAIL } });
        expect(res.body).toMatchObject({ paid: true, test: false });
    });

    it('收件信箱與訂單不符 → 403（通知信只會寄給這筆訂單的客人）', async () => {
        const res = await call('verify', { body: { orderId: ORDER_ID, receipt: RECEIPT, email: 'someone-else@example.com' } });
        expect(res.statusCode).toBe(403);
        expect(JSON.stringify(res.body)).not.toContain('buyer@example.com');
    });

    it('前後空白不影響比對', async () => {
        const res = await call('verify', { body: { orderId: ORDER_ID, receipt: RECEIPT, email: `  ${EMAIL} ` } });
        expect(res.statusCode).toBe(200);
    });

    it.each([
        ['憑證不符', { orderId: ORDER_ID, receipt: '99999999-2222-4333-8444-555555555555', email: EMAIL }, 404],
        ['缺少信箱', { orderId: ORDER_ID, receipt: RECEIPT }, 400],
        ['信箱不是字串', { orderId: ORDER_ID, receipt: RECEIPT, email: { $ne: '' } }, 400],
        ['訂單編號不是字串', { orderId: [ORDER_ID], receipt: RECEIPT, email: EMAIL }, 400],
        ['憑證格式錯誤', { orderId: ORDER_ID, receipt: 'abc', email: EMAIL }, 400],
    ])('%s → 拒絕', async (_name, body, status) => {
        expect((await call('verify', { body })).statusCode).toBe(status);
    });

    it('訂單沒有留信箱 → 403', async () => {
        seed({ user_info: { shippingMethod: 'store' } });
        const res = await call('verify', { body: { orderId: ORDER_ID, receipt: RECEIPT, email: EMAIL } });
        expect(res.statusCode).toBe(403);
    });

    it('LINE Pay 與轉帳訂單也能查證', async () => {
        seed({ payment_method: 'line_pay', payment_status: 'paid', status: 'paid', payment_ref: '2026122900123456789', paid_at: '2026-12-29T04:00:00.000Z' });
        const linePay = await call('verify', { body: { orderId: ORDER_ID, receipt: RECEIPT, email: EMAIL } });
        expect(linePay.body).toMatchObject({ paymentMethod: 'line_pay', paid: true, transactionId: '2026122900123456789', test: false });

        seed({ payment_method: 'line_pay', payment_status: 'paid', status: 'paid', payment_ref: 'TEST-2026122900123456789' });
        const sandbox = await call('verify', { body: { orderId: ORDER_ID, receipt: RECEIPT, email: EMAIL } });
        expect(sandbox.body).toMatchObject({ paid: true, transactionId: '2026122900123456789', test: true });

        seed({ payment_method: 'line_pay', payment_status: 'refunded', status: 'cancelled', payment_ref: '2026122900123456789' });
        const refunded = await call('verify', { body: { orderId: ORDER_ID, receipt: RECEIPT, email: EMAIL } });
        expect(refunded.body).toMatchObject({ paid: false, paymentStatus: 'refunded' });

        seed({ payment_method: 'bank_transfer' });
        const bank = await call('verify', { body: { orderId: ORDER_ID, receipt: RECEIPT, email: EMAIL } });
        expect(bank.body).toMatchObject({ paymentMethod: 'bank_transfer', paid: false, transactionId: null, test: false });
    });

    const verify = () => call('verify', { body: { orderId: ORDER_ID, receipt: RECEIPT, email: EMAIL } });

    it('回傳訂單明細與收件人稱呼，但不回傳電話與地址', async () => {
        const items = [{ productId: 'p1', productName: '測試商品', quantity: 2, price: 500, nightLightText: '生日快樂' }];
        seed({
            items,
            user_info: { shippingMethod: 'tcat', name: '王小明', email: EMAIL, cellPhone: '0912345678', address: '臺南市永康區測試路 1 號' },
        });
        const res = await verify();
        expect(res.body).toMatchObject({ items, customerName: '王小明', logistics: null });
        expect(JSON.stringify(res.body)).not.toMatch(/0912345678|測試路/);
    });

    it('選項代碼換成客人看得懂的名稱，品名採用商品資料的名稱', async () => {
        const options = [{ value: 'l', label: '大（20 公分）' }];
        seed({
            items: [
                { productId: 'p1', productName: '改過的品名', size: 'l', text: 'l', quantity: 1, price: 500 },
                { productId: 'prod_keychain_custom', productName: '鑰匙圈', siding: 'double', quantity: 1, price: 150 },
                { productId: '已下架', productName: '舊商品', size: 'l', quantity: 1, price: 1 },
                null, 5,
            ],
        }, { products: [
            { id: 'p1', name: '測試商品', config_schema: [{ name: 'size', options }, { name: 'text' }] },
            { id: 'prod_keychain_custom', name: '木質鑰匙圈', config_schema: [] }, // 沒有設定選項時沿用程式內建的
        ] });
        const { items } = (await verify()).body;
        expect(items[0]).toMatchObject({ productName: '測試商品', size: '大（20 公分）', text: 'l' });
        expect(items[1]).toMatchObject({ productName: '木質鑰匙圈', siding: '雙面雕刻 ($150)' });
        expect(items[2]).toMatchObject({ productName: '舊商品', size: 'l' });
        expect(items.slice(3)).toEqual([null, 5]);
    });

    it('讀不到商品資料 → 照樣通過查證，只是選項以代碼顯示', async () => {
        seed({ items: [{ productId: 'p1', productName: '測試商品', size: 'l', quantity: 1, price: 500 }] });
        db.failNext('products', 'select');
        const res = await verify();
        expect(res.statusCode).toBe(200);
        expect(res.body.items).toEqual([{ productId: 'p1', productName: '測試商品', size: 'l', quantity: 1, price: 500 }]);
    });

    it.each([
        ['明細不是陣列', { items: 'x' }], ['沒有明細', { items: null }],
        ['稱呼不是文字', { user_info: { shippingMethod: 'store', email: EMAIL, name: { $ne: '' } } }],
    ])('訂單資料異常（%s）→ 回傳空的內容，不出錯', async (_name, overrides) => {
        seed(overrides);
        const res = await verify();
        expect(res.statusCode).toBe(200);
        if ('items' in overrides) expect(res.body.items).toEqual([]);
        else expect(res.body.customerName).toBe('');
    });

    it('有物流單 → 回傳資料庫裡的物流進度', async () => {
        seed({
            status: 'shipped', logistics_sub_type: 'UNIMARTC2C', logistics_id: '1234567', logistics_status: '2073',
            logistics_message: '包裹配達取件門市', logistics_status_at: '2026-12-30T04:00:00.000Z', shipment_no: 'D88790793890',
            cvs_store_name: '永康門市', cvs_store_address: '臺南市永康區',
        });
        expect((await verify()).body.logistics).toEqual({
            subType: 'UNIMARTC2C', status: '2073', message: '包裹配達取件門市', statusAt: '2026-12-30T04:00:00.000Z',
            logisticsId: '1234567', shipmentNo: 'D88790793890', storeName: '永康門市', storeAddress: '臺南市永康區',
        });
    });

    it('店主提醒：後端剛寫入的隨機碼 → 通過；查不到或格式不對 → 拒絕', async () => {
        const alertToken = '7d444840-9dc0-41d1-b245-5ffdce74fad2';
        seed({}, { notification_failures: [
            { context: 'ecpay_duplicate_payment', payload: { alertToken }, failed_at: new Date().toISOString() },
            { context: 'webhook', payload: { alertToken: RECEIPT }, failed_at: new Date().toISOString() }, // 前台寫入的紀錄
        ] });
        const ask = body => call('verify', { body });
        const genuine = await ask({ alertToken });
        expect(genuine).toMatchObject({ statusCode: 200, body: { alertVerified: true } });
        expect((await ask({ alertToken: RECEIPT })).statusCode).toBe(404);
        expect((await ask({ alertToken: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(404);
        for (const bad of ['', 'x', null, 123, [alertToken], { $ne: '' }]) {
            expect((await ask({ alertToken: bad })).statusCode, JSON.stringify(bad)).toBe(400);
        }
        // 帶了提醒的隨機碼就只查證提醒，不會順便回傳訂單
        expect((await ask({ alertToken: 'x', orderId: ORDER_ID, receipt: RECEIPT, email: EMAIL })).statusCode).toBe(400);
        db.failNext('notification_failures', 'select');
        expect((await ask({ alertToken })).statusCode).toBe(500);
    });
});

describe('quote：送出訂單前的金額確認', () => {
    const cart = { items: [{ productId: 'p1', quantity: 1, price: 500 }], shippingMethod: 'store', couponCode: null };

    it('金額一致', async () => {
        const res = await call('quote', { body: { ...cart, totalAmount: 560 } });
        expect(res.body).toEqual({ ok: true, expected: 560 });
    });

    it('金額不一致時回報伺服器算出的金額', async () => {
        const res = await call('quote', { body: { ...cart, totalAmount: 100 } });
        expect(res.body).toMatchObject({ ok: false, reason: 'amount_mismatch', expected: 560 });
    });

    it('內容格式不對 → 400', async () => {
        expect((await call('quote', { body: { items: 'x' } })).statusCode).toBe(400);
    });
});
