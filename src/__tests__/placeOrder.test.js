import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { summarizeCheckout } from '../lib/checkoutFlow';
import { isLogisticsConsistent } from '../lib/orderTotals.js';
import { NOTIFY_WAIT_MS, buildOrderData, describeAttempt, placeOrder } from '../lib/placeOrder';

const RECEIPT = '11111111-2222-4333-8444-555555555555';
const STORE = { id: 'store', price: 60, free_shipping_threshold: 599 };
const PRODUCTS = [{ id: 'lamp', needsProof: false }, { id: 'photo', needsProof: true }];
const CUSTOMER = {
    name: '王小明', phone: '0912345678', email: 'a@example.com', address: '', shippingMethod: 'store', needProof: 'no',
    cvsStoreId: '123456', cvsStoreName: '測試門市', cvsStoreAddress: '台南市', cvsStoreBrand: 'UNIMARTC2C',
    zipCode: '', city: '', district: '', pickupLocation: '', pickupDate: '', pickupTime: '',
};

let log;      // 外部動作的呼叫順序
let actions;

beforeEach(() => {
    log = [];
    const step = (name, result) => vi.fn(async () => { log.push(name); return result; });
    actions = {
        verifyOrderAmount: step('quote', { ok: true }),
        uploadFile: vi.fn(async (file) => { log.push(`upload:${file.name}`); return `https://files.test/${file.name}`; }),
        createOrder: step('create', { orderId: 'ORD-123456', receipt: RECEIPT }),
        notifyOrder: step('notify'),
        checkLowStock: step('stock'),
        startOnlinePayment: step('pay'),
        onPlaced: vi.fn(() => { log.push('placed'); }),
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

function input(overrides = {}) {
    const cart = overrides.cart || [{ _id: '1', productId: 'lamp', productName: '夜燈', quantity: 2, price: 400 }];
    const shippingMethod = overrides.shippingMethod || STORE;
    return {
        cart,
        customer: CUSTOMER,
        products: PRODUCTS,
        shippingMethod,
        summary: summarizeCheckout({ cart, coupon: overrides.coupon ?? null, shippingMethod }),
        paymentMethod: 'credit_card',
        ...overrides,
    };
}

describe('信用卡：正常流程', () => {
    it('先核對金額 → 建立訂單 → 通知 → 前往付款', async () => {
        const result = await placeOrder(input(), actions);
        expect(result.status).toBe('leaving');
        expect(log.filter(name => ['quote', 'create', 'placed', 'pay'].includes(name))).toEqual(['quote', 'create', 'placed', 'pay']);
        expect(log).toContain('notify');
        expect(log.indexOf('notify')).toBeGreaterThan(log.indexOf('create'));
    });

    it('核對金額送出的內容與畫面一致，且不含檔案', async () => {
        const cart = [{ productId: 'photo', quantity: 1, price: 300, proofFile: new File(['x'], 'p.png') }];
        await placeOrder(input({ cart }), actions);
        expect(actions.verifyOrderAmount).toHaveBeenCalledWith({
            items: [{ productId: 'photo', quantity: 1, price: 300, proofFile: null }],
            couponCode: null,
            shippingMethod: 'store',
            totalAmount: 360,
        });
    });

    it('付款使用「資料庫實際採用」的訂單編號與憑證，金額與訂單相同', async () => {
        await placeOrder(input(), actions);
        expect(actions.startOnlinePayment).toHaveBeenCalledTimes(1);
        expect(actions.startOnlinePayment.mock.calls[0][0]).toMatchObject({
            orderId: 'ORD-123456', receipt: RECEIPT, paymentMethod: 'credit_card', totalAmount: 460,
        });
        expect(actions.onPlaced.mock.calls[0][0]).toMatchObject({
            orderId: 'ORD-123456', receipt: RECEIPT, paymentMethod: 'credit_card', totalAmount: 460, paymentError: null,
        });
    });

    it('訂單成立的當下就清空購物車（不等付款頁），避免重複送單', async () => {
        let resolvePay;
        actions.startOnlinePayment = vi.fn(() => new Promise(resolve => { resolvePay = resolve; }));
        const pending = placeOrder(input(), actions);
        await vi.waitFor(() => expect(actions.startOnlinePayment).toHaveBeenCalled());
        expect(actions.onPlaced).toHaveBeenCalledTimes(1);
        resolvePay();
        expect((await pending).status).toBe('leaving');
    });
});

describe('線上付款：金額核對沒有通過就不建立訂單', () => {
    const nothingHappened = () => {
        expect(log).toEqual(['quote']);
        for (const name of ['uploadFile', 'createOrder', 'notifyOrder', 'startOnlinePayment', 'onPlaced']) {
            expect(actions[name]).not.toHaveBeenCalled();
        }
    };

    it.each(['credit_card', 'line_pay'])('%s：伺服器說金額不一致', async (paymentMethod) => {
        actions.verifyOrderAmount = vi.fn(async () => {
            log.push('quote');
            return { ok: false, reason: 'amount_mismatch', message: '金額與目前售價不一致', expected: 500 };
        });
        const result = await placeOrder(input({ paymentMethod }), actions);
        expect(result.status).toBe('blocked');
        expect(result.message).toContain('訂單還沒有送出');
        expect(result.message).toContain('500');
        nothingHappened();
    });

    it.each(['credit_card', 'line_pay'])('%s：伺服器連不上', async (paymentMethod) => {
        actions.verifyOrderAmount = vi.fn(async () => { log.push('quote'); throw new TypeError('Failed to fetch'); });
        const result = await placeOrder(input({ paymentMethod }), actions);
        expect(result.status).toBe('blocked');
        expect(result.message).toContain('銀行轉帳');
        expect(result.message).not.toContain('Failed to fetch');
        nothingHappened();
    });
});

describe('銀行轉帳：不依賴任何線上付款功能', () => {
    it('不核對金額、不前往付款頁；即使付款 API 全部故障也能成立訂單', async () => {
        actions.verifyOrderAmount = vi.fn(async () => { throw new Error('down'); });
        actions.startOnlinePayment = vi.fn(async () => { throw new Error('down'); });
        const result = await placeOrder(input({ paymentMethod: 'bank_transfer' }), actions);
        expect(result.status).toBe('placed');
        expect(result.placed).toMatchObject({ orderId: 'ORD-123456', paymentMethod: 'bank_transfer' });
        expect(actions.verifyOrderAmount).not.toHaveBeenCalled();
        expect(actions.startOnlinePayment).not.toHaveBeenCalled();
    });

    it('不等通知送完就顯示訂單完成頁', async () => {
        actions.notifyOrder = vi.fn(() => new Promise(() => {}));
        actions.checkLowStock = vi.fn(() => new Promise(() => {}));
        expect((await placeOrder(input({ paymentMethod: 'bank_transfer' }), actions)).status).toBe('placed');
    });
});

describe('訂單成立之前失敗：往外丟錯誤，沒有訂單', () => {
    it('檔案上傳失敗', async () => {
        const cart = [{ productId: 'photo', quantity: 1, price: 300, proofFile: new File(['x'], 'p.png') }];
        actions.uploadFile = vi.fn(async () => { throw new Error('圖片上傳失敗，請稍後再試'); });
        await expect(placeOrder(input({ cart }), actions)).rejects.toThrow('圖片上傳失敗');
        expect(actions.createOrder).not.toHaveBeenCalled();
        expect(actions.onPlaced).not.toHaveBeenCalled();
    });

    it('建立訂單失敗（例如庫存不足）', async () => {
        actions.createOrder = vi.fn(async () => { throw new Error('庫存不足'); });
        await expect(placeOrder(input(), actions)).rejects.toThrow('庫存不足');
        for (const name of ['notifyOrder', 'startOnlinePayment', 'onPlaced']) expect(actions[name]).not.toHaveBeenCalled();
    });
});

describe('訂單成立之後失敗：一律視為訂單已成立，不往外丟錯誤', () => {
    it('付款建立失敗：回報原因並保留訂單資訊', async () => {
        const failure = Object.assign(new Error('目前無法使用信用卡付款'), { code: 'unavailable', status: 503 });
        actions.startOnlinePayment = vi.fn(async () => { throw failure; });
        const result = await placeOrder(input(), actions);
        expect(result.status).toBe('payment_not_started');
        expect(result.error).toBe(failure);
        expect(result.placed.orderId).toBe('ORD-123456');
        expect(actions.onPlaced).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['回傳失敗的 promise', () => Promise.reject(new Error('GAS down'))],
        ['同步丟出錯誤', () => { throw new Error('label bug'); }],
    ])('通知%s：仍然前往付款，並留下紀錄', async (_label, notifyOrder) => {
        actions.notifyOrder = vi.fn(notifyOrder);
        const result = await placeOrder(input(), actions);
        expect(result.status).toBe('leaving');
        expect(console.error).toHaveBeenCalledWith('Order notification failed:', expect.any(Error));
    });

    it('庫存檢查失敗：不影響訂單與付款', async () => {
        actions.checkLowStock = vi.fn(() => { throw new Error('rpc down'); });
        expect((await placeOrder(input(), actions)).status).toBe('leaving');
        expect((await placeOrder(input({ paymentMethod: 'bank_transfer' }), actions)).status).toBe('placed');
    });
});

describe('離開本站前等待通知，但有時間上限', () => {
    // 模擬 paymentService.startOnlinePayment：建立付款後先等 beforeLeave，才離開本站
    const leaveAfter = () => {
        const left = vi.fn();
        actions.startOnlinePayment = vi.fn(async ({ beforeLeave }) => { await beforeLeave; left(); });
        return left;
    };

    it('通知送完就離開，不必等到上限', async () => {
        vi.useFakeTimers();
        const left = leaveAfter();
        actions.notifyOrder = vi.fn(() => new Promise(resolve => setTimeout(resolve, 400)));
        const pending = placeOrder(input(), actions);
        await vi.advanceTimersByTimeAsync(399);
        expect(left).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(left).toHaveBeenCalledTimes(1);
        expect((await pending).status).toBe('leaving');
        expect(vi.getTimerCount()).toBe(0); // 上限的計時器有清掉
    });

    it('通知一直沒有回應：最多等到上限就離開', async () => {
        vi.useFakeTimers();
        const left = leaveAfter();
        actions.notifyOrder = vi.fn(() => new Promise(() => {}));
        placeOrder(input(), actions);
        await vi.advanceTimersByTimeAsync(NOTIFY_WAIT_MS - 1);
        expect(left).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(left).toHaveBeenCalledTimes(1);
        expect(NOTIFY_WAIT_MS).toBeLessThanOrEqual(3000);
    });

    it('庫存檢查很慢時不拖延付款', async () => {
        vi.useFakeTimers();
        const left = leaveAfter();
        actions.checkLowStock = vi.fn(() => new Promise(() => {}));
        placeOrder(input(), actions);
        await vi.advanceTimersByTimeAsync(0);
        expect(left).toHaveBeenCalledTimes(1);
    });
});

describe('檔案上傳', () => {
    it('換成網址並保留檔名；其他欄位不變', async () => {
        const cart = [{ productId: 'photo', quantity: 1, price: 300, proofFile: new File(['x'], 'p.png'), size: 'L' }];
        await placeOrder(input({ cart }), actions);
        expect(actions.createOrder.mock.calls[0][0].items).toEqual([
            { productId: 'photo', quantity: 1, price: 300, proofFile: 'https://files.test/p.png', proofFile_filename: 'p.png', size: 'L' },
        ]);
        expect(cart[0].proofFile).toBeInstanceOf(File);
    });

    it('選擇稍後補檔的對稿檔不上傳，只留標記', async () => {
        const cart = [{ productId: 'photo', quantity: 1, price: 300, proofFile: new File(['x'], 'p.png'), proofFileLater: true }];
        const result = await placeOrder(input({ cart }), actions);
        expect(actions.uploadFile).not.toHaveBeenCalled();
        expect(actions.createOrder.mock.calls[0][0].items[0]).toMatchObject({ proofFile: null, proofFileLater: true });
        expect(result.placed.hasLateUpload).toBe(true);
    });
});

describe('buildOrderData：寫進資料庫與寄給通知腳本的內容', () => {
    const build = (overrides = {}) => {
        const { cart, customer, products, summary, paymentMethod } = input(overrides);
        return buildOrderData({ items: cart, customer, products, summary, paymentMethod, now: new Date('2026-12-30T04:00:00Z') });
    };

    it('欄位名稱與 GAS 通知腳本的約定一致', async () => {
        await placeOrder(input(), actions);
        const payload = actions.notifyOrder.mock.calls[0][0];
        expect(Object.keys(payload).sort()).toEqual([
            'couponCode', 'customer', 'cvsStore', 'discountAmount', 'estimatedDate', 'items', 'logisticsSubType', 'orderId',
            'paymentMethod', 'receipt', 'status', 'timestamp', 'totalAmount', 'totalQuantity',
        ]);
        expect(payload).toMatchObject({ orderId: 'ORD-123456', receipt: RECEIPT, status: 'pending' });
    });

    it('建立訂單時還沒有訂單編號與憑證：由 orderService 產生，不從外面帶入', async () => {
        await placeOrder(input(), actions);
        const order = actions.createOrder.mock.calls[0][0];
        expect(order).not.toHaveProperty('orderId');
        expect(order).not.toHaveProperty('receipt');
    });

    it('金額、折扣、運費、優惠碼都取自同一份摘要', () => {
        const coupon = { code: 'OFF10', discount_type: 'percentage', value: 10, min_spend: 0 };
        const data = build({ coupon });
        expect(data).toMatchObject({ totalAmount: 420, discountAmount: 40, couponCode: 'OFF10', totalQuantity: 2 });
        expect(data.customer.shippingCost).toBe(60);
    });

    it('免運優惠碼會反映在寫入的總額（舊版畫面顯示免運、訂單卻收運費）', () => {
        const coupon = { code: 'FREE', discount_type: 'free_shipping', value: 0, min_spend: 0 };
        const data = build({ coupon });
        expect(data).toMatchObject({ totalAmount: 400, discountAmount: 0, couponCode: 'FREE' });
        expect(data.customer.shippingCost).toBe(0);
    });

    it.each([
        ['store', { cvsStoreBrand: 'FAMIC2C' }, 'FAMIC2C'],
        ['store', { cvsStoreBrand: '' }, null],
        ['tcat', {}, 'TCAT'],
        ['post', {}, 'POST'],
        ['pickup', {}, null],
    ])('運送方式 %s（%o）→ 物流子類型 %s，且通過伺服器的一致性檢查', (shippingMethod, extra, expected) => {
        // 客人先選超商、再改選別種方式時，表單上仍留著先前的選店結果，不可以寫進訂單
        const data = build({ customer: { ...CUSTOMER, ...extra, shippingMethod } });
        expect(data.logisticsSubType).toBe(expected);
        expect(data.cvsStore === null).toBe(shippingMethod !== 'store');
        expect(isLogisticsConsistent(shippingMethod, data.logisticsSubType || data.cvsStore?.brand)).toBe(true);
    });

    it('宅配地址由縣市、區、詳細地址組成；超商與自取沿用原值', () => {
        const address = { city: '臺南市', district: '永康區', address: '測試路 1 號' };
        expect(build({ customer: { ...CUSTOMER, ...address, shippingMethod: 'tcat' } }).customer.address).toBe('臺南市永康區測試路 1 號');
        expect(build({ customer: { ...CUSTOMER, shippingMethod: 'post' } }).customer.address).toBe('');
        expect(build({ customer: { ...CUSTOMER, ...address } }).customer.address).toBe('測試路 1 號');
    });

    it('對稿三值化：沒有需要對稿的商品 → na；有 → 客人的選擇，預設 yes', () => {
        const proofCart = [{ productId: 'photo', quantity: 1, price: 300 }];
        expect(build({ customer: { ...CUSTOMER, needProof: 'yes' } }).customer.needProof).toBe('na');
        expect(build({ cart: proofCart, customer: { ...CUSTOMER, needProof: 'no' } }).customer.needProof).toBe('no');
        expect(build({ cart: proofCart, customer: { ...CUSTOMER, needProof: undefined } }).customer.needProof).toBe('yes');
    });

    it('自取用客人選的日期；其他方式依數量推算出貨日', () => {
        expect(build({ customer: { ...CUSTOMER, shippingMethod: 'pickup', pickupDate: '2027-01-05' } }).estimatedDate).toBe('2027-01-05');
        expect(build().estimatedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('電話同時寫成 cellPhone（後端建立物流單使用）', () => {
        expect(build().customer.cellPhone).toBe('0912345678');
    });
});

describe('describeAttempt：認出「同一份內容再送一次」', () => {
    const base = () => {
        const { cart, customer, summary, paymentMethod } = input();
        return { cart, customer, summary, paymentMethod };
    };

    it('內容相同就相同，與購物車列的流水號無關', () => {
        const [first, ...rest] = base().cart;
        const again = { ...base(), cart: [{ ...first, _id: 'another-row' }, ...rest] };
        expect(describeAttempt(again)).toBe(describeAttempt(base()));
    });

    it.each([
        ['數量', a => ({ ...a, cart: a.cart.map((item, i) => (i ? item : { ...item, quantity: Number(item.quantity) + 1 })) })],
        ['電話', a => ({ ...a, customer: { ...a.customer, phone: '0999999999' } })],
        ['付款方式', a => ({ ...a, paymentMethod: a.paymentMethod === 'line_pay' ? 'credit_card' : 'line_pay' })],
        ['總金額', a => ({ ...a, summary: { ...a.summary, total: a.summary.total + 1 } })],
        ['優惠碼', a => ({ ...a, summary: { ...a.summary, couponCode: 'OTHER' } })],
    ])('%s不同就是另一次下單', (_, change) => {
        expect(describeAttempt(change(base()))).not.toBe(describeAttempt(base()));
    });

    it('檔案用檔名、大小、修改時間分辨', () => {
        const withFile = (name, content) => ({
            ...base(), cart: [{ productId: 'photo', quantity: 1, price: 1, proofFile: new File([content], name, { lastModified: 1 }) }],
        });
        expect(describeAttempt(withFile('a.png', 'x'))).toBe(describeAttempt(withFile('a.png', 'x')));
        expect(describeAttempt(withFile('a.png', 'x'))).not.toBe(describeAttempt(withFile('b.png', 'x')));
        expect(describeAttempt(withFile('a.png', 'x'))).not.toBe(describeAttempt(withFile('a.png', 'xy')));
    });

    it('不含任何原始內容（會暫存在瀏覽器裡）', () => {
        expect(describeAttempt(base())).toMatch(/^[a-z0-9]{1,12}$/);
    });

    it('placeOrder 會把識別碼交給 createOrder', async () => {
        await placeOrder(input(), actions);
        expect(actions.createOrder.mock.calls[0][1]).toEqual({ attemptKey: describeAttempt(base()) });
    });
});
