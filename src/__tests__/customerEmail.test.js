import fs from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { isCustomerEmail } from '../lib/customerEmail.js';

/** 通知腳本使用的規則，直接從原始碼取出 */
const script = fs.readFileSync(new URL('../../google_script_v2.js', import.meta.url), 'utf8');
const rule = /^const CUSTOMER_EMAIL_FORMAT = .+;$/m.exec(script)[0];
const max = /^const CUSTOMER_EMAIL_MAX = \d+;$/m.exec(script)[0];
const normalize = /^function normalizeCustomerEmail\(value\) \{[\s\S]*?^\}$/m.exec(script)[0];
const acceptedByScript = vm.runInNewContext(`${rule}\n${max}\n${normalize}\nvalue => normalizeCustomerEmail(value) !== ''`);

const long = length => `${'a'.repeat(length - '@example.com'.length)}@example.com`;

describe('收件信箱：結帳頁與通知腳本的規則相同', () => {
    it.each([
        ['一般信箱', 'customer@example.com', true],
        ['加號與點', 'first.last+shop@mail.example.com.tw', true],
        ['撇號', "o'brien@example.com", true],
        ['254 個字元', long(254), true],
        ['超過 254 個字元', long(255), false],
        ['自動填入多出來的逗號', 'customer@example.com,', false],
        ['結尾分號', 'customer@example.com;', false],
        ['兩個信箱', 'a@example.com,b@example.com', false],
        ['姓名與角括號', 'Wang <customer@example.com>', false],
        ['只有角括號', '<customer@example.com>', false],
        ['括號', 'customer(1)@example.com', false],
        ['冒號', 'mailto:customer@example.com', false],
        ['引號', '"customer"@example.com', false],
        ['反斜線', 'cust\\omer@example.com', false],
        ['中間有空白', 'cus tomer@example.com', false],
        ['沒有網域', 'customer@', false],
        ['網域沒有點', 'customer@example', false],
        ['兩個 @', 'a@b@example.com', false],
        ['空白', '', false],
    ])('%s', (_name, email, expected) => {
        expect(isCustomerEmail(email)).toBe(expected);
        expect(acceptedByScript(email)).toBe(expected);
    });

    it('前後多餘的空白由結帳頁擋下（腳本會自動去掉）', () => {
        expect(isCustomerEmail(' customer@example.com')).toBe(false);
        expect(isCustomerEmail('customer@example.com ')).toBe(false);
    });

    it.each([[undefined], [null], [123], [{}], [['customer@example.com']]])('不是文字：%j', (value) => {
        expect(isCustomerEmail(value)).toBe(false);
    });
});
