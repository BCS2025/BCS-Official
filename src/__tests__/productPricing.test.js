/**
 * 商品計價規則的選擇（src/lib/productPricing.js）。
 * 前台顯示的價格與伺服器付款前的核對共用這份程式；整段流程的一致性見 orderAmount.test.js。
 */
import { describe, expect, it, vi } from 'vitest';
import { findInvalidPricedOption, getBasePrice, getFieldDefault, getPriceCalculator, isOfferedOption } from '../lib/productPricing.js';
import { calculateKeychainPrice } from '../lib/pricing.js';

const options = (...values) => values.map(value => ({ value, label: `選項 ${value}` }));
const select = (name, values, extra) => ({ name, type: 'select', options: options(...values), ...extra });
const variant = (modifiers, fields) => ({ price: 500, config_schema: fields, pricing_logic: { type: 'variant', modifiers } });

describe('getBasePrice：基本售價', () => {
    it.each([
        ['只有原價', { price: 500 }, 500],
        ['有特價用特價', { price: 500, sale_price: 350 }, 350],
        ['特價是 0 或沒填 → 用原價', { price: 500, sale_price: 0 }, 500],
        ['特價是 null', { price: 500, sale_price: null }, 500],
        ['數字字串', { price: '500', sale_price: '350' }, 350],
        ['有小數時捨去（新台幣沒有小數）', { price: 599.9 }, 599],
        ['沒有價格', {}, 0],
        ['沒有商品', null, 0],
    ])('%s', (_name, product, expected) => {
        expect(getBasePrice(product)).toBe(expected);
    });
});

describe('getPriceCalculator：選擇計價方式', () => {
    const schema = [select('size', ['S', 'L'])];
    const legacy = { calculatePrice: vi.fn((_config, qty) => 7 * qty) };

    it('後台設定為鑰匙圈計價', () => {
        const calculate = getPriceCalculator({ price: 1, config_schema: schema, pricing_logic: { type: 'keychain' } }, legacy);
        expect(calculate({ siding: 'double' }, 1)).toBe(150);
        expect(calculate({ siding: 'single' }, 50)).toBe(2500);
    });

    it('後台設定為款式加價：以特價為基礎再加價', () => {
        const calculate = getPriceCalculator({
            price: 500, sale_price: 400, config_schema: schema, pricing_logic: { type: 'variant', modifiers: { size: { L: 200 } } },
        }, legacy);
        expect(calculate({ size: 'S' }, 2)).toBe(800);
        expect(calculate({ size: 'L' }, 2)).toBe(1200);
    });

    it.each([
        ['沒有設定計價規則', { price: 500, config_schema: schema, pricing_logic: {} }],
        ['計價規則是 null', { price: 500, config_schema: schema, pricing_logic: null }],
        ['沒有選項欄位（計價規則也不採用）', { price: 500, config_schema: [], pricing_logic: { type: 'keychain' } }],
        ['選項欄位不是陣列', { price: 500, config_schema: {}, pricing_logic: { type: 'keychain' } }],
    ])('%s → 有舊版設定就用舊版，否則單價 × 數量', (_name, product) => {
        expect(getPriceCalculator(product, legacy)({}, 3)).toBe(21);
        expect(getPriceCalculator(product)({}, 3)).toBe(1500);
        expect(getPriceCalculator(product, { fields: [] })({}, 3)).toBe(1500);
    });

    it('沒有數量時是 0 元，不是 NaN', () => {
        expect(getPriceCalculator({ price: 500 })({}, undefined)).toBe(0);
    });
});

describe('getFieldDefault：商品表單一開始的值', () => {
    it.each([
        ['有設定預設值', select('size', ['S', 'L'], { defaultValue: 'L' }), 'L'],
        ['下拉選單沒有預設值 → 第一個選項', select('size', ['S', 'L']), 'S'],
        ['下拉選單沒有選項', select('size', []), ''],
        ['文字欄位', { name: 'note', type: 'text' }, ''],
    ])('%s', (_name, field, expected) => {
        expect(getFieldDefault(field)).toBe(expected);
    });
});

describe('isOfferedOption：選的值是不是目前提供的選項', () => {
    const size = select('size', ['S', 'L'], { defaultValue: 'S' });

    it.each([
        ['選項裡有', size, 'L', true],
        ['選項已移除', size, 'XL', false],
        ['空白（欄位被清掉）', size, '', false],
        ['沒有這個欄位', size, undefined, false],
        ['數字與字串視為相同', select('light', [14, 20]), '14', true],
        ['沒有固定選項的欄位', { name: 'note', type: 'text' }, '任意文字', true],
        ['選項清單是空的', select('size', []), '任意', true],
        ['陣列', size, ['S'], false],
        ['找不到欄位設定', undefined, '任意', true],
    ])('%s', (_name, field, value, expected) => {
        expect(isOfferedOption(field, value)).toBe(expected);
    });
});

describe('findInvalidPricedOption：加價款式的值必須是真的選項', () => {
    const lamp = variant({ size: { L: 200 }, light: { 20: 300 }, color: { red: 0 } }, [
        select('size', ['S', 'L'], { defaultValue: 'S' }),
        select('light', [14, 20]),
        select('color', ['red', 'blue']),
        { name: 'note', type: 'text' },
    ]);

    it('全部都是正確的選項 → null；數字與字串視為相同', () => {
        expect(findInvalidPricedOption(lamp, { size: 'L', light: '20', color: 'red' })).toBeNull();
        expect(findInvalidPricedOption(lamp, { size: 'S', light: 14, color: 'blue' })).toBeNull();
    });

    it.each([
        [{ size: 'XL', light: 14 }, 'size'],
        [{ size: 'l', light: 14 }, 'size'],
        [{ light: 14 }, 'size'],
        [{ size: 'S', light: 99 }, 'light'],
        [{ size: 'S' }, 'light'],
        [{ size: '__proto__', light: 14 }, 'size'],
        [null, 'size'],
    ])('%j → 指出有問題的欄位 %s', (config, field) => {
        // 表單會自動帶入預設值，正常購買不會出現空白；空白代表欄位被人刪掉了
        expect(findInvalidPricedOption(lamp, config)).toBe(field);
    });

    it.each([
        ['陣列（轉成文字後看起來像有效的選項）', ['L']],
        ['巢狀陣列', [['L']]],
        ['物件', { toString: 1 }],
        ['空物件', {}],
    ])('值不是單純的文字或數字：%s → 不接受，也不丟例外', (_name, value) => {
        expect(findInvalidPricedOption(lamp, { size: value, light: 14 })).toBe('size');
        const keychain = { price: 99, config_schema: [select('siding', ['single', 'double'])], pricing_logic: { type: 'keychain' } };
        expect(findInvalidPricedOption(keychain, { siding: value })).toBe('siding');
    });

    it('不影響價格的欄位不檢查（後台改了顏色選項，不該讓已成立的訂單無法付款）', () => {
        expect(findInvalidPricedOption(lamp, { size: 'S', light: 14, color: 'purple', note: '任意文字' })).toBeNull();
    });

    it('表單的預設值不在選項清單裡（後台設定不一致）→ 接受客人沒有動過的值', () => {
        const odd = variant({ size: { L: 200 } }, [select('size', ['S', 'L'], { defaultValue: '標準' })]);
        expect(findInvalidPricedOption(odd, { size: '標準' })).toBeNull();
        expect(findInvalidPricedOption(odd, { size: '其他' })).toBe('size');

        // 有選項、但不是下拉選單的欄位：表單一開始是空白，客人可能真的沒有填
        const freeText = variant({ size: { L: 200 } }, [{ name: 'size', type: 'text', options: options('S', 'L') }]);
        expect(findInvalidPricedOption(freeText, {})).toBeNull();
    });

    it.each([
        ['加價欄位沒有固定選項', variant({ note: { VIP: 100 } }, [{ name: 'note', type: 'text' }]), { note: '隨便寫' }],
        ['加價規則的欄位不存在', variant({ ghost: { a: 1 } }, [select('size', ['S'])]), {}],
        ['加價規則是空的', variant({}, [select('size', ['S'])]), { size: '?' }],
        ['加價規則內容不是物件', variant({ size: null, light: 5 }, [select('size', ['S'])]), { size: '?' }],
        ['選項欄位清單夾雜 null', variant({ size: { L: 1 } }, [null, select('size', ['L'])]), { size: 'L' }],
        ['沒有任何設定', { price: 100 }, { size: '?' }],
    ])('%s → 不誤擋、也不丟例外', (_name, product, config) => {
        expect(findInvalidPricedOption(product, config)).toBeNull();
    });

    it('鑰匙圈（後台設定與舊版設定）都檢查雕刻面數', () => {
        const fields = [select('siding', ['single', 'double']), select('font', ['kai'])];
        const byDatabase = { price: 99, config_schema: fields, pricing_logic: { type: 'keychain' } };
        const legacy = { fields, calculatePrice: calculateKeychainPrice };
        for (const [product, staticConfig] of [[byDatabase], [{ price: 99 }, legacy]]) {
            expect(findInvalidPricedOption(product, { siding: 'double', font: '不存在的字體' }, staticConfig)).toBeNull();
            expect(findInvalidPricedOption(product, { siding: 'Double' }, staticConfig)).toBe('siding');
        }
    });

    it('舊版的單一價格商品沒有加價款式 → 不檢查', () => {
        const legacy = { fields: [select('lightBase', ['warm'])], calculatePrice: (_config, qty) => 590 * qty };
        expect(findInvalidPricedOption({ price: 590 }, { lightBase: '?' }, legacy)).toBeNull();
    });
});
