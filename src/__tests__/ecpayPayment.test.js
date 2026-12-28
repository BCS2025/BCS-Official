import { describe, it, expect } from 'vitest';
import { generateCheckMacValue } from '../../api/logistics/_lib/check-mac.js';
import {
    buildCheckoutFields,
    checkOrderAmount,
    getEcpayPaymentEnv,
    isAuthenticNotification,
    isCardCheckoutOpen,
    settleOrder,
} from '../../api/_lib/ecpay-payment.js';

// 綠界公開的測試商店
const KEYS = {
    ECPAY_PAYMENT_MERCHANT_ID: '3002607',
    ECPAY_PAYMENT_HASH_KEY: 'pwFHCqoQZGmho4w6',
    ECPAY_PAYMENT_HASH_IV: 'EkRm7iFT261dpevs',
};
const STAGE = { ...KEYS, ECPAY_PAYMENT_BASE_URL: 'https://payment-stage.ecpay.com.tw' };
const LIVE = { ...KEYS, ECPAY_PAYMENT_BASE_URL: 'https://payment.ecpay.com.tw' };
const env = getEcpayPaymentEnv(LIVE);

const ORDER_ID = '887f6b32-ec2c-405d-9a5c-89ac65cf15e9';
const PRODUCTS = [
    { id: 'lamp', price: 590, sale_price: null, is_active: true, config_schema: [], pricing_logic: null },
    { id: 'clock', price: 700, sale_price: 600, is_active: true, config_schema: [{ name: 'size' }], pricing_logic: { type: 'variant', modifiers: { size: { 14: 200 } } } },
];
const SHIPPING = [{ id: 'store', price: 60, free_shipping_threshold: 599, is_active: true }];

function order(overrides = {}) {
    return {
        id: ORDER_ID,
        order_id: 'ORD-123456',
        items: [{ productId: 'lamp', productName: '[司特力]花磚<小夜燈>', quantity: 1, price: 590 }],
        user_info: { shippingMethod: 'store' },
        total_amount: 650,
        coupon_code: null,
        status: 'pending',
        payment_method: 'credit_card',
        payment_status: 'pending',
        payment_ref: null,
        ...overrides,
    };
}

// 只實作付款流程用到的查詢語法，資料真的會被 UPDATE 改到
function database({ orders = [], coupons = {} } = {}) {
    const tables = { orders, products: PRODUCTS, shipping_methods: SHIPPING, notification_failures: [] };
    return {
        tables,
        rpc: async (_name, { p_code: code }) => ({ data: coupons[code] || { valid: false }, error: null }),
        from(table) {
            const filters = [];
            let patch = null;
            const run = () => {
                const rows = tables[table].filter(row => filters.every(test => test(row)));
                if (patch) rows.forEach(row => Object.assign(row, patch));
                return rows.map(row => ({ ...row }));
            };
            const query = {
                select: () => query,
                eq: (column, value) => { filters.push(row => row[column] === value); return query; },
                in: (column, values) => { filters.push(row => values.includes(row[column])); return query; },
                update: (values) => { patch = values; return query; },
                insert: async (rows) => { tables[table].push(...rows); return { error: null }; },
                maybeSingle: async () => ({ data: run()[0] || null, error: null }),
                then: (resolve) => resolve({ data: run(), error: null }),
            };
            return query;
        },
    };
}

function notification(overrides = {}) {
    const params = {
        MerchantID: '3002607', MerchantTradeNo: 'BC123456AAA', TradeNo: '2612281234567890', RtnCode: '1', RtnMsg: '交易成功',
        TradeAmt: '650', PaymentDate: '2026/12/28 16:00:00', PaymentType: 'Credit_CreditCard', SimulatePaid: '0',
        CustomField1: ORDER_ID, CustomField2: '', ...overrides,
    };
    return { ...params, CheckMacValue: generateCheckMacValue(params, KEYS.ECPAY_PAYMENT_HASH_KEY, KEYS.ECPAY_PAYMENT_HASH_IV, 'sha256') };
}

const settle = (supabase, overrides) => settleOrder({ supabase, env, params: notification(overrides), statusWebhookUrl: 'https://example.test/hook' });

describe('綠界金流設定', () => {
    it('缺金鑰或網址不對時不啟用', () => {
        expect(getEcpayPaymentEnv({})).toBe(null);
        expect(getEcpayPaymentEnv({ ...KEYS, ECPAY_PAYMENT_BASE_URL: 'https://example.com' })).toBe(null);
    });
    it('正式站不可使用測試環境', () => {
        expect(getEcpayPaymentEnv({ ...STAGE, VERCEL_ENV: 'production' })).toBe(null);
        expect(getEcpayPaymentEnv({ ...STAGE, VERCEL_ENV: 'preview' }).isStage).toBe(true);
    });
    it('總開關沒開就不開放刷卡', () => {
        expect(isCardCheckoutOpen(env, {})).toBe(false);
        expect(isCardCheckoutOpen(env, { ECPAY_PAYMENT_ENABLED: 'true' })).toBe(true);
    });
});

describe('檢查碼', () => {
    it('與綠界文件範例一致', () => {
        expect(generateCheckMacValue({
            TradeDesc: '促銷方案', PaymentType: 'aio', MerchantTradeDate: '2023/03/12 15:30:23', MerchantTradeNo: 'ecpay20230312153023',
            MerchantID: '3002607', ReturnURL: 'https://www.ecpay.com.tw/receive.php', ItemName: 'Apple iphone 15', TotalAmount: 30000,
            ChoosePayment: 'ALL', EncryptType: 1,
        }, KEYS.ECPAY_PAYMENT_HASH_KEY, KEYS.ECPAY_PAYMENT_HASH_IV, 'sha256')).toBe('6C51C9E6888DE861FD62FB1DD17029FC742634498FD813DC43D4243B5685B840');
    });
    it('內容被改過就驗證失敗', () => {
        expect(isAuthenticNotification(notification(), env)).toBe(true);
        expect(isAuthenticNotification({ ...notification(), TradeAmt: '1' }, env)).toBe(false);
        expect(isAuthenticNotification({}, env)).toBe(false);
    });
});

describe('付款表單', () => {
    it('符合綠界欄位限制', () => {
        const fields = buildCheckoutFields({ env, order: order(), returnUrl: 'https://a/r', resultUrl: 'https://a/s', backUrl: 'https://a/b', now: Date.UTC(2026, 11, 28, 16, 30, 0) });
        expect(/^[A-Za-z0-9]{1,20}$/.test(fields.MerchantTradeNo)).toBe(true);
        expect(fields.MerchantTradeDate).toBe('2026/12/29 00:30:00');
        expect(fields.TotalAmount).toBe('650');
        expect(fields.ItemName).toBe('司特力 花磚 小夜燈 x 1');
        expect(isAuthenticNotification(fields, env)).toBe(true);
    });
    it('商品很多時品名不超過上限', () => {
        const items = Array.from({ length: 60 }, () => ({ productName: '很長的商品名稱'.repeat(10), quantity: 3 }));
        const { ItemName } = buildCheckoutFields({ env, order: order({ items }), returnUrl: 'r', resultUrl: 's', backUrl: 'b' });
        expect(ItemName.length < 200).toBe(true);
        expect(ItemName.endsWith('#其他商品')).toBe(true);
    });
});

describe('刷卡前核對金額', () => {
    const check = (overrides, coupons) => checkOrderAmount(database({ coupons }), order(overrides));

    it('金額正確才放行，忽略瀏覽器寫入的單價', async () => {
        expect((await check()).ok).toBe(true);
        const forged = await check({ items: [{ productId: 'lamp', quantity: 1, price: 1 }], total_amount: 61 });
        expect(forged).toEqual({ ok: false, reason: 'amount_mismatch', expected: 650 });
    });
    it('套用特價、規格加價與滿額免運', async () => {
        const items = [{ productId: 'clock', size: '14', quantity: 2, price: 1600 }];
        expect((await check({ items, total_amount: 1600 })).ok).toBe(true);
    });
    it('優惠碼由後端重新驗證', async () => {
        const coupons = {
            TEN: { valid: true, discount_type: 'percentage', value: 10, min_spend: 0, target_type: 'all' },
            SHIP: { valid: true, discount_type: 'free_shipping', value: 0, min_spend: 0 },
        };
        expect((await check({ coupon_code: 'TEN', total_amount: 591 }, coupons)).ok).toBe(true);
        expect((await check({ coupon_code: 'SHIP', total_amount: 590 }, coupons)).ok).toBe(true);
        expect((await check({ coupon_code: 'NOPE', total_amount: 591 }, coupons)).reason).toBe('coupon_invalid');
    });
    it('數量異常或商品不存在時拒絕', async () => {
        expect((await check({ items: [{ productId: 'lamp', quantity: -1 }] })).reason).toBe('invalid_quantity');
        expect((await check({ items: [{ productId: 'gone', quantity: 1 }] })).reason).toBe('product_unavailable');
    });
});

describe('付款結果入帳', () => {
    it('付款成功只入帳一次，重送不重複處理', async () => {
        const db = database({ orders: [order()] });
        expect((await settle(db)).outcome).toBe('paid');
        expect(db.tables.orders[0].status).toBe('paid');
        expect(db.tables.orders[0].payment_status).toBe('paid');
        expect(db.tables.orders[0].payment_ref).toBe('BC123456AAA/2612281234567890');
        expect((await settle(db)).outcome).toBe('already_paid');
        expect(db.tables.notification_failures).toEqual([]);
    });
    it('同一張訂單刷了兩次會留下紀錄', async () => {
        const db = database({ orders: [order()] });
        await settle(db);
        expect((await settle(db, { MerchantTradeNo: 'BC123456BBB', TradeNo: '999' })).outcome).toBe('duplicate_payment');
        expect(db.tables.notification_failures[0].context).toBe('ecpay_duplicate_payment');
        expect(db.tables.orders[0].payment_ref).toBe('BC123456AAA/2612281234567890');
    });
    it('刷卡失敗後可再刷成功，遲到的失敗通知不會蓋掉已付款', async () => {
        const db = database({ orders: [order()] });
        await settle(db, { RtnCode: '10100248', RtnMsg: '拒絕交易' });
        expect(db.tables.orders[0].payment_status).toBe('failed');
        expect((await settle(db)).outcome).toBe('paid');
        await settle(db, { RtnCode: '10100248', RtnMsg: '拒絕交易' });
        expect(db.tables.orders[0].payment_status).toBe('paid');
    });
    it('模擬付款、金額不符、其他付款方式的訂單都不入帳', async () => {
        const db = database({ orders: [order()] });
        expect((await settle(db, { SimulatePaid: '1' })).outcome).toBe('simulated');
        expect((await settle(db, { TradeAmt: '1' })).outcome).toBe('amount_mismatch');
        expect(db.tables.orders[0].payment_status).toBe('pending');
        const transfer = database({ orders: [order({ payment_method: 'bank_transfer' })] });
        expect((await settle(transfer)).outcome).toBe('unknown_order');
        expect(transfer.tables.orders[0].payment_status).toBe('pending');
    });
    it('訂單取消後才收到款項：記錄付款但不恢復出貨', async () => {
        const db = database({ orders: [order({ status: 'cancelled' })] });
        await settle(db);
        expect(db.tables.orders[0].status).toBe('cancelled');
        expect(db.tables.orders[0].payment_status).toBe('paid');
        expect(db.tables.notification_failures[0].context).toBe('ecpay_paid_after_closed');
    });
});
