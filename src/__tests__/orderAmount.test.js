/**
 * 前台顯示的金額 ↔ 伺服器付款前重算的金額
 *
 * 線上付款的金額一律由伺服器用資料庫的售價重算（api/_lib/order-amount.js），與訂單不同就拒絕收款。
 * 這裡要守住兩件事：
 *   1. 不可誤擋：客人在商店裡做得出來的每一種購物車，伺服器都要算出同一個數字
 *   2. 不可放行：訂單內容是瀏覽器寫入的，任何改價的方式都要被擋下
 *
 * 第 1 點走的是前台真正的程式（讀商品 → 重新計價 → 金額摘要 → 組訂單 → 寫入 orders），
 * 期望的金額則一律手算寫死，或用下面獨立重寫的規則算出，不呼叫被測的函式。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase } from './helpers/fakeSupabase.js';

const backend = vi.hoisted(() => ({ db: null }));
vi.mock('../lib/supabaseClient', () => ({
    supabase: {
        from: (...args) => backend.db.from(...args),
        rpc: (...args) => backend.db.rpc(...args),
    },
}));

import { checkOrderAmount, parseRefundAmount } from '../../api/_lib/order-amount.js';
import { refreshCart, summarizeCheckout, toQuoteItems } from '../lib/checkoutFlow';
import { couponService } from '../lib/couponService';
import { submitOrder } from '../lib/orderService';
import { AMOUNT_REASON_LABELS } from '../lib/orderTotals.js';
import { buildOrderData } from '../lib/placeOrder';
import { fetchProducts } from '../lib/productService';
import { fetchActiveShippingMethods, getAllowedShippingMethodIds } from '../lib/shippingService';

// ─── 商品目錄：涵蓋每一種計價方式 ───────────────────────────────────────────────

const select = (name, values, extra = {}) => ({
    name, label: name, type: 'select', options: values.map(value => ({ value, label: `選項 ${value}` })), ...extra,
});
const product = (id, fields) => ({
    id, name: id, price: 0, sale_price: null, is_active: true,
    config_schema: null, pricing_logic: null, allowed_shipping_methods: null, ...fields,
});
const ALL_METHODS = ['store', 'tcat', 'post', 'pickup'];

const CATALOGUE = [
    product('plain', { price: 500 }),
    product('on-sale', { price: 480, sale_price: 350 }),
    product('edge-598', { price: 598 }),
    product('edge-599', { price: 599 }),
    // 後台設定了選項、但沒有計價規則：每個都是基本售價
    product('schema-only', { price: 320, config_schema: [select('color', ['red', 'blue'])], pricing_logic: {} }),
    // 依款式加價（也可以是減價）
    product('lamp', {
        price: 500,
        allowed_shipping_methods: ALL_METHODS,
        config_schema: [select('size', ['S', 'M', 'L'], { defaultValue: 'M' }), select('light', [14, 20]), { name: 'note', label: '備註', type: 'text' }],
        pricing_logic: { type: 'variant', modifiers: { size: { S: -50, L: 200 }, light: { 20: 300 }, note: {} } },
    }),
    // 後台設定的鑰匙圈（50 個以上改量販價）
    product('keychain-db', { price: 99, config_schema: [select('siding', ['single', 'double'])], pricing_logic: { type: 'keychain' } }),
    // 舊版：選項與計價寫在 src/data/products.js，資料庫沒有設定
    product('prod_keychain_custom', { price: 99 }),
    product('prod_nightlight_tile', { price: 590 }),
    // 只能宅配的大件商品
    product('bulky', { price: 1200, allowed_shipping_methods: ['tcat'] }),
];
const SHIPPING = [
    { id: 'store', name: '超商', price: 60, free_shipping_threshold: 599, is_active: true, sort_order: 1 },
    { id: 'tcat', name: '黑貓', price: 180, free_shipping_threshold: null, is_active: true, sort_order: 2 },
    { id: 'post', name: '郵局', price: 80, free_shipping_threshold: null, is_active: true, sort_order: 3 },
    { id: 'pickup', name: '自取', price: 0, free_shipping_threshold: null, is_active: true, sort_order: 4 },
];
const coupon = (code, discountType, value, extra = {}) => ({
    valid: true, code, discount_type: discountType, value, min_spend: 0, target_type: 'all', target_product_ids: [], ...extra,
});
const COUPONS = [
    coupon('PCT10', 'percentage', 10),
    coupon('PCT15', 'percentage', 15),
    coupon('LAMP20', 'percentage', 20, { target_type: 'product_specific', target_product_ids: ['lamp'] }),
    coupon('FIX100', 'fixed_amount', 100),
    coupon('FIX100OVER1000', 'fixed_amount', 100, { min_spend: 1000 }),
    coupon('HALFDOLLAR', 'fixed_amount', 99.5),
    coupon('HUGE', 'fixed_amount', 99999),
    coupon('FREESHIP300', 'free_shipping', 0, { min_spend: 300 }),
];

let db;
beforeEach(() => {
    db = createFakeSupabase({
        tables: { products: CATALOGUE, shipping_methods: SHIPPING, orders: [] },
        rpc: {
            validate_cart_stock: () => [],
            validate_coupon: ({ p_code: code }) => COUPONS.find(c => c.code.toLowerCase() === String(code).toLowerCase())
                || { valid: false, reason: '無效或已過期的優惠碼' },
        },
    });
    backend.db = db;
});

let nextId = 0;
const line = (productId, quantity, options = {}) => ({ _id: `line-${nextId += 1}`, productId, productName: productId, quantity, price: 0, ...options });
/** 鑰匙圈的客製內容：商品表單每一欄都有預設值，購物車裡一定是齊全的 */
const keychain = (options = {}) => ({ siding: 'single', shape: 'round', font: 'lishu', textFront: '平安', ...options });

/** 在前台走一次完整的結帳，回傳畫面上的金額摘要，以及實際寫進 orders 的那一列 */
async function checkoutInStorefront({ cart, couponCode = null, method, paymentMethod = 'credit_card' }) {
    const products = await fetchProducts({ throwOnError: true });
    const methods = await fetchActiveShippingMethods();
    const { items, needsEdit, unavailable } = refreshCart(cart, products);
    expect({ needsEdit, unavailable }).toEqual({ needsEdit: [], unavailable: [] }); // 否則結帳頁不會讓客人送出訂單
    const shippingMethod = methods.find(m => m.id === method);
    const summary = summarizeCheckout({
        cart: items,
        coupon: couponCode ? await couponService.validate(couponCode) : null,
        shippingMethod,
    });
    const customer = {
        name: '測試客人', phone: '0900000000', email: 'buyer@example.com', shippingMethod: method,
        ...(method === 'store' ? { cvsStoreBrand: 'UNIMARTC2C', cvsStoreId: '131386', cvsStoreName: '測試門市' } : {}),
        ...(method === 'pickup' ? { pickupDate: '2027-01-10' } : {}),
    };
    const { receipt } = await submitOrder(buildOrderData({ items, customer, products, summary, paymentMethod }));
    // orders 的 items、user_info 是 jsonb：檔案、undefined 等內容寫進去之後就不見了
    const row = JSON.parse(JSON.stringify(db.tables.orders.find(order => order.id === receipt)));
    return { summary, items, row, shippingMethod };
}

/** 一張正常的訂單，供竄改測試使用 */
async function honestOrder(input = {}) {
    const { row } = await checkoutInStorefront({ cart: [line('lamp', 2, { size: 'L', light: '20' })], method: 'post', ...input });
    expect(await checkOrderAmount(db, row)).toMatchObject({ ok: true });
    return row;
}

// ─── 1. 不可誤擋 ──────────────────────────────────────────────────────────────

describe('前台算出的金額，伺服器一定算出同一個數字', () => {
    it.each([
        ['一般商品，剛好超過免運門檻', { cart: [['plain', 3]], method: 'store' }, 1500],
        ['特價商品＋運費', { cart: [['on-sale', 1]], method: 'store' }, 410],
        ['商品小計 598 元：差 1 元未達免運', { cart: [['edge-598', 1]], method: 'store' }, 658],
        ['商品小計 599 元：剛好免運', { cart: [['edge-599', 1]], method: 'store' }, 599],
        ['有選項但沒有計價規則', { cart: [['schema-only', 2, { color: 'blue' }]], method: 'pickup' }, 640],
        ['款式加價，兩種加價疊加', { cart: [['lamp', 2, { size: 'L', light: '20' }]], method: 'tcat' }, 2180],
        ['款式減價', { cart: [['lamp', 1, { size: 'S', light: '14' }]], method: 'store' }, 510],
        ['選項值是數字、表單送出字串', { cart: [['lamp', 1, { size: 'M', light: 20 }]], method: 'pickup' }, 800],
        ['後台設定的鑰匙圈：49 個是零售價', { cart: [['keychain-db', 49, { siding: 'double' }]], method: 'post' }, 7430],
        ['後台設定的鑰匙圈：50 個起量販價', { cart: [['keychain-db', 50, { siding: 'double' }]], method: 'post' }, 3580],
        ['舊版設定的鑰匙圈：單面', { cart: [['prod_keychain_custom', 2, keychain()]], method: 'store' }, 258],
        ['舊版設定的鑰匙圈：雙面量販', { cart: [['prod_keychain_custom', 60, keychain({ siding: 'double', textBack: 'B' })]], method: 'pickup' }, 4200],
        ['舊版設定的一般商品', { cart: [['prod_nightlight_tile', 1, { lightBase: 'warm' }]], method: 'store' }, 650],
        ['只能宅配的大件商品', { cart: [['bulky', 1]], method: 'tcat' }, 1380],
        ['數量是字串（輸入框送出的就是字串）', { cart: [['plain', '2']], method: 'post' }, 1080],
        ['同一商品分成多筆', { cart: [['plain', 1], ['plain', 1], ['on-sale', 1]], method: 'post' }, 1430],
        ['打 9 折', { cart: [['plain', 1]], couponCode: 'PCT10', method: 'store' }, 510],
        ['折扣有小數時四捨五入（350 的 15% ＝ 52.5 → 53）', { cart: [['on-sale', 1]], couponCode: 'PCT15', method: 'store' }, 357],
        ['指定商品折扣，只折指定的商品', { cart: [['lamp', 1, { size: 'S', light: '14' }], ['plain', 1]], couponCode: 'LAMP20', method: 'store' }, 860],
        ['固定金額折抵', { cart: [['plain', 1]], couponCode: 'FIX100', method: 'store' }, 460],
        ['優惠碼大小寫不同', { cart: [['plain', 1]], couponCode: 'fix100', method: 'store' }, 460],
        ['折抵金額設定成 99.5 元：總額仍是整數', { cart: [['plain', 1]], couponCode: 'HALFDOLLAR', method: 'store' }, 460],
        ['折抵大於商品金額：只收運費', { cart: [['plain', 1]], couponCode: 'HUGE', method: 'store' }, 60],
        ['折抵大於商品金額＋自取：0 元', { cart: [['plain', 1]], couponCode: 'HUGE', method: 'pickup' }, 0],
        ['免運券達到最低消費', { cart: [['on-sale', 1]], couponCode: 'FREESHIP300', method: 'post' }, 350],
        ['免運券未達最低消費：運費照收', { cart: [['keychain-db', 1, { siding: 'single' }]], couponCode: 'FREESHIP300', method: 'post' }, 179],
        ['優惠碼未達最低消費：不折抵', { cart: [['plain', 1]], couponCode: 'FIX100OVER1000', method: 'store' }, 560],
        ['優惠碼不適用購物車內的商品', { cart: [['plain', 1]], couponCode: 'LAMP20', method: 'store' }, 560],
        ['已達滿額免運又套用免運券', { cart: [['plain', 2]], couponCode: 'FREESHIP300', method: 'store' }, 1000],
    ])('%s', async (_name, { cart, ...rest }, expected) => {
        const { summary, items, row, shippingMethod } = await checkoutInStorefront({ cart: cart.map(args => line(...args)), ...rest });
        expect(summary.total).toBe(expected);
        expect(row.total_amount).toBe(expected);

        // 付款前的核對（讀 orders）與送出訂單前的核對（quote）要有相同的結論
        expect(await checkOrderAmount(db, row)).toEqual({ ok: true, expected });
        const quote = JSON.parse(JSON.stringify({
            items: toQuoteItems(items),
            coupon_code: summary.couponCode,
            user_info: { shippingMethod: shippingMethod.id },
            total_amount: summary.total,
        }));
        expect(await checkOrderAmount(db, quote)).toEqual({ ok: true, expected });
    });

    it('購物車是好幾天前加入的（舊售價）→ 前台先更新成目前售價，伺服器接受', async () => {
        const stale = { ...line('on-sale', 2), price: 960 };
        const { summary, row } = await checkoutInStorefront({ cart: [stale], method: 'post' });
        expect(summary.total).toBe(780);
        expect(await checkOrderAmount(db, row)).toEqual({ ok: true, expected: 780 });
    });

    it('商品在加入購物車之後改過名稱 → 前台換成新名稱，不會被當成品名不符', async () => {
        const { row } = await checkoutInStorefront({ cart: [{ ...line('plain', 1), productName: '以前的名稱' }], method: 'store' });
        expect(row.items[0].productName).toBe('plain');
        expect(await checkOrderAmount(db, row)).toEqual({ ok: true, expected: 560 });
    });

    it('物流設定讀不到資料時，兩邊用同一份後備清單', async () => {
        db.tables.shipping_methods.length = 0;
        const { row } = await checkoutInStorefront({ cart: [line('plain', 1)], method: 'store' });
        expect(await checkOrderAmount(db, row)).toEqual({ ok: true, expected: 560 });
    });

    it('團體訂製：120 個不同刻字的鑰匙圈，每個各佔一筆', async () => {
        const cart = Array.from({ length: 120 }, (_, i) => line('prod_keychain_custom', 1, keychain({ textFront: `姓名${i}` })));
        const { row } = await checkoutInStorefront({ cart, method: 'pickup' });
        expect(await checkOrderAmount(db, row)).toEqual({ ok: true, expected: 11880 });
    });

    it('對稿檔案、備註等不影響價格的欄位不會造成誤擋', async () => {
        const item = line('lamp', 1, { size: 'M', light: '14', note: '<b>急件</b>', proofFile: 'https://example.com/a.png', proofFile_filename: 'a.png', proofFileLater: false });
        const { row } = await checkoutInStorefront({ cart: [item], method: 'pickup' });
        expect(await checkOrderAmount(db, row)).toEqual({ ok: true, expected: 500 });
    });

    it('隨機組出 400 張購物車（固定種子）：伺服器全部接受，金額與獨立重寫的規則相同', async () => {
        // 這份規則刻意不看被測程式、照營運規則另外寫一次
        const unitPrice = {
            plain: () => 500,
            'on-sale': () => 350,
            'edge-598': () => 598,
            'edge-599': () => 599,
            'schema-only': () => 320,
            lamp: ({ size, light }) => 500 + (size === 'S' ? -50 : 0) + (size === 'L' ? 200 : 0) + (light === '20' ? 300 : 0),
            'keychain-db': ({ siding }, qty) => (qty >= 50 ? { single: 50, double: 70 } : { single: 99, double: 150 })[siding],
            prod_keychain_custom: ({ siding }, qty) => (qty >= 50 ? { single: 50, double: 70 } : { single: 99, double: 150 })[siding],
            prod_nightlight_tile: () => 590,
            bulky: () => 1200,
        };
        const optionsOf = {
            'schema-only': pick => ({ color: pick(['red', 'blue']) }),
            lamp: pick => ({ size: pick(['S', 'M', 'L']), light: pick(['14', '20']) }),
            'keychain-db': pick => ({ siding: pick(['single', 'double']) }),
            prod_keychain_custom: pick => keychain({ siding: pick(['single', 'double']) }),
            prod_nightlight_tile: pick => ({ lightBase: pick(['warm', 'white']) }),
        };
        const methodsOf = { lamp: ALL_METHODS, bulky: ['tcat'] };

        let state = 20261229;
        const random = () => {
            state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
            return state / 0x80000000;
        };
        const pick = list => list[Math.floor(random() * list.length)];

        let checked = 0;
        for (let round = 0; round < 400; round += 1) {
            const cart = Array.from({ length: 1 + Math.floor(random() * 4) }, () => {
                const id = pick(Object.keys(unitPrice));
                const quantity = pick([1, 2, 3, 49, 50, 51]);
                return line(id, random() < 0.5 ? quantity : String(quantity), optionsOf[id]?.(pick) || {});
            });
            const products = await fetchProducts({ throwOnError: true });
            const allowed = getAllowedShippingMethodIds(cart, products);
            const expectedAllowed = ALL_METHODS.filter(id => cart.every(item => (methodsOf[item.productId] || ['store', 'post', 'pickup']).includes(id)));
            expect([...allowed].sort()).toEqual([...expectedAllowed].sort());
            if (allowed.length === 0) continue; // 結帳頁會請客人分開購買，送不出訂單

            const method = pick(expectedAllowed);
            const couponCode = pick([null, ...COUPONS.map(c => c.code)]);
            const prices = cart.map(item => unitPrice[item.productId](item, Number(item.quantity)) * Number(item.quantity));
            const subtotal = prices.reduce((sum, price) => sum + price, 0);
            const lamps = prices.filter((_, i) => cart[i].productId === 'lamp').reduce((sum, price) => sum + price, 0);
            const discount = {
                PCT10: Math.round(subtotal * 0.1),
                PCT15: Math.round(subtotal * 0.15),
                LAMP20: Math.round(lamps * 0.2),
                FIX100: 100,
                FIX100OVER1000: subtotal >= 1000 ? 100 : 0,
                HALFDOLLAR: 100,
                HUGE: subtotal,
            }[couponCode] || 0;
            const fee = { store: subtotal >= 599 ? 0 : 60, tcat: 180, post: 80, pickup: 0 }[method];
            const shipping = couponCode === 'FREESHIP300' && subtotal >= 300 ? 0 : fee;
            const expected = subtotal - Math.min(discount, subtotal) + shipping;

            const { row } = await checkoutInStorefront({ cart, couponCode, method });
            expect({ round, ...(await checkOrderAmount(db, row)) }).toEqual({ round, ok: true, expected });
            checked += 1;
        }
        expect(checked).toBeGreaterThan(250);
    });
});

// ─── 2. 不可放行 ──────────────────────────────────────────────────────────────

describe('改價的訂單一律拒絕', () => {
    // 正常訂單：lamp L＋20W ×2 ＝ 2000，郵局 80，應付 2080
    it.each([
        ['只改總額', row => { row.total_amount = 1; }],
        ['總額少 1 元', row => { row.total_amount = 2079; }],
        ['單價與總額一起改', row => { row.items[0].price = 10; row.total_amount = 90; }],
        ['總額改成負數', row => { row.total_amount = -2080; }],
        ['沒有總額', row => { row.total_amount = null; }],
        ['免運費卻選郵局', row => { row.user_info.shippingCost = 0; row.total_amount = 2000; }],
        ['自己填折扣金額', row => { row.discount_amount = 2000; row.total_amount = 80; }],
        ['改成便宜的款式但沿用原價以外的金額', row => { row.items[0].size = 'S'; row.total_amount = 1000; }],
    ])('%s → 金額不一致', async (_name, tamper) => {
        const row = await honestOrder();
        tamper(row);
        expect(await checkOrderAmount(db, row)).toMatchObject({ ok: false, reason: 'amount_mismatch' });
    });

    it('金額不一致時回報正確的應付金額（結帳頁會顯示給客人看）', async () => {
        const row = await honestOrder();
        row.total_amount = 5;
        expect(await checkOrderAmount(db, row)).toEqual({ ok: false, reason: 'amount_mismatch', expected: 2080 });
    });

    it.each([0, -1, 1.5, '1.5', '-1', '0', '1e3', '0x10', ' 3', '', true, [3], {}, null, undefined, NaN, Infinity, 100001, '1000000'])(
        '數量 %j → 拒絕', async (quantity) => {
            const row = await honestOrder();
            row.items[0].quantity = quantity;
            expect(await checkOrderAmount(db, row)).toEqual({ ok: false, reason: 'invalid_quantity' });
        });

    it.each([
        ['不存在的款式', { size: 'XL' }],
        ['看起來像原本的款式', { size: 'l' }],
        ['選項前後多了空白', { size: 'L ' }],
        ['沒有填', { size: '' }],
        ['欄位被刪掉', { light: undefined }],
        ['原型鏈上的名稱', { size: 'constructor' }],
        ['陣列', { light: [] }],
    ])('加價款式改成程式不認得的內容（%s）→ 拒絕，不會用最低價成交', async (_name, options) => {
        const row = await honestOrder();
        Object.assign(row.items[0], options);
        row.total_amount = 580; // 如果把不認得的選項當成「沒有加價」，就會是這個便宜的金額
        expect(await checkOrderAmount(db, row)).toEqual({ ok: false, reason: 'invalid_option' });
    });

    it.each(['keychain-db', 'prod_keychain_custom'])('%s：雕刻面數寫成 Double → 拒絕（店主看得懂，程式卻會用單面計價）', async (id) => {
        const row = await honestOrder({ cart: [line(id, 1, keychain({ siding: 'double' }))] });
        row.items[0].siding = 'Double';
        row.total_amount = 179;
        expect(await checkOrderAmount(db, row)).toEqual({ ok: false, reason: 'invalid_option' });
    });

    it('下架或不存在的商品 → 拒絕', async () => {
        const row = await honestOrder({ cart: [line('plain', 1)] });
        for (const id of ['no-such-product', '__proto__', 'constructor']) {
            expect(await checkOrderAmount(db, { ...row, items: [{ productId: id, quantity: 1 }] }))
                .toEqual({ ok: false, reason: 'product_unavailable' });
        }
        db.tables.products.find(p => p.id === 'plain').is_active = false;
        expect(await checkOrderAmount(db, row)).toEqual({ ok: false, reason: 'product_unavailable' });
    });

    it.each([
        ['品項不是物件', ['lamp']],
        ['品項是 null', [null]],
        ['品項是陣列', [[]]],
        ['沒有商品代碼', [{ quantity: 1 }]],
        ['商品代碼是物件', [{ productId: { in: ['lamp'] }, quantity: 1 }]],
        ['商品代碼是空字串', [{ productId: '', quantity: 1 }]],
        ['商品代碼過長', [{ productId: 'x'.repeat(201), quantity: 1 }]],
    ])('%s → 拒絕', async (_name, items) => {
        const row = await honestOrder();
        expect(await checkOrderAmount(db, { ...row, items })).toEqual({ ok: false, reason: 'invalid_item' });
    });

    it.each([['空陣列', []], ['不是陣列', { length: 1 }], ['字串', 'lamp'], ['沒有', undefined], ['null', null]])(
        '商品清單是%s → 拒絕', async (_name, items) => {
            const row = await honestOrder();
            expect(await checkOrderAmount(db, { ...row, items })).toEqual({ ok: false, reason: 'empty_order' });
        });

    it('筆數多到不合理 → 拒絕，而且不去查資料庫', async () => {
        const items = Array.from({ length: 501 }, () => ({ productId: 'plain', quantity: 1 }));
        const before = db.log.length;
        expect(await checkOrderAmount(db, { items, total_amount: 1 })).toEqual({ ok: false, reason: 'too_many_items' });
        expect(db.log).toHaveLength(before);
    });

    it.each([
        ['無效的優惠碼', 'NOPE'], ['物件', { code: 'FIX100' }], ['陣列', ['FIX100']], ['數字', 100], ['過長', 'A'.repeat(65)],
    ])('優惠碼是%s → 拒絕', async (_name, couponCode) => {
        const row = await honestOrder();
        row.coupon_code = couponCode;
        row.total_amount = 1980;
        expect(await checkOrderAmount(db, row)).toEqual({ ok: false, reason: 'coupon_invalid' });
    });

    it('自己寫一個大折扣的優惠碼內容進訂單 → 一律以資料庫的優惠碼為準', async () => {
        const row = await honestOrder({ couponCode: 'FIX100' });
        expect(row.total_amount).toBe(1980);
        row.user_info.coupon = { valid: true, discount_type: 'fixed_amount', value: 9999 };
        row.total_amount = 80;
        expect(await checkOrderAmount(db, row)).toEqual({ ok: false, reason: 'amount_mismatch', expected: 1980 });
    });

    it.each([
        ['沒有配送方式', {}], ['不存在', { shippingMethod: 'free' }], ['原型鏈上的名稱', { shippingMethod: 'constructor' }],
        ['陣列', { shippingMethod: ['pickup'] }], ['客戶資料是陣列', ['pickup']], ['客戶資料是 null', null],
    ])('配送方式：%s → 拒絕', async (_name, userInfo) => {
        const row = await honestOrder();
        expect(await checkOrderAmount(db, { ...row, user_info: userInfo })).toEqual({ ok: false, reason: 'shipping_unavailable' });
    });

    it('停用中的配送方式 → 拒絕', async () => {
        const row = await honestOrder();
        db.tables.shipping_methods.find(m => m.id === 'post').is_active = false;
        expect(await checkOrderAmount(db, row)).toEqual({ ok: false, reason: 'shipping_unavailable' });
    });

    it('只能宅配的大件商品改成自取以省下運費 → 拒絕', async () => {
        const row = await honestOrder({ cart: [line('bulky', 1)], method: 'tcat' });
        row.user_info.shippingMethod = 'pickup';
        row.logistics_sub_type = null;
        row.total_amount = 1200;
        expect(await checkOrderAmount(db, row)).toEqual({ ok: false, reason: 'shipping_not_allowed' });
    });

    it.each([
        ['宅配', { logistics_sub_type: 'TCAT' }],
        ['郵局', { logistics_sub_type: 'POST' }],
        ['超商', { logistics_sub_type: 'UNIMARTC2C' }],
        ['超商（只填門市品牌）', { logistics_sub_type: null, cvs_store_brand: 'FAMIC2C' }],
        ['不存在的物流', { logistics_sub_type: 'HACK' }],
    ])('運費算自取、實際卻要求%s → 拒絕', async (_name, logistics) => {
        const row = await honestOrder({ method: 'pickup' });
        Object.assign(row, logistics);
        expect(await checkOrderAmount(db, row)).toEqual({ ok: false, reason: 'shipping_mismatch' });
    });

    it('每一種拒絕原因都有中文說明（店主告警、後台、結帳頁都用它）', () => {
        for (const reason of ['empty_order', 'too_many_items', 'invalid_item', 'invalid_quantity', 'invalid_option', 'product_unavailable',
            'coupon_invalid', 'shipping_unavailable', 'shipping_not_allowed', 'shipping_mismatch', 'amount_mismatch', 'invalid_price', 'invalid_total']) {
            expect(AMOUNT_REASON_LABELS[reason]).toMatch(/[\u4e00-\u9fff]/);
        }
    });
});

describe('訂單上的品名和實際計價的商品不同：照常收款，但要讓店主知道', () => {
    it('付便宜商品的錢、品名寫成昂貴的商品 → 金額相符，另外列出兩個名稱', async () => {
        const row = await honestOrder({ cart: [line('plain', 1), line('on-sale', 1)], method: 'store' });
        row.items[0].productName = '客製化大型燈箱';
        expect(await checkOrderAmount(db, row)).toEqual({
            ok: true, expected: 850, renamedItems: [{ stated: '客製化大型燈箱', actual: 'plain' }],
        });
    });

    it('金額不符時照樣拒絕，不受品名影響', async () => {
        const row = await honestOrder({ cart: [line('plain', 1)], method: 'store' });
        row.items[0].productName = '客製化大型燈箱';
        row.total_amount = 1;
        expect(await checkOrderAmount(db, row)).toEqual({ ok: false, reason: 'amount_mismatch', expected: 560 });
    });

    it.each([[{ a: 1 }], [['plain']], ['\u0000'], ['x'.repeat(5000)]])('品名是怪值（%j）也不會中斷付款', async (productName) => {
        const row = await honestOrder({ cart: [line('plain', 1)], method: 'store' });
        row.items[0].productName = productName;
        const check = await checkOrderAmount(db, row);
        expect(check).toMatchObject({ ok: true, renamedItems: [{ actual: 'plain' }] });
        expect(check.renamedItems[0].stated.length).toBeLessThanOrEqual(60);
    });
});

describe('資料庫讀取失敗時不可當成金額相符', () => {
    it.each([['商品', 'products', 'select'], ['優惠碼', 'validate_coupon', 'rpc'], ['配送方式', 'shipping_methods', 'select']])(
        '%s讀取失敗 → 丟出例外，由呼叫端回 5xx', async (_name, table, op) => {
            const row = await honestOrder({ couponCode: 'FIX100' });
            db.failNext(table, op, { message: 'simulated outage' });
            await expect(checkOrderAmount(db, row)).rejects.toMatchObject({ message: 'simulated outage' });
        });
});

describe('計價規則設定有誤時不收款', () => {
    it.each([['負的單價', { price: -100 }], ['算不出數字的單價', { price: 'abc' }]])('%s → 拒絕', async (_name, fields) => {
        const row = await honestOrder({ cart: [line('plain', 1)] });
        Object.assign(db.tables.products.find(p => p.id === 'plain'), fields);
        expect(await checkOrderAmount(db, row)).toEqual({ ok: false, reason: 'invalid_price' });
    });

    it('運費設定成小數 → 拒絕（新台幣沒有小數，金流也不收）', async () => {
        const row = await honestOrder({ cart: [line('plain', 1)] });
        db.tables.shipping_methods.find(m => m.id === 'post').price = 80.5;
        row.total_amount = 580.5;
        expect(await checkOrderAmount(db, row)).toEqual({ ok: false, reason: 'invalid_total', expected: 580.5 });
    });
});

// ─── 退款金額 ─────────────────────────────────────────────────────────────────

describe('parseRefundAmount：填錯的金額絕不可以變成全額退款', () => {
    it.each([undefined, null, ''])('沒有填（%j）→ 全額退款', (value) => {
        expect(parseRefundAmount(value)).toEqual({ full: true });
    });

    it.each([[1, 1], ['100', 100], [' 250 ', 250], [999999999, 999999999]])('正整數 %j → %j', (value, amount) => {
        expect(parseRefundAmount(value)).toEqual({ amount });
    });

    it.each([0, '0', -1, '-1', 1.5, '1.5', '1e3', '0x10', '007', '1,000', ' ', 'abc', '１００', NaN, Infinity, true, false, [], [5], {}, '1000000000'])(
        '其他內容 %j → 不接受', (value) => {
            expect(parseRefundAmount(value)).toEqual({ invalid: true });
        });
});
