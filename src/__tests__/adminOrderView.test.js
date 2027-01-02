import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { PAID_CLAIM_CONTEXTS, PENDING_CONTEXT } from '../../api/_lib/ecpay-settle.js';
import { sumItems } from '../lib/orderTotals';
import {
    MAX_ITEMS_SHOWN,
    SERVER_FAILURE_CONTEXTS,
    adminActionErrorMessage,
    batchDeleteConfirmText,
    buildCardRefundRequest,
    canRecordCardRefund,
    cardRefundConfirmText,
    checkLinePayRefundInput,
    checkMerchantTradeNoInput,
    classifyUrl,
    clearFailuresConfirmText,
    deleteFailureConfirmText,
    describeAuditResult,
    describeCustomer,
    describeFailure,
    describeItem,
    describePaymentRef,
    describeReconcileResult,
    describeRefundResult,
    failureContextInfo,
    isOutcomeUnknown,
    itemsNotice,
    linePayRefundErrorText,
    lineTotal,
    loginErrorMessage,
    logisticsBrandLabel,
    lookupLabel,
    manualPaidWarning,
    moneyText,
    normalizePaymentMethod,
    normalizePaymentStatus,
    orderBreakdown,
    orderStatusLabel,
    parseRefundAmountInput,
    paymentBadge,
    paymentMethodLabel,
    paymentStatusLabel,
    safeItems,
    safeUserInfo,
    sortFailures,
    statusChangeConfirmText,
    statusChangePatch,
    storageOrigins,
    toText,
    willCreateLogistics,
} from '../lib/adminOrderView';

// ─── 測試資料 ─────────────────────────────────────────────────────────────────

const STORAGE = 'https://abcdefgh.supabase.co';
const TRUSTED = storageOrigins(STORAGE);
const UPLOAD_URL = `${STORAGE}/storage/v1/object/public/order-uploads/uploads/1735400000000_abc.png`;
const ROW_ID = '3f2b8c1e-5d4a-4e6f-8a9b-0c1d2e3f4a5b';
const MTN_LIVE = 'BC123456M5X1K2ZA9F3C';
const MTN_TEST = 'BT123456M5X1K2ZA9F3C';
const TRADE_NO = '2612291530123456';
const NOW = new Date('2026-12-29T07:30:00.000Z');
const HTML = '<img src=x onerror=alert(1)>';

// 資料庫的 JSON 欄位是訪客寫入的，可能出現的各種怪值
const HOSTILE_VALUES = [
    undefined, null, '', 0, 1, -1, NaN, Infinity, true, false,
    'text', HTML, '__proto__', 'constructor', 'toString',
    [], [1, 2], {}, { a: 1 }, { toString: 1, valueOf: 2 },
    JSON.parse('{"__proto__":{"polluted":true}}'),
    ['__proto__'], [[{}]],
];

function order(overrides = {}) {
    return {
        id: ROW_ID,
        order_id: 'ORD-123456',
        status: 'pending',
        payment_method: 'bank_transfer',
        payment_status: 'pending',
        payment_ref: null,
        paid_at: null,
        total_amount: 357,
        discount_amount: 0,
        coupon_code: null,
        logistics_id: null,
        logistics_sub_type: 'UNIMARTC2C',
        cvs_store_brand: 'UNIMARTC2C',
        user_info: { name: '王小明', phone: '0912345678', email: 'ming@example.com', shippingMethod: 'store', shippingCost: 60 },
        items: [{ productId: 'keychain', productName: '木質鑰匙圈', quantity: 3, price: 297, siding: 'single', _id: '1735400000000' }],
        ...overrides,
    };
}

const cardOrder = (overrides = {}) => order({ payment_method: 'credit_card', payment_ref: MTN_LIVE, ...overrides });
const paidCardOrder = (overrides = {}) => cardOrder({
    status: 'paid', payment_status: 'paid', payment_ref: `${MTN_LIVE}/${TRADE_NO}`, paid_at: '2026-12-29T06:00:00.000Z', ...overrides,
});
const linePayOrder = (overrides = {}) => order({ payment_method: 'line_pay', payment_ref: '2026122900123456789', ...overrides });

/** React 只能直接顯示字串、數字、布林與 null；物件型別的子節點會讓整頁白畫面 */
function expectRenderable(value, path = 'value') {
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
        if (typeof value === 'number') expect(Number.isNaN(value), `${path} 不可為 NaN`).toBe(false);
        return;
    }
    expect(typeof value, `${path} 不可為 ${typeof value}`).toBe('object');
    for (const [key, child] of Object.entries(value)) expectRenderable(child, `${path}.${key}`);
}

// ─── toText / lookupLabel / moneyText ─────────────────────────────────────────

describe('toText：任何值都變成可顯示的字串', () => {
    it('字串、數字、布林照原樣；沒有值變成空字串', () => {
        expect(toText('王小明')).toBe('王小明');
        expect(toText(42)).toBe('42');
        expect(toText(false)).toBe('false');
        expect(toText(10n)).toBe('10');
        expect(toText(null)).toBe('');
        expect(toText(undefined)).toBe('');
    });

    it('物件與陣列以 JSON 文字顯示，不會回傳物件', () => {
        expect(toText({ a: 1 })).toBe('{"a":1}');
        expect(toText([1, 'x'])).toBe('[1,"x"]');
    });

    it('toString 被蓋掉的物件不會丟例外（String() 會）', () => {
        const hostile = { toString: 1, valueOf: 2 };
        expect(() => String(hostile)).toThrow();
        expect(toText(hostile)).toBe('{"toString":1,"valueOf":2}');
    });

    it('函式與 symbol 不顯示', () => {
        expect(toText(() => 'x')).toBe('');
        expect(toText(Symbol('x'))).toBe('');
    });

    it('HTML 原樣保留為文字（由 React 負責跳脫，不在這裡加工）', () => {
        expect(toText(HTML)).toBe(HTML);
    });

    it('過長時截斷並加上刪節號，不會把一個字切成兩半', () => {
        expect(toText('a'.repeat(300))).toBe(`${'a'.repeat(200)}…`);
        expect(toText('😀😀', 3)).toBe('😀…');
        expect(toText('abc', 3)).toBe('abc');
    });

    it('移除會改變顯示方向的隱形字元', () => {
        expect(toText('\u202E654321-DRO\u202C')).toBe('654321-DRO');
        expect(toText('a\u2066b\u2069c\u200F')).toBe('abc');
    });

    it('任何怪值都回傳字串', () => {
        for (const value of HOSTILE_VALUES) expect(typeof toText(value)).toBe('string');
    });
});

describe('lookupLabel：只查對照表自己的 key', () => {
    const map = { paid: '已付款' };

    it('查得到就回傳', () => {
        expect(lookupLabel(map, 'paid')).toBe('已付款');
    });

    it('原型上的名稱一律當作查不到（直接 map[key] 會拿到物件或函式）', () => {
        expect(typeof map['__proto__']).toBe('object');
        expect(typeof map.constructor).toBe('function');
        for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
            expect(lookupLabel(map, key)).toBeNull();
        }
    });

    it('key 不是字串、或對照表不是物件 → null', () => {
        for (const key of [undefined, null, 1, {}, ['paid']]) expect(lookupLabel(map, key)).toBeNull();
        expect(lookupLabel(null, 'paid')).toBeNull();
        expect(lookupLabel(undefined, 'paid')).toBeNull();
    });
});

describe('moneyText', () => {
    it('數字與純數字字串顯示為金額', () => {
        expect(moneyText(1234)).toContain('1,234');
        expect(moneyText('1234')).toContain('1,234');
        expect(moneyText(0)).toContain('0');
    });

    it('不是金額時明講金額不明，不顯示 NaN', () => {
        for (const value of [null, undefined, NaN, Infinity, '', 'abc', '1e3', {}, [], true]) {
            expect(moneyText(value)).toBe('（金額不明）');
        }
    });
});

// ─── safeItems / safeUserInfo / itemsNotice ───────────────────────────────────

describe('safeItems／safeUserInfo：資料庫的 JSON 壞掉時頁面也不會壞', () => {
    it('items 不是陣列 → 空陣列', () => {
        for (const items of [null, undefined, 'abc', 123, true, {}, { length: 2, 0: {} }]) {
            expect(safeItems({ items })).toEqual([]);
        }
        expect(safeItems(null)).toEqual([]);
        expect(safeItems(undefined)).toEqual([]);
    });

    it('陣列裡不是物件的品項會被略過', () => {
        const good = { productId: 'a', price: 10, quantity: 1 };
        expect(safeItems({ items: [null, 'x', 5, [good], good, undefined, true] })).toEqual([good]);
    });

    it('user_info 不是物件 → 空物件', () => {
        for (const info of [null, undefined, 'abc', 123, true, [], [{ name: 'x' }]]) {
            expect(safeUserInfo({ user_info: info })).toEqual({});
        }
        expect(safeUserInfo(null)).toEqual({});
    });

    it('正常資料原樣回傳', () => {
        const o = order();
        expect(safeItems(o)).toEqual(o.items);
        expect(safeUserInfo(o)).toBe(o.user_info);
    });

    it('JSON 裡名為 __proto__ 的 key 不會污染其他物件', () => {
        const items = JSON.parse('[{"__proto__":{"polluted":true},"productName":"A","price":5}]');
        expect(safeItems({ items })).toHaveLength(1);
        expect({}.polluted).toBeUndefined();
        expect(describeItem(items[0]).name).toBe('A');
    });
});

describe('itemsNotice：品項資料有問題時提醒店主', () => {
    it('正常訂單沒有提示', () => {
        expect(itemsNotice(order())).toBeNull();
    });

    it('items 不是陣列', () => {
        for (const items of [null, 'abc', 123, {}]) {
            expect(itemsNotice({ items })).toContain('格式異常');
        }
        expect(itemsNotice(undefined)).toContain('格式異常');
    });

    it('空的品項清單', () => {
        expect(itemsNotice({ items: [] })).toBe('這張訂單沒有任何品項。');
    });

    it('部分品項格式異常時說明有幾筆沒列出', () => {
        expect(itemsNotice({ items: [{ price: 1 }, 'x', null] })).toContain('有 2 筆');
    });

    it('品項過多時說明只顯示前幾筆', () => {
        const items = Array.from({ length: MAX_ITEMS_SHOWN + 5 }, () => ({ price: 1 }));
        expect(itemsNotice({ items })).toContain(`只顯示前 ${MAX_ITEMS_SHOWN} 筆`);
    });
});

// ─── lineTotal / orderBreakdown ───────────────────────────────────────────────

describe('lineTotal：item.price 已經是該列總價', () => {
    it('不可再乘一次數量（原本後台把 3 件 $297 顯示成 $891）', () => {
        expect(lineTotal({ price: 297, quantity: 3 })).toBe(297);
        expect(lineTotal({ price: 3500, quantity: 50 })).toBe(3500);
    });

    it('與結帳、伺服器共用的 sumItems 算出同一個數字', () => {
        const items = [
            { productId: 'a', price: 297, quantity: 3 },
            { productId: 'b', price: 150, quantity: 1 },
            { productId: 'c', price: '1400', quantity: 2 },
        ];
        const total = items.reduce((sum, item) => sum + lineTotal(item), 0);
        expect(total).toBe(1847);
        expect(total).toBe(sumItems(items));
        expect(orderBreakdown({ items }).itemsTotal).toBe(sumItems(items));
    });

    it('沒有金額或金額不是數字 → 0', () => {
        for (const price of [undefined, null, '', 'abc', NaN, Infinity, {}, [5], true]) {
            expect(lineTotal({ price, quantity: 2 })).toBe(0);
        }
    });

    it('品項本身不是物件 → 0，不丟例外', () => {
        for (const item of HOSTILE_VALUES) expect(typeof lineTotal(item)).toBe('number');
        expect(lineTotal(null)).toBe(0);
        expect(lineTotal([{ price: 5 }])).toBe(0);
    });
});

describe('orderBreakdown：金額明細', () => {
    it('小計、折扣、運費、總額', () => {
        const o = order({ total_amount: 307, discount_amount: 50, coupon_code: 'SAVE50' });
        expect(orderBreakdown(o)).toEqual({ itemsTotal: 297, discount: 50, couponCode: 'SAVE50', shipping: 60, total: 307 });
    });

    it('訂單沒有記錄運費時 shipping 為 null（不假裝是 0）', () => {
        expect(orderBreakdown(order({ user_info: { name: 'x' } })).shipping).toBeNull();
        expect(orderBreakdown(order({ user_info: null })).shipping).toBeNull();
    });

    it('怪值不丟例外，數字欄位不會是 NaN', () => {
        for (const value of HOSTILE_VALUES) {
            const result = orderBreakdown({ items: value, user_info: value, total_amount: value, discount_amount: value, coupon_code: value });
            expectRenderable(result);
            expect(typeof result.couponCode).toBe('string');
        }
        expectRenderable(orderBreakdown(undefined));
    });
});

// ─── 檔案連結 ─────────────────────────────────────────────────────────────────

describe('storageOrigins／classifyUrl：只有本站上傳空間的連結可以點', () => {
    it('Supabase 專案網址 → 專案網域與新版上傳空間網域', () => {
        expect(TRUSTED).toEqual(['https://abcdefgh.supabase.co', 'https://abcdefgh.storage.supabase.co']);
        expect(storageOrigins('https://db.example.com/')).toEqual(['https://db.example.com']);
        expect(storageOrigins('http://127.0.0.1:54321')).toEqual(['http://127.0.0.1:54321']);
    });

    it('設定缺少或不是網址 → 沒有可信任的來源', () => {
        for (const value of [undefined, null, '', 'not a url', 'javascript:alert(1)', {}, 5]) {
            expect(storageOrigins(value)).toEqual([]);
        }
    });

    it('上傳空間的網址可以點', () => {
        expect(classifyUrl(UPLOAD_URL, TRUSTED)).toEqual({ href: UPLOAD_URL, trusted: true });
        expect(classifyUrl(`  ${UPLOAD_URL}  `, TRUSTED).trusted).toBe(true);
        expect(classifyUrl('HTTPS://ABCDEFGH.SUPABASE.CO/a.png', TRUSTED).trusted).toBe(true);
        expect(classifyUrl('https://abcdefgh.storage.supabase.co/a.png', TRUSTED).trusted).toBe(true);
    });

    it('其他網站的 http(s) 網址：格式正確但不可信任', () => {
        for (const url of [
            'https://evil.example/login',
            'https://abcdefgh.supabase.co.evil.example/a.png',
            'https://xabcdefgh.supabase.co/a.png',
            'http://abcdefgh.supabase.co/a.png',
        ]) {
            expect(classifyUrl(url, TRUSTED)).toMatchObject({ trusted: false });
        }
        expect(classifyUrl(UPLOAD_URL)).toMatchObject({ trusted: false });
        expect(classifyUrl(UPLOAD_URL, null)).toMatchObject({ trusted: false });
    });

    it('不是 http(s) 的內容一律拒絕', () => {
        for (const value of [
            'javascript:alert(1)',
            'JaVaScRiPt:alert(1)',
            ' javascript:alert(1)',
            'java\tscript:alert(1)',
            'java\nscript:alert(1)',
            'data:text/html,<script>alert(1)</script>',
            'vbscript:msgbox(1)',
            'blob:https://abcdefgh.supabase.co/uuid',
            'file:///etc/passwd',
            '/relative/path.png',
            '//evil.example/a.png',
            'uploads/a.png',
            '',
            '   ',
        ]) {
            expect(classifyUrl(value, TRUSTED)).toBeNull();
        }
    });

    it('夾帶帳號密碼的網址（看起來像本站、實際連到別處）一律拒絕', () => {
        expect(classifyUrl('https://abcdefgh.supabase.co@evil.example/a.png', TRUSTED)).toBeNull();
        expect(classifyUrl('https://user:pass@abcdefgh.supabase.co/a.png', TRUSTED)).toBeNull();
    });

    it('不是字串、或長得離譜 → 拒絕', () => {
        for (const value of HOSTILE_VALUES.filter(v => typeof v !== 'string')) {
            expect(classifyUrl(value, TRUSTED)).toBeNull();
        }
        expect(classifyUrl(`${STORAGE}/${'a'.repeat(3000)}`, TRUSTED)).toBeNull();
    });
});

// ─── describeItem ─────────────────────────────────────────────────────────────

describe('describeItem：品項整理成可直接顯示的資料', () => {
    const item = {
        productId: 'lamp',
        productName: '壓克力燈',
        quantity: 3,
        price: 297,
        _id: '1735400000000',
        size: '14',
        note: '請刻「生日快樂」',
        empty: '',
        nothing: null,
        proofFile: UPLOAD_URL,
        proofFile_filename: '設計稿.png',
        proofFileLater: false,
    };

    it('名稱、數量、該列金額', () => {
        const view = describeItem(item, TRUSTED);
        expect(view.name).toBe('壓克力燈');
        expect(view.quantityText).toBe('3');
        expect(view.total).toBe(297);
        expect(view.proofFileLater).toBe(false);
    });

    it('品名和實際計價的商品不同 → 帶出實際商品的名稱；相同、查不到或沒有商品資料時不提示', () => {
        const names = new Map([['lamp', '木質杯墊']]);
        expect(describeItem(item, TRUSTED, names)).toMatchObject({ name: '壓克力燈', actualName: '木質杯墊' });
        expect(describeItem({ ...item, productName: ' 木質杯墊 ' }, TRUSTED, names).actualName).toBeNull();
        expect(describeItem({ ...item, productId: 'gone' }, TRUSTED, names).actualName).toBeNull();
        expect(describeItem(item, TRUSTED).actualName).toBeNull();
        expect(describeItem(item, TRUSTED, null).actualName).toBeNull();
        for (const value of HOSTILE_VALUES) expectRenderable(describeItem({ productId: value, productName: value }, TRUSTED, new Map([[value, '木質杯墊']])));
    });

    it('規格只列客製欄位：不含系統欄位、空值與檔案網址', () => {
        expect(describeItem(item, TRUSTED).specs).toEqual([
            { key: 'size', value: '14' },
            { key: 'note', value: '請刻「生日快樂」' },
        ]);
    });

    it('上傳空間的圖片：可下載、可預覽', () => {
        expect(describeItem(item, TRUSTED).files).toEqual([
            { filename: '設計稿.png', ext: 'PNG', href: UPLOAD_URL, previewUrl: UPLOAD_URL, blockedUrl: null },
        ]);
    });

    it('非圖片檔只提供下載，不預覽', () => {
        const pdf = `${STORAGE}/storage/v1/object/public/order-uploads/uploads/a.pdf`;
        const [file] = describeItem({ proofFile: pdf, proofFile_filename: 'draft.final.PDF' }, TRUSTED).files;
        expect(file).toMatchObject({ ext: 'PDF', href: pdf, previewUrl: null });
    });

    it('連結被改成 javascript: → 不產生任何連結', () => {
        const [file] = describeItem({ proofFile: 'javascript:alert(document.cookie)', proofFile_filename: '設計稿.png' }, TRUSTED).files;
        expect(file).toEqual({ filename: '設計稿.png', ext: 'PNG', href: null, previewUrl: null, blockedUrl: null });
    });

    it('連結指向別的網站 → 不給點擊、不自動載入圖片，只留文字', () => {
        const [file] = describeItem({ proofFile: 'https://evil.example/login.png', proofFile_filename: '設計稿.png' }, TRUSTED).files;
        expect(file.href).toBeNull();
        expect(file.previewUrl).toBeNull();
        expect(file.blockedUrl).toBe('https://evil.example/login.png');
    });

    it('沒有設定可信任來源時，所有連結都不給點擊', () => {
        const [file] = describeItem(item).files;
        expect(file.href).toBeNull();
        expect(file.previewUrl).toBeNull();
    });

    it('商品縮圖也只接受上傳空間的網址', () => {
        expect(describeItem({ image: UPLOAD_URL }, TRUSTED).imageUrl).toBe(UPLOAD_URL);
        expect(describeItem({ image: 'https://evil.example/pixel.gif' }, TRUSTED).imageUrl).toBeNull();
        expect(describeItem({ image: 'javascript:alert(1)' }, TRUSTED).imageUrl).toBeNull();
        expect(describeItem({ image: { src: UPLOAD_URL } }, TRUSTED).imageUrl).toBeNull();
    });

    it('檔名不是字串也不丟例外（原本的 filename.split 會讓頁面白畫面）', () => {
        const view = describeItem({ a: UPLOAD_URL, a_filename: 123, b: UPLOAD_URL, b_filename: { x: 1 }, c: UPLOAD_URL, c_filename: null }, TRUSTED);
        expect(view.files.map(file => [file.filename, file.ext])).toEqual([['123', 'FILE'], ['{"x":1}', 'FILE']]);
    });

    it('副檔名只取英數字，避免怪字串進到畫面的標籤', () => {
        expect(describeItem({ f: UPLOAD_URL, f_filename: `a.${HTML}` }, TRUSTED).files[0].ext).toBe('FILE');
        expect(describeItem({ f: UPLOAD_URL, f_filename: 'noext' }, TRUSTED).files[0].ext).toBe('FILE');
        expect(describeItem({ f: UPLOAD_URL, f_filename: 'a.jpeg' }, TRUSTED).files[0].ext).toBe('JPEG');
    });

    it('有檔名但沒有對應網址 → 不列出', () => {
        expect(describeItem({ proofFile: null, proofFile_filename: 'a.png' }, TRUSTED).files).toEqual([]);
        expect(describeItem({ proofFile_filename: 'a.png' }, TRUSTED).files).toEqual([]);
        expect(describeItem({ _filename: 'a.png' }, TRUSTED).files).toEqual([]);
    });

    it('key 是 __proto__ 相關名稱時不會讀到原型上的東西', () => {
        const hostile = JSON.parse('{"__proto___filename":"a.png","constructor_filename":"b.png","__proto__":{"x":1},"toString":"t"}');
        const view = describeItem(hostile, TRUSTED);
        expectRenderable(view);
        expect(view.files.every(file => file.href === null)).toBe(true);
        expect(view.specs).toContainEqual({ key: 'toString', value: 't' });
    });

    it('欄位值是物件時顯示成文字，不把物件交給畫面', () => {
        const view = describeItem({ productName: { a: 1 }, quantity: { n: 2 }, price: { p: 3 }, size: { w: 1 }, list: [1, 2] }, TRUSTED);
        expect(view.name).toBe('{"a":1}');
        expect(view.quantityText).toBe('{"n":2}');
        expect(view.total).toBe(0);
        expect(view.specs).toEqual([{ key: 'size', value: '{"w":1}' }, { key: 'list', value: '[1,2]' }]);
    });

    it('沒有名稱時用商品代碼，再沒有就標示未命名', () => {
        expect(describeItem({ productId: 'p-1' }).name).toBe('p-1');
        expect(describeItem({}).name).toBe('（未命名品項）');
        expect(describeItem({}).quantityText).toBe('—');
    });

    it('proofFileLater 只認布林 true', () => {
        expect(describeItem({ proofFileLater: true }).proofFileLater).toBe(true);
        for (const value of ['true', 1, {}, [], 'yes']) expect(describeItem({ proofFileLater: value }).proofFileLater).toBe(false);
    });

    it('規格欄位過多時只列前 40 個，並回報略過幾個', () => {
        const many = Object.fromEntries(Array.from({ length: 55 }, (_, i) => [`k${i}`, i + 1]));
        const view = describeItem(many);
        expect(view.specs).toHaveLength(40);
        expect(view.hiddenSpecs).toBe(15);
    });

    it('HTML 內容原樣保留為文字', () => {
        const view = describeItem({ productName: HTML, note: HTML, f: UPLOAD_URL, f_filename: `${HTML}.png` }, TRUSTED);
        expect(view.name).toBe(HTML);
        expect(view.specs[0].value).toBe(HTML);
        expect(view.files[0].filename).toBe(`${HTML}.png`);
    });

    it('任何怪值都能處理，輸出全部可直接顯示', () => {
        for (const value of HOSTILE_VALUES) {
            expectRenderable(describeItem(value, TRUSTED));
            expectRenderable(describeItem({ productName: value, productId: value, quantity: value, price: value, image: value, f: value, f_filename: value, proofFileLater: value }, TRUSTED));
        }
    });
});

// ─── describeCustomer / 標籤 ──────────────────────────────────────────────────

describe('describeCustomer', () => {
    it('正常資料', () => {
        const view = describeCustomer(order({
            user_info: { name: '王小明', phone: '0912345678', email: 'ming@example.com', shippingMethod: 'tcat', zipCode: '710', address: '臺南市永康區中正路 1 號' },
        }));
        expect(view).toMatchObject({ name: '王小明', phone: '0912345678', email: 'ming@example.com', shippingMethod: 'tcat', shippingLabel: '黑貓宅配', zipCode: '710' });
    });

    it('自取資訊', () => {
        const view = describeCustomer({ user_info: { shippingMethod: 'pickup', pickupLocation: '7-11 北園門市', pickupTime: '週六下午' } });
        expect(view).toMatchObject({ shippingLabel: '自取', pickupLocation: '7-11 北園門市', pickupTime: '週六下午', pickupDate: '' });
        expect(describeCustomer({ user_info: { shippingMethod: 'pickup', pickupDate: '2027-01-10' } }).pickupDate).toBe('2027-01-10');
    });

    it('客人選的對稿方式：需要對稿時要先傳設計稿；沒有需要對稿的商品時不顯示', () => {
        const proofText = needProof => describeCustomer({ user_info: { needProof } }).proofText;
        expect(proofText('yes')).toContain('先傳設計稿給客人確認');
        expect(proofText('no')).toBe('不需對稿');
        for (const none of ['na', '', null, undefined]) expect(proofText(none)).toBe('');
        expect(proofText('constructor')).toBe('constructor');
    });

    it('寄送方式是 __proto__ 時，標籤仍是字串（直接查表會拿到物件，畫面會壞）', () => {
        const view = describeCustomer({ user_info: { shippingMethod: '__proto__' } });
        expect(view.shippingLabel).toBe('__proto__');
        expect(describeCustomer({ user_info: { shippingMethod: 'constructor' } }).shippingLabel).toBe('constructor');
    });

    it('沒有客戶資料', () => {
        const view = describeCustomer({ user_info: null });
        expect(view).toMatchObject({ name: '', phone: '', email: '', shippingMethod: '', shippingLabel: '—', address: '' });
    });

    it('欄位是物件、陣列或 HTML 時仍然全部是字串', () => {
        for (const value of HOSTILE_VALUES) {
            const view = describeCustomer({ user_info: { name: value, phone: value, email: value, shippingMethod: value, pickupLocation: value, pickupDate: value, pickupTime: value, zipCode: value, address: value, needProof: value } });
            for (const field of Object.values(view)) expect(typeof field).toBe('string');
            expectRenderable(describeCustomer({ user_info: value }));
        }
        expect(describeCustomer({ user_info: { name: HTML } }).name).toBe(HTML);
    });
});

describe('logisticsBrandLabel／orderStatusLabel', () => {
    it('認得的代碼顯示中文', () => {
        expect(logisticsBrandLabel('UNIMARTC2C')).toBe('7-11 賣貨便');
        expect(orderStatusLabel('shipped')).toBe('已出貨');
    });

    it('不認得的代碼顯示原文字；沒有值顯示預設文字', () => {
        expect(logisticsBrandLabel('NEWBRAND')).toBe('NEWBRAND');
        expect(logisticsBrandLabel(null)).toBe('—');
        expect(orderStatusLabel('on_hold')).toBe('on_hold');
        expect(orderStatusLabel(undefined)).toBe('未知');
    });

    it('原型上的名稱不會回傳物件', () => {
        for (const value of HOSTILE_VALUES) {
            expect(typeof logisticsBrandLabel(value)).toBe('string');
            expect(typeof orderStatusLabel(value)).toBe('string');
        }
        expect(logisticsBrandLabel('__proto__')).toBe('__proto__');
    });
});

// ─── 付款資訊 ─────────────────────────────────────────────────────────────────

describe('付款方式／付款狀態', () => {
    it('三種付款方式與五種付款狀態', () => {
        expect(paymentMethodLabel({ payment_method: 'bank_transfer' })).toBe('銀行轉帳');
        expect(paymentMethodLabel({ payment_method: 'line_pay' })).toBe('LINE Pay');
        expect(paymentMethodLabel({ payment_method: 'credit_card' })).toBe('信用卡');
        expect(paymentStatusLabel({ payment_status: 'pending' })).toBe('待付款');
        expect(paymentStatusLabel({ payment_status: 'paid' })).toBe('已付款');
        expect(paymentStatusLabel({ payment_status: 'failed' })).toBe('付款失敗');
        expect(paymentStatusLabel({ payment_status: 'refunded' })).toBe('已退款');
        expect(paymentStatusLabel({ payment_status: 'partial_refunded' })).toBe('部分退款');
    });

    it('沒有值時採用資料庫預設值（銀行轉帳、待付款）', () => {
        for (const value of [null, undefined, '']) {
            expect(normalizePaymentMethod({ payment_method: value })).toBe('bank_transfer');
            expect(normalizePaymentStatus({ payment_status: value })).toBe('pending');
        }
        expect(normalizePaymentMethod(undefined)).toBe('bank_transfer');
        expect(normalizePaymentStatus(null)).toBe('pending');
    });

    it('不認得的值 → null，標籤顯示「未知」而且一定是字串', () => {
        for (const value of ['__proto__', 'constructor', 'toString', 'ecpay', HTML, 5, {}, [], true]) {
            expect(normalizePaymentMethod({ payment_method: value })).toBeNull();
            expect(normalizePaymentStatus({ payment_status: value })).toBeNull();
            expect(paymentMethodLabel({ payment_method: value })).toMatch(/^未知（/);
            expect(paymentStatusLabel({ payment_status: value })).toMatch(/^未知（/);
        }
        expect(paymentMethodLabel({ payment_method: '__proto__' })).toBe('未知（__proto__）');
    });
});

describe('describePaymentRef：解讀交易編號', () => {
    it('信用卡付款前只有特店交易編號', () => {
        expect(describePaymentRef(cardOrder())).toEqual({ merchantTradeNo: MTN_LIVE, tradeNo: null, test: false });
    });

    it('信用卡入帳後是「特店交易編號/綠界交易編號」', () => {
        expect(describePaymentRef(paidCardOrder())).toEqual({ merchantTradeNo: MTN_LIVE, tradeNo: TRADE_NO, test: false });
    });

    it('BT 開頭的特店交易編號是測試環境的交易', () => {
        expect(describePaymentRef(cardOrder({ payment_ref: MTN_TEST })).test).toBe(true);
        expect(describePaymentRef(cardOrder({ payment_ref: `${MTN_TEST}/${TRADE_NO}` }))).toEqual({ merchantTradeNo: MTN_TEST, tradeNo: TRADE_NO, test: true });
    });

    it('信用卡訂單還沒進入付款頁（沒有交易編號）', () => {
        for (const ref of [null, undefined, '', '   ', '/']) {
            expect(describePaymentRef(cardOrder({ payment_ref: ref }))).toEqual({ merchantTradeNo: null, tradeNo: null, test: false });
        }
    });

    it('LINE Pay 只有一個交易編號（數字型別也接受）', () => {
        expect(describePaymentRef(linePayOrder())).toEqual({ transactionId: '2026122900123456789', test: false });
        expect(describePaymentRef(linePayOrder({ payment_ref: 12345 }))).toEqual({ transactionId: '12345', test: false });
        expect(describePaymentRef(linePayOrder({ payment_ref: null }))).toEqual({ transactionId: null, test: false });
        expect(describePaymentRef(linePayOrder({ payment_ref: 'TEST-2026122900123456789' })))
            .toEqual({ transactionId: '2026122900123456789', test: true });
    });

    it('銀行轉帳與不認得的付款方式 → 空物件', () => {
        expect(describePaymentRef(order({ payment_ref: 'whatever' }))).toEqual({});
        expect(describePaymentRef({ payment_method: '__proto__', payment_ref: 'x' })).toEqual({});
        expect(describePaymentRef({ payment_ref: 'x' })).toEqual({});
        expect(describePaymentRef(null)).toEqual({});
        expect(describePaymentRef(undefined)).toEqual({});
    });

    it('多出來的片段不採用；前後空白會去掉', () => {
        expect(describePaymentRef(cardOrder({ payment_ref: ` ${MTN_LIVE} / ${TRADE_NO} /extra` }))).toEqual({ merchantTradeNo: MTN_LIVE, tradeNo: TRADE_NO, test: false });
    });

    it('怪值不丟例外，結果都可直接顯示', () => {
        for (const method of ['credit_card', 'line_pay', 'bank_transfer']) {
            for (const ref of HOSTILE_VALUES) {
                expectRenderable(describePaymentRef({ payment_method: method, payment_ref: ref }));
            }
        }
        expect(describePaymentRef(cardOrder({ payment_ref: HTML })).merchantTradeNo).toBe('<img src=x onerror=alert(1)>');
        expect(describePaymentRef(cardOrder({ payment_ref: { a: 1 } }))).toEqual({ merchantTradeNo: null, tradeNo: null, test: false });
    });
});

describe('paymentBadge：訂單列表上的付款標籤', () => {
    it('銀行轉帳只顯示付款方式', () => {
        expect(paymentBadge(order())).toEqual({ text: '銀行轉帳', tone: 'neutral', test: false });
        expect(paymentBadge(order({ payment_status: 'paid' })).text).toBe('銀行轉帳');
    });

    it('信用卡與 LINE Pay 顯示付款方式與付款狀態', () => {
        expect(paymentBadge(cardOrder())).toEqual({ text: '信用卡・待付款', tone: 'waiting', test: false });
        expect(paymentBadge(paidCardOrder())).toEqual({ text: '信用卡・已付款', tone: 'success', test: false });
        expect(paymentBadge(cardOrder({ payment_status: 'failed' }))).toMatchObject({ text: '信用卡・付款失敗', tone: 'danger' });
        expect(paymentBadge(paidCardOrder({ payment_status: 'refunded' }))).toMatchObject({ text: '信用卡・已退款', tone: 'muted' });
        expect(paymentBadge(linePayOrder({ payment_status: 'paid' }))).toMatchObject({ text: 'LINE Pay・已付款', tone: 'success' });
    });

    it('測試環境的刷卡要標示出來', () => {
        expect(paymentBadge(paidCardOrder({ payment_ref: `${MTN_TEST}/${TRADE_NO}` })).test).toBe(true);
    });

    it('不認得的付款方式或狀態用警示色，文字仍是字串', () => {
        expect(paymentBadge({ payment_method: '__proto__' })).toMatchObject({ tone: 'danger', test: false });
        expect(paymentBadge(cardOrder({ payment_status: 'constructor' })).tone).toBe('danger');
        for (const value of HOSTILE_VALUES) {
            expectRenderable(paymentBadge({ payment_method: value, payment_status: value, payment_ref: value }));
            expectRenderable(paymentBadge(value));
        }
    });
});

// ─── 手動變更訂單狀態 ──────────────────────────────────────────────────────────

describe('manualPaidWarning：線上付款訂單被手動改成已付款', () => {
    it('銀行轉帳不需要提醒', () => {
        for (const status of ['pending', 'paid', 'failed', null]) {
            expect(manualPaidWarning(order({ payment_status: status }))).toBeNull();
        }
        expect(manualPaidWarning(undefined)).toBeNull();
        expect(manualPaidWarning({})).toBeNull();
    });

    it('線上付款已入帳 → 不需要提醒', () => {
        expect(manualPaidWarning(paidCardOrder())).toBeNull();
        expect(manualPaidWarning(linePayOrder({ payment_status: 'paid' }))).toBeNull();
    });

    it('信用卡尚未付款 → 提醒先向綠界核對', () => {
        for (const status of ['pending', 'failed', null]) {
            const text = manualPaidWarning(cardOrder({ payment_status: status }));
            expect(text).toContain('信用卡');
            expect(text).toContain('不是「已付款」');
            expect(text).toContain('向綠界核對付款');
            expect(text).toContain('不會改變付款狀態');
        }
        expect(manualPaidWarning(cardOrder({ payment_status: 'failed' }))).toContain('付款失敗');
    });

    it('LINE Pay 尚未付款 → 提醒先到 LINE Pay 商家後台確認', () => {
        const text = manualPaidWarning(linePayOrder());
        expect(text).toContain('LINE Pay');
        expect(text).toContain('LINE Pay 商家後台');
        expect(text).not.toContain('綠界');
    });

    it('已退款／部分退款也會提醒（款項已經不在或不完整）', () => {
        expect(manualPaidWarning(paidCardOrder({ payment_status: 'refunded' }))).toContain('全額退還');
        expect(manualPaidWarning(paidCardOrder({ payment_status: 'partial_refunded' }))).toContain('一部分退還');
        expect(manualPaidWarning(linePayOrder({ payment_status: 'refunded' }))).toContain('已退款');
    });

    it('付款狀態是看不懂的值時仍然提醒，且回傳字串', () => {
        for (const value of ['__proto__', HTML, {}, 5]) {
            expect(typeof manualPaidWarning(cardOrder({ payment_status: value }))).toBe('string');
        }
    });

    it('不認得的付款方式不屬於線上付款 → null', () => {
        expect(manualPaidWarning({ payment_method: '__proto__', payment_status: 'pending' })).toBeNull();
    });
});

describe('statusChangePatch：手動改狀態時寫入的欄位', () => {
    const stamp = NOW.toISOString();

    it('銀行轉帳改為已付款 → 付款狀態一併記為已付款', () => {
        expect(statusChangePatch(order(), 'paid', NOW)).toEqual({ status: 'paid', paid_at: stamp, payment_status: 'paid' });
    });

    it('沒有付款方式／付款狀態的舊訂單視為銀行轉帳、待付款', () => {
        expect(statusChangePatch(order({ payment_method: null, payment_status: null }), 'paid', NOW))
            .toEqual({ status: 'paid', paid_at: stamp, payment_status: 'paid' });
    });

    it('信用卡／LINE Pay 手動改為已付款 → 絕不更動付款狀態', () => {
        for (const o of [cardOrder(), cardOrder({ payment_status: 'failed' }), linePayOrder(), linePayOrder({ payment_status: 'refunded' })]) {
            const patch = statusChangePatch(o, 'paid', NOW);
            expect(patch).toEqual({ status: 'paid', paid_at: stamp });
            expect(patch).not.toHaveProperty('payment_status');
        }
    });

    it('線上付款已入帳的訂單改回已付款 → 保留實際收款時間', () => {
        const patch = statusChangePatch(paidCardOrder({ status: 'shipped' }), 'paid', NOW);
        expect(patch).toEqual({ status: 'paid' });
    });

    it('銀行轉帳已記為已付款，再次改為已付款 → 不覆蓋原本的入帳時間', () => {
        const o = order({ status: 'shipped', payment_status: 'paid', paid_at: '2026-12-01T00:00:00.000Z' });
        expect(statusChangePatch(o, 'paid', NOW)).toEqual({ status: 'paid' });
    });

    it('舊的銀行轉帳訂單（已出貨但付款狀態沒同步）改為已付款時補上付款狀態', () => {
        const o = order({ status: 'shipped', payment_status: 'pending', paid_at: '2026-12-01T00:00:00.000Z' });
        expect(statusChangePatch(o, 'paid', NOW)).toEqual({ status: 'paid', paid_at: stamp, payment_status: 'paid' });
    });

    it('銀行轉帳改回待付款 → 付款狀態一併改回、清掉入帳時間', () => {
        const o = order({ status: 'paid', payment_status: 'paid', paid_at: '2026-12-01T00:00:00.000Z' });
        expect(statusChangePatch(o, 'pending', NOW)).toEqual({ status: 'pending', payment_status: 'pending', paid_at: null });
    });

    it('銀行轉帳本來就是待付款 → 改回待付款時不動付款欄位', () => {
        expect(statusChangePatch(order({ status: 'cancelled' }), 'pending', NOW)).toEqual({ status: 'pending' });
    });

    it('線上付款的訂單改回待付款 → 只改訂單狀態，付款紀錄原封不動', () => {
        expect(statusChangePatch(paidCardOrder(), 'pending', NOW)).toEqual({ status: 'pending' });
        expect(statusChangePatch(linePayOrder({ status: 'paid', payment_status: 'paid' }), 'pending', NOW)).toEqual({ status: 'pending' });
    });

    it('已出貨／已完成／已取消：寫入對應的時間欄位，不動付款狀態', () => {
        for (const o of [order(), cardOrder(), paidCardOrder(), linePayOrder()]) {
            expect(statusChangePatch(o, 'shipped', NOW)).toEqual({ status: 'shipped', shipped_at: stamp });
            expect(statusChangePatch(o, 'completed', NOW)).toEqual({ status: 'completed', completed_at: stamp });
            expect(statusChangePatch(o, 'cancelled', NOW)).toEqual({ status: 'cancelled', cancelled_at: stamp });
        }
    });

    it('只會寫入資料表存在的欄位（沒有 pending_at）', () => {
        const allowed = ['status', 'paid_at', 'shipped_at', 'completed_at', 'cancelled_at', 'payment_status'];
        for (const o of [order(), cardOrder(), paidCardOrder(), linePayOrder(), {}, undefined]) {
            for (const status of ['pending', 'paid', 'shipped', 'completed', 'cancelled']) {
                for (const key of Object.keys(statusChangePatch(o, status, NOW))) expect(allowed).toContain(key);
            }
        }
    });

    it('不認得的狀態代碼 → null（不可送出更新）', () => {
        for (const status of ['refunded', 'PAID', '', '__proto__', 'constructor', 'toString', undefined, null, 1, {}, ['paid']]) {
            expect(statusChangePatch(order(), status, NOW)).toBeNull();
        }
    });

    it('訂單資料是怪值也不丟例外', () => {
        for (const value of HOSTILE_VALUES) {
            const patch = statusChangePatch({ payment_method: value, payment_status: value, paid_at: value }, 'paid', NOW);
            expect(patch.status).toBe('paid');
            expectRenderable(statusChangePatch(value, 'cancelled', NOW));
        }
    });
});

describe('willCreateLogistics', () => {
    it('有物流方式且尚未建單 → 改為已付款時會建立物流單', () => {
        expect(willCreateLogistics(order())).toBe(true);
        expect(willCreateLogistics(order({ logistics_sub_type: null }))).toBe(true);
    });

    it('自取或已建單 → 不會', () => {
        expect(willCreateLogistics(order({ logistics_sub_type: null, cvs_store_brand: null }))).toBe(false);
        expect(willCreateLogistics(order({ logistics_id: '1234567' }))).toBe(false);
        expect(willCreateLogistics(undefined)).toBe(false);
    });
});

describe('statusChangeConfirmText：確認視窗說清楚會發生什麼事', () => {
    it('一律顯示訂單編號與前後狀態的中文名稱', () => {
        const text = statusChangeConfirmText(order(), 'shipped');
        expect(text).toContain('ORD-123456');
        expect(text).toContain('從「待付款」改為「已出貨」');
    });

    it('銀行轉帳改為已付款：提醒確認匯款、付款狀態一併更新、會建立物流單', () => {
        const text = statusChangeConfirmText(order(), 'paid');
        expect(text).toContain('請先確認已收到匯款');
        expect(text).toContain('357');
        expect(text).toContain('付款狀態會一併記為「已付款」');
        expect(text).toContain('自動向綠界建立物流單');
        expect(text).not.toContain('【請先確認】');
    });

    it('自取訂單不會提到物流單', () => {
        const text = statusChangeConfirmText(order({ logistics_sub_type: null, cvs_store_brand: null }), 'paid');
        expect(text).not.toContain('物流單');
    });

    it('信用卡尚未付款就改為已付款：顯示提醒，但不說付款狀態會更新', () => {
        const text = statusChangeConfirmText(cardOrder(), 'paid');
        expect(text).toContain('【請先確認】');
        expect(text).toContain(manualPaidWarning(cardOrder()));
        expect(text).not.toContain('付款狀態會一併記為');
    });

    it('信用卡已入帳改為已付款：沒有提醒', () => {
        expect(statusChangeConfirmText(paidCardOrder({ status: 'shipped' }), 'paid')).not.toContain('【請先確認】');
    });

    it('線上付款尚未收款就要出貨：提醒確認', () => {
        for (const status of ['shipped', 'completed']) {
            expect(statusChangeConfirmText(cardOrder(), status)).toContain('還沒有收到款項');
            expect(statusChangeConfirmText(linePayOrder({ payment_status: 'failed' }), status)).toContain('還沒有收到款項');
        }
        expect(statusChangeConfirmText(paidCardOrder({ payment_status: 'refunded' }), 'shipped')).toContain('款項已全額退還給客人');
    });

    it('線上付款已收款時出貨：沒有提醒', () => {
        expect(statusChangeConfirmText(paidCardOrder(), 'shipped')).not.toContain('請先確認');
        expect(statusChangeConfirmText(paidCardOrder(), 'shipped')).not.toContain('請勿出貨');
        // 測試環境的付款沒有真的收到錢
        const testPayments = [
            paidCardOrder({ payment_ref: `${MTN_TEST}/${TRADE_NO}` }),
            linePayOrder({ status: 'paid', payment_status: 'paid', payment_ref: 'TEST-2026122900123456789' }),
        ];
        for (const o of testPayments) for (const status of ['shipped', 'completed']) {
            expect(statusChangeConfirmText(o, status)).toContain('沒有實際收款，請勿出貨');
        }
        expect(statusChangeConfirmText(paidCardOrder({ payment_status: 'partial_refunded' }), 'shipped')).not.toContain('請先確認');
    });

    it('銀行轉帳從待付款直接改為已出貨：提醒確認匯款；已付款的訂單不提醒', () => {
        expect(statusChangeConfirmText(order(), 'shipped')).toContain('請確認已收到匯款');
        // 新版上線前就改為已付款的訂單，付款狀態仍是待付款，不可因此誤報
        expect(statusChangeConfirmText(order({ status: 'paid' }), 'shipped')).not.toContain('匯款');
        expect(statusChangeConfirmText(order({ status: 'paid', payment_status: 'paid' }), 'shipped')).not.toContain('匯款');
    });

    it('已收款的訂單改為已取消：說明不會退款，並指出該怎麼退', () => {
        const card = statusChangeConfirmText(paidCardOrder(), 'cancelled');
        expect(card).toContain('不會退款');
        expect(card).toContain('綠界廠商後台退刷');
        expect(card).toContain('記錄退款');

        const linePay = statusChangeConfirmText(linePayOrder({ status: 'paid', payment_status: 'paid' }), 'cancelled');
        expect(linePay).toContain('不會退款');
        expect(linePay).toContain('「LINE Pay 退款」');

        const linePayPartial = statusChangeConfirmText(linePayOrder({ status: 'paid', payment_status: 'partial_refunded' }), 'cancelled');
        expect(linePayPartial).toContain('LINE Pay 商家後台');
        expect(linePayPartial).not.toContain('「LINE Pay 退款」');

        const bank = statusChangeConfirmText(order({ status: 'paid', payment_status: 'paid' }), 'cancelled');
        expect(bank).toContain('不會退款');
        expect(bank).toContain('匯還給客人');
    });

    it('尚未收款的訂單改為已取消：沒有退款提醒', () => {
        expect(statusChangeConfirmText(order(), 'cancelled')).not.toContain('退款');
        expect(statusChangeConfirmText(cardOrder(), 'cancelled')).not.toContain('退款');
    });

    it('改回待付款：銀行轉帳說明付款狀態會改回；線上付款說明付款狀態不變', () => {
        expect(statusChangeConfirmText(order({ status: 'paid', payment_status: 'paid' }), 'pending')).toContain('付款狀態會一併改回「待付款」');
        expect(statusChangeConfirmText(paidCardOrder(), 'pending')).toContain('付款狀態不會改變');
        expect(statusChangeConfirmText(order({ status: 'cancelled' }), 'pending')).not.toContain('付款狀態');
    });

    it('確認文字說的與實際寫入的欄位一致', () => {
        const cases = [order(), order({ status: 'paid', payment_status: 'paid' }), cardOrder(), paidCardOrder(), linePayOrder()];
        for (const o of cases) {
            for (const status of ['pending', 'paid', 'shipped', 'completed', 'cancelled']) {
                const text = statusChangeConfirmText(o, status);
                const patch = statusChangePatch(o, status, NOW);
                expect(text.includes('付款狀態會一併記為「已付款」')).toBe(patch.payment_status === 'paid');
                expect(text.includes('付款狀態會一併改回「待付款」')).toBe(patch.payment_status === 'pending');
            }
        }
    });

    it('怪值不丟例外，回傳字串', () => {
        for (const value of HOSTILE_VALUES) {
            expect(typeof statusChangeConfirmText(value, 'paid')).toBe('string');
            expect(typeof statusChangeConfirmText({ order_id: value, status: value, payment_method: value, payment_status: value, total_amount: value }, 'cancelled')).toBe('string');
            expect(typeof statusChangeConfirmText(order(), value)).toBe('string');
        }
    });
});

// ─── 退款金額 ─────────────────────────────────────────────────────────────────

describe('parseRefundAmountInput：退款金額只接受正整數', () => {
    it('留空 = 全額', () => {
        for (const value of ['', '   ', null, undefined]) expect(parseRefundAmountInput(value)).toEqual({ full: true });
    });

    it('正整數（前後空白可接受）', () => {
        expect(parseRefundAmountInput('100')).toEqual({ amount: 100 });
        expect(parseRefundAmountInput(' 1280 ')).toEqual({ amount: 1280 });
        expect(parseRefundAmountInput('1')).toEqual({ amount: 1 });
        expect(parseRefundAmountInput(250)).toEqual({ amount: 250 });
        expect(parseRefundAmountInput('999999999')).toEqual({ amount: 999999999 });
    });

    it('Number() 會接受、但其實是填錯的寫法，一律拒絕', () => {
        // 這些值用 Number() 轉換都會得到「合法的正數」
        for (const value of ['1e3', '0x10', '0b11', '0o17', '1_000', '+5', '5.0', '12.5', ' 1 2 ', '1,000', '１００', '100元', 'NT$100', '0', '00', '007', '-5', 'abc', 'Infinity', 'NaN', '1234567890']) {
            expect(parseRefundAmountInput(value), value).toEqual({ invalid: true });
        }
    });

    it('不是字串或整數的型別一律拒絕（不可被當成沒填而變成全額退款）', () => {
        for (const value of [0, -1, 1.5, NaN, Infinity, true, false, {}, [], [100], { amount: 100 }]) {
            expect(parseRefundAmountInput(value)).toEqual({ invalid: true });
        }
    });
});

describe('checkLinePayRefundInput', () => {
    const paid = linePayOrder({ status: 'paid', payment_status: 'paid', total_amount: 500 });

    it('留空 → 全額（不帶金額，由伺服器以訂單金額退款）', () => {
        expect(checkLinePayRefundInput(paid, '')).toEqual({ ok: true, refundAmount: null, displayAmount: 500 });
    });

    it('有效金額', () => {
        expect(checkLinePayRefundInput(paid, '200')).toEqual({ ok: true, refundAmount: 200, displayAmount: 200 });
        expect(checkLinePayRefundInput(paid, '500')).toEqual({ ok: true, refundAmount: 500, displayAmount: 500 });
    });

    it('超過訂單金額 → 擋下', () => {
        const result = checkLinePayRefundInput(paid, '501');
        expect(result.ok).toBe(false);
        expect(result.error).toContain('不可超過訂單金額');
    });

    it('格式不對 → 擋下，並說明全額退款請留空', () => {
        for (const value of ['1e3', '0x10', '12.5', '-1', '0', 'abc', '１００']) {
            const result = checkLinePayRefundInput(paid, value);
            expect(result.ok).toBe(false);
            expect(result.error).toContain('全額退款請留空');
        }
    });
});

describe('buildCardRefundRequest：記錄信用卡退款的參數', () => {
    const paid = paidCardOrder({ total_amount: 1000 });
    const partial = paidCardOrder({ total_amount: 1000, payment_status: 'partial_refunded' });

    it('不是信用卡訂單 → 不可記錄', () => {
        expect(buildCardRefundRequest(order({ payment_status: 'paid' }), { amountText: '' })).toMatchObject({ ok: false });
        expect(buildCardRefundRequest(linePayOrder({ payment_status: 'paid' }), { amountText: '' })).toMatchObject({ ok: false });
        expect(buildCardRefundRequest(undefined)).toMatchObject({ ok: false });
    });

    it('尚未付款、付款失敗或已全額退款 → 不可記錄', () => {
        for (const status of ['pending', 'failed', 'refunded', null, '__proto__']) {
            const result = buildCardRefundRequest(cardOrder({ payment_status: status }), { amountText: '100' });
            expect(result.ok).toBe(false);
            expect(typeof result.error).toBe('string');
        }
    });

    it('已付款＋金額留空 → 全額（不帶金額給伺服器）', () => {
        expect(buildCardRefundRequest(paid, { amountText: '' }))
            .toEqual({ ok: true, refundAmount: null, fullyRefunded: false, isFull: true, displayAmount: 1000 });
        expect(buildCardRefundRequest(paid)).toMatchObject({ ok: true, refundAmount: null, isFull: true });
    });

    it('已付款＋金額等於訂單金額 → 全額', () => {
        expect(buildCardRefundRequest(paid, { amountText: '1000' }))
            .toEqual({ ok: true, refundAmount: 1000, fullyRefunded: false, isFull: true, displayAmount: 1000 });
    });

    it('已付款＋較小的金額 → 部分退款', () => {
        expect(buildCardRefundRequest(paid, { amountText: ' 300 ' }))
            .toEqual({ ok: true, refundAmount: 300, fullyRefunded: false, isFull: false, displayAmount: 300 });
    });

    it('已付款的訂單不採用「已全數退還」的勾選（由金額決定）', () => {
        expect(buildCardRefundRequest(paid, { amountText: '300', fullyRefunded: true }))
            .toMatchObject({ ok: true, fullyRefunded: false, isFull: false });
    });

    it('金額超過訂單金額 → 擋下', () => {
        expect(buildCardRefundRequest(paid, { amountText: '1001' })).toMatchObject({ ok: false });
        expect(buildCardRefundRequest(partial, { amountText: '1001', fullyRefunded: false })).toMatchObject({ ok: false });
    });

    it('金額格式不對 → 擋下', () => {
        for (const value of ['1e3', '0x10', '12.5', '-1', '0', 'abc', '1,000', '１００']) {
            expect(buildCardRefundRequest(paid, { amountText: value })).toMatchObject({ ok: false });
        }
    });

    it('已部分退款：一定要填本次金額', () => {
        const result = buildCardRefundRequest(partial, { amountText: '', fullyRefunded: true });
        expect(result.ok).toBe(false);
        expect(result.error).toContain('本次');
    });

    it('已部分退款：一定要指明是否已全數退還', () => {
        for (const choice of [undefined, null, 'true', 1, 0, 'yes']) {
            const result = buildCardRefundRequest(partial, { amountText: '200', fullyRefunded: choice });
            expect(result.ok).toBe(false);
            expect(result.error).toContain('是否已經全數退還');
        }
    });

    it('已部分退款＋這次退完已全數退還 → 全額', () => {
        expect(buildCardRefundRequest(partial, { amountText: '200', fullyRefunded: true }))
            .toEqual({ ok: true, refundAmount: 200, fullyRefunded: true, isFull: true, displayAmount: 200 });
    });

    it('已部分退款＋仍有未退金額 → 維持部分退款', () => {
        expect(buildCardRefundRequest(partial, { amountText: '200', fullyRefunded: false }))
            .toEqual({ ok: true, refundAmount: 200, fullyRefunded: false, isFull: false, displayAmount: 200 });
    });

    it('已部分退款：備註裡的累計加上這次會超過訂單金額 → 送出前就擋下', () => {
        const noted = { ...partial, admin_notes: '急件\n🔁 由 管理員 記錄信用卡部分退款 $700（於綠界廠商後台退刷）' };
        for (const fullyRefunded of [true, false, null]) {
            const result = buildCardRefundRequest(noted, { amountText: '301', fullyRefunded });
            expect(result.ok).toBe(false);
            expect(result.error).toContain('$700');
        }
        expect(buildCardRefundRequest(noted, { amountText: '299', fullyRefunded: false })).toMatchObject({ ok: true, isFull: false });
    });

    it('已部分退款：累計剛好等於訂單金額就是全數退還（與伺服器的判斷一致）', () => {
        const noted = { ...partial, admin_notes: '🔁 由 管理員 記錄信用卡部分退款 $700（於綠界廠商後台退刷）' };
        expect(buildCardRefundRequest(noted, { amountText: '300', fullyRefunded: false })).toMatchObject({ ok: true, isFull: true });
    });

    it('訂單金額讀不到時不在這裡判斷上限與全額（交給伺服器）', () => {
        const odd = paidCardOrder({ total_amount: null });
        expect(buildCardRefundRequest(odd, { amountText: '300' })).toMatchObject({ ok: true, refundAmount: 300, isFull: false });
        expect(buildCardRefundRequest(odd, { amountText: '' })).toMatchObject({ ok: true, refundAmount: null, isFull: true, displayAmount: null });
    });
});

describe('cardRefundConfirmText', () => {
    it('提醒：只退刷重複的那一筆時不要記錄退款（否則有效的訂單會被取消）', () => {
        const o = paidCardOrder();
        expect(cardRefundConfirmText(o, buildCardRefundRequest(o, { amountText: '' }))).toMatch(/「重複付款」的那一筆，請按「取消」/);
    });

    it('全額退款：說明訂單會取消，而且不會退任何款項', () => {
        const o = paidCardOrder({ total_amount: 1000 });
        const text = cardRefundConfirmText(o, buildCardRefundRequest(o, { amountText: '' }));
        expect(text).toContain('ORD-123456');
        expect(text).toContain('全額退款');
        expect(text).toContain('1,000');
        expect(text).toContain('訂單狀態改為「已取消」');
        expect(text).toContain('寄退款通知信給客人');
        expect(text).toContain('這個動作不會退任何款項。');
    });

    it('部分退款：說明訂單狀態不變', () => {
        const o = paidCardOrder({ total_amount: 1000 });
        const text = cardRefundConfirmText(o, buildCardRefundRequest(o, { amountText: '300' }));
        expect(text).toContain('部分退款');
        expect(text).toContain('300');
        expect(text).toContain('訂單狀態不變');
        expect(text).not.toContain('已取消');
    });

    it('分次退完的最後一次：不寫成「全額退款」（這次的金額不是訂單金額）', () => {
        const o = paidCardOrder({ total_amount: 1000, payment_status: 'partial_refunded' });
        const text = cardRefundConfirmText(o, buildCardRefundRequest(o, { amountText: '300', fullyRefunded: true }));
        expect(text).toContain('退款 $300（連同先前的退款，已全數退還）');
        expect(text).not.toContain('全額退款');
        expect(text).toContain('訂單狀態改為「已取消」');
        expect(describeRefundResult({ isFull: true, refundAmount: 300 }, o).message).toBe('已記錄退款 $300（連同先前的退款，已全數退還）。');
    });

    it('金額讀不到時寫「全額」而不是奇怪的數字', () => {
        const o = paidCardOrder({ total_amount: null });
        const text = cardRefundConfirmText(o, buildCardRefundRequest(o, { amountText: '' }));
        expect(text).toContain('全額退款 全額');
        expect(text).not.toContain('NaN');
    });
});

// ─── 向綠界核對／核對金額 ──────────────────────────────────────────────────────

describe('checkMerchantTradeNoInput：特店交易編號（選填）', () => {
    it('留空 → 核對最近一次付款', () => {
        for (const value of ['', '   ', null, undefined, 5, {}]) {
            expect(checkMerchantTradeNoInput(value)).toEqual({ ok: true, merchantTradeNo: undefined });
        }
    });

    it('20 碼英數字；小寫自動轉大寫、去掉前後空白', () => {
        expect(checkMerchantTradeNoInput(MTN_LIVE)).toEqual({ ok: true, merchantTradeNo: MTN_LIVE });
        expect(checkMerchantTradeNoInput(`  ${MTN_TEST.toLowerCase()}\n`)).toEqual({ ok: true, merchantTradeNo: MTN_TEST });
    });

    it('長度或字元不對 → 擋下，不送去綠界查詢', () => {
        for (const value of [MTN_LIVE.slice(0, 19), `${MTN_LIVE}X`, `${MTN_LIVE}/${TRADE_NO}`, 'BC123456-M5X1K2ZA9F3', 'BC123456 M5X1K2ZA9F3', TRADE_NO, HTML, 'ＢＣ１２３４５６Ｍ５Ｘ１Ｋ２ＺＡ９Ｆ３Ｃ']) {
            const result = checkMerchantTradeNoInput(value);
            expect(result.ok, value).toBe(false);
            expect(result.error).toContain('20 碼英數字');
        }
    });
});

describe('describeReconcileResult', () => {
    it('依結果決定提示的輕重', () => {
        const tone = status => describeReconcileResult({ status, message: 'x' }).tone;
        expect(tone('paid')).toBe('success');
        expect(tone('already_paid')).toBe('success');
        expect(tone('duplicate_payment')).toBe('danger');
        expect(tone('mismatch')).toBe('danger');
        expect(tone('unavailable')).toBe('warning');
        expect(tone('unknown')).toBe('warning');
        expect(tone('trade_not_for_order')).toBe('warning');
        expect(tone('other_environment')).toBe('warning');
        expect(tone('unpaid')).toBe('neutral');
        expect(tone('failed')).toBe('neutral');
        expect(tone('no_trade')).toBe('neutral');
    });

    it('不認得的結果用中性色，不會丟例外', () => {
        for (const status of ['__proto__', 'constructor', undefined, null, {}, 5]) {
            expect(describeReconcileResult({ status }).tone).toBe('neutral');
        }
        expect(describeReconcileResult(undefined)).toEqual({ tone: 'neutral', message: '核對完成。', details: [] });
    });

    it('顯示伺服器的說明、綠界狀態代碼、測試環境與核對後的實際狀態', () => {
        const result = describeReconcileResult(
            { status: 'paid', message: '已向綠界確認付款成功。', tradeStatus: '1', test: true },
            paidCardOrder({ status: 'cancelled' }),
        );
        expect(result.message).toBe('已向綠界確認付款成功。');
        expect(result.details).toEqual([
            '綠界交易狀態代碼：1',
            '目前訂單狀態「已取消」／付款狀態「已付款」。',
            '這次查詢的是綠界測試環境（沒有實際款項）。',
        ]);
    });

    it('伺服器回應是怪值時輸出仍可顯示', () => {
        for (const value of HOSTILE_VALUES) {
            expectRenderable(describeReconcileResult({ status: value, message: value, tradeStatus: value, test: value }, { status: value, payment_status: value }));
            expectRenderable(describeReconcileResult(value));
        }
    });
});

describe('describeAuditResult', () => {
    it('金額相符', () => {
        const view = describeAuditResult({ ok: true, stored: 357, expected: 357, reason: null, message: '訂單金額與重算的結果一致。' });
        expect(view.ok).toBe(true);
        expect(view.storedText).toContain('357');
        expect(view.expectedText).toContain('357');
        expect(view.message).toBe('訂單金額與重算的結果一致。');
    });

    it('金額不符', () => {
        const view = describeAuditResult({ ok: false, stored: 1, expected: 357, reason: 'amount_mismatch', message: '與重算結果不符' });
        expect(view.ok).toBe(false);
        expect(view.storedText).toContain('1');
        expect(view.expectedText).toContain('357');
    });

    it('品名不同的說明很長時仍然完整顯示，處理方式不會被截掉', () => {
        const message = `${'訂單寫「甲」，實際計價的商品是「乙」；'.repeat(30)}請先向客人確認再出貨`;
        expect(message.length).toBeGreaterThan(400);
        expect(describeAuditResult({ ok: false, stored: 357, expected: 357, reason: 'item_renamed', message }).message).toBe(message);
    });

    it('伺服器無法重算（例如商品已下架）', () => {
        expect(describeAuditResult({ ok: false, stored: 357, expected: null, message: 'x' }).expectedText).toBe('無法計算');
    });

    it('只有 ok === true 才算相符', () => {
        for (const value of ['true', 1, {}, [], undefined, null]) {
            expect(describeAuditResult({ ok: value, stored: 1, expected: 1 }).ok).toBe(false);
        }
        expectRenderable(describeAuditResult(undefined));
        for (const value of HOSTILE_VALUES) expectRenderable(describeAuditResult({ ok: value, stored: value, expected: value, message: value }));
    });
});

describe('adminActionErrorMessage／isOutcomeUnknown', () => {
    const httpError = (status, message) => Object.assign(new Error(message), { status, code: null });

    it('登入過期', () => {
        expect(adminActionErrorMessage(Object.assign(new Error('x'), { code: 'session_expired' }))).toBe('登入已過期，請重新登入後再操作。');
        expect(adminActionErrorMessage(httpError(401, '登入狀態無效，請重新登入'))).toBe('登入已過期，請重新登入後再操作。');
    });

    it('沒有管理員權限', () => {
        expect(adminActionErrorMessage(httpError(403, '此帳號無管理員權限'))).toContain('沒有管理員權限');
    });

    it('連線失敗時不把英文的 Failed to fetch 給店主看', () => {
        expect(adminActionErrorMessage(new TypeError('Failed to fetch'))).toBe('網路連線失敗，請確認網路後再試。');
    });

    it('其他情況顯示伺服器的中文訊息；沒有訊息時用預設文字', () => {
        expect(adminActionErrorMessage(httpError(409, '訂單狀態已變更，請重新整理後再試'))).toBe('訂單狀態已變更，請重新整理後再試');
        expect(adminActionErrorMessage(httpError(500, '系統忙碌中，請稍後再試'))).toBe('系統忙碌中，請稍後再試');
        expect(adminActionErrorMessage({}, '核對失敗')).toBe('核對失敗');
        expect(adminActionErrorMessage(undefined)).toBe('操作失敗，請稍後再試。');
        expect(adminActionErrorMessage({ message: { a: 1 } })).toBe('{"a":1}');
    });

    it('連線中斷或伺服器錯誤 → 無法確定是否已完成，不可直接重試', () => {
        expect(isOutcomeUnknown(new TypeError('Failed to fetch'))).toBe(true);
        expect(isOutcomeUnknown(httpError(500, 'x'))).toBe(true);
        expect(isOutcomeUnknown(httpError(502, 'x'))).toBe(true);
        expect(isOutcomeUnknown(httpError(504, 'x'))).toBe(true);
        expect(isOutcomeUnknown(undefined)).toBe(true);
    });

    it('伺服器明確拒絕（4xx）或根本沒送出 → 確定沒有做', () => {
        for (const status of [400, 401, 403, 404, 409]) expect(isOutcomeUnknown(httpError(status, 'x'))).toBe(false);
        expect(isOutcomeUnknown(Object.assign(new Error('x'), { code: 'session_expired' }))).toBe(false);
    });

    it('LINE Pay 退款：伺服器說得出結果時以代碼為準，不看 HTTP 狀態碼', () => {
        expect(isOutcomeUnknown(Object.assign(httpError(502, 'x'), { code: 'declined' }))).toBe(false);
        expect(isOutcomeUnknown(Object.assign(httpError(502, 'x'), { code: 'unconfirmed' }))).toBe(true);
        expect(isOutcomeUnknown(Object.assign(httpError(503, 'x'), { code: 'not_configured' }))).toBe(false);
    });
});

describe('linePayRefundErrorText：可能已經退款時，不可讓店主直接重試', () => {
    const error = (status, message, code = null) => Object.assign(new Error(message), { status, code });

    it('確定沒有退款 → 只說明原因', () => {
        const declined = linePayRefundErrorText(error(502, 'LINE Pay 沒有完成退款（代碼 1101），訂單維持已付款。', 'declined'));
        expect(declined).toBe('退款沒有完成：LINE Pay 沒有完成退款（代碼 1101），訂單維持已付款。');
        for (const err of [error(409, '訂單尚未付款或已退款'), error(503, 'LINE Pay 尚未設定完成，無法退款', 'not_configured'), error(401, 'x')]) {
            expect(linePayRefundErrorText(err)).toMatch(/^退款沒有完成：/);
            expect(linePayRefundErrorText(err)).not.toContain('可能');
        }
    });

    it('伺服器已經說明「可能已經退款」→ 直接顯示它的說明', () => {
        const message = '沒有收到 LINE Pay 的明確結果，可能已經退款。';
        expect(linePayRefundErrorText(error(502, message, 'unconfirmed'))).toBe(message);
    });

    it('連線中斷、逾時、伺服器錯誤 → 提醒先確認再操作', () => {
        for (const err of [new TypeError('Failed to fetch'), error(504, 'LINE Pay 退款失敗（504）'), error(500, 'x'), undefined]) {
            const text = linePayRefundErrorText(err);
            expect(text).toContain('退款可能其實已經送出');
            expect(text).toContain('LINE Pay 商家後台');
            expect(text).not.toContain('退款沒有完成');
        }
    });
});

describe('canRecordCardRefund／describeRefundResult', () => {
    const order = (payment_method, payment_status) => ({ payment_method, payment_status });

    it('只有「信用卡」且款項還沒全數退還的訂單可以記錄退款', () => {
        expect(canRecordCardRefund(order('credit_card', 'paid'))).toBe(true);
        expect(canRecordCardRefund(order('credit_card', 'partial_refunded'))).toBe(true);
        for (const status of ['pending', 'failed', 'refunded', null, '__proto__', {}]) {
            expect(canRecordCardRefund(order('credit_card', status)), String(status)).toBe(false);
        }
        for (const method of ['line_pay', 'bank_transfer', null, 'constructor']) {
            expect(canRecordCardRefund(order(method, 'paid')), String(method)).toBe(false);
        }
        expect(canRecordCardRefund(null)).toBe(false);
    });

    it('按鈕出現的時機與送出前的檢查一致', () => {
        for (const method of ['credit_card', 'line_pay', 'bank_transfer', null, 'x']) {
            for (const status of ['pending', 'paid', 'failed', 'refunded', 'partial_refunded', null, 'x']) {
                const target = { ...order(method, status), total_amount: 480 };
                const request = buildCardRefundRequest(target, { amountText: '100', fullyRefunded: false });
                expect(request.ok, `${method}/${status}`).toBe(canRecordCardRefund(target));
            }
        }
    });

    it('成功訊息說明是全額或部分，以及金額', () => {
        expect(describeRefundResult({ isFull: true, refundAmount: 480 })).toMatchObject({ tone: 'success', message: expect.stringMatching(/全額退款.*480/) });
        expect(describeRefundResult({ isFull: false, refundAmount: 100 }).message).toMatch(/部分退款.*100/);
        expect(describeRefundResult(undefined).message).toContain('金額不明');
    });
});

describe('batchDeleteConfirmText：刪除已收款的訂單前要提醒', () => {
    const order = (order_id, payment_method, payment_status) => ({ order_id, payment_method, payment_status });

    it('沒有線上收款的訂單 → 只有一般的確認文字', () => {
        const text = batchDeleteConfirmText([order('ORD-1', 'bank_transfer', 'paid'), order('ORD-2', 'credit_card', 'pending'), order('ORD-3', 'line_pay', 'refunded')]);
        expect(text).toContain('永久刪除這 3 筆訂單');
        expect(text).not.toContain('請注意');
    });

    it('有已收款的信用卡或 LINE Pay 訂單 → 列出編號', () => {
        const text = batchDeleteConfirmText([order('ORD-1', 'credit_card', 'paid'), order('ORD-2', 'line_pay', 'partial_refunded'), order('ORD-3', 'bank_transfer', 'pending')]);
        expect(text).toContain('其中 2 筆已經用信用卡或 LINE Pay 收款（ORD-1、ORD-2）');
        expect(text).toContain('刪除不會退款給客人');
    });

    it('筆數很多時只列前 5 筆；怪值不丟例外', () => {
        const many = Array.from({ length: 8 }, (_, index) => order(`ORD-${index}`, 'credit_card', 'paid'));
        expect(batchDeleteConfirmText(many)).toContain('ORD-0、ORD-1、ORD-2、ORD-3、ORD-4…');
        expect(batchDeleteConfirmText([null, order({ a: 1 }, 'credit_card', 'paid')])).toContain('2 筆');
        expect(batchDeleteConfirmText(null)).toContain('0 筆');
    });
});

// ─── 通知失敗與異常記錄 ────────────────────────────────────────────────────────

// 後端會寫入的所有分類（最下面有一個測試直接掃描 api/ 的程式碼，確認沒有漏列）
const SERVER_PAYMENT_CONTEXTS = [
    'ecpay_duplicate_payment', 'ecpay_paid_after_closed', 'ecpay_unknown_order', 'ecpay_amount_mismatch',
    'ecpay_query_contradiction', 'ecpay_pending_confirmation', 'ecpay_paid_not_recorded', 'ecpay_unreadable_notification',
    'payment_amount_mismatch', 'payment_item_mismatch',
    'linepay_paid_not_recorded', 'linepay_paid_after_closed', 'linepay_confirm_unknown', 'linepay_order_exists', 'linepay_refund_unknown',
];
// 紀錄存在期間，系統會擋下該訂單重新刷卡（api/ecpay.js 的 checkEarlierAttempts）
const HOLDING_CONTEXTS = ['ecpay_query_contradiction', 'ecpay_paid_not_recorded', 'ecpay_amount_mismatch', 'ecpay_pending_confirmation'];
const STOREFRONT_CONTEXTS = ['order_notify', 'custom_quote', 'inquiry', 'low_stock_alert', 'webhook'];
const CONTRACT_CONTEXTS = [...SERVER_PAYMENT_CONTEXTS, 'logistics_create_failed', ...STOREFRONT_CONTEXTS];
const GENERIC_LABELS = ['其他紀錄', '金流異常（未分類）', '物流異常（未分類）'];

describe('failureContextInfo：每一種分類的說明', () => {
    it('契約列出的每個分類都有專屬的名稱、說明與處理方式', () => {
        const labels = new Set();
        for (const context of CONTRACT_CONTEXTS) {
            const info = failureContextInfo(context);
            expect(GENERIC_LABELS, context).not.toContain(info.label);
            expect(info.label.length, context).toBeGreaterThan(3);
            expect(info.meaning.length, context).toBeGreaterThan(10);
            expect(info.advice.length, context).toBeGreaterThan(10);
            labels.add(info.label);
        }
        expect(labels.size).toBe(CONTRACT_CONTEXTS.length);
    });

    it('金流異常要與一般通知失敗區分開來', () => {
        for (const context of SERVER_PAYMENT_CONTEXTS) expect(failureContextInfo(context).kind, context).toBe('payment');
        expect(failureContextInfo('logistics_create_failed').kind).toBe('logistics');
        for (const context of STOREFRONT_CONTEXTS) expect(failureContextInfo(context).kind, context).toBe('notification');
    });

    it('「通知沒送出」雖然是 payment_ 開頭，但錢沒有問題，不列為金流異常', () => {
        expect(failureContextInfo('payment_confirm')).toMatchObject({ kind: 'notification', label: '付款成功通知可能未送出' });
        expect(failureContextInfo('payment_refund')).toMatchObject({ kind: 'notification', label: '退款通知可能未送出' });
        expect(failureContextInfo('logistics_status')).toMatchObject({ kind: 'notification', label: '物流狀態通知可能未送出' });
    });

    it('api/ 裡寫入的每一種分類，後台都有專屬說明（新增分類時忘了補說明，這裡會失敗）', () => {
        const root = fileURLToPath(new URL('../../api', import.meta.url));
        const files = fs.readdirSync(root, { recursive: true }).map(String).filter(name => name.endsWith('.js'));
        const written = new Set();
        for (const name of files) {
            const source = fs.readFileSync(path.join(root, name), 'utf8');
            const patterns = [
                /recordProblem\([^,]+,\s*'([a-z_]+)'/g,
                /context:\s*'([a-z_]+)'/g,
                /\},\s*'((?:payment|logistics)_[a-z_]+)'\)/g,
            ];
            for (const pattern of patterns) for (const [, context] of source.matchAll(pattern)) written.add(context);
        }
        expect(written.size).toBeGreaterThanOrEqual(15);
        for (const context of written) expect(GENERIC_LABELS, context).not.toContain(failureContextInfo(context).label);
        for (const context of SERVER_PAYMENT_CONTEXTS) expect(written, context).toContain(context);
    });

    it('會暫停重新付款的分類與後端一致，而且說明裡有寫出來', () => {
        expect([...PAID_CLAIM_CONTEXTS, PENDING_CONTEXT].sort()).toEqual([...HOLDING_CONTEXTS].sort());
        for (const context of SERVER_PAYMENT_CONTEXTS) {
            const info = failureContextInfo(context);
            expect(info.holdsPayment === true, context).toBe(HOLDING_CONTEXTS.includes(context));
            if (info.holdsPayment) expect(info.meaning, context).toMatch(/暫停(重新付款|這張訂單重新刷卡)/);
        }
    });

    it('只有後端能寫入的分類（含告警未送達）都列在另外讀取的清單裡；訪客寫得進去的不可列入', () => {
        for (const context of [...SERVER_PAYMENT_CONTEXTS, 'logistics_create_failed', 'payment_confirm', 'payment_refund', 'logistics_status']) {
            expect(SERVER_FAILURE_CONTEXTS).toContain(context);
            expect(SERVER_FAILURE_CONTEXTS).toContain(`${context}_alert`);
        }
        for (const context of [...STOREFRONT_CONTEXTS, 'registration_notify', 'registration']) expect(SERVER_FAILURE_CONTEXTS).not.toContain(context);
        for (const context of SERVER_FAILURE_CONTEXTS) expect(failureContextInfo(context).untrustedNote, context).toBeNull();
    });

    it('課程報名通知（新舊兩種分類名稱）', () => {
        expect(failureContextInfo('registration_notify').label).toBe('課程報名通知未送出');
        expect(failureContextInfo('registration').label).toBe('課程報名通知未送出');
    });

    it('金流異常的處理方式都要求先到金流後台確認，不可只憑紀錄內容退款', () => {
        for (const context of SERVER_PAYMENT_CONTEXTS) {
            const { advice } = failureContextInfo(context);
            expect(advice, context).toMatch(/綠界廠商後台|LINE Pay 商家後台|核對金額|向綠界核對付款/);
        }
    });

    it('重複刷卡退掉多的那一筆時，不可在訂單記錄退款', () => {
        expect(failureContextInfo('ecpay_duplicate_payment').advice).toContain('不要在訂單按「記錄退款」');
    });

    it('店主告警沒送達（<分類>_alert）沿用原分類的輕重', () => {
        const info = failureContextInfo('ecpay_duplicate_payment_alert');
        expect(info.kind).toBe('payment');
        expect(info.label).toBe('告警未送達：信用卡重複付款');
        expect(failureContextInfo('linepay_paid_not_recorded_alert').kind).toBe('payment');
        // low_stock_alert 本身就是一個分類，不是「low_stock」的告警
        expect(failureContextInfo('low_stock_alert').label).toBe('庫存警報未送出');
    });

    it('沒看過的金流／物流分類仍然醒目，並給出保守的處理方式', () => {
        for (const context of ['ecpay_new_problem', 'linepay_something', 'payment_weird', 'ecpay_new_problem_alert']) {
            expect(failureContextInfo(context)).toMatchObject({ kind: 'payment', label: '金流異常（未分類）' });
        }
        expect(failureContextInfo('logistics_new')).toMatchObject({ kind: 'logistics', label: '物流異常（未分類）' });
    });

    it('其他沒看過的分類 → 通用說明', () => {
        for (const context of ['something_else', '', 'ECPAY_DUPLICATE_PAYMENT', ' ecpay_duplicate_payment', HTML]) {
            expect(failureContextInfo(context)).toMatchObject({ kind: 'notification', label: '其他紀錄' });
        }
    });

    it('訪客的瀏覽器能寫入的分類要提醒內容未經驗證；只有後端能寫的分類不用', () => {
        for (const context of [...STOREFRONT_CONTEXTS, 'registration_notify', 'something_else', '']) {
            expect(failureContextInfo(context).untrustedNote, context).toContain('未經驗證');
        }
        for (const context of [...SERVER_PAYMENT_CONTEXTS, 'logistics_create_failed', 'payment_confirm', 'payment_refund', 'logistics_status', 'ecpay_duplicate_payment_alert', 'ecpay_new_problem']) {
            expect(failureContextInfo(context).untrustedNote, context).toBeNull();
        }
    });

    it('分類名稱是 __proto__ 之類或根本不是字串 → 通用說明，不丟例外', () => {
        for (const context of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', '__proto___alert', 'constructor_alert', undefined, null, 5, {}, [], true]) {
            const info = failureContextInfo(context);
            expect(info.label, String(context)).toBe('其他紀錄');
            expectRenderable(info);
        }
    });
});

describe('describeFailure：一筆記錄整理成可顯示的資料', () => {
    it('重複刷卡：列出訂單、金額與兩個交易編號', () => {
        const view = describeFailure({
            id: 'x',
            context: 'ecpay_duplicate_payment',
            failed_at: '2026-12-29T07:30:00Z',
            payload: { orderId: 'ORD-123456', rowId: ROW_ID, existingRef: `${MTN_LIVE}/${TRADE_NO}`, merchantTradeNo: 'BC123456M5X1K2ZB0000', tradeNo: '2612291531000001', amount: 357, source: 'notify' },
        });
        expect(view.kind).toBe('payment');
        expect(view.label).toBe('信用卡重複付款');
        expect(view.contextText).toBe('ecpay_duplicate_payment');
        expect(view.facts).toEqual([
            { label: '訂單編號', value: 'ORD-123456' },
            { label: '金額', value: moneyText(357) },
            { label: '特店交易編號', value: 'BC123456M5X1K2ZB0000' },
            { label: '綠界交易編號', value: '2612291531000001' },
            { label: '訂單已入帳的交易', value: `${MTN_LIVE}/${TRADE_NO}` },
            { label: '來源', value: '綠界伺服器通知' },
        ]);
    });

    it('金額異常：寫入金額、重算金額與原因（中文）', () => {
        const view = describeFailure({
            context: 'payment_amount_mismatch',
            payload: { orderId: 'ORD-123456', rowId: ROW_ID, paymentMethod: 'credit_card', stored: 1, expected: 357, reason: 'amount_mismatch' },
        });
        expect(view.facts).toEqual([
            { label: '訂單編號', value: 'ORD-123456' },
            { label: '訂單寫入金額', value: moneyText(1) },
            { label: '系統重算金額', value: moneyText(357) },
            { label: '原因', value: '金額與目前售價不一致' },
        ]);
    });

    it('刷卡金額不符：應收與綠界回報金額', () => {
        const view = describeFailure({
            context: 'ecpay_amount_mismatch',
            payload: { orderId: 'ORD-123456', expected: 357, received: 1, merchantTradeNo: MTN_LIVE, tradeNo: TRADE_NO, source: 'result' },
        });
        expect(view.facts).toContainEqual({ label: '訂單應收金額', value: moneyText(357) });
        expect(view.facts).toContainEqual({ label: '綠界回報金額', value: moneyText(1) });
        expect(view.facts).toContainEqual({ label: '來源', value: '客人付款後導回' });
    });

    it('品名和商品資料不同：列出兩個名稱', () => {
        const view = describeFailure({
            context: 'payment_item_mismatch',
            payload: { orderId: 'ORD-123456', rowId: ROW_ID, paymentMethod: 'credit_card', amount: 560, items: [{ stated: '客製化大型燈箱', actual: '木質杯墊' }] },
        });
        expect(view.facts).toContainEqual({ label: '品名', value: '訂單寫「客製化大型燈箱」，實際計價的商品是「木質杯墊」。' });
        for (const value of HOSTILE_VALUES) expectRenderable(describeFailure({ context: 'payment_item_mismatch', payload: { items: value } }));
        for (const value of HOSTILE_VALUES) expectRenderable(describeFailure({ context: 'payment_item_mismatch', payload: { items: [value] } }));
    });

    it('LINE Pay 異常：交易編號標示為 LINE Pay', () => {
        const view = describeFailure({
            context: 'linepay_paid_not_recorded',
            payload: { orderId: 'ORD-123456', transactionId: '2026122900123456789', amount: 500, dbError: null, currentPaymentStatus: 'pending' },
        });
        expect(view.facts).toContainEqual({ label: 'LINE Pay 交易編號', value: '2026122900123456789' });
    });

    it('原因代碼一律顯示成中文；通知沒送出的原因也看得懂', () => {
        const reasonOf = payload => describeFailure({ context: 'ecpay_paid_not_recorded', payload }).facts.find(fact => fact.label === '原因')?.value;
        expect(reasonOf({ reason: 'database_error' })).toBe('資料庫暫時無法寫入');
        expect(reasonOf({ reason: 'missing_trade_no' })).toBe('綠界沒有提供交易編號');
        expect(reasonOf({ reason: 'processing_error' })).toBe('處理付款通知時系統出錯');
        expect(reasonOf({ reason: 'shipping_mismatch' })).toBe('配送方式與物流資料不一致');
        expect(reasonOf({ reason: 'something_new' })).toBe('something_new');

        const undelivered = failureReason => describeFailure({ context: 'payment_confirm', payload: { failureReason } })
            .facts.find(fact => fact.label === '未送出原因')?.value;
        expect(undelivered('http_500')).toBe('通知服務回應錯誤（HTTP 500）');
        expect(undelivered('timeout')).toContain('可能已經送出');
        expect(undelivered('unexpected_response')).toContain('重新授權');
        expect(undelivered('unverified')).toContain('沒有寄信給客人');
        expect(undelivered('mail_failed')).toContain('寄信額度');
        expect(undelivered('owner_alert_failed')).toContain('客人的通知信已寄出');
        expect(undelivered({ a: 1 })).toBe('{"a":1}');
        expect(undelivered(undefined)).toBeUndefined();
    });

    it('訂單關閉後收到款項：訂單狀態顯示中文', () => {
        const view = describeFailure({ context: 'ecpay_paid_after_closed', payload: { orderId: 'ORD-123456', orderStatus: 'cancelled', amount: 357 } });
        expect(view.facts).toContainEqual({ label: '訂單狀態', value: '已取消' });
    });

    it('物流單建立失敗：顯示錯誤訊息', () => {
        const view = describeFailure({
            context: 'logistics_create_failed',
            payload: { orderId: 'ORD-123456', error: '收件人手機需為 09 開頭 10 碼', ecpay: null, at: '2026-12-29T07:30:00Z', source: 'admin_create_order' },
        });
        expect(view.kind).toBe('logistics');
        expect(view.facts).toContainEqual({ label: '錯誤訊息', value: '收件人手機需為 09 開頭 10 碼' });
        expect(view.facts).toContainEqual({ label: '來源', value: '後台建立物流單' });
    });

    it('新訂單通知：訂單編號、客人姓名與金額', () => {
        const view = describeFailure({
            context: 'order_notify',
            payload: { orderId: 'ORD-123456', receipt: ROW_ID, customer: { name: '王小明', email: 'ming@example.com' }, items: [], totalAmount: 357 },
        });
        expect(view.facts).toEqual([
            { label: '訂單編號', value: 'ORD-123456' },
            { label: '客人', value: '王小明' },
            { label: '訂單金額', value: moneyText(357) },
        ]);
        expect(view.untrustedNote).toContain('未經驗證');
    });

    it('告警與報名通知：顯示內容或姓名', () => {
        expect(describeFailure({ context: 'low_stock_alert', payload: { type: 'system_alert', message: '⚠️ 庫存警報通知' } }).facts)
            .toEqual([{ label: '內容', value: '⚠️ 庫存警報通知' }]);
        expect(describeFailure({ context: 'registration_notify', payload: { type: 'registration', parentName: '陳媽媽', courseTitle: 'Arduino 入門' } }).facts)
            .toEqual([{ label: '客人', value: '陳媽媽' }]);
    });

    it('資料以純文字的 JSON 顯示（HTML 不會被當成標籤處理，也不加工）', () => {
        const view = describeFailure({ context: 'inquiry', payload: { name: HTML, message: '<script>alert(1)</script>' } });
        expect(view.payloadText).toBe(JSON.stringify({ name: HTML, message: '<script>alert(1)</script>' }, null, 2));
        expect(view.facts).toContainEqual({ label: '客人', value: HTML });
    });

    it('沒有可辨識的欄位時，仍然看得到完整資料', () => {
        expect(describeFailure({ context: 'webhook', payload: { foo: 'bar' } })).toMatchObject({ facts: [], payloadText: '{\n  "foo": "bar"\n}' });
        expect(describeFailure({ context: 'webhook', payload: 'plain text' })).toMatchObject({ facts: [], payloadText: 'plain text' });
        // 通知腳本查證提醒用的隨機碼對店主沒有意義，不顯示
        expect(describeFailure({ context: 'ecpay_duplicate_payment', payload: { orderId: 'ORD-1', alertToken: 'secret-token' } }).payloadText)
            .toBe('{\n  "orderId": "ORD-1"\n}');
    });

    it('欄位值是物件時顯示成文字（原本直接把 payload.customerName 交給畫面，物件會讓頁面白畫面）', () => {
        const view = describeFailure({
            context: 'order_notify',
            payload: { orderId: { a: 1 }, customerName: { b: 2 }, totalAmount: { c: 3 }, customer: ['x'], message: [1, 2], orderStatus: { d: 4 }, reason: { e: 5 }, source: { f: 6 } },
        });
        expectRenderable(view);
        expect(view.facts).toContainEqual({ label: '訂單編號', value: '{"a":1}' });
        expect(view.facts).toContainEqual({ label: '客人', value: '{"b":2}' });
    });

    it('payload 的 key 是 __proto__ 相關名稱時不受影響', () => {
        const payload = JSON.parse('{"__proto__":{"orderId":"ORD-999999"},"constructor":"x","orderId":"ORD-123456"}');
        const view = describeFailure({ context: '__proto__', payload });
        expect(view.label).toBe('其他紀錄');
        expect(view.contextText).toBe('__proto__');
        expect(view.facts).toEqual([{ label: '訂單編號', value: 'ORD-123456' }]);
        // 沒有自己的 orderId 時，不可以讀到原型上的值
        expect(describeFailure({ context: 'x', payload: JSON.parse('{"__proto__":{"orderId":"ORD-999999"}}') }).facts).toEqual([]);
    });

    it('資料過長時截斷，避免一筆記錄拖垮整頁', () => {
        const view = describeFailure({ context: 'webhook', payload: { blob: 'x'.repeat(50000) } });
        expect(view.payloadText.length).toBeLessThan(20100);
        expect(view.payloadText).toContain('內容過長');
    });

    it('分類名稱過長或缺少時', () => {
        expect(describeFailure({ context: 'c'.repeat(200), payload: {} }).contextText).toBe(`${'c'.repeat(60)}…`);
        expect(describeFailure({ payload: {} }).contextText).toBe('（未標示分類）');
    });

    it('任何怪值都能處理，輸出全部可直接顯示', () => {
        for (const value of HOSTILE_VALUES) {
            expectRenderable(describeFailure(value));
            expectRenderable(describeFailure({ context: value, payload: value }));
            expectRenderable(describeFailure({ context: 'ecpay_duplicate_payment', payload: { orderId: value, amount: value, merchantTradeNo: value, customer: value, message: value, error: value, source: value, reason: value, orderStatus: value } }));
        }
        expect(typeof describeFailure(undefined).payloadText).toBe('string');
    });
});

describe('sortFailures／clearFailuresConfirmText', () => {
    const record = (id, context) => ({ id, context, payload: {}, failed_at: `2026-12-29T0${id}:00:00Z` });

    it('金流異常最前面、再來物流、最後是通知；同一類維持原本的順序', () => {
        const sorted = sortFailures([record(5, 'order_notify'), record(4, 'logistics_create_failed'), record(3, 'ecpay_duplicate_payment'), record(2, 'webhook'), record(1, 'linepay_confirm_unknown')]);
        expect(sorted.map(item => item.id)).toEqual([3, 1, 4, 5, 2]);
        expect(sorted[0]).toMatchObject({ failedAt: '2026-12-29T03:00:00Z', info: { kind: 'payment', label: '信用卡重複付款' } });
    });

    it('一筆都不會漏掉（含看不懂的分類與怪值）', () => {
        const records = HOSTILE_VALUES.map((context, id) => ({ id, context, payload: context }));
        expect(sortFailures(records).map(item => item.id).sort((a, b) => a - b)).toEqual(records.map(item => item.id));
        expect(sortFailures([null, undefined, 'x'])).toHaveLength(3);
        for (const value of [null, undefined, {}, 'x']) expect(sortFailures(value)).toEqual([]);
    });

    it('全部清除前，有金流或物流異常就要提醒', () => {
        expect(clearFailuresConfirmText(sortFailures([record(1, 'webhook'), record(2, 'inquiry')]))).toBe('確定要清除這 2 筆紀錄嗎？（清除後無法復原）');
        const text = clearFailuresConfirmText(sortFailures([record(1, 'webhook'), record(2, 'ecpay_unknown_order'), record(3, 'logistics_create_failed')]));
        expect(text).toContain('這 3 筆紀錄');
        expect(text).toContain('其中 2 筆是金流或物流異常');
        expect(text).not.toContain('再付一次');
    });

    it('刪除會放行重新付款的紀錄之前，要先提醒確認那筆刷卡沒有收款', () => {
        const confirmTextOf = context => deleteFailureConfirmText(sortFailures([record(1, context)])[0]);
        for (const context of HOLDING_CONTEXTS) {
            expect(confirmTextOf(context), context).toContain('客人就能在該訂單再付一次');
            expect(clearFailuresConfirmText(sortFailures([record(1, 'webhook'), record(2, context)])), context).toContain('客人就能在該訂單再付一次');
        }
        for (const context of ['webhook', 'ecpay_duplicate_payment', 'linepay_confirm_unknown', 'ecpay_paid_not_recorded_alert']) {
            expect(confirmTextOf(context), context).toBe('確定已經處理完成，要刪除這筆紀錄嗎？');
        }
        for (const value of [undefined, null, {}, 'x']) expect(typeof deleteFailureConfirmText(value)).toBe('string');
    });
});

// ─── 後台登入 ─────────────────────────────────────────────────────────────────

describe('loginErrorMessage：登入失敗訊息不洩漏帳號是否存在', () => {
    const authError = (status, code, message) => Object.assign(new Error(message), { status, code, name: 'AuthApiError' });

    it('帳號不存在、密碼錯誤、信箱未驗證、帳號停用，全部是同一句話', () => {
        const messages = [
            authError(400, 'invalid_credentials', 'Invalid login credentials'),
            authError(400, 'email_not_confirmed', 'Email not confirmed'),
            authError(400, 'user_banned', 'User is banned'),
            authError(422, 'validation_failed', 'missing email or phone'),
            authError(401, 'no_authorization', 'x'),
            authError(403, 'user_banned', 'x'),
        ].map(loginErrorMessage);
        expect(new Set(messages).size).toBe(1);
        expect(messages[0]).toBe('登入失敗，請確認帳號與密碼是否正確。');
    });

    it('不顯示 Supabase 的原始訊息', () => {
        const text = loginErrorMessage(authError(400, 'email_not_confirmed', 'Email not confirmed'));
        expect(text).not.toContain('Email');
        expect(text).not.toContain('confirmed');
    });

    it('嘗試次數過多', () => {
        expect(loginErrorMessage(authError(429, 'over_request_rate_limit', 'Request rate limit reached'))).toBe('嘗試次數過多，請稍候幾分鐘再試。');
    });

    it('連線失敗或伺服器錯誤', () => {
        const expected = '目前無法連線到登入服務，請稍後再試。';
        expect(loginErrorMessage(authError(0, undefined, 'Failed to fetch'))).toBe(expected);
        expect(loginErrorMessage(authError(500, 'unexpected_failure', 'x'))).toBe(expected);
        expect(loginErrorMessage(new TypeError('Failed to fetch'))).toBe(expected);
        expect(loginErrorMessage(undefined)).toBe(expected);
        expect(loginErrorMessage({ status: '400' })).toBe(expected);
    });
});
