/**
 * 綠界 AIO 協定層（api/_lib/ecpay-payment.js）。
 *
 * HTTP 端點的整體行為在 ecpayHandler.test.js；這裡驗證底層規則，
 * 檢查碼的算法以綠界官方公布的測試向量核對，不拿自己算出來的值當標準答案。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    authenticateNotification,
    buildCheckoutFields,
    classifyTrade,
    compactId,
    createMerchantTradeNo,
    expandId,
    formatTradeDate,
    getCheckoutUrl,
    getEcpayCredentials,
    isTradeFromEnvironment,
    normalizeNotification,
    orderDigits,
    queryTrade,
    resolveCardCheckout,
    resolveEcpayCredentials,
    signFields,
    tradeAgeMs,
    tradeBelongsToOrder,
    verifySignature,
} from '../../api/_lib/ecpay-payment.js';

// 綠界官方公開的測試特店（任何人都查得到，不是正式金鑰）
const STAGE_BASE = 'https://payment-stage.ecpay.com.tw';
const LIVE_BASE = 'https://payment.ecpay.com.tw';
const STAGE = { merchantId: '3002607', hashKey: 'pwFHCqoQZGmho4w6', hashIv: 'EkRm7iFT261dpevs', baseUrl: STAGE_BASE, isStage: true, callbackBase: null };
const LIVE = { merchantId: '1234567', hashKey: 'LiveKeyForUnitTest', hashIv: 'LiveIvForUnitTest', baseUrl: LIVE_BASE, isStage: false, callbackBase: null };

const RECEIPT = '11111111-2222-4333-8444-555555555555';
const ORDER = { id: RECEIPT, order_id: 'ORD-123456', total_amount: 560, items: [{ productId: 'p1', quantity: 2 }, { productId: 'p2', quantity: '3' }] };
const NOW = Date.UTC(2026, 11, 29, 4, 0, 0); // 台灣時間 2026/12/29 12:00:00

beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

// ─── 檢查碼 ───────────────────────────────────────────────────────────────────

describe('CheckMacValue：與綠界官方測試向量一致', () => {
    // 來源：綠界官方 ecpay skill 的 test-vectors/checkmacvalue.json（SHA256、AIO 金流）
    const AIO_FORM = {
        MerchantID: '3002607', MerchantTradeNo: 'Test1234567890', MerchantTradeDate: '2025/01/01 12:00:00', PaymentType: 'aio',
        TotalAmount: '100', TradeDesc: '測試', ItemName: '測試商品', ReturnURL: 'https://example.com/notify', ChoosePayment: 'ALL', EncryptType: '1',
    };
    const CALLBACK = {
        MerchantID: '3002607', MerchantTradeNo: 'Test1234567890', RtnCode: '1', RtnMsg: 'Succeeded', TradeNo: '2301011234567890',
        TradeAmt: '100', PaymentDate: '2025/01/01 12:05:00', PaymentType: 'Credit_CreditCard', TradeDate: '2025/01/01 12:00:00', SimulatePaid: '0',
    };
    const VECTORS = [
        ['付款表單', AIO_FORM, '291CBA324D31FB5A4BBBFDF2CFE5D32598524753AFD4959C3BF590C5B2F57FB2'],
        ['付款結果通知', CALLBACK, '2AB536D86AFF8E1086744D59175040A32538C96B1C28C4135B551BD728E913B8'],
        ['單引號', { MerchantID: '3002607', ItemName: "Tom's Shop", TotalAmount: '100' }, 'CF0A3D4901D99459D8641516EC57210700E8A5C9AB26B1D021301E9CB93EF78D'],
        ['波浪號', { MerchantID: '3002607', ItemName: 'Test~Product', TotalAmount: '200' }, 'CEEAE01D2F9A8E74D4AC0DCE7735B046D73F35A5EC99558A31A2EE03159DA1C9'],
        ['空格', { MerchantID: '3002607', ItemName: 'My Test Product', TotalAmount: '300' }, '7712A5E6EDC3B57086063C88568084C66CE882A21D40E74DE5ACA3B478C6F316'],
    ];

    it.each(VECTORS)('%s', (_name, fields, expected) => {
        expect(signFields(fields, STAGE)).toBe(expected);
        expect(verifySignature({ ...fields, CheckMacValue: expected }, STAGE)).toBe(true);
    });

    it('欄位的排列順序不影響結果；CheckMacValue 本身不列入計算', () => {
        const reversed = Object.fromEntries(Object.entries(CALLBACK).reverse());
        expect(signFields({ CheckMacValue: 'whatever', ...reversed }, STAGE)).toBe(VECTORS[1][2]);
    });

    it('檢查碼大小寫都接受；內容不同、長度不同、缺少、型別不對一律不通過，也不丟例外', () => {
        const right = VECTORS[1][2];
        expect(verifySignature({ ...CALLBACK, CheckMacValue: right.toLowerCase() }, STAGE)).toBe(true);
        for (const wrong of [right.replace(/^2/, '3'), right.slice(1), `${right}0`, '', undefined, null, 123, [right, right], '測'.repeat(64)]) {
            expect(verifySignature({ ...CALLBACK, CheckMacValue: wrong }, STAGE)).toBe(false);
        }
        expect(verifySignature({ ...CALLBACK, RtnMsg: '\ud800', CheckMacValue: right }, STAGE)).toBe(false);
        expect(verifySignature(null, STAGE)).toBe(false);
    });

    it('任何一個值改變、換一組金鑰，檢查碼都不同', () => {
        const right = VECTORS[1][2];
        for (const key of Object.keys(CALLBACK)) {
            expect(verifySignature({ ...CALLBACK, [key]: `${CALLBACK[key]}1`, CheckMacValue: right }, STAGE)).toBe(false);
        }
        expect(verifySignature({ ...CALLBACK, CheckMacValue: right }, LIVE)).toBe(false);
    });
});

// ─── 環境設定 ─────────────────────────────────────────────────────────────────

describe('環境設定：不合理就關閉刷卡', () => {
    function useEnv(overrides = {}) {
        const env = {
            VERCEL_ENV: 'production', ECPAY_PAYMENT_ENABLED: 'true', ECPAY_PAYMENT_MERCHANT_ID: '1234567',
            ECPAY_PAYMENT_HASH_KEY: 'key', ECPAY_PAYMENT_HASH_IV: 'iv', ECPAY_PAYMENT_BASE_URL: LIVE_BASE,
            ECPAY_PAYMENT_CALLBACK_BASE_URL: '', ...overrides,
        };
        for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    }
    const STAGE_ENV = { ECPAY_PAYMENT_MERCHANT_ID: '3002607', ECPAY_PAYMENT_BASE_URL: STAGE_BASE };

    it.each([
        ['沒有特店編號', { ECPAY_PAYMENT_MERCHANT_ID: '' }, 'missing_credentials'],
        ['特店編號不是數字', { ECPAY_PAYMENT_MERCHANT_ID: 'abc' }, 'missing_credentials'],
        ['沒有 HashKey', { ECPAY_PAYMENT_HASH_KEY: '  ' }, 'missing_credentials'],
        ['沒有 HashIV', { ECPAY_PAYMENT_HASH_IV: '' }, 'missing_credentials'],
        ['沒有網址', { ECPAY_PAYMENT_BASE_URL: '' }, 'bad_base_url'],
        ['http 網址', { ECPAY_PAYMENT_BASE_URL: 'http://payment.ecpay.com.tw' }, 'bad_base_url'],
        ['相似的網域', { ECPAY_PAYMENT_BASE_URL: 'https://payment.ecpay.com.tw.evil.example' }, 'bad_base_url'],
        ['網址多了路徑', { ECPAY_PAYMENT_BASE_URL: `${LIVE_BASE}/Cashier` }, 'bad_base_url'],
        ['正式站接到測試環境', { ECPAY_PAYMENT_BASE_URL: STAGE_BASE }, 'stage_in_production'],
        ['正式站使用公開測試特店', { ECPAY_PAYMENT_MERCHANT_ID: '3002607' }, 'test_merchant_in_production'],
        ['Preview 使用正式金流', { VERCEL_ENV: 'preview' }, 'live_gateway_outside_production'],
        ['本機使用正式金流', { VERCEL_ENV: '' }, 'live_gateway_outside_production'],
    ])('%s → %s', (_name, overrides, reason) => {
        useEnv(overrides);
        expect(resolveEcpayCredentials()).toEqual({ credentials: null, reason });
        expect(resolveCardCheckout()).toEqual({ credentials: null, reason });
        expect(getEcpayCredentials()).toBeNull();
    });

    it('正式站＋正式設定 → 可用；前後空白與結尾斜線不影響', () => {
        useEnv({ ECPAY_PAYMENT_MERCHANT_ID: ' 1234567 ', ECPAY_PAYMENT_BASE_URL: ` ${LIVE_BASE}/ ` });
        expect(resolveCardCheckout()).toMatchObject({ reason: null, credentials: { merchantId: '1234567', baseUrl: LIVE_BASE, isStage: false } });
    });

    it('Preview＋測試設定 → 可用，並標示為測試', () => {
        useEnv({ VERCEL_ENV: 'preview', ...STAGE_ENV });
        expect(resolveCardCheckout().credentials).toMatchObject({ isStage: true, baseUrl: STAGE_BASE });
    });

    it.each(['true', 'TRUE', ' true '])('開關 %j → 開放', (flag) => {
        useEnv({ ECPAY_PAYMENT_ENABLED: flag });
        expect(resolveCardCheckout().credentials).not.toBeNull();
    });

    it.each(['', 'false', '1', 'yes', 'on', 'truee'])('開關 %j → 不開放新的刷卡；正式環境先前的付款通知仍能處理', (flag) => {
        useEnv({ ECPAY_PAYMENT_ENABLED: flag });
        expect(resolveCardCheckout()).toEqual({ credentials: null, reason: 'flag_off' });
        expect(getEcpayCredentials()).not.toBeNull();

        // 測試環境的金鑰是公開的：沒有開放測試刷卡的部署，連通知也不處理
        useEnv({ VERCEL_ENV: 'preview', ...STAGE_ENV, ECPAY_PAYMENT_ENABLED: flag });
        expect(getEcpayCredentials()).toBeNull();
    });

    it.each(['http://hook.example.com', 'https://hook.example.com/path', 'https://hook.example.com/?a=1', 'https://user:pw@hook.example.com', 'hook.example.com'])(
        '通知網址設定錯誤（%s）→ 不開放新的刷卡，但先前的付款仍能處理', (url) => {
            useEnv({ ECPAY_PAYMENT_CALLBACK_BASE_URL: url });
            expect(resolveCardCheckout()).toEqual({ credentials: null, reason: 'bad_callback_base_url' });
            expect(getEcpayCredentials()).toMatchObject({ callbackBase: null, callbackBaseInvalid: true });
        });
});

// ─── 交易編號與時間 ───────────────────────────────────────────────────────────

describe('特店交易編號', () => {
    it('20 碼英數字：環境代碼＋訂單 6 碼＋時間＋亂數', () => {
        const live = createMerchantTradeNo(ORDER, LIVE, NOW);
        const stage = createMerchantTradeNo(ORDER, STAGE, NOW);
        expect(live).toMatch(/^BC123456[A-Z0-9]{12}$/);
        expect(stage).toMatch(/^BT123456[A-Z0-9]{12}$/);
        expect(live.slice(8, 16)).toBe(NOW.toString(36).toUpperCase());
    });

    it('隔 1 毫秒就是不同的編號（綠界要求永久不可重複）', () => {
        const numbers = Array.from({ length: 200 }, (_, i) => createMerchantTradeNo(ORDER, LIVE, NOW + i));
        expect(new Set(numbers).size).toBe(200);
    });

    it('辨識環境與所屬訂單', () => {
        const live = createMerchantTradeNo(ORDER, LIVE, NOW);
        expect([isTradeFromEnvironment(live, LIVE), isTradeFromEnvironment(live, STAGE)]).toEqual([true, false]);
        expect(tradeBelongsToOrder(live, ORDER)).toBe(true);
        expect(tradeBelongsToOrder(live, { order_id: 'ORD-123457' })).toBe(false);
        for (const odd of [undefined, null, '', live.slice(0, 19), `${live}0`, { length: 20 }]) {
            expect(tradeBelongsToOrder(odd, ORDER)).toBe(false);
        }
        expect(isTradeFromEnvironment(undefined, LIVE)).toBe(false);
    });

    it('訂單編號不足 6 碼時補 0', () => {
        expect(orderDigits('ORD-000042')).toBe('000042');
        expect(orderDigits('ORD-42')).toBe('000042');
        expect(orderDigits(null)).toBe('000000');
    });

    it('從編號算出多久以前建立；允許一分鐘的時鐘誤差，其他不合理的時間回傳 null', () => {
        const tradeNo = createMerchantTradeNo(ORDER, LIVE, NOW);
        expect(tradeAgeMs(tradeNo, NOW + 90_000)).toBe(90_000);
        expect(tradeAgeMs(tradeNo, NOW - 30_000)).toBe(0);
        expect(tradeAgeMs(tradeNo, NOW - 61_000)).toBeNull();
        for (const odd of [undefined, '', 'BC123456', `BC123456${'!'.repeat(12)}`]) expect(tradeAgeMs(odd, NOW)).toBeNull();
    });
});

describe('formatTradeDate：一律是台灣時間', () => {
    it.each([
        ['一般時間', Date.UTC(2026, 11, 29, 4, 5, 6), '2026/12/29 12:05:06'],
        ['UTC 還在前一天', Date.UTC(2026, 11, 30, 16, 0, 0), '2026/12/31 00:00:00'],
        ['跨年', Date.UTC(2026, 11, 31, 16, 0, 1), '2027/01/01 00:00:01'],
    ])('%s', (_name, time, expected) => {
        expect(formatTradeDate(new Date(time))).toBe(expected);
    });
});

describe('compactId／expandId：訂單列 id 放進 CustomField1', () => {
    it('去掉連字號後可以還原', () => {
        expect(compactId(RECEIPT)).toBe('11111111222243338444555555555555');
        expect(expandId(compactId(RECEIPT))).toBe(RECEIPT);
        expect(expandId(compactId(RECEIPT.toUpperCase()))).toBe(RECEIPT);
    });

    it.each([undefined, null, '', 'abc', 'g'.repeat(32), '1'.repeat(31), '1'.repeat(33), RECEIPT])('格式不對（%j）→ null', (value) => {
        expect(expandId(value)).toBeNull();
    });
});

// ─── 付款表單 ─────────────────────────────────────────────────────────────────

describe('buildCheckoutFields：送往綠界的欄位', () => {
    const tradeNo = 'BC123456MJQK8A5C0F1E';
    const build = (overrides = {}) => buildCheckoutFields({
        credentials: LIVE, order: ORDER, merchantTradeNo: tradeNo, siteBase: 'https://www.bcs.tw', now: new Date(NOW), ...overrides,
    });

    it('只有這些欄位，內容全部由伺服器產生', () => {
        const { CheckMacValue, ...fields } = build();
        expect(fields).toEqual({
            MerchantID: '1234567',
            MerchantTradeNo: tradeNo,
            MerchantTradeDate: '2026/12/29 12:00:00',
            PaymentType: 'aio',
            TotalAmount: '560',
            TradeDesc: '比創空間販創所線上訂單',
            ItemName: '販創所商品 5 件 訂單 ORD-123456',
            ReturnURL: 'https://www.bcs.tw/api/ecpay?action=notify',
            OrderResultURL: 'https://www.bcs.tw/api/ecpay?action=result',
            ClientBackURL: 'https://www.bcs.tw/store/payment/result?orderId=ORD-123456',
            ChoosePayment: 'Credit',
            EncryptType: '1',
            CustomField1: '11111111222243338444555555555555',
        });
        expect(verifySignature({ ...fields, CheckMacValue }, LIVE)).toBe(true);
    });

    it('導回商店的網址不帶訂單憑證（網址會進瀏覽紀錄與分析工具）', () => {
        const { ClientBackURL, OrderResultURL, ReturnURL } = build();
        for (const url of [ClientBackURL, OrderResultURL, ReturnURL]) expect(url).not.toContain('11111111');
        expect(new Set([ClientBackURL, OrderResultURL, ReturnURL]).size).toBe(3);
    });

    it('另外指定的通知主機只影響伺服器通知', () => {
        const fields = build({ credentials: { ...LIVE, callbackBase: 'https://hook.example.com' } });
        expect(fields.ReturnURL).toBe('https://hook.example.com/api/ecpay?action=notify');
        expect(fields.OrderResultURL).toMatch(/^https:\/\/www\.bcs\.tw\//);
    });

    it('數量不是整數的品項不會讓商品名稱出現奇怪的內容', () => {
        const items = [{ quantity: '<b>9</b>' }, { quantity: 1.5 }, null, { quantity: 2 }];
        expect(build({ order: { ...ORDER, items } }).ItemName).toBe('販創所商品 2 件 訂單 ORD-123456');
        expect(build({ order: { ...ORDER, items: 'x' } }).ItemName).toBe('販創所商品 0 件 訂單 ORD-123456');
    });

    it.each([0, -1, 1.5, 'abc', null, NaN, Infinity])('金額 %j → 拒絕', (amount) => {
        expect(() => build({ order: { ...ORDER, total_amount: amount } })).toThrow('付款金額必須是正整數');
    });

    it.each(['ORD-12345', 'ORD-1234567', 'ORD-123456&x=1', 'ord-123456', '', undefined])('訂單編號 %j → 拒絕', (orderId) => {
        expect(() => build({ order: { ...ORDER, order_id: orderId } })).toThrow('訂單編號格式不正確');
    });

    it.each(['', 'A'.repeat(21), 'BC-1', '測試', undefined, null])('交易編號 %j → 拒絕', (merchantTradeNo) => {
        expect(() => build({ merchantTradeNo })).toThrow();
    });

    it('任何欄位含有可以改變簽章原文的字元 → 拒絕（例如網址帶 &）', () => {
        expect(() => build({ siteBase: 'https://www.bcs.tw/?a=1&b=2' })).toThrow('ReturnURL');
    });

    it('付款頁網址跟著環境走', () => {
        expect(getCheckoutUrl(LIVE)).toBe('https://payment.ecpay.com.tw/Cashier/AioCheckOut/V5');
        expect(getCheckoutUrl(STAGE)).toBe('https://payment-stage.ecpay.com.tw/Cashier/AioCheckOut/V5');
    });
});

// ─── 付款結果通知 ─────────────────────────────────────────────────────────────

describe('normalizeNotification／authenticateNotification：收到的通知', () => {
    const base = {
        MerchantID: '1234567', MerchantTradeNo: 'BC123456MJQK8A5C0F1E', RtnCode: '1', TradeNo: '2612290000000001',
        TradeAmt: '560', SimulatePaid: '0', CustomField1: compactId(RECEIPT),
    };
    const signed = (fields = base, credentials = LIVE) => ({ ...fields, CheckMacValue: signFields(fields, credentials) });

    it('物件、字串、Buffer 三種內容都能解析成相同的欄位', () => {
        const fields = signed();
        const text = new URLSearchParams(fields).toString();
        for (const body of [fields, text, Buffer.from(text)]) expect(normalizeNotification(body)).toEqual({ ok: true, fields });
    });

    it.each([
        ['沒有內容', undefined, 'empty'],
        ['空字串', '', 'empty'],
        ['陣列', [signed()], 'empty'],
        ['欄位太多', { ...signed(), ...Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`X${i}`, '1'])) }, 'too_many_fields'],
        ['欄位名稱含等號', { ...signed(), 'A=1': '2' }, 'invalid_field_name'],
        ['欄位名稱過長', { ...signed(), ['A'.repeat(41)]: '1' }, 'invalid_field_name'],
        ['同名欄位（大小寫不同）', { ...signed(), rtnmsg: 'a', RtnMsg: 'b' }, 'duplicate_field'],
        ['同名欄位（字串內容重複）', `${new URLSearchParams(signed())}&RtnCode=0`, 'duplicate_field'],
        ['判斷付款用的欄位改了大小寫', (({ SimulatePaid, ...rest }) => ({ ...rest, simulatepaid: SimulatePaid }))(signed()), 'recased_field_name'],
        ['值是陣列', { ...signed(), RtnMsg: ['a', 'b'] }, 'invalid_value'],
        ['值含有 &', { ...signed(), RtnMsg: 'a&RtnCode=1' }, 'invalid_value'],
        ['值過長', { ...signed(), RtnMsg: 'a'.repeat(401) }, 'invalid_value'],
        ['特店編號不是數字', { ...signed(), MerchantID: 'x' }, 'invalid_merchant'],
        ['交易編號含符號', { ...signed(), MerchantTradeNo: 'BC-1' }, 'invalid_trade_no'],
        ['RtnCode 不是數字', { ...signed(), RtnCode: 'ok' }, 'invalid_rtn_code'],
        ['金額是負數', { ...signed(), TradeAmt: '-560' }, 'invalid_amount'],
        ['沒有檢查碼', base, 'invalid_check_mac'],
    ])('%s → 拒絕', (_name, body, reason) => {
        expect(normalizeNotification(body)).toEqual({ ok: false, reason });
    });

    it('通過格式檢查的內容，簽章原文只對應唯一一組欄位（無法重新切割來偽造）', () => {
        const parsed = normalizeNotification(signed({ ...base, RtnMsg: '交易=成功 100%+', CustomField2: '' }));
        expect(parsed.ok).toBe(true);
        const canonical = Object.entries(parsed.fields).map(([key, value]) => `${key}=${value}`).join('&');
        const resplit = Object.fromEntries(canonical.split('&').map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
        expect(resplit).toEqual(parsed.fields);
    });

    it('檢查碼正確才採信；交易編號還原成大寫', () => {
        expect(authenticateNotification(signed(), LIVE)).toMatchObject({ ok: true });
        expect(authenticateNotification(signed({ ...base, MerchantTradeNo: base.MerchantTradeNo.toLowerCase() }), LIVE).fields.MerchantTradeNo).toBe(base.MerchantTradeNo);
        expect(authenticateNotification(signed(base, STAGE), LIVE)).toEqual({ ok: false, reason: 'bad_check_mac' });
        expect(authenticateNotification(signed({ ...base, MerchantID: '7654321' }), LIVE)).toEqual({ ok: false, reason: 'wrong_merchant' });
    });
});

// ─── 查詢訂單 ─────────────────────────────────────────────────────────────────

describe('queryTrade：向綠界查詢交易', () => {
    const tradeNo = 'BC123456MJQK8A5C0F1E';
    const answer = (overrides = {}, credentials = LIVE) => {
        const trade = {
            CustomField1: compactId(RECEIPT), HandlingCharge: '15', ItemName: '販創所商品 5 件 訂單 ORD-123456', MerchantID: '1234567',
            MerchantTradeNo: tradeNo, PaymentDate: '2026/12/29 12:00:00', PaymentType: 'Credit_CreditCard', TradeAmt: '560',
            TradeDate: '2026/12/29 11:59:00', TradeNo: '2612290000000001', TradeStatus: '1', ...overrides,
        };
        trade.CheckMacValue = overrides.CheckMacValue ?? signFields(trade, credentials);
        return Object.entries(trade).map(([key, value]) => `${key}=${value}`).join('&');
    };
    const respond = (text, { ok = true, status = 200 } = {}) => vi.fn(async () => ({ ok, status, text: async () => text }));
    const ask = (fetchImpl, target = tradeNo) => queryTrade(LIVE, target, { fetchImpl, now: NOW });

    it('送出的內容：表單編碼、Unix 秒、檢查碼正確', async () => {
        const fetchImpl = respond(answer());
        const result = await ask(fetchImpl);
        expect(result).toMatchObject({ state: 'ok', trade: { TradeStatus: '1', TradeAmt: '560' } });

        const [url, init] = fetchImpl.mock.calls[0];
        expect(url).toBe('https://payment.ecpay.com.tw/Cashier/QueryTradeInfo/V5');
        expect(init).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
        const sent = Object.fromEntries(new URLSearchParams(init.body));
        expect(sent).toMatchObject({ MerchantID: '1234567', MerchantTradeNo: tradeNo, TimeStamp: String(NOW / 1000) });
        expect(verifySignature(sent, LIVE)).toBe(true);
        expect(init.signal).toBeInstanceOf(AbortSignal);
    });

    it('回應開頭的 BOM 與結尾換行不影響驗證', async () => {
        expect(await ask(respond(`\uFEFF${answer()}\r\n`))).toMatchObject({ state: 'ok' });
    });

    it.each([
        ['查詢太頻繁被擋（403）', respond('Forbidden', { ok: false, status: 403 }), 'http_403'],
        ['伺服器錯誤', respond('', { ok: false, status: 500 }), 'http_500'],
        ['一頁 HTML', respond('<html><body>maintenance</body></html>'), 'unverified_response'],
        ['空的回應', respond(''), 'unverified_response'],
        ['檢查碼不對', respond(answer({ CheckMacValue: 'F'.repeat(64) })), 'unverified_response'],
        ['別組金鑰簽的回應', respond(answer({}, STAGE)), 'unverified_response'],
        ['欄位重複', respond(`${answer()}&TradeStatus=1`), 'malformed_response'],
        ['別家特店的交易', respond(answer({ MerchantID: '7654321' })), 'mismatched_response'],
        ['別筆交易的結果', respond(answer({ MerchantTradeNo: 'BC999999MJQK8A5C0F1E' })), 'mismatched_response'],
        ['連不上', vi.fn(async () => { throw new TypeError('fetch failed'); }), 'network_error'],
        ['逾時', vi.fn(async () => { throw new DOMException('timed out', 'TimeoutError'); }), 'timeout'],
    ])('%s → 不可當成查詢結果', async (_name, fetchImpl, reason) => {
        expect(await ask(fetchImpl)).toEqual({ state: 'unavailable', reason });
    });

    it('交易編號格式不對時不送出查詢', async () => {
        const fetchImpl = respond(answer());
        for (const odd of ['', 'A'.repeat(21), 'BC-1', null]) {
            expect(await ask(fetchImpl, odd)).toEqual({ state: 'unavailable', reason: 'invalid_trade_no' });
        }
        expect(fetchImpl).not.toHaveBeenCalled();
    });
});

describe('classifyTrade：查詢結果能不能認定已收款', () => {
    const paid = { TradeStatus: '1', TradeAmt: '560', CustomField1: compactId(RECEIPT) };
    it.each([
        ['已付款、金額與訂單都相符', paid, 'paid'],
        ['尚未付款', { ...paid, TradeStatus: '0' }, 'unpaid'],
        ['消費者沒有完成付款', { ...paid, TradeStatus: '10200095' }, 'failed'],
        ['查無此交易', { TradeStatus: '10200047' }, 'failed'],
        // 看不懂的結果不可當成「確定沒付款」：那會讓客人立刻再付一次
        ['沒見過的狀態代碼', { ...paid, TradeStatus: '10200050' }, 'unknown'],
        ['狀態前後多了空白', { ...paid, TradeStatus: ' 1' }, 'unknown'],
        ['沒有狀態', { ...paid, TradeStatus: undefined }, 'unknown'],
        ['沒有內容', null, 'unknown'],
        ['金額不同', { ...paid, TradeAmt: '1' }, 'mismatch'],
        ['沒有金額', { ...paid, TradeAmt: undefined }, 'mismatch'],
        ['別張訂單的識別', { ...paid, CustomField1: '0'.repeat(32) }, 'mismatch'],
        ['沒有訂單識別', { ...paid, CustomField1: '' }, 'mismatch'],
    ])('%s → %s', (_name, trade, expected) => {
        expect(classifyTrade(trade, ORDER)).toBe(expected);
    });
});
