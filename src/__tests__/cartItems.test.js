import { describe, expect, it } from 'vitest';
import { findItemIssues, mergeStoredCart, parseStoredCart, repairItem } from '../lib/cartItems.js';

const lamp = {
    id: 'lamp',
    fields: [
        { name: 'size', label: '尺寸', type: 'select', options: [{ value: 'S', label: '小' }, { value: 'L', label: '大' }], defaultValue: 'L' },
        { name: 'engrave', label: '刻字', type: 'select', options: [{ value: 'yes', label: '要' }, { value: 'no', label: '不要' }], condition: config => config.size === 'L' },
        { name: 'text', label: '文字', type: 'text' },
        { name: 'photo', label: '圖檔', type: 'file' },
    ],
};
const item = (fields = {}) => ({
    _id: '1', productId: 'lamp', productName: '壁燈', quantity: 1, price: 500,
    size: 'S', engrave: 'yes', text: '', photo: null, ...fields,
});
const file = () => new File(['x'], 'photo.png', { type: 'image/png' });
const stored = cart => parseStoredCart(JSON.stringify(cart));

describe('parseStoredCart：讀回存在瀏覽器裡的購物車', () => {
    it('讀回原本的內容', () => {
        expect(parseStoredCart(JSON.stringify([item()]))).toEqual([item()]);
    });

    it.each([
        ['還沒有購物車', null],
        ['空字串', ''],
        ['不是 JSON', '[{"a":'],
        ['null', 'null'],
        ['物件', '{"a":1}'],
        ['文字', '"cart"'],
    ])('%s → 空的購物車，不丟例外', (_name, text) => {
        expect(parseStoredCart(text)).toEqual([]);
    });

    it('夾雜不是品項的內容時，只留下品項', () => {
        expect(parseStoredCart(JSON.stringify([null, 1, 'x', [], item()]))).toEqual([item()]);
    });
});

describe('mergeStoredCart：另一個分頁改了購物車', () => {
    it('另一個分頁已經結帳：這裡也清空，不會再送出一次', () => {
        expect(mergeStoredCart([item()], [])).toEqual([]);
    });

    it('另一個分頁加入商品：保留這個分頁已經選好的檔案', () => {
        const mine = item({ photo: file() });
        const added = item({ _id: '2', text: '新加入' });
        const merged = mergeStoredCart([mine], stored([mine, added]));
        expect(merged).toHaveLength(2);
        expect(merged[0]).toBe(mine);
        expect(merged[0].photo).toBeInstanceOf(File);
        expect(merged[1]).toEqual(added);
    });

    it('另一個分頁改了同一項商品：以那邊的為準', () => {
        const merged = mergeStoredCart([item()], stored([item({ quantity: 3, price: 1500 })]));
        expect(merged).toEqual([item({ quantity: 3, price: 1500 })]);
    });

    it('另一個分頁刪掉其中一項：只剩下其他商品，而且沿用原本的物件', () => {
        const [first, second] = [item(), item({ _id: '2' })];
        const merged = mergeStoredCart([first, second], stored([second]));
        expect(merged).toHaveLength(1);
        expect(merged[0]).toBe(second);
    });

    it('內容相同：回傳原本的陣列，不必重新渲染', () => {
        const cart = [item({ photo: file() }), item({ _id: '2' })];
        expect(mergeStoredCart(cart, stored(cart))).toBe(cart);
        const empty = [];
        expect(mergeStoredCart(empty, [])).toBe(empty);
    });

    it('同步之後再存一次，內容和另一個分頁寫入的完全相同 → 兩個分頁不會互相觸發', () => {
        const text = JSON.stringify([item({ quantity: '2' }), item({ _id: '2', photo: {} })]);
        const merged = mergeStoredCart([item({ photo: file() })], parseStoredCart(text));
        expect(JSON.stringify(merged)).toBe(text);
    });
});

describe('findItemIssues：需要客人重新選擇的地方', () => {
    it.each([
        ['沒有問題', {}, { options: [], files: [] }],
        ['選項已移除', { size: 'XL', engrave: 'yes' }, { options: ['尺寸'], files: [] }],
        ['選項是空白', { size: '' }, { options: ['尺寸'], files: [] }],
        ['沒有顯示在表單上的欄位不必理會', { size: 'S', engrave: '已移除' }, { options: [], files: [] }],
        ['有顯示的欄位才檢查', { size: 'L', engrave: '已移除' }, { options: ['刻字'], files: [] }],
        ['檔案只剩空殼', { photo: {} }, { options: [], files: ['圖檔'] }],
        ['已上傳的檔案是網址', { photo: 'https://example.test/a.png' }, { options: [], files: [] }],
        ['對稿檔只剩空殼（不在商品欄位裡）', { proofFile: {} }, { options: [], files: ['客製化檔案'] }],
        ['對稿檔稍後補上', { proofFile: null, proofFileLater: true }, { options: [], files: [] }],
        ['兩種問題都有', { size: 'XL', photo: {} }, { options: ['尺寸'], files: ['圖檔'] }],
    ])('%s', (_name, fields, expected) => {
        expect(findItemIssues(lamp, item(fields))).toEqual(expected);
    });

    it('還在這個分頁裡的檔案不算遺失', () => {
        expect(findItemIssues(lamp, item({ photo: file(), proofFile: file() }))).toEqual({ options: [], files: [] });
    });

    it('商品沒有任何欄位設定時不丟例外', () => {
        expect(findItemIssues({ id: 'x' }, { _id: '1', productId: 'x' })).toEqual({ options: [], files: [] });
    });
});

describe('repairItem：編輯品項時放進表單的內容', () => {
    it('失效的選項換成預設值，沒有預設值時用第一個選項；沒有顯示的欄位也一併整理', () => {
        expect(repairItem(lamp, item({ size: 'XL', engrave: '已移除' }))).toMatchObject({ size: 'L', engrave: 'yes' });
        expect(repairItem(lamp, item({ size: 'S', engrave: '已移除' }))).toMatchObject({ size: 'S', engrave: 'yes' });
    });

    it('遺失的檔案清空，表單才會要求重新選擇', () => {
        expect(repairItem(lamp, item({ photo: {}, proofFile: {} }))).toMatchObject({ photo: null, proofFile: null });
    });

    it('其他內容照舊，檔案沿用同一個物件，也不改動原本的品項', () => {
        const photo = file();
        const original = item({ size: 'XL', text: '生日快樂', photo });
        const repaired = repairItem(lamp, original);
        expect(repaired).toMatchObject({ _id: '1', quantity: 1, text: '生日快樂' });
        expect(repaired.photo).toBe(photo);
        expect(original.size).toBe('XL');
    });

    it('整理過的內容不會再被要求重新選擇', () => {
        const repaired = repairItem(lamp, item({ size: 'XL', engrave: ['yes'], photo: {}, proofFile: {} }));
        expect(findItemIssues(lamp, repaired)).toEqual({ options: [], files: [] });
    });
});
