import { describe, it, expect } from 'vitest';
import {
    FALLBACK_SHIPPING_METHODS,
    DEFAULT_ALLOWED_SHIPPING_METHODS,
    resolveAllowedShippingMethods,
    intersectAllowedShippingMethods,
    isMethodFreeShipping,
    sumItems,
    calculateDiscount,
    isCouponFreeShipping,
    calculateOrderTotal,
} from '../lib/orderTotals.js';

// 這份規則同時決定「結帳頁顯示的金額」與「伺服器付款前重算的金額」。
// 測試中的期望值一律手算寫死，不呼叫被測函式來產生期望值：
// 兩邊共用同一份程式，若期望值也由它算出，算錯時兩邊會一起錯而測不出來。

const STORE = { id: 'store', price: 60, free_shipping_threshold: 599 };
const TCAT = { id: 'tcat', price: 180, free_shipping_threshold: null };
const POST = { id: 'post', price: 80, free_shipping_threshold: null };
const PICKUP = { id: 'pickup', price: 0, free_shipping_threshold: null };

const line = (price, productId = 'prod_a') => ({ productId, price });

/** validate_coupon 回傳值的形狀（supabase/add_coupons_table.sql） */
function coupon(discountType, value = 0, extra = {}) {
    return {
        valid: true,
        code: 'TEST',
        discount_type: discountType,
        value,
        min_spend: 0,
        target_type: 'all',
        target_product_ids: [],
        ...extra,
    };
}
const percent = (value, extra) => coupon('percentage', value, extra);
const fixed = (value, extra) => coupon('fixed_amount', value, extra);
const freeShipping = extra => coupon('free_shipping', 0, extra);

function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        Object.values(value).forEach(deepFreeze);
    }
    return value;
}

/** 固定種子的亂數（測試結果必須可重現，不可用 Math.random） */
function seededRandom(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// ─── 後備物流清單 ─────────────────────────────────────────────────────────────

describe('FALLBACK_SHIPPING_METHODS：shipping_methods 沒有資料時，前後端共用的後備清單', () => {
    it('四種物流的代碼、運費與免運門檻', () => {
        expect(FALLBACK_SHIPPING_METHODS.map(m => [m.id, m.price, m.free_shipping_threshold])).toEqual([
            ['store', 60, 599],
            ['tcat', 180, null],
            ['post', 80, null],
            ['pickup', 0, null],
        ]);
    });

    it('每一筆都是啟用中，且帶有結帳頁需要的顯示欄位', () => {
        for (const method of FALLBACK_SHIPPING_METHODS) {
            expect(method.is_active).toBe(true);
            expect(typeof method.name).toBe('string');
            expect(method.name.length).toBeGreaterThan(0);
            expect(typeof method.description).toBe('string');
            expect(['Store', 'Truck', 'Mail', 'MapPin']).toContain(method.icon);
            expect(Number.isInteger(method.price)).toBe(true);
            expect(method.price).toBeGreaterThanOrEqual(0);
        }
    });

    it('代碼不重複，並依 sort_order 由小到大排列', () => {
        const ids = FALLBACK_SHIPPING_METHODS.map(m => m.id);
        expect(new Set(ids).size).toBe(ids.length);
        const orders = FALLBACK_SHIPPING_METHODS.map(m => m.sort_order);
        expect([...orders].sort((a, b) => a - b)).toEqual(orders);
    });
});

describe('DEFAULT_ALLOWED_SHIPPING_METHODS：商品沒有設定允許物流時的預設值', () => {
    it('超商、郵局、自取；不含黑貓（大件商品才由後台另外勾選）', () => {
        expect(DEFAULT_ALLOWED_SHIPPING_METHODS).toEqual(['store', 'post', 'pickup']);
    });

    it('預設清單的每個代碼都存在於後備物流清單', () => {
        const known = FALLBACK_SHIPPING_METHODS.map(m => m.id);
        for (const id of DEFAULT_ALLOWED_SHIPPING_METHODS) expect(known).toContain(id);
    });
});

// ─── 允許物流 ─────────────────────────────────────────────────────────────────

describe('resolveAllowedShippingMethods', () => {
    it('有設定（非空陣列）就原樣使用', () => {
        const list = ['tcat'];
        expect(resolveAllowedShippingMethods(list)).toBe(list);
        expect(resolveAllowedShippingMethods(['tcat', 'pickup'])).toEqual(['tcat', 'pickup']);
    });

    it.each([
        ['null', null],
        ['undefined', undefined],
        ['空陣列', []],
        ['字串', 'tcat'],
        ['數字', 3],
        ['一般物件', { 0: 'tcat', length: 1 }],
        ['Set', new Set(['tcat'])],
        ['布林值', true],
    ])('沒有設定或格式不對（%s）→ 使用預設清單', (_name, value) => {
        expect(resolveAllowedShippingMethods(value)).toEqual(['store', 'post', 'pickup']);
    });
});

describe('intersectAllowedShippingMethods：購物車內所有商品允許物流的交集', () => {
    const sorted = list => [...list].sort();

    it.each([
        ['undefined', undefined],
        ['null', null],
        ['空陣列（購物車沒有商品）', []],
        ['字串', 'store'],
        ['物件', {}],
    ])('%s → null（代表不限制）', (_name, value) => {
        expect(intersectAllowedShippingMethods(value)).toBeNull();
    });

    it('只有一個商品 → 就是它的清單', () => {
        expect(intersectAllowedShippingMethods([['store', 'post']])).toEqual(['store', 'post']);
        expect(intersectAllowedShippingMethods([['tcat']])).toEqual(['tcat']);
    });

    it('多個商品 → 只留下每個商品都允許的物流', () => {
        expect(sorted(intersectAllowedShippingMethods([
            ['store', 'post', 'pickup'],
            ['post', 'pickup', 'tcat'],
        ]))).toEqual(['pickup', 'post']);
        expect(sorted(intersectAllowedShippingMethods([
            ['store', 'post', 'pickup', 'tcat'],
            ['tcat', 'pickup'],
            ['pickup', 'store'],
        ]))).toEqual(['pickup']);
    });

    it('沒有設定的商品（null／undefined／空陣列）以預設清單計算', () => {
        expect(intersectAllowedShippingMethods([null])).toEqual(['store', 'post', 'pickup']);
        expect(intersectAllowedShippingMethods([undefined, []])).toEqual(['store', 'post', 'pickup']);
        expect(intersectAllowedShippingMethods([['tcat', 'pickup'], undefined])).toEqual(['pickup']);
    });

    it('只能黑貓的商品＋沒有設定的商品 → 沒有共同的物流（空陣列，不是 null）', () => {
        expect(intersectAllowedShippingMethods([['tcat'], null])).toEqual([]);
        expect(intersectAllowedShippingMethods([null, ['tcat']])).toEqual([]);
    });

    it('中途已經沒有交集時，後面的商品不會讓它「復活」', () => {
        expect(intersectAllowedShippingMethods([['store'], ['tcat'], ['store']])).toEqual([]);
    });

    it('同一份清單內重複的代碼只算一次', () => {
        expect(intersectAllowedShippingMethods([['store', 'store', 'post']])).toEqual(['store', 'post']);
    });

    it('清單不是陣列的品項（資料格式錯誤）視為沒有設定', () => {
        expect(intersectAllowedShippingMethods(['tcat', { tcat: true }, 7])).toEqual(['store', 'post', 'pickup']);
        expect(intersectAllowedShippingMethods([['pickup', 'tcat'], 'tcat'])).toEqual(['pickup']);
    });

    it('100 個品項也只回傳交集', () => {
        const lists = Array.from({ length: 100 }, (_, i) => (i % 2 ? ['pickup', 'post'] : null));
        expect(sorted(intersectAllowedShippingMethods(lists))).toEqual(['pickup', 'post']);
    });

    it('不會改動傳入的清單，回傳值也不是共用的預設陣列', () => {
        const lists = deepFreeze([['store', 'post'], null, ['post']]);
        expect(intersectAllowedShippingMethods(lists)).toEqual(['post']);

        const result = intersectAllowedShippingMethods([null]);
        result.push('tcat');
        expect(DEFAULT_ALLOWED_SHIPPING_METHODS).toEqual(['store', 'post', 'pickup']);
    });
});

// ─── 滿額免運 ─────────────────────────────────────────────────────────────────

describe('isMethodFreeShipping：物流的滿額免運', () => {
    it.each([
        [0, false],
        [598, false],
        [599, true],
        [600, true],
        [100000, true],
    ])('門檻 599：商品小計 %i → %s', (itemsTotal, expected) => {
        expect(isMethodFreeShipping(STORE, itemsTotal)).toBe(expected);
    });

    it('沒有設定門檻（null／undefined）的物流不適用滿額免運', () => {
        expect(isMethodFreeShipping(TCAT, 999999)).toBe(false);
        expect(isMethodFreeShipping({ id: 'post', price: 80 }, 999999)).toBe(false);
    });

    it('運費本來就是 0 元（自取）不算「免運」，即使設了門檻', () => {
        expect(isMethodFreeShipping(PICKUP, 999999)).toBe(false);
        expect(isMethodFreeShipping({ id: 'pickup', price: 0, free_shipping_threshold: 100 }, 500)).toBe(false);
    });

    it('門檻設為 0 → 任何金額都免運', () => {
        const always = { id: 'store', price: 60, free_shipping_threshold: 0 };
        expect(isMethodFreeShipping(always, 0)).toBe(true);
        expect(isMethodFreeShipping(always, 1)).toBe(true);
    });

    it.each([null, undefined, 0, '', false])('沒有選物流（%j）→ false', (method) => {
        expect(isMethodFreeShipping(method, 999999)).toBe(false);
    });

    it('商品小計不是數字時不會誤判成免運', () => {
        expect(isMethodFreeShipping(STORE, NaN)).toBe(false);
        expect(isMethodFreeShipping(STORE, undefined)).toBe(false);
        expect(isMethodFreeShipping(STORE, 'abc')).toBe(false);
        expect(isMethodFreeShipping(STORE, null)).toBe(false);
    });

    it('門檻不是數字時不會誤判成免運', () => {
        expect(isMethodFreeShipping({ price: 60, free_shipping_threshold: NaN }, 999999)).toBe(false);
        expect(isMethodFreeShipping({ price: 60, free_shipping_threshold: 'abc' }, 999999)).toBe(false);
    });

    it('一律回傳布林值', () => {
        for (const method of [STORE, TCAT, PICKUP, null]) {
            for (const total of [0, 598, 599, NaN, '700']) {
                expect(typeof isMethodFreeShipping(method, total)).toBe('boolean');
            }
        }
    });
});

// ─── 商品小計 ─────────────────────────────────────────────────────────────────

describe('sumItems：各品項小計加總（item.price 是該列總價，不是單價）', () => {
    it('加總每一列的 price，不乘數量', () => {
        expect(sumItems([{ price: 297, quantity: 3 }, { price: 590, quantity: 1 }])).toBe(887);
    });

    it.each([
        ['null', null],
        ['undefined', undefined],
        ['空陣列', []],
    ])('沒有品項（%s）→ 0', (_name, items) => {
        expect(sumItems(items)).toBe(0);
    });

    it('數字字串會換算成數字', () => {
        expect(sumItems([{ price: '100' }, { price: 50 }])).toBe(150);
    });

    it.each([
        ['NaN', NaN],
        ['undefined', undefined],
        ['null', null],
        ['空字串', ''],
        ['文字', 'abc'],
        ['物件', {}],
        ['含單位的字串', '100元'],
    ])('price 無法換算（%s）的品項以 0 計，不會讓整筆變成 NaN', (_name, price) => {
        expect(sumItems([{ price }, { price: 200 }])).toBe(200);
    });

    it('陣列中混入 null／undefined 品項不會丟例外', () => {
        expect(sumItems([null, undefined, { price: 120 }])).toBe(120);
    });

    it('不會改動傳入的品項', () => {
        const items = deepFreeze([{ price: 100 }, { price: '50' }]);
        expect(sumItems(items)).toBe(150);
    });
});

// ─── 優惠碼折抵 ───────────────────────────────────────────────────────────────

describe('calculateDiscount：打折（percentage）', () => {
    it('全館：商品小計 × 折扣趴數', () => {
        expect(calculateDiscount(percent(10), [line(500)])).toBe(50);
        expect(calculateDiscount(percent(20), [line(297), line(590, 'prod_b')])).toBe(177); // 887 × 0.2 = 177.4
    });

    it.each([
        // [商品小計, 趴數, 折抵]
        [105, 10, 11],   // 10.5 → 11
        [333, 15, 50],   // 49.95 → 50
        [49, 1, 0],      // 0.49 → 0
        [50, 1, 1],      // 0.5 → 1
        [999, 12.5, 125], // 後台允許小數趴數：124.875 → 125
        [100, 33, 33],
    ])('四捨五入到整數元：%i 元打 %s%% → 折 %i 元', (subtotal, value, expected) => {
        expect(calculateDiscount(percent(value), [line(subtotal)])).toBe(expected);
    });

    // 算式固定為 Math.round(金額 × (趴數 ÷ 100))，與店面歷來的算法一致。
    // 浮點數下，少數趴數（29、35、41、47、57、58、69、70、82、94）遇到尾數剛好 .5 的金額時會比
    // 「先乘再除」少 1 元。若只改其中一邊的寫法，店面金額與伺服器重算就會差 1 元而無法付款，所以把結果釘住。
    it.each([
        [50, 29, 14],
        [90, 35, 31],
        [45, 70, 31],
        [150, 41, 61],
    ])('算式順序固定：%i 元打 %i%% → 折 %i 元', (subtotal, value, expected) => {
        expect(calculateDiscount(percent(value), [line(subtotal)])).toBe(expected);
    });

    it('趴數為 0 → 不折抵；100 → 折到 0 元；超過 100 → 最多折到商品小計', () => {
        expect(calculateDiscount(percent(0), [line(500)])).toBe(0);
        expect(calculateDiscount(percent(100), [line(500)])).toBe(500);
        expect(calculateDiscount(percent(250), [line(500)])).toBe(500);
    });

    it('趴數是數字字串時照常計算', () => {
        expect(calculateDiscount(percent('10'), [line(500)])).toBe(50);
    });

    it.each([
        ['負數', -10],
        ['NaN', NaN],
        ['null', null],
        ['undefined', undefined],
        ['文字', 'abc'],
        ['帶百分比符號的字串', '10%'],
        ['空字串', ''],
    ])('趴數不合理（%s）→ 不折抵，也不會變成加價', (_name, value) => {
        expect(calculateDiscount(percent(value), [line(500)])).toBe(0);
    });

    it('指定商品：只對指定商品的小計打折', () => {
        const items = [line(300, 'prod_a'), line(200, 'prod_b'), line(100, 'prod_c')];
        const targeted = percent(10, { target_type: 'product_specific', target_product_ids: ['prod_a', 'prod_c'] });
        expect(calculateDiscount(targeted, items)).toBe(40);
    });

    it('指定商品：同一商品有多列時全部都算', () => {
        const items = [line(99, 'prod_a'), line(150, 'prod_a'), line(590, 'prod_b')];
        const targeted = percent(50, { target_type: 'product_specific', target_product_ids: ['prod_a'] });
        expect(calculateDiscount(targeted, items)).toBe(125); // 249 × 0.5 = 124.5 → 125
    });

    it('指定商品：購物車沒有任何指定商品 → 不折抵', () => {
        const targeted = percent(10, { target_type: 'product_specific', target_product_ids: ['prod_z'] });
        expect(calculateDiscount(targeted, [line(500, 'prod_a')])).toBe(0);
    });

    it.each([
        ['null', null],
        ['undefined', undefined],
        ['空陣列', []],
        ['字串', 'prod_a'],
        ['物件', { prod_a: true }],
    ])('指定商品但清單格式不對（%s）→ 不折抵，不會退回成全館折扣', (_name, ids) => {
        const targeted = percent(10, { target_type: 'product_specific', target_product_ids: ids });
        expect(calculateDiscount(targeted, [line(500, 'prod_a')])).toBe(0);
    });

    it('全館折扣即使帶著指定商品清單，仍對整張訂單計算', () => {
        const all = percent(10, { target_type: 'all', target_product_ids: ['prod_z'] });
        expect(calculateDiscount(all, [line(500, 'prod_a')])).toBe(50);
    });

    it('品項沒有 productId 時不會被當成指定商品', () => {
        const targeted = percent(10, { target_type: 'product_specific', target_product_ids: ['prod_a'] });
        expect(calculateDiscount(targeted, [{ price: 500 }, line(100, 'prod_a')])).toBe(10);
    });
});

describe('calculateDiscount：折抵金額（fixed_amount）', () => {
    it('折抵固定金額', () => {
        expect(calculateDiscount(fixed(100), [line(500)])).toBe(100);
    });

    it('折抵金額大於商品小計 → 最多折到商品小計（不會倒貼，也不會折到運費）', () => {
        expect(calculateDiscount(fixed(1000), [line(500)])).toBe(500);
        expect(calculateDiscount(fixed(500), [line(500)])).toBe(500);
        expect(calculateDiscount(fixed(501), [line(500)])).toBe(500);
    });

    it('金額是數字字串時照常計算', () => {
        expect(calculateDiscount(fixed('100'), [line(500)])).toBe(100);
    });

    it.each([
        ['負數', -100],
        ['NaN', NaN],
        ['null', null],
        ['undefined', undefined],
        ['文字', 'abc'],
        ['0', 0],
    ])('金額不合理（%s）→ 不折抵，也不會變成加價', (_name, value) => {
        expect(calculateDiscount(fixed(value), [line(500)])).toBe(0);
    });

    it('購物車是空的 → 0', () => {
        expect(calculateDiscount(fixed(100), [])).toBe(0);
        expect(calculateDiscount(fixed(100), null)).toBe(0);
    });
});

describe('calculateDiscount：其他類型與最低消費', () => {
    it.each([
        ['null', null],
        ['undefined', undefined],
        ['false', false],
        ['空字串', ''],
        ['0', 0],
    ])('沒有優惠碼（%s）→ 0', (_name, value) => {
        expect(calculateDiscount(value, [line(500)])).toBe(0);
    });

    it('免運券不折商品金額（由運費處理）', () => {
        expect(calculateDiscount(freeShipping(), [line(500)])).toBe(0);
        // 就算免運券誤帶了 value，也不可折到商品金額
        expect(calculateDiscount(coupon('free_shipping', 100), [line(500)])).toBe(0);
    });

    it.each([
        ['未知的類型', coupon('buy_one_get_one', 50)],
        ['沒有類型', { valid: true, value: 50 }],
        ['空物件', {}],
        ['字串（只拿到代碼，沒有內容）', 'SAVE50'],
        ['數字', 50],
        ['true', true],
        ['陣列', [50]],
        ['驗證失敗的回傳值', { valid: false, reason: '無效或已過期的優惠碼' }],
    ])('無法辨識的優惠內容（%s）→ 0', (_name, value) => {
        expect(calculateDiscount(value, [line(500)])).toBe(0);
    });

    it.each([
        [499, 0],
        [500, 50],
        [501, 50],
    ])('最低消費 500：商品小計 %i → 折 %i（剛好達標就適用）', (subtotal, expected) => {
        expect(calculateDiscount(fixed(50, { min_spend: 500 }), [line(subtotal)])).toBe(expected);
    });

    it('最低消費看的是整張訂單的商品小計，不是指定商品的小計', () => {
        const targeted = percent(10, { min_spend: 500, target_type: 'product_specific', target_product_ids: ['prod_a'] });
        expect(calculateDiscount(targeted, [line(100, 'prod_a'), line(400, 'prod_b')])).toBe(10);
        expect(calculateDiscount(targeted, [line(100, 'prod_a'), line(399, 'prod_b')])).toBe(0);
    });

    it('最低消費是數字字串時照常比較', () => {
        expect(calculateDiscount(fixed(50, { min_spend: '500' }), [line(499)])).toBe(0);
        expect(calculateDiscount(fixed(50, { min_spend: '500' }), [line(500)])).toBe(50);
    });

    it.each([
        ['null', null],
        ['undefined', undefined],
        ['0', 0],
        ['負數', -100],
        ['NaN', NaN],
        ['文字', 'abc'],
        ['空字串', ''],
    ])('最低消費沒有設定或不合理（%s）→ 視為沒有門檻', (_name, minSpend) => {
        expect(calculateDiscount(fixed(50, { min_spend: minSpend }), [line(100)])).toBe(50);
    });

    it('折抵金額永遠介於 0 與商品小計之間', () => {
        const items = [line(120, 'prod_a'), line(80, 'prod_b')];
        const values = [-1000, -1, 0, 1, 50, 199, 200, 201, 1e9, Infinity, NaN, null, undefined, '50', 'abc'];
        for (const value of values) {
            for (const make of [percent, fixed]) {
                const discount = calculateDiscount(make(value), items);
                expect(discount).toBeGreaterThanOrEqual(0);
                expect(discount).toBeLessThanOrEqual(200);
            }
        }
    });

    it('不會改動傳入的優惠碼與品項', () => {
        const items = deepFreeze([line(300, 'prod_a'), line(200, 'prod_b')]);
        const targeted = deepFreeze(percent(10, { target_type: 'product_specific', target_product_ids: ['prod_a'] }));
        expect(calculateDiscount(targeted, items)).toBe(30);
    });
});

describe('isCouponFreeShipping：免運券', () => {
    it('免運券 → true；其他類型 → false', () => {
        expect(isCouponFreeShipping(freeShipping(), 100)).toBe(true);
        expect(isCouponFreeShipping(percent(10), 100)).toBe(false);
        expect(isCouponFreeShipping(fixed(100), 100)).toBe(false);
    });

    it.each([
        [499, false],
        [500, true],
        [501, true],
    ])('最低消費 500：商品小計 %i → %s', (subtotal, expected) => {
        expect(isCouponFreeShipping(freeShipping({ min_spend: 500 }), subtotal)).toBe(expected);
    });

    it.each([null, undefined, false, '', 0, {}, 'FREESHIP', { valid: false }])('沒有優惠碼或內容無法辨識（%j）→ false', (value) => {
        expect(isCouponFreeShipping(value, 999999)).toBe(false);
    });

    it('商品小計不是數字時，有最低消費的免運券不生效', () => {
        expect(isCouponFreeShipping(freeShipping({ min_spend: 500 }), NaN)).toBe(false);
        expect(isCouponFreeShipping(freeShipping({ min_spend: 500 }), undefined)).toBe(false);
    });

    it('一律回傳布林值', () => {
        for (const value of [freeShipping(), freeShipping({ min_spend: 500 }), percent(10), null, undefined, {}]) {
            expect(typeof isCouponFreeShipping(value, 100)).toBe('boolean');
        }
    });
});

// ─── 訂單應付總額 ─────────────────────────────────────────────────────────────

describe('calculateOrderTotal：訂單應付總額', () => {
    it('商品小計＋運費', () => {
        expect(calculateOrderTotal({ items: [line(500)], shippingMethod: STORE })).toEqual({
            itemsTotal: 500, discount: 0, shipping: 60, freeShipping: false, total: 560,
        });
    });

    it.each([
        [598, 60, 658, false],
        [599, 0, 599, true],
        [600, 0, 600, true],
    ])('超商滿 599 免運：商品小計 %i → 運費 %i、總額 %i', (subtotal, shipping, total, free) => {
        expect(calculateOrderTotal({ items: [line(subtotal)], shippingMethod: STORE })).toEqual({
            itemsTotal: subtotal, discount: 0, shipping, freeShipping: free, total,
        });
    });

    it('多列品項合計後剛好達門檻也免運', () => {
        const result = calculateOrderTotal({ items: [line(300), line(299, 'prod_b')], shippingMethod: STORE });
        expect(result).toMatchObject({ itemsTotal: 599, shipping: 0, total: 599 });
    });

    it.each([
        ['黑貓', TCAT, 180, 5180],
        ['郵局', POST, 80, 5080],
        ['自取', PICKUP, 0, 5000],
    ])('沒有免運門檻的物流（%s）金額再高也照收運費', (_name, method, shipping, total) => {
        const result = calculateOrderTotal({ items: [line(5000)], shippingMethod: method });
        expect(result).toMatchObject({ shipping, total, freeShipping: false });
    });

    it('打折券：折抵後加運費', () => {
        expect(calculateOrderTotal({ items: [line(500)], coupon: percent(10), shippingMethod: STORE })).toEqual({
            itemsTotal: 500, discount: 50, shipping: 60, freeShipping: false, total: 510,
        });
    });

    it('滿額免運看的是折抵「前」的商品小計', () => {
        // 小計 600 已達 599 門檻；打九折後 540 仍然免運
        expect(calculateOrderTotal({ items: [line(600)], coupon: percent(10), shippingMethod: STORE })).toEqual({
            itemsTotal: 600, discount: 60, shipping: 0, freeShipping: true, total: 540,
        });
        // 小計 598 沒達標，不會因為其他原因免運
        expect(calculateOrderTotal({ items: [line(598)], coupon: fixed(100), shippingMethod: STORE })).toEqual({
            itemsTotal: 598, discount: 100, shipping: 60, freeShipping: false, total: 558,
        });
    });

    it('折抵金額大於商品小計 → 商品折到 0，運費照收', () => {
        expect(calculateOrderTotal({ items: [line(300)], coupon: fixed(1000), shippingMethod: STORE })).toEqual({
            itemsTotal: 300, discount: 300, shipping: 60, freeShipping: false, total: 60,
        });
    });

    it('折抵金額大於商品小計＋自取 → 總額 0（不會是負數）', () => {
        expect(calculateOrderTotal({ items: [line(300)], coupon: fixed(1000), shippingMethod: PICKUP })).toEqual({
            itemsTotal: 300, discount: 300, shipping: 0, freeShipping: false, total: 0,
        });
    });

    it('免運券：運費歸 0，商品金額不變', () => {
        expect(calculateOrderTotal({ items: [line(300)], coupon: freeShipping(), shippingMethod: TCAT })).toEqual({
            itemsTotal: 300, discount: 0, shipping: 0, freeShipping: true, total: 300,
        });
    });

    it('免運券未達最低消費 → 運費照收', () => {
        expect(calculateOrderTotal({
            items: [line(300)], coupon: freeShipping({ min_spend: 500 }), shippingMethod: STORE,
        })).toEqual({ itemsTotal: 300, discount: 0, shipping: 60, freeShipping: false, total: 360 });
    });

    it('免運券剛好達最低消費 → 免運', () => {
        expect(calculateOrderTotal({
            items: [line(500)], coupon: freeShipping({ min_spend: 500 }), shippingMethod: STORE,
        })).toEqual({ itemsTotal: 500, discount: 0, shipping: 0, freeShipping: true, total: 500 });
    });

    it('打折券未達最低消費 → 不折抵，其餘照算', () => {
        expect(calculateOrderTotal({
            items: [line(300)], coupon: percent(10, { min_spend: 500 }), shippingMethod: STORE,
        })).toEqual({ itemsTotal: 300, discount: 0, shipping: 60, freeShipping: false, total: 360 });
    });

    it('指定商品折扣＋滿額免運同時成立', () => {
        const items = [line(400, 'prod_a'), line(200, 'prod_b')];
        const targeted = percent(25, { target_type: 'product_specific', target_product_ids: ['prod_b'] });
        expect(calculateOrderTotal({ items, coupon: targeted, shippingMethod: STORE })).toEqual({
            itemsTotal: 600, discount: 50, shipping: 0, freeShipping: true, total: 550,
        });
    });

    it('沒有傳 coupon 等同沒有優惠碼', () => {
        const withoutKey = calculateOrderTotal({ items: [line(500)], shippingMethod: STORE });
        const withNull = calculateOrderTotal({ items: [line(500)], coupon: null, shippingMethod: STORE });
        const withUndefined = calculateOrderTotal({ items: [line(500)], coupon: undefined, shippingMethod: STORE });
        expect(withNull).toEqual(withoutKey);
        expect(withUndefined).toEqual(withoutKey);
    });

    it('運費是數字字串時照常計算', () => {
        const result = calculateOrderTotal({ items: [line(100)], shippingMethod: { id: 'store', price: '60', free_shipping_threshold: 599 } });
        expect(result).toMatchObject({ shipping: 60, total: 160 });
    });

    it('回傳值只有這五個欄位', () => {
        const result = calculateOrderTotal({ items: [line(500)], coupon: percent(10), shippingMethod: STORE });
        expect(Object.keys(result).sort()).toEqual(['discount', 'freeShipping', 'itemsTotal', 'shipping', 'total']);
    });

    it('不會改動傳入的品項、優惠碼與物流', () => {
        const input = deepFreeze({
            items: [line(300, 'prod_a'), line(200, 'prod_b')],
            coupon: percent(10, { target_type: 'product_specific', target_product_ids: ['prod_a'] }),
            shippingMethod: { ...STORE },
        });
        expect(calculateOrderTotal(input).total).toBe(530);
    });

    it('金額都是整數時，結果一定是整數且各欄位互相吻合', () => {
        const methods = [STORE, TCAT, POST, PICKUP, { id: 'x', price: 65, free_shipping_threshold: 0 }];
        const coupons = [
            null, percent(10), percent(35), percent(100), fixed(1), fixed(100), fixed(99999), freeShipping(),
            percent(15, { min_spend: 600 }), freeShipping({ min_spend: 600 }),
            percent(50, { target_type: 'product_specific', target_product_ids: ['prod_b'] }),
        ];
        for (const subtotal of [1, 59, 60, 99, 598, 599, 600, 601, 12345]) {
            for (const method of methods) {
                for (const applied of coupons) {
                    const items = [line(subtotal, 'prod_a'), line(45, 'prod_b')];
                    const result = calculateOrderTotal({ items, coupon: applied, shippingMethod: method });
                    expect(result.itemsTotal).toBe(subtotal + 45);
                    expect(Number.isInteger(result.total)).toBe(true);
                    expect(result.total).toBe(result.itemsTotal - result.discount + result.shipping);
                    expect(result.discount).toBeGreaterThanOrEqual(0);
                    expect(result.discount).toBeLessThanOrEqual(result.itemsTotal);
                    expect([0, method.price]).toContain(result.shipping);
                    if (result.freeShipping) expect(result.shipping).toBe(0);
                }
            }
        }
    });

    it('欄位內容亂七八糟時不會丟例外，總額也不會是 NaN 或負數', () => {
        const prices = [NaN, null, undefined, '', 'abc', '100', 100, 0];
        const numbers = [NaN, null, undefined, '', 'abc', '50', 50, 0, -50, Infinity];
        const methodPrices = [NaN, null, undefined, 'abc', '60', 60, 0];
        const thresholds = [null, undefined, NaN, 'abc', '599', 599, 0];
        const offenders = [];
        for (const price of prices) {
            for (const value of numbers) {
                for (const methodPrice of methodPrices) {
                    for (const threshold of thresholds) {
                        for (const type of ['percentage', 'fixed_amount', 'free_shipping', 'unknown']) {
                            const input = {
                                items: [{ productId: 'prod_a', price }, { productId: 'prod_b', price: 40 }],
                                coupon: coupon(type, value, { min_spend: value, target_product_ids: null }),
                                shippingMethod: { id: 'store', price: methodPrice, free_shipping_threshold: threshold },
                            };
                            const result = calculateOrderTotal(input);
                            const sane = Number.isFinite(result.total) && result.total >= 0
                                && result.discount >= 0 && result.discount <= result.itemsTotal
                                && result.shipping >= 0;
                            if (!sane) offenders.push({ price, value, methodPrice, threshold, type, result });
                        }
                    }
                }
            }
        }
        expect(offenders).toEqual([]);
    });

    it('沒有選物流時不加運費（伺服器會另外以「配送方式已停用」拒絕，不會走到付款）', () => {
        for (const shippingMethod of [null, undefined]) {
            expect(calculateOrderTotal({ items: [line(500)], shippingMethod })).toEqual({
                itemsTotal: 500, discount: 0, shipping: 0, freeShipping: false, total: 500,
            });
        }
    });
});

// ─── 與營運規則交叉比對 ───────────────────────────────────────────────────────

describe('calculateOrderTotal：與獨立重寫的營運規則逐筆比對', () => {
    // 依「客人看得懂的規則」重新敘述一次，刻意不沿用被測程式的拆法：
    //   1. 優惠碼未達最低消費時整張不適用（含免運券）
    //   2. 打折：全館或指定商品的小計 × 趴數，四捨五入
    //   3. 折抵金額：直接扣，最多扣到商品小計
    //   4. 運費：達到物流的免運門檻、或免運券適用時為 0，否則為該物流運費
    function byBusinessRules({ items, applied, method }) {
        const itemsTotal = items.reduce((sum, item) => sum + item.price, 0);
        const usable = !!applied && !(applied.min_spend > 0 && itemsTotal < applied.min_spend);

        let discount = 0;
        if (usable && applied.discount_type === 'percentage') {
            const eligible = applied.target_type === 'product_specific'
                ? items.filter(item => applied.target_product_ids.includes(item.productId))
                    .reduce((sum, item) => sum + item.price, 0)
                : itemsTotal;
            discount = Math.round(eligible * (applied.value / 100));
        }
        if (usable && applied.discount_type === 'fixed_amount') discount = applied.value;
        discount = Math.min(discount, itemsTotal);

        const reachedThreshold = method.price > 0
            && method.free_shipping_threshold !== null
            && itemsTotal >= method.free_shipping_threshold;
        const waivedByCoupon = usable && applied.discount_type === 'free_shipping';
        const freeShippingApplied = reachedThreshold || waivedByCoupon;
        const shipping = freeShippingApplied ? 0 : method.price;

        return { itemsTotal, discount, shipping, freeShipping: freeShippingApplied, total: itemsTotal - discount + shipping };
    }

    it('3000 組固定種子的隨機購物車：兩種寫法的每個欄位都相同', () => {
        const random = seededRandom(20261229);
        const pick = list => list[Math.floor(random() * list.length)];
        const productIds = ['prod_a', 'prod_b', 'prod_c'];
        const prices = [0, 1, 49, 50, 90, 99, 150, 290, 299, 399, 490, 590, 598, 599, 600, 690, 4950];
        const methods = [
            STORE, TCAT, POST, PICKUP,
            { id: 'store', price: 65, free_shipping_threshold: 1000 },
            { id: 'tcat', price: 200, free_shipping_threshold: 0 },
        ];

        for (let round = 0; round < 3000; round++) {
            const items = Array.from({ length: 1 + Math.floor(random() * 5) }, () => line(pick(prices), pick(productIds)));
            const kind = pick(['none', 'percentage', 'percentage', 'fixed_amount', 'free_shipping']);
            const value = kind === 'percentage'
                ? pick([1, 5, 10, 15, 29, 35, 50, 70, 100])
                : kind === 'fixed_amount' ? pick([1, 50, 100, 599, 10000]) : 0;
            // 「指定商品」只搭配打折券產生：折抵金額券／免運券搭配指定商品的行為另有疑慮（見檔案最後一段）
            const targeted = kind === 'percentage' && random() < 0.5;
            const applied = kind === 'none' ? null : coupon(kind, value, {
                min_spend: pick([0, 0, 300, 599, 1000]),
                target_type: targeted ? 'product_specific' : 'all',
                target_product_ids: targeted ? productIds.filter(() => random() < 0.5) : [],
            });
            const method = pick(methods);

            const actual = calculateOrderTotal({ items, coupon: applied, shippingMethod: method });
            expect(actual, JSON.stringify({ items, applied, method })).toEqual(byBusinessRules({ items, applied, method }));
        }
    });
});
