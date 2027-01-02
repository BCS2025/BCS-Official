import { describe, it, expect } from 'vitest';
import {
    appendNote,
    cardRefundNote,
    linePayRefundNote,
    listRecordedRefunds,
    sumRecordedCardRefunds,
} from '../lib/orderNotes.js';

const operator = 'admin@bcs.tw';
const card = (amount, isFull, wasPartial) => cardRefundNote({ operator, amount, isFull, wasPartial });
const linePay = (amount, isFull) => linePayRefundNote({ operator, amount, isFull });

// 通知腳本靠這份清單核對退款金額：寫入與讀出的格式只要有一邊改了，客人就收不到退款通知
describe('備註裡的退款紀錄', () => {
    it.each([
        ['信用卡全額退款', card(560, true), [560]],
        ['信用卡部分退款', card(100, false), [100]],
        ['信用卡分次退完的最後一次', card(460, true, true), [460]],
        ['LINE Pay 全額退款', linePay(560, true), [560]],
        ['LINE Pay 部分退款', linePay(100, false), [100]],
        ['七位數以上的金額', card(45000000, true), [45000000]],
    ])('%s：寫進備註後讀得出金額', (_name, line, expected) => {
        expect(listRecordedRefunds(line)).toEqual(expected);
        expect(listRecordedRefunds(appendNote('客人來電', line))).toEqual(expected);
    });

    it('依先後順序列出每一次，金額相同也各算一次', () => {
        const notes = [card(100, false), '店主：已通知客人', card(100, false), card(360, true, true)].reduce(appendNote, '');
        expect(listRecordedRefunds(notes)).toEqual([100, 100, 360]);
    });

    it.each([
        ['沒有備註', null], ['沒有備註（undefined）', undefined], ['空白', ''], ['一般備註', '客人要求退款 $500，尚未處理'],
        ['LINE Pay 的結果說明', '✅ LINE Pay 退款完成（退款交易編號 2026123000999999999）\n⚠️ LINE Pay 退款失敗（代碼 1163），訂單狀態已還原'],
        ['金額長得不合理', '由 x 記錄信用卡全額退款 $12345678901'],
    ])('%s → 沒有退款紀錄', (_name, notes) => {
        expect(listRecordedRefunds(notes)).toEqual([]);
    });

    it('累計上限只加總信用卡的部分退款', () => {
        const notes = [card(100, false), card(50, false), linePay(70, false)].reduce(appendNote, '客人來電');
        expect(sumRecordedCardRefunds(notes)).toBe(150);
        expect(sumRecordedCardRefunds(null)).toBe(0);
    });
});
