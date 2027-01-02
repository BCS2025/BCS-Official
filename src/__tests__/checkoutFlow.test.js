import { describe, expect, it, vi } from 'vitest';
import {
    ONLINE_PAYMENT_UNREACHABLE,
    buildConfirmMessage,
    describeCheckoutBlocker,
    describeCoupon,
    describeNeedsEdit,
    describeQuoteRejection,
    listPaymentOptions,
    paymentFailureRoute,
    pendingPaymentRoute,
    refreshCart,
    submitLabel,
    summarizeCheckout,
    toQuoteItems,
} from '../lib/checkoutFlow';
import { AMOUNT_REASON_LABELS, calculateOrderTotal } from '../lib/orderTotals.js';

const STORE = { id: 'store', name: '超商店到店', price: 60, free_shipping_threshold: 599 };
const TCAT = { id: 'tcat', name: '黑貓宅配', price: 180, free_shipping_threshold: null };
const PICKUP = { id: 'pickup', name: '自取', price: 0, free_shipping_threshold: null };

const line = (productId, price, extra = {}) => ({ _id: productId, productId, productName: productId, quantity: 1, price, ...extra });
const coupon = (fields) => ({ valid: true, code: 'TEST', min_spend: 0, target_type: 'all', target_product_ids: [], ...fields });
const percent = (value, fields) => coupon({ discount_type: 'percentage', value, ...fields });
const fixed = (value, fields) => coupon({ discount_type: 'fixed_amount', value, ...fields });
const freeShip = (fields) => coupon({ discount_type: 'free_shipping', value: 0, ...fields });
// 貨幣格式會依 ICU 版本出現不同的符號或空白，比對時只看數字與標點
const plain = (text) => text.replace(/[\s\u00a0]/g, '').replace(/NT\$|TWD/g, '$');

describe('refreshCart：用目前售價重新計價', () => {
    const product = { id: 'lamp', calculatePrice: (config, qty) => (config.size === 'L' ? 700 : 500) * qty };

    it('價格沒有變時回傳原本的品項，且不算有變動', () => {
        const item = { ...line('lamp', 1000), size: 'S', quantity: 2 };
        const result = refreshCart([item], [product]);
        expect(result.items[0]).toBe(item);
        expect(result).toMatchObject({ priceChanged: false, unavailable: [] });
    });

    it('售價調整後改用新價格，並標示有變動', () => {
        const result = refreshCart([{ ...line('lamp', 900), size: 'L', quantity: 2 }], [product]);
        expect(result.items[0].price).toBe(1400);
        expect(result.priceChanged).toBe(true);
    });

    it('字串數量整理成數字，價格不變就不算有變動', () => {
        const result = refreshCart([{ ...line('lamp', 1500), size: 'S', quantity: '3' }], [product]);
        expect(result.items[0]).toMatchObject({ quantity: 3, price: 1500 });
        expect(result.priceChanged).toBe(false);
    });

    it('商品改過名稱：購物車跟著換成新名稱，不算價格有變動', () => {
        const item = { ...line('lamp', 500), size: 'S', productName: '以前的名稱' };
        const result = refreshCart([item], [{ ...product, name: '北歐風壁燈' }]);
        expect(result.items[0]).toMatchObject({ productName: '北歐風壁燈', price: 500 });
        expect(result.priceChanged).toBe(false);
        // 名稱相同、或商品資料沒有名稱時，沿用原本的品項
        const same = { ...item, productName: '北歐風壁燈' };
        expect(refreshCart([same], [{ ...product, name: '北歐風壁燈' }]).items[0]).toBe(same);
        expect(refreshCart([item], [{ ...product, name: '' }]).items[0]).toBe(item);
    });

    it('科學記號的數量（1e1）換算成 10，不會用 1 個的價格賣 10 個', () => {
        const result = refreshCart([{ ...line('lamp', 500), size: 'S', quantity: '1e1' }], [product]);
        expect(result.items[0]).toMatchObject({ quantity: 10, price: 5000 });
    });

    it.each([['空字串', ''], ['零', 0], ['負數', -1], ['小數', 1.5], ['文字', 'abc'], ['布林', true], ['陣列', [3]], ['未填', undefined]])(
        '數量不合理（%s）時維持原樣，留給伺服器拒絕', (_label, quantity) => {
            const item = { ...line('lamp', 500), size: 'S', quantity };
            const result = refreshCart([item], [product]);
            expect(result.items[0]).toBe(item);
            expect(result.priceChanged).toBe(false);
        });

    it('商品資料還沒載入時維持原樣，也不會誤報下架', () => {
        const item = line('lamp', 1);
        const untouched = { items: [item], priceChanged: false, unavailable: [], needsEdit: [] };
        expect(refreshCart([item], [])).toEqual(untouched);
        expect(refreshCart([item], null)).toEqual(untouched);
    });

    it('商品資料已載入但找不到該商品：列為下架', () => {
        const gone = line('gone', 100);
        const result = refreshCart([gone, { ...line('lamp', 500), size: 'S' }], [product]);
        expect(result.unavailable).toEqual([gone]);
        expect(result.items[0]).toBe(gone);
    });

    it.each([
        ['丟出錯誤', () => { throw new TypeError('bad rules'); }],
        ['回傳 NaN', () => NaN],
        ['回傳負數', () => -1],
        ['不是函式', undefined],
    ])('計價規則設定有誤（%s）時維持原價，不讓購物車頁面掛掉', (_label, calculatePrice) => {
        const item = line('broken', 300);
        const result = refreshCart([item], [{ id: 'broken', calculatePrice }]);
        expect(result.items[0]).toBe(item);
        expect(result.priceChanged).toBe(false);
    });

    it('保留檔案與其他欄位，不改動原本的購物車', () => {
        const file = new File(['x'], 'a.png');
        const item = { ...line('lamp', 1), size: 'S', proofFile: file, note: '刻字' };
        const result = refreshCart([item], [product]);
        expect(result.items[0]).toMatchObject({ price: 500, note: '刻字' });
        expect(result.items[0].proofFile).toBe(file);
        expect(item.price).toBe(1);
    });

    it('沒有購物車內容時回傳空清單', () => {
        expect(refreshCart(undefined, [product])).toEqual({ items: [], priceChanged: false, unavailable: [], needsEdit: [] });
    });
});

describe('refreshCart：選項失效或檔案遺失的品項，要請客人重新選擇', () => {
    const lamp = {
        id: 'lamp',
        fields: [
            { name: 'size', label: '尺寸', type: 'select', options: [{ value: 'S', label: '小' }, { value: 'L', label: '大' }] },
            { name: 'photo', label: '圖檔', type: 'file' },
        ],
        calculatePrice: (config, qty) => (config.size === 'L' ? 700 : 500) * qty,
    };

    it('加價款式已經移除：列出來，而且不可以改用沒有加價的金額', () => {
        const item = { ...line('lamp', 900), size: 'XL', photo: null };
        const result = refreshCart([item], [lamp]);
        expect(result.needsEdit).toEqual([{ item, options: ['尺寸'], files: [] }]);
        expect(result.items[0]).toBe(item);
        expect(result.priceChanged).toBe(false);
    });

    it('檔案只剩空殼：列出來，價格仍照目前售價更新', () => {
        const result = refreshCart([{ ...line('lamp', 1), size: 'L', photo: {} }], [lamp]);
        expect(result.needsEdit).toMatchObject([{ options: [], files: ['圖檔'] }]);
        expect(result.items[0].price).toBe(700);
    });

    it('沒有問題的品項不列', () => {
        expect(refreshCart([{ ...line('lamp', 700), size: 'L', photo: new File(['x'], 'a.png') }], [lamp]).needsEdit).toEqual([]);
    });

    it('說明寫出商品、欄位名稱與原因', () => {
        const item = { productName: '壁燈' };
        const both = describeNeedsEdit({ item, options: ['尺寸', '顏色'], files: ['圖檔'] });
        expect(both).toContain('「壁燈」');
        expect(both).toContain('「尺寸」、「顏色」的選項已經更新');
        expect(both).toContain('「圖檔」需要重新選擇檔案');
        expect(describeNeedsEdit({ item, options: ['尺寸'], files: [] })).not.toContain('檔案');
        expect(describeNeedsEdit({ item, options: [], files: ['圖檔'] })).not.toContain('選項');
    });
});

describe('describeCheckoutBlocker：還不能送出訂單的原因', () => {
    const ready = { catalogue: 'ready', cartNeedsAction: false, formComplete: true };

    it('全部就緒才可以送出', () => {
        expect(describeCheckoutBlocker(ready)).toBeNull();
    });

    it.each([
        ['商品資料還在載入', { catalogue: 'loading' }, '正在載入'],
        ['商品資料載入失敗', { catalogue: 'failed' }, '重新整理'],
        ['載入狀態不明', { catalogue: undefined }, '重新整理'],
        ['購物車有必須處理的提醒', { cartNeedsAction: true }, '購物車的提醒'],
        ['訂購資料不完整', { formComplete: false }, '訂購資訊'],
    ])('%s', (_name, change, expected) => {
        expect(describeCheckoutBlocker({ ...ready, ...change })).toContain(expected);
    });
});

describe('summarizeCheckout：結帳金額', () => {
    it('沒有優惠碼、未達免運門檻', () => {
        expect(summarizeCheckout({ cart: [line('a', 300)], shippingMethod: STORE })).toEqual({
            itemsTotal: 300, discount: 0, shipping: 60, total: 360,
            freeShippingReason: null, couponApplies: false, couponCode: null, couponShortfall: 0,
        });
    });

    it('剛好達到免運門檻', () => {
        expect(summarizeCheckout({ cart: [line('a', 599)], shippingMethod: STORE }))
            .toMatchObject({ shipping: 0, total: 599, freeShippingReason: 'threshold' });
        expect(summarizeCheckout({ cart: [line('a', 598)], shippingMethod: STORE }))
            .toMatchObject({ shipping: 60, total: 658, freeShippingReason: null });
    });

    it('免運優惠碼：沒有最低消費', () => {
        expect(summarizeCheckout({ cart: [line('a', 100)], coupon: freeShip(), shippingMethod: TCAT })).toMatchObject({
            shipping: 0, total: 100, freeShippingReason: 'coupon', couponApplies: true, couponCode: 'TEST', couponShortfall: 0,
        });
    });

    it('免運優惠碼：未達最低消費就要付運費，也不寫進訂單', () => {
        expect(summarizeCheckout({ cart: [line('a', 100)], coupon: freeShip({ min_spend: 300 }), shippingMethod: TCAT })).toMatchObject({
            shipping: 180, total: 280, freeShippingReason: null, couponApplies: false, couponCode: null, couponShortfall: 200,
        });
    });

    it('已達滿額免運時，免運優惠碼沒有作用、不寫進訂單', () => {
        expect(summarizeCheckout({ cart: [line('a', 600)], coupon: freeShip(), shippingMethod: STORE })).toMatchObject({
            shipping: 0, total: 600, freeShippingReason: 'threshold', couponApplies: false, couponCode: null,
        });
    });

    it('自取（運費 0）時沒有「免運」可言', () => {
        expect(summarizeCheckout({ cart: [line('a', 1000)], coupon: freeShip(), shippingMethod: PICKUP })).toMatchObject({
            shipping: 0, total: 1000, freeShippingReason: null, couponApplies: false, couponCode: null,
        });
    });

    it('固定金額優惠碼大於商品小計：最多折到 0，運費照收', () => {
        expect(summarizeCheckout({ cart: [line('a', 80)], coupon: fixed(100), shippingMethod: STORE })).toMatchObject({
            discount: 80, shipping: 60, total: 60, couponApplies: true, couponCode: 'TEST',
        });
    });

    it('指定商品的百分比優惠碼只折指定商品', () => {
        const cart = [line('a', 200), line('b', 1000)];
        const only = percent(10, { target_type: 'product_specific', target_product_ids: ['a'] });
        expect(summarizeCheckout({ cart, coupon: only, shippingMethod: STORE })).toMatchObject({ discount: 20, total: 1180 });
    });

    it('指定商品的優惠碼、購物車內沒有該商品：沒有作用、不寫進訂單', () => {
        const only = percent(10, { target_type: 'product_specific', target_product_ids: ['z'] });
        expect(summarizeCheckout({ cart: [line('a', 200)], coupon: only, shippingMethod: STORE }))
            .toMatchObject({ discount: 0, total: 260, couponApplies: false, couponCode: null });
    });

    it('百分之百折扣加自取：應付金額 0 元', () => {
        expect(summarizeCheckout({ cart: [line('a', 200)], coupon: percent(100), shippingMethod: PICKUP }))
            .toMatchObject({ discount: 200, total: 0, couponCode: 'TEST' });
    });

    it('運送方式還沒載入時不會當掉，運費先算 0', () => {
        expect(summarizeCheckout({ cart: [line('a', 200)], shippingMethod: null }))
            .toMatchObject({ itemsTotal: 200, shipping: 0, total: 200, freeShippingReason: null });
    });

    it('寫進訂單的優惠碼與金額，丟回同一份規則會算出相同總額（伺服器就是這樣核對）', () => {
        const carts = [[line('a', 100)], [line('a', 300), line('b', 299)], [line('a', 5000)]];
        const coupons = [
            null, freeShip(), freeShip({ min_spend: 300 }), percent(15), percent(100), fixed(50), fixed(99.5), fixed(9999),
            percent(20, { target_type: 'product_specific', target_product_ids: ['b'] }),
        ];
        for (const cart of carts) {
            for (const applied of coupons) {
                for (const shippingMethod of [STORE, TCAT, PICKUP]) {
                    const summary = summarizeCheckout({ cart, coupon: applied, shippingMethod });
                    // 伺服器只知道訂單上寫的優惠碼；沒寫就當作沒有優惠碼
                    const seenByServer = calculateOrderTotal({ items: cart, coupon: summary.couponCode ? applied : null, shippingMethod });
                    expect(seenByServer.total).toBe(summary.total);
                    expect(Number.isInteger(summary.total)).toBe(true);
                }
            }
        }
    });
});

describe('describeCoupon：優惠碼的效果說明', () => {
    const describeFor = (cart, applied, shippingMethod = STORE) =>
        describeCoupon(applied, summarizeCheckout({ cart, coupon: applied, shippingMethod }));

    it('沒有套用優惠碼時不顯示', () => {
        expect(describeFor([line('a', 100)], null)).toBeNull();
    });
    it('折抵金額', () => {
        const status = describeFor([line('a', 1000)], percent(10));
        expect(status.applied).toBe(true);
        expect(plain(status.text)).toBe('已折抵$100');
    });
    it('折抵運費', () => {
        expect(describeFor([line('a', 100)], freeShip())).toEqual({ applied: true, text: '已折抵運費' });
    });
    it('未達最低消費：說明還差多少', () => {
        const status = describeFor([line('a', 120)], fixed(50, { min_spend: 500 }));
        expect(status.applied).toBe(false);
        expect(plain(status.text)).toBe('再消費$380即可使用優惠碼TEST');
    });
    it('有效但沒有作用：說明原因，不顯示「已折抵 $0」', () => {
        expect(describeFor([line('a', 700)], freeShip())).toEqual({
            applied: false, text: '這張訂單的運費已經是 0 元，不需要使用免運優惠碼',
        });
        expect(describeFor([line('a', 100)], percent(10, { target_type: 'product_specific', target_product_ids: ['z'] }))).toEqual({
            applied: false, text: '購物車內沒有適用這個優惠碼的商品',
        });
    });
});

describe('toQuoteItems：送去核對金額的內容', () => {
    it('檔案一律換成 null，其他欄位原樣保留，也不改動購物車', () => {
        const file = new File(['secret'], 'photo.png');
        const cart = [{ ...line('a', 100), proofFile: file, attachment: new Blob(['x']), size: 'L', later: false, note: null }];
        const items = toQuoteItems(cart);
        expect(items).toEqual([{ ...line('a', 100), proofFile: null, attachment: null, size: 'L', later: false, note: null }]);
        expect(cart[0].proofFile).toBe(file);
        expect(JSON.stringify(items)).not.toContain('photo.png');
    });
    it('沒有購物車內容時回傳空清單', () => {
        expect(toQuoteItems(undefined)).toEqual([]);
    });
});

describe('listPaymentOptions：可以選的付款方式', () => {
    const config = (card, line, test = false) => ({ creditCard: { enabled: card, test }, linePay: { enabled: line, test } });
    const methods = (input) => listPaymentOptions(input).options.map(option => option.method);

    it('銀行轉帳永遠排第一個；設定還沒讀到或全部關閉時只有銀行轉帳', () => {
        expect(methods({ config: null, total: 100 })).toEqual(['bank_transfer']);
        expect(methods({ config: config(false, false), total: 100 })).toEqual(['bank_transfer']);
        expect(methods({ config: {}, total: 100 })).toEqual(['bank_transfer']);
    });

    it('依伺服器設定列出信用卡與 LINE Pay', () => {
        expect(methods({ config: config(true, true), total: 100 })).toEqual(['bank_transfer', 'credit_card', 'line_pay']);
        expect(methods({ config: config(true, false), total: 100 })).toEqual(['bank_transfer', 'credit_card']);
        expect(methods({ config: config(false, true), total: 100 })).toEqual(['bank_transfer', 'line_pay']);
    });

    it('enabled 不是布林 true 就不開放', () => {
        expect(methods({ config: { creditCard: { enabled: 'true' }, linePay: { enabled: 1 } }, total: 100 })).toEqual(['bank_transfer']);
    });

    it('信用卡沒有最低或最高金額限制（綠界特約商店規定）', () => {
        for (const total of [1, 5, 99, 20000, 199999, 1000000]) {
            expect(methods({ config: config(true, false), total })).toContain('credit_card');
        }
    });

    it('應付 0 元時不提供線上付款並說明原因；線上付款本來就關閉時不必說明', () => {
        const free = listPaymentOptions({ config: config(true, true), total: 0 });
        expect(free.options.map(option => option.method)).toEqual(['bank_transfer']);
        expect(free.note).toContain('0 元');
        expect(listPaymentOptions({ config: config(false, false), total: 0 }).note).toBeNull();
        expect(listPaymentOptions({ config: config(true, true), total: 1 }).note).toBeNull();
    });

    it('設定讀取失敗：只列銀行轉帳，並說明不是本站不提供', () => {
        const failed = { ...config(false, false), failed: true };
        const result = listPaymentOptions({ config: failed, total: 100 });
        expect(result.options.map(option => option.method)).toEqual(['bank_transfer']);
        expect(result.note).toContain('暫時無法載入線上付款方式');
        expect(listPaymentOptions({ config: failed, total: 0 }).note).toBeNull();
        expect(listPaymentOptions({ config: null, total: 100 }).note).toBeNull();
    });

    it('測試環境會標示出來；銀行轉帳永遠不標示', () => {
        const { options } = listPaymentOptions({ config: config(true, true, true), total: 100 });
        expect(options.map(option => option.test)).toEqual([false, true, true]);
        expect(listPaymentOptions({ config: config(true, true), total: 100 }).options.every(option => option.test === false)).toBe(true);
    });

    it('信用卡說明符合事實：一次付清、綠界付款頁、不加收手續費、本站不存卡號', () => {
        const card = listPaymentOptions({ config: config(true, false), total: 100 }).options[1];
        expect(card.title).toBe('信用卡（一次付清）');
        for (const fact of ['綠界', '不加收手續費', '國內發行', '不會取得或儲存您的卡號']) expect(card.hint).toContain(fact);
    });
});

describe('送出按鈕與確認視窗', () => {
    it('按鈕文字依付款方式而定', () => {
        expect(submitLabel('credit_card')).toBe('送出訂單並前往刷卡');
        expect(submitLabel('line_pay')).toBe('送出並前往 LINE Pay');
        expect(submitLabel('bank_transfer')).toBe('確認送出訂單');
    });

    const message = (paymentMethod, cart, applied, shippingMethod) => plain(buildConfirmMessage({
        summary: summarizeCheckout({ cart, coupon: applied, shippingMethod }), paymentMethod, shippingMethod,
    }));

    it('信用卡：列出金額，並說明會前往綠界付款頁', () => {
        const text = message('credit_card', [line('a', 300)], percent(10), STORE);
        expect(text).toContain('付款方式:信用卡（一次付清）');
        expect(text).toContain('商品總計:$300');
        expect(text).toContain('優惠折抵:-$30');
        expect(text).toContain('運費:$60');
        expect(text).toContain('總金額:$330');
        expect(text).toContain('綠界科技（ECPay）的付款頁輸入信用卡資料');
        expect(text).not.toContain('LINEPay');
    });

    it('LINE Pay：說明會導向 LINE Pay', () => {
        const text = message('line_pay', [line('a', 300)], null, STORE);
        expect(text).toContain('付款方式:LINEPay');
        expect(text).toContain('導向LINEPay付款頁面');
        expect(text).not.toContain('優惠折抵');
    });

    it('銀行轉帳：不提到任何付款頁', () => {
        const text = message('bank_transfer', [line('a', 300)], null, STORE);
        expect(text).toContain('付款方式:銀行轉帳');
        expect(text).not.toMatch(/綠界|LINEPay|付款頁/);
    });

    it('免運的原因：滿額活動或優惠碼；自取不列運費', () => {
        expect(message('bank_transfer', [line('a', 599)], null, STORE)).toContain('運費:免運(滿$599活動)');
        expect(message('bank_transfer', [line('a', 100)], freeShip(), STORE)).toContain('運費:免運(優惠碼)');
        expect(message('bank_transfer', [line('a', 100)], null, PICKUP)).not.toContain('運費');
    });

    it('確認視窗上的總額就是寫進訂單的總額', () => {
        const cart = [line('a', 1234)];
        const summary = summarizeCheckout({ cart, coupon: fixed(34), shippingMethod: TCAT });
        expect(summary.total).toBe(1380);
        expect(message('credit_card', cart, fixed(34), TCAT)).toContain('總金額:$1,380');
    });
});

describe('無法付款時的說明與去處', () => {
    it('每一種伺服器原因都有「接下來怎麼做」，而且都說明訂單沒有送出', () => {
        for (const reason of Object.keys(AMOUNT_REASON_LABELS)) {
            const text = describeQuoteRejection({ reason, message: AMOUNT_REASON_LABELS[reason], expected: null });
            expect(text).toMatch(/^訂單還沒有送出。/);
            expect(text).toMatch(/請/);
            expect(text).not.toMatch(/undefined|null|NaN/);
        }
    });

    it('金額不一致時附上目前應付金額', () => {
        expect(plain(describeQuoteRejection({ reason: 'amount_mismatch', message: '', expected: 880 }))).toContain('目前應付金額為$880');
        expect(describeQuoteRejection({ reason: 'amount_mismatch', message: '', expected: null })).not.toContain('目前應付金額');
    });

    it('看不懂的原因附上伺服器的說法，並請客人聯繫', () => {
        const text = describeQuoteRejection({ reason: 'brand_new_reason', message: '金額無法確認', expected: null });
        expect(text).toContain('金額無法確認');
        expect(text).toContain('LINE');
        expect(describeQuoteRejection({})).toContain('原因不明');
    });

    it('連不上伺服器：說明訂單沒有送出，並可改選銀行轉帳', () => {
        expect(ONLINE_PAYMENT_UNREACHABLE).toContain('訂單還沒有送出');
        expect(ONLINE_PAYMENT_UNREACHABLE).toContain('銀行轉帳');
    });

    it('付款頁沒開成功要去的頁面；網址只帶訂單編號，不帶訂單憑證', () => {
        const card = { orderId: 'ORD-123456', receipt: 'secret-receipt', paymentMethod: 'credit_card' };
        const linePay = { ...card, paymentMethod: 'line_pay' };
        expect(paymentFailureRoute(card)).toBe('/store/payment/result?orderId=ORD-123456');
        expect(paymentFailureRoute(linePay)).toBe('/store/thank-you');
        expect(pendingPaymentRoute(card)).toBe('/store/payment/result?orderId=ORD-123456');
        expect(pendingPaymentRoute(linePay)).toBe('/store/payment/cancel?orderId=ORD-123456');
        for (const order of [card, linePay]) {
            expect(paymentFailureRoute(order) + pendingPaymentRoute(order)).not.toContain('secret-receipt');
        }
    });
});

describe('這個模組不依賴瀏覽器', () => {
    it('沒有 window／document 也能載入與使用', async () => {
        expect(typeof window).toBe('undefined');
        vi.resetModules();
        const fresh = await import('../lib/checkoutFlow');
        expect(fresh.summarizeCheckout({ cart: [line('a', 1)], shippingMethod: PICKUP }).total).toBe(1);
    });
});
