import { describe, expect, it } from 'vitest';
import { describeRenamedItems, findRenamedItem, toReadableItem } from '../lib/itemNames.js';

describe('findRenamedItem：訂單上的品名是不是實際計價的那個商品', () => {
    it('付便宜商品的錢、品名寫成昂貴的商品 → 找得出來', () => {
        expect(findRenamedItem({ productId: 'coaster', productName: '客製化大型燈箱' }, '木質杯墊'))
            .toEqual({ stated: '客製化大型燈箱', actual: '木質杯墊' });
    });

    it.each([
        ['完全相同', '木質杯墊', '木質杯墊'],
        ['前後空白、換行不同', ' 木質杯墊\n', '木質杯墊'],
        ['中間的空白數量不同', '木質  杯墊', '木質 杯墊'],
        ['夾了看不見的字元', '\u200b木質杯墊\u200b', '木質杯墊'],
    ])('%s → 視為相同', (_name, stated, actual) => {
        expect(findRenamedItem({ productName: stated }, actual)).toBeNull();
    });

    it.each([['沒有寫', undefined], ['null', null], ['空字串', '']])('訂單的品名%s → 不比對（畫面會改顯示商品編號）', (_name, productName) => {
        expect(findRenamedItem({ productId: 'coaster', productName }, '木質杯墊')).toBeNull();
    });

    it.each([['沒有名稱', undefined], ['null', null], ['空白', '  '], ['不是文字', 5]])('商品資料%s → 無從比對', (_name, name) => {
        expect(findRenamedItem({ productName: '木質杯墊' }, name)).toBeNull();
    });

    it.each([['物件', { a: 1 }], ['陣列', ['木質杯墊']], ['數字', 5], ['只有看不見的字元', '\u200b\u200b']])(
        '訂單的品名是%s → 列為不同，而且一定是可以顯示的文字', (_name, productName) => {
            expect(findRenamedItem({ productName }, '木質杯墊')).toEqual({ stated: '（無法顯示的名稱）', actual: '木質杯墊' });
        });

    it('過長的名稱截到 60 個字，表情符號不會被切成兩半（資料庫存不進半個字）', () => {
        const { stated } = findRenamedItem({ productName: '😀'.repeat(100) }, '木質杯墊');
        expect(Array.from(stated)).toHaveLength(60);
        expect(stated.isWellFormed()).toBe(true);
    });

    it('換行與控制字元不會進到通知文字裡（避免偽造出另一段訊息）', () => {
        expect(findRenamedItem({ productName: '燈箱\n\n✅ 已核對\u0007' }, '木質杯墊').stated).toBe('燈箱 ✅ 已核對');
    });

    it.each([null, undefined, 'x', 5])('品項是 %j 也不會丟例外', (item) => {
        expect(findRenamedItem(item, '木質杯墊')).toBeNull();
    });
});

describe('toReadableItem：通知信上的品項', () => {
    const product = {
        name: '木質鑰匙圈',
        fields: [
            { name: 'siding', options: [{ value: 'single', label: '單面雕刻' }, { value: 'double', label: '雙面雕刻' }] },
            { name: 'textFront', type: 'text' },
        ],
    };

    it('選項代碼換成名稱，文字、數量與檔案維持原樣，品名採用商品資料的名稱', () => {
        const item = { productId: 'k1', productName: '舊名稱', siding: 'double', textFront: 'single', quantity: 2, photo_filename: 'a.png' };
        expect(toReadableItem(item, product)).toEqual({ ...item, siding: '雙面雕刻', productName: '木質鑰匙圈' });
        expect(item.siding).toBe('double'); // 不改動原本的訂單內容
    });

    it.each([
        ['沒有這個選項', { siding: 'triple' }, product, { siding: 'triple', productName: '木質鑰匙圈' }],
        ['商品沒有名稱', { productName: '原本的品名' }, { fields: [] }, { productName: '原本的品名' }],
        ['欄位設定是空的', { siding: 'single' }, { name: 'A', fields: null }, { siding: 'single', productName: 'A' }],
        ['欄位設定裡有怪值', { siding: 'single' }, { name: 'A', fields: [null, { name: 'siding', options: 'x' }] }, { siding: 'single', productName: 'A' }],
        ['選項沒有名稱', { siding: 'single' }, { fields: [{ name: 'siding', options: [null, { value: 'single' }] }] }, { siding: 'single' }],
    ])('%s → 照原本的內容顯示', (_name, item, source, expected) => {
        expect(toReadableItem(item, source)).toEqual(expected);
    });

    it.each([[undefined], [null]])('找不到商品（%s）→ 原樣回傳，品項是怪值也不會丟例外', (missing) => {
        const item = { productId: 'x', siding: 'single' };
        expect(toReadableItem(item, missing)).toBe(item);
        expect(toReadableItem(null, missing)).toBeNull();
    });
});

describe('describeRenamedItems：給店主看的說明', () => {
    const entry = n => ({ stated: `訂單名稱${n}`, actual: `商品名稱${n}` });

    it('寫出訂單上的名稱與實際計價的商品', () => {
        expect(describeRenamedItems([entry(1)])).toBe('訂單寫「訂單名稱1」，實際計價的商品是「商品名稱1」。');
        expect(describeRenamedItems([entry(1), entry(2)])).toContain('；訂單寫「訂單名稱2」');
    });

    it('太多項時只列前 3 項，並說明還有幾項', () => {
        const text = describeRenamedItems([1, 2, 3, 4, 5].map(entry));
        expect(text).toContain('訂單名稱3');
        expect(text).not.toContain('訂單名稱4');
        expect(text).toContain('另有 2 項');
    });

    it.each([[null], [undefined], ['x'], [[null]], [[{ stated: { a: 1 } }]], [{}]])('怪值 %j 也不會丟例外（後台會拿資料庫裡的內容來顯示）', (items) => {
        expect(typeof describeRenamedItems(items)).toBe('string');
    });
});
