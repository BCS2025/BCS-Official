/**
 * 前台金流入口（src/lib/paymentService.js）在瀏覽器端的行為。
 * 用最小的 window／document／fetch 替身在 Node 裡執行，不需要瀏覽器。
 */
import fs from 'node:fs';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    auditOrderAmount,
    clearPendingOrder,
    clearReceiptFromUrl,
    confirmLinePayPayment,
    getBankTransferInfo,
    getCardPaymentStatus,
    getPaymentConfig,
    getPaymentMethodLabel,
    getPaymentStatusLabel,
    initiatePayment,
    isInAppBrowser,
    isOnlinePayment,
    markOrderSettled,
    onPendingOrderChange,
    readPendingOrder,
    readReceiptFromUrl,
    readSettledOrder,
    reconcileCardPayment,
    recordCardRefund,
    refundLinePay,
    rememberPendingOrder,
    startOnlinePayment,
    submitPaymentForm,
    verifyOrderAmount,
} from '../lib/paymentService';

const ORDER_ID = 'ORD-123456';
const RECEIPT = '11111111-2222-4333-8444-555555555555';
const STORAGE_KEY = 'bcs_pending_payment';
const SETTLED_KEY = 'bcs_settled_payment';
const CHECKOUT_URL = 'https://payment.ecpay.com.tw/Cashier/AioCheckOut/V5';
const CLOSED = { creditCard: { enabled: false, test: false }, linePay: { enabled: false, test: false } };
const UNREADABLE = { ...CLOSED, failed: true }; // 讀不到設定，和「沒有開放」分得出來

let browser; // 目前測試的瀏覽器替身

function installBrowser({ hash = '', pathname = '/store/payment/result', search = `?orderId=${ORDER_ID}`, storage } = {}) {
    const saved = new Map();
    const savedInTab = new Map();
    const memoryStorage = map => ({
        getItem: key => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => { map.set(key, String(value)); },
        removeItem: key => { map.delete(key); },
    });
    const submitted = [];
    const location = { hash, pathname, search, assign: vi.fn() };
    browser = {
        saved,
        savedInTab,
        submitted,
        location,
        window: {
            location,
            localStorage: storage || memoryStorage(saved),
            sessionStorage: storage || memoryStorage(savedInTab),
            history: {
                state: { idx: 3 },
                replaceState: vi.fn((_state, _title, url) => {
                    const next = new URL(url, 'https://www.bcs.tw');
                    Object.assign(location, { pathname: next.pathname, search: next.search, hash: next.hash });
                }),
            },
        },
    };
    vi.stubGlobal('window', browser.window);
    vi.stubGlobal('document', {
        createElement: tag => ({ tag, style: {}, children: [], appendChild(child) { this.children.push(child); }, submit() { submitted.push(this); } }),
        body: { appendChild: vi.fn() },
    });
}

/** 讓下一次（或每一次）fetch 回應指定的內容 */
function respond(body, { status = 200, json = true } = {}) {
    const fetchMock = vi.fn(async () => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => { if (!json) throw new SyntaxError('Unexpected token <'); return body; },
    }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}
const sentBody = (fetchMock, call = 0) => JSON.parse(fetchMock.mock.calls[call][1].body);

/** 伺服器一直沒有回應；和真的瀏覽器一樣，請求被中止時會丟出 AbortError */
function hang() {
    vi.stubGlobal('fetch', vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
        const abort = () => reject(new DOMException('aborted', 'AbortError'));
        if (signal.aborted) abort();
        signal.addEventListener('abort', abort);
    })));
}

beforeEach(() => installBrowser());
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('getPaymentConfig：讀不到就當作沒有開放線上付款', () => {
    it('依伺服器設定回傳', async () => {
        const fetchMock = respond({ creditCard: { enabled: true, test: true }, linePay: { enabled: true, test: false } });
        expect(await getPaymentConfig()).toEqual({ creditCard: { enabled: true, test: true }, linePay: { enabled: true, test: false } });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][0]).toBe('/api/ecpay?action=config');
        expect(fetchMock.mock.calls[0][1]).toMatchObject({ cache: 'no-store' });
    });

    it.each([[{ creditCard: { enabled: 'true' }, linePay: { enabled: 1 } }], [{ creditCard: true }], [{}]])(
        '內容不是明確的 true（%j）→ 不開放', async (body) => {
            respond(body);
            expect(await getPaymentConfig()).toEqual(CLOSED);
        });

    it('偶發的連線失敗：隔一下再試一次就讀到', async () => {
        vi.useFakeTimers();
        const good = { ok: true, status: 200, json: async () => ({ creditCard: { enabled: true } }) };
        const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('network')).mockResolvedValue(good);
        vi.stubGlobal('fetch', fetchMock);
        const pending = getPaymentConfig();
        await vi.advanceTimersByTimeAsync(1500);
        expect((await pending).creditCard.enabled).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each([
        ['一直連不上', () => vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network'); }))],
        ['伺服器錯誤', () => respond({}, { status: 500 })],
        ['回傳的是網頁（API 不存在時，本站會回 200 的 index.html）', () => respond(null, { json: false })],
        ['沒有內容', () => respond(null)],
        ['伺服器一直沒有回應', () => hang()],
    ])('%s → 只試兩次，全部關閉，並標示是讀取失敗', async (_name, install) => {
        vi.useFakeTimers();
        install();
        const pending = getPaymentConfig();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await pending).toEqual(UNREADABLE);
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('客人已離開頁面（取消）→ 不再重試', async () => {
        const controller = new AbortController();
        const fetchMock = vi.fn(async () => { controller.abort(); throw new DOMException('aborted', 'AbortError'); });
        vi.stubGlobal('fetch', fetchMock);
        expect(await getPaymentConfig(controller.signal)).toEqual(UNREADABLE);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});

describe('等待伺服器有時間上限：連線斷在半路時，畫面不可以一直停在「處理中」', () => {
    const NO_ANSWER = '伺服器沒有回應，可能是網路不穩。';
    const target = { orderId: ORDER_ID, rowId: RECEIPT, accessToken: 't' };

    /** 呼叫後經過 ms 毫秒，回傳 { settled, error } */
    async function after(ms, run) {
        const seen = { settled: false, error: null };
        run().then(() => { seen.settled = true; }, (error) => { seen.settled = true; seen.error = error; });
        await vi.advanceTimersByTimeAsync(ms);
        return seen;
    }

    beforeEach(() => vi.useFakeTimers());

    it.each([
        ['核對金額', () => verifyOrderAmount({ items: [], shippingMethod: 'store', totalAmount: 1 }), 20_000],
        ['查詢付款狀態', () => getCardPaymentStatus({ orderId: ORDER_ID, receipt: RECEIPT }), 20_000],
        ['匯款資訊', () => getBankTransferInfo(ORDER_ID, RECEIPT), 20_000],
        ['建立信用卡付款', () => initiatePayment({ orderId: ORDER_ID, receipt: RECEIPT, paymentMethod: 'credit_card' }), 65_000],
        ['建立 LINE Pay 付款', () => initiatePayment({ orderId: ORDER_ID, receipt: RECEIPT, paymentMethod: 'line_pay' }), 65_000],
        ['確認 LINE Pay 付款', () => confirmLinePayPayment({ orderId: ORDER_ID, transactionId: '1' }), 65_000],
        ['LINE Pay 退款', () => refundLinePay(target), 65_000],
        ['向綠界核對', () => reconcileCardPayment(target), 65_000],
        ['記錄退款', () => recordCardRefund(target), 65_000],
    ])('%s：時間到才放棄，錯誤不是「取消」', async (_name, run, limit) => {
        hang();
        expect(await after(limit - 1, run)).toEqual({ settled: false, error: null });
        await vi.advanceTimersByTimeAsync(1);
        const { error } = await after(limit, run);
        expect(error.message).toBe(NO_ANSWER);
        expect(error.name).toBe('Error');
        expect(error.code ?? null).toBeNull();
    });

    it('回應的開頭已經收到、內容卻一直沒有傳完：一樣會放棄', async () => {
        vi.stubGlobal('fetch', vi.fn(async (_url, { signal }) => ({
            ok: true, status: 200, json: () => new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
            }),
        })));
        const { error } = await after(65_000, () => confirmLinePayPayment({ orderId: ORDER_ID, transactionId: '1' }));
        expect(error.message).toBe(NO_ANSWER);
    });

    it('客人離開頁面而取消：維持 AbortError，呼叫端才知道可以忽略', async () => {
        hang();
        const controller = new AbortController();
        const pending = after(1000, () => getCardPaymentStatus({ orderId: ORDER_ID, receipt: RECEIPT, signal: controller.signal }));
        controller.abort();
        expect((await pending).error.name).toBe('AbortError');

        const cancelled = await after(0, () => getCardPaymentStatus({ orderId: ORDER_ID, receipt: RECEIPT, signal: controller.signal }));
        expect(cancelled.error.name).toBe('AbortError');
    });

    it('收到回應後不留下計時器與監聽', async () => {
        respond({ paymentStatus: 'pending' });
        const controller = new AbortController();
        const removed = vi.spyOn(controller.signal, 'removeEventListener');
        await getCardPaymentStatus({ orderId: ORDER_ID, receipt: RECEIPT, signal: controller.signal });
        expect(vi.getTimerCount()).toBe(0);
        expect(removed).toHaveBeenCalledTimes(1);
    });
});

describe('伺服器回了 200，內容卻不是結果（例如代管平台的頁面）：後台不可以顯示成功', () => {
    const target = { orderId: ORDER_ID, rowId: RECEIPT, accessToken: 't' };

    it.each([
        ['LINE Pay 退款', () => refundLinePay(target), 'unconfirmed'],
        ['記錄退款', () => recordCardRefund(target), 'unconfirmed'],
        ['向綠界核對', () => reconcileCardPayment(target), null],
        ['核對金額', () => auditOrderAmount(target), null],
    ])('%s', async (_name, run, code) => {
        for (const [body, options] of [[null, { json: false }], [{}], [{ ok: 'true', status: 1 }], [null]]) {
            respond(body, options);
            await expect(run()).rejects.toMatchObject({ message: expect.stringContaining('不完整'), code });
        }
    });
});

describe('verifyOrderAmount：送出訂單前的金額核對', () => {
    const input = { items: [{ productId: 'p1' }], couponCode: null, shippingMethod: 'store', totalAmount: 560 };

    it('一致', async () => {
        const fetchMock = respond({ ok: true, expected: 560 });
        expect(await verifyOrderAmount(input)).toEqual({ ok: true });
        expect(fetchMock.mock.calls[0][0]).toBe('/api/ecpay?action=quote');
        expect(sentBody(fetchMock)).toEqual(input);
    });

    it('不一致：回報原因與正確金額', async () => {
        respond({ ok: false, reason: 'coupon_invalid', message: '優惠碼已失效', expected: 660 });
        expect(await verifyOrderAmount(input)).toEqual({ ok: false, reason: 'coupon_invalid', message: '優惠碼已失效', expected: 660 });
        respond({ ok: false, expected: 'abc' });
        expect(await verifyOrderAmount(input)).toEqual({ ok: false, reason: 'amount_mismatch', message: '金額無法確認', expected: null });
    });

    it.each([
        ['伺服器錯誤', { error: '系統忙碌中，請稍後再試' }, { status: 500 }],
        ['回傳的是網頁', null, { json: false }],
        ['內容沒有結論', {}, {}],
        ['結論不是布林值', { ok: 'true' }, {}],
    ])('%s → 丟出錯誤，不可當成金額正確', async (_name, body, options) => {
        respond(body, options);
        await expect(verifyOrderAmount(input)).rejects.toThrow();
    });
});

describe('initiatePayment：只接受金流官方的付款網址', () => {
    const start = paymentMethod => initiatePayment({ orderId: ORDER_ID, receipt: RECEIPT, paymentMethod });

    it('信用卡：回傳要送往綠界的表單', async () => {
        const fetchMock = respond({ action: CHECKOUT_URL, fields: { MerchantID: '1' }, test: false });
        expect(await start('credit_card')).toEqual({ method: 'credit_card', form: { action: CHECKOUT_URL, fields: { MerchantID: '1' } }, test: false });
        expect(fetchMock.mock.calls[0][0]).toBe('/api/ecpay?action=checkout');
        expect(sentBody(fetchMock)).toEqual({ orderId: ORDER_ID, receipt: RECEIPT });
    });

    it.each([
        'http://payment.ecpay.com.tw/Cashier/AioCheckOut/V5',
        'https://payment.ecpay.com.tw.evil.example/Cashier/AioCheckOut/V5',
        'https://payment.ecpay.com.tw@evil.example/Cashier/AioCheckOut/V5',
        `${CHECKOUT_URL}/`,
        `${CHECKOUT_URL}?next=evil`,
        'javascript:alert(1)',
        [CHECKOUT_URL],
        undefined,
    ])('信用卡：付款網址 %j → 拒絕', async (action) => {
        respond({ action, fields: { a: '1' } });
        await expect(start('credit_card')).rejects.toThrow('信用卡付款資料不完整');
        expect(() => submitPaymentForm({ action, fields: {} })).toThrow('付款網址不正確');
        expect(browser.submitted).toHaveLength(0);
    });

    it.each([[undefined], [null], ['a=1']])('信用卡：表單欄位 %j → 拒絕', async (fields) => {
        respond({ action: CHECKOUT_URL, fields });
        await expect(start('credit_card')).rejects.toThrow('信用卡付款資料不完整');
    });

    it('LINE Pay：回傳付款網址', async () => {
        respond({ paymentUrl: 'https://web-pay.line.me/pay', transactionId: '2026122900123456789' });
        expect(await start('line_pay')).toEqual({ method: 'line_pay', redirectUrl: 'https://web-pay.line.me/pay', transactionId: '2026122900123456789' });
    });

    it.each(['http://web-pay.line.me/pay', 'javascript:alert(1)', 'line://pay', '', undefined, ['https://a']])(
        'LINE Pay：付款網址 %j → 拒絕', async (paymentUrl) => {
            respond({ paymentUrl });
            await expect(start('line_pay')).rejects.toThrow('LINE Pay 未回傳付款網址');
        });

    it('伺服器拒絕時，錯誤帶有代碼與狀態碼，供結果頁判斷下一步', async () => {
        respond({ error: '這筆訂單已完成付款，請勿重複付款', code: 'already_paid' }, { status: 409 });
        await expect(start('credit_card')).rejects.toMatchObject({ message: '這筆訂單已完成付款，請勿重複付款', code: 'already_paid', status: 409 });
        respond(null, { status: 502, json: false });
        await expect(start('line_pay')).rejects.toMatchObject({ message: 'LINE Pay 付款建立失敗（502）', code: null, status: 502 });
    });

    it('銀行轉帳不呼叫任何 API', async () => {
        const fetchMock = respond({});
        expect(await start('bank_transfer')).toEqual({ method: 'bank_transfer' });
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('submitPaymentForm：把瀏覽器帶到綠界付款頁', () => {
    it('整頁 POST；欄位內容當成純文字放進隱藏欄位', () => {
        submitPaymentForm({ action: CHECKOUT_URL, fields: { ItemName: '"><script>alert(1)</script>', TotalAmount: 560 } });
        expect(browser.submitted).toHaveLength(1);
        const [form] = browser.submitted;
        expect(form).toMatchObject({ tag: 'form', method: 'POST', action: CHECKOUT_URL, acceptCharset: 'UTF-8' });
        expect(form.target).toBeUndefined();
        expect(form.children.map(({ tag, type, name, value }) => ({ tag, type, name, value }))).toEqual([
            { tag: 'input', type: 'hidden', name: 'ItemName', value: '"><script>alert(1)</script>' },
            { tag: 'input', type: 'hidden', name: 'TotalAmount', value: '560' },
        ]);
    });
});

describe('startOnlinePayment：離開本站去付款', () => {
    const start = (paymentMethod, extra = {}) => startOnlinePayment({ orderId: ORDER_ID, receipt: RECEIPT, paymentMethod, totalAmount: 560, ...extra });

    it.each([
        ['credit_card', { action: CHECKOUT_URL, fields: { a: '1' } }, () => browser.submitted.length === 1],
        ['line_pay', { paymentUrl: 'https://web-pay.line.me/pay' }, () => browser.location.assign.mock.calls.length === 1],
    ])('%s：先記住訂單，再建立付款，最後離開', async (paymentMethod, reply, hasLeft) => {
        let rememberedFirst = false;
        vi.stubGlobal('fetch', vi.fn(async () => {
            rememberedFirst = readPendingOrder(ORDER_ID) !== null;
            return { ok: true, status: 200, json: async () => reply };
        }));
        await start(paymentMethod);
        expect(rememberedFirst).toBe(true);
        expect(hasLeft()).toBe(true);
        expect(readPendingOrder(ORDER_ID)).toEqual({ orderId: ORDER_ID, receipt: RECEIPT, paymentMethod, totalAmount: 560 });
    });

    it.each(['credit_card', 'line_pay'])('%s：等 beforeLeave 完成才離開', async (paymentMethod) => {
        respond({ action: CHECKOUT_URL, fields: { a: '1' }, paymentUrl: 'https://web-pay.line.me/pay' });
        const left = () => browser.submitted.length + browser.location.assign.mock.calls.length;
        let release;
        const pending = start(paymentMethod, { beforeLeave: new Promise(resolve => { release = resolve; }) });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(left()).toBe(0);
        release();
        await pending;
        expect(left()).toBe(1);
    });

    it('建立付款失敗：不離開本站，仍記得訂單（可以重新付款）', async () => {
        respond({ error: '系統忙碌中，請稍後再試' }, { status: 500 });
        await expect(start('credit_card')).rejects.toThrow('系統忙碌中');
        expect(browser.submitted).toHaveLength(0);
        expect(readPendingOrder(ORDER_ID)).not.toBeNull();
    });

    it('瀏覽器不能儲存資料時仍可付款', async () => {
        const refuse = () => { throw new DOMException('denied', 'SecurityError'); };
        installBrowser({ storage: { getItem: refuse, setItem: refuse, removeItem: refuse } });
        respond({ action: CHECKOUT_URL, fields: { a: '1' } });
        await start('credit_card');
        expect(browser.submitted).toHaveLength(1);
        expect(readPendingOrder(ORDER_ID)).toBeNull();
        expect(() => clearPendingOrder(ORDER_ID)).not.toThrow();
    });

    it('銀行轉帳不走這裡', async () => {
        await expect(start('bank_transfer')).rejects.toThrow('不需要線上付款');
    });
});

describe('付款中的訂單：存在這台裝置，24 小時後失效', () => {
    const remember = (overrides = {}) => rememberPendingOrder({ orderId: ORDER_ID, receipt: RECEIPT, paymentMethod: 'credit_card', totalAmount: 560, ...overrides });
    const DAY = 24 * 60 * 60 * 1000;

    it('可以讀回；指定別張訂單則讀不到', () => {
        remember();
        expect(readPendingOrder()).toEqual({ orderId: ORDER_ID, receipt: RECEIPT, paymentMethod: 'credit_card', totalAmount: 560 });
        expect(readPendingOrder(ORDER_ID)).not.toBeNull();
        expect(readPendingOrder('ORD-999999')).toBeNull();
    });

    it('超過 24 小時、或裝置時鐘被往回調 → 視為沒有紀錄', () => {
        vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
        remember();
        vi.setSystemTime(1_800_000_000_000 + DAY);
        expect(readPendingOrder()).not.toBeNull();
        vi.setSystemTime(1_800_000_000_000 + DAY + 1);
        expect(readPendingOrder()).toBeNull();
        vi.setSystemTime(1_800_000_000_000 - 1);
        expect(readPendingOrder()).toBeNull();
    });

    it.each([
        ['訂單編號格式不對', { orderId: 'ORD-1' }],
        ['憑證格式不對', { receipt: 'abc' }],
        ['憑證是物件', { receipt: {} }],
        ['不是線上付款', { paymentMethod: 'bank_transfer' }],
        ['不認得的付款方式', { paymentMethod: 'bitcoin' }],
    ])('%s → 視為沒有紀錄', (_name, overrides) => {
        remember(overrides);
        expect(readPendingOrder()).toBeNull();
    });

    it.each(['{', 'null', '[]', '"x"', '{}', '123'])('儲存內容損壞（%s）→ 視為沒有紀錄', (text) => {
        browser.saved.set(STORAGE_KEY, text);
        expect(readPendingOrder()).toBeNull();
    });

    it('金額不是數字時不顯示金額', () => {
        remember({ totalAmount: 'abc' });
        expect(readPendingOrder().totalAmount).toBeNull();
        remember({ totalAmount: undefined });
        expect(readPendingOrder().totalAmount).toBeNull();
    });

    it('清除：指定訂單時，只清掉同一張', () => {
        remember();
        clearPendingOrder('ORD-999999');
        expect(readPendingOrder()).not.toBeNull();
        clearPendingOrder(ORDER_ID);
        expect(browser.saved.has(STORAGE_KEY)).toBe(false);
        remember();
        clearPendingOrder();
        expect(browser.saved.has(STORAGE_KEY)).toBe(false);
    });
});

describe('已經收款的訂單：只留在這個分頁', () => {
    const settle = () => {
        rememberPendingOrder({ orderId: ORDER_ID, receipt: RECEIPT, paymentMethod: 'credit_card', totalAmount: 560 });
        markOrderSettled({ orderId: ORDER_ID, receipt: RECEIPT });
    };

    it('購物車不再提醒付款；同一個分頁重新整理後仍查得到這張訂單', () => {
        settle();
        expect(readPendingOrder()).toBeNull();
        expect(browser.saved.size).toBe(0); // 憑證沒有留在 localStorage
        expect(readSettledOrder(ORDER_ID)).toEqual({ orderId: ORDER_ID, receipt: RECEIPT, paymentMethod: 'credit_card', totalAmount: null });
    });

    it('只清掉同一張訂單的付款紀錄，另一張付款中的訂單不受影響', () => {
        rememberPendingOrder({ orderId: 'ORD-999999', receipt: RECEIPT, paymentMethod: 'line_pay', totalAmount: 100 });
        markOrderSettled({ orderId: ORDER_ID, receipt: RECEIPT });
        expect(readPendingOrder('ORD-999999')).not.toBeNull();
    });

    it('問的是別張訂單、或沒有指定訂單 → 沒有紀錄', () => {
        settle();
        expect(readSettledOrder('ORD-999999')).toBeNull();
        expect(readSettledOrder(null)).toBeNull();
        expect(readSettledOrder(undefined)).toBeNull();
    });

    it.each(['{', 'null', '[]', '"x"', '{}', '123', `{"orderId":"${ORDER_ID}","receipt":"abc"}`, `{"orderId":"${ORDER_ID}","receipt":{}}`])(
        '儲存內容損壞（%s）→ 沒有紀錄', (text) => {
            browser.savedInTab.set(SETTLED_KEY, text);
            expect(readSettledOrder(ORDER_ID)).toBeNull();
        });

    it('停用儲存空間時不會當掉', () => {
        const blocked = () => { throw new Error('SecurityError'); };
        installBrowser({ storage: { getItem: blocked, setItem: blocked, removeItem: blocked } });
        expect(() => markOrderSettled({ orderId: ORDER_ID, receipt: RECEIPT })).not.toThrow();
        expect(readSettledOrder(ORDER_ID)).toBeNull();
        Object.defineProperty(browser.window, 'sessionStorage', { get: blocked });
        expect(() => markOrderSettled({ orderId: ORDER_ID, receipt: RECEIPT })).not.toThrow();
        expect(readSettledOrder(ORDER_ID)).toBeNull();
    });
});

describe('onPendingOrderChange：付款中的訂單在別處改變時重新讀取', () => {
    it('另一個分頁付完款、清空儲存空間、或從瀏覽器快取還原時才通知；取消訂閱後不再通知', () => {
        const events = new EventTarget();
        Object.assign(browser.window, {
            addEventListener: events.addEventListener.bind(events),
            removeEventListener: events.removeEventListener.bind(events),
        });
        const send = (type, fields) => events.dispatchEvent(Object.assign(new Event(type), fields));
        const listener = vi.fn();
        const stop = onPendingOrderChange(listener);

        send('storage', { key: 'cart' });
        send('pageshow', { persisted: false });
        expect(listener).not.toHaveBeenCalled();

        send('storage', { key: STORAGE_KEY });
        send('storage', { key: null });
        send('pageshow', { persisted: true });
        expect(listener).toHaveBeenCalledTimes(3);

        stop();
        send('storage', { key: STORAGE_KEY });
        send('pageshow', { persisted: true });
        expect(listener).toHaveBeenCalledTimes(3);
    });
});

describe('網址裡的訂單憑證：讀完就從網址列移除', () => {
    // index.html 最前面、排在所有分析工具之前的那段程式
    const [stashScript] = /<script>\s*\(function[\s\S]*?__bcsReceipt[\s\S]*?<\/script>/.exec(fs.readFileSync('index.html', 'utf8'));
    const runStash = () => vm.runInNewContext(stashScript.replace(/<\/?script>/g, ''), { window: browser.window });

    it('排在分析工具之前；收進記憶體後，網址列不再有憑證', () => {
        const html = fs.readFileSync('index.html', 'utf8');
        expect(html.indexOf('__bcsReceipt')).toBeLessThan(html.indexOf('googletagmanager.com/gtag'));

        installBrowser({ hash: `#receipt=${RECEIPT}` });
        runStash();
        expect(browser.location).toMatchObject({ pathname: '/store/payment/result', search: `?orderId=${ORDER_ID}`, hash: '' });
        expect(readReceiptFromUrl()).toBe(RECEIPT);
        expect(readReceiptFromUrl()).toBe(RECEIPT); // 可以重複讀取
        clearReceiptFromUrl();
        expect(readReceiptFromUrl()).toBeNull();
        expect(() => clearReceiptFromUrl()).not.toThrow();
    });

    it('其他頁面、或內容不是憑證時不動作', () => {
        for (const options of [{ pathname: '/store/cart', hash: `#receipt=${RECEIPT}` }, { hash: '#receipt=abc' }, { hash: '#section' }]) {
            installBrowser(options);
            runStash();
            expect(browser.window.history.replaceState).not.toHaveBeenCalled();
            expect(browser.window).not.toHaveProperty('__bcsReceipt');
        }
    });

    it('那段程式沒有執行時（例如站內導頁），直接從網址讀取並清除', () => {
        installBrowser({ hash: `#receipt=${RECEIPT}` });
        expect(readReceiptFromUrl()).toBe(RECEIPT);
        clearReceiptFromUrl();
        expect(browser.window.history.replaceState).toHaveBeenCalledWith({ idx: 3 }, '', `/store/payment/result?orderId=${ORDER_ID}`);
        expect(readReceiptFromUrl()).toBeNull();
    });

    it.each(['#receipt=', '#receipt=not-a-uuid', `#receipt=${RECEIPT}&x=1`, `#x=1&receipt=${RECEIPT}`, `#RECEIPT=${RECEIPT}`, '#section', ''])(
        '網址 %j → 沒有憑證', (hash) => {
            installBrowser({ hash });
            expect(readReceiptFromUrl()).toBeNull();
        });

    it('一般的頁內連結（#section）不會被清掉', () => {
        installBrowser({ hash: '#section' });
        clearReceiptFromUrl();
        expect(browser.window.history.replaceState).not.toHaveBeenCalled();
    });
});

describe('後台工具：只有登入的管理員憑證會放進標頭', () => {
    it.each([
        ['核對付款', () => reconcileCardPayment({ orderId: ORDER_ID, rowId: RECEIPT, accessToken: 'admin-token' }), '/api/ecpay?action=reconcile', { orderId: ORDER_ID, rowId: RECEIPT }],
        ['核對金額', () => auditOrderAmount({ orderId: ORDER_ID, rowId: RECEIPT, accessToken: 'admin-token' }), '/api/ecpay?action=audit', { orderId: ORDER_ID, rowId: RECEIPT }],
        ['記錄退款', () => recordCardRefund({ orderId: ORDER_ID, rowId: RECEIPT, refundAmount: 100, accessToken: 'admin-token' }), '/api/ecpay?action=refund', { orderId: ORDER_ID, rowId: RECEIPT, refundAmount: 100, fullyRefunded: false }],
        ['LINE Pay 退款', () => refundLinePay({ orderId: ORDER_ID, rowId: RECEIPT, accessToken: 'admin-token' }), '/api/linepay/refund', { orderId: ORDER_ID, rowId: RECEIPT, refundAmount: null }],
    ])('%s', async (_name, run, url, body) => {
        const fetchMock = respond({ ok: true, status: 'already_paid' });
        await run();
        expect(fetchMock.mock.calls[0][0]).toBe(url);
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer admin-token');
        expect(sentBody(fetchMock)).toEqual(body);

        respond({ error: '此帳號無管理員權限' }, { status: 403 });
        await expect(run()).rejects.toMatchObject({ message: '此帳號無管理員權限', status: 403 });
    });

    it('客人使用的功能不帶授權標頭', async () => {
        const fetchMock = respond({ ok: true });
        await getCardPaymentStatus({ orderId: ORDER_ID, receipt: RECEIPT });
        await confirmLinePayPayment({ orderId: ORDER_ID, transactionId: '1' });
        for (const [, init] of fetchMock.mock.calls) expect(init.headers).not.toHaveProperty('Authorization');
    });

    it('金額留白時明確送出 null（代表全額），0 元照實送出由伺服器拒絕', async () => {
        const fetchMock = respond({ ok: true });
        await recordCardRefund({ orderId: ORDER_ID, rowId: RECEIPT, accessToken: 't' });
        await recordCardRefund({ orderId: ORDER_ID, rowId: RECEIPT, refundAmount: 0, accessToken: 't' });
        expect([sentBody(fetchMock, 0).refundAmount, sentBody(fetchMock, 1).refundAmount]).toEqual([null, 0]);
    });
});

describe('getBankTransferInfo：匯款資訊', () => {
    it('資料不完整時丟出錯誤，不顯示半套帳號', async () => {
        respond({ bank: '測試銀行', account: '000-000' });
        expect(await getBankTransferInfo(ORDER_ID, RECEIPT)).toEqual({ bank: '測試銀行', account: '000-000', accountName: null });
        respond({ bank: '測試銀行' });
        await expect(getBankTransferInfo(ORDER_ID, RECEIPT)).rejects.toThrow('匯款資料不完整');
        respond({}, { status: 404 });
        await expect(getBankTransferInfo(ORDER_ID, RECEIPT)).rejects.toThrow('匯款資訊暫時無法讀取');
    });
});

describe('isInAppBrowser：App 內建瀏覽器', () => {
    it.each([
        ['LINE（iPhone）', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/14.20.0', true],
        ['LINE（Android）', 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0 Mobile Safari/537.36 Line/14.19.1/IAB', true],
        ['Facebook', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/22B83 [FBAN/FBIOS;FBAV/490.0.0;FBBV/1]', true],
        ['Instagram', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/22B83 Instagram 360.0.0.30.109', true],
        ['微信', 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/116.0 Mobile Safari/537.36 MicroMessenger/8.0.50', true],
        ['Safari', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1', false],
        ['Chrome（Android）', 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', false],
        ['Edge（Windows）', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0', false],
        ['Firefox（文字含 Line 但不是 LINE）', 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0 Outline/1.0', false],
        ['沒有資料', '', false],
    ])('%s', (_name, userAgent, expected) => {
        expect(isInAppBrowser(userAgent)).toBe(expected);
    });
});

describe('名稱與分類', () => {
    it('線上付款只有信用卡與 LINE Pay', () => {
        expect(['bank_transfer', 'line_pay', 'credit_card', undefined, 'x'].map(isOnlinePayment)).toEqual([false, true, true, false, false]);
    });

    it('後台與信件用的中文名稱', () => {
        expect(['bank_transfer', 'line_pay', 'credit_card', 'x'].map(getPaymentMethodLabel)).toEqual(['銀行轉帳', 'LINE Pay', '信用卡', 'x']);
        expect(['pending', 'paid', 'failed', 'refunded', 'partial_refunded', 'x'].map(getPaymentStatusLabel))
            .toEqual(['待付款', '已付款', '付款失敗', '已退款', '部分退款', '未知']);
    });
});
