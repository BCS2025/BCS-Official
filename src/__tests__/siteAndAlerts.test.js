/**
 * 金流後端共用的兩個小模組：
 *   api/_lib/site.js    付款導回／通知要用的網站網址
 *   api/_lib/alerts.js  異常紀錄與店主告警
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase } from './helpers/fakeSupabase.js';

vi.mock('../../api/_lib/linepay.js', () => ({ notifyGASServer: vi.fn(async () => ({ ok: true })) }));

import { getSiteBase, isProductionDeploy } from '../../api/_lib/site.js';
import { clearProblems, hasProblemRecord, isGenuineAlert, recordProblem, reportRenamedItems } from '../../api/_lib/alerts.js';
import { notifyGASServer } from '../../api/_lib/linepay.js';

beforeEach(() => {
    vi.clearAllMocks();
    notifyGASServer.mockResolvedValue({ ok: true });
    vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe('getSiteBase：付款導回網址不可由外人決定', () => {
    const request = headers => ({ headers });

    it.each([
        ['一般請求', { host: 'www.bcs.tw' }],
        ['沒有 www', { host: 'bcs.tw' }],
        ['偽造 Host', { host: 'evil.example' }],
        ['偽造 X-Forwarded-Host', { host: 'www.bcs.tw', 'x-forwarded-host': 'evil.example' }],
        ['偽造通訊協定', { host: 'www.bcs.tw', 'x-forwarded-proto': 'http' }],
        ['沒有任何標頭', {}],
    ])('正式站：%s → 一律是 https://www.bcs.tw', (_name, headers) => {
        vi.stubEnv('VERCEL_ENV', 'production');
        expect(getSiteBase(request(headers))).toBe('https://www.bcs.tw');
    });

    it('Preview／本機：跟著當次的網址，只取通訊協定與主機', () => {
        vi.stubEnv('VERCEL_ENV', 'preview');
        expect(getSiteBase(request({ host: 'my-branch.vercel.app', 'x-forwarded-proto': 'https' }))).toBe('https://my-branch.vercel.app');
        expect(getSiteBase(request({ host: 'localhost:3000', 'x-forwarded-proto': 'http' }))).toBe('http://localhost:3000');
        expect(getSiteBase(request({ host: 'user:pw@a.example/path?x=1#y', 'x-forwarded-proto': 'https' }))).toBe('https://a.example');
    });

    it.each([
        ['javascript 網址', { host: 'a.example', 'x-forwarded-proto': 'javascript' }],
        ['不是網址', { host: 'a b', 'x-forwarded-proto': 'https' }],
    ])('Preview／本機：%s → 丟出錯誤，不產生奇怪的導回網址', (_name, headers) => {
        vi.stubEnv('VERCEL_ENV', 'preview');
        expect(() => getSiteBase(request(headers))).toThrow();
    });

    it('只有 VERCEL_ENV=production 才算正式站', () => {
        for (const [value, expected] of [['production', true], ['preview', false], ['development', false], ['', false], ['PRODUCTION', false]]) {
            vi.stubEnv('VERCEL_ENV', value);
            expect(isProductionDeploy()).toBe(expected);
        }
    });
});

describe('recordProblem：金流異常的紀錄與告警', () => {
    const context = 'ecpay_duplicate_payment';
    const payload = { orderId: 'ORD-123456', merchantTradeNo: 'BC123456MJQK8A5C0F1E', amount: 560 };
    const rows = db => db.tables.notification_failures;

    it('寫入紀錄並通知店主；內容原樣保存', async () => {
        const db = createFakeSupabase({ tables: { notification_failures: [] } });
        expect(await recordProblem(db, context, payload, '⚠️ 重複付款')).toEqual({ recorded: true, delivered: true });
        expect(rows(db)).toHaveLength(1);
        expect(rows(db)[0]).toMatchObject({ context, payload });
        expect(Date.parse(rows(db)[0].failed_at)).toBeLessThanOrEqual(Date.now());
        const { alertToken } = rows(db)[0].payload;
        expect(notifyGASServer).toHaveBeenCalledExactlyOnceWith({ type: 'system_alert', message: '⚠️ 重複付款', alertToken }, `${context}_alert`);
    });

    it('沒有告警文字時只寫紀錄', async () => {
        const db = createFakeSupabase({ tables: { notification_failures: [] } });
        expect(await recordProblem(db, context, payload)).toEqual({ recorded: true, delivered: true });
        expect(notifyGASServer).not.toHaveBeenCalled();
    });

    it('同一件事只通知一次；別的事或別種異常照常通知', async () => {
        const db = createFakeSupabase({ tables: { notification_failures: [] } });
        const report = (ctx, body) => recordProblem(db, ctx, body, '⚠️', { dedupeKey: 'merchantTradeNo' });
        await report(context, payload);
        expect(await report(context, payload)).toEqual({ recorded: false, delivered: true });
        expect(await report(context, { ...payload, merchantTradeNo: 'BC123456MJQK8A5C0F1F' })).toMatchObject({ recorded: true });
        expect(await report('ecpay_amount_mismatch', payload)).toMatchObject({ recorded: true });
        expect(await report(context, { orderId: 'ORD-1' })).toMatchObject({ recorded: true }); // 沒有識別值就無法判斷重複
        expect(rows(db)).toHaveLength(4);
        expect(notifyGASServer).toHaveBeenCalledTimes(4);
    });

    it('查不到先前的紀錄時照常通知：寧可重複，也不要漏掉', async () => {
        const db = createFakeSupabase({ tables: { notification_failures: [{ id: 'x', context, payload }] } });
        db.failNext('notification_failures', 'select');
        expect(await recordProblem(db, context, payload, '⚠️', { dedupeKey: 'merchantTradeNo' })).toEqual({ recorded: true, delivered: true });
    });

    it.each([
        ['資料庫寫不進去、告警有送到', true, { ok: true }, true],
        ['資料庫有寫入、告警沒送到', false, { ok: false, reason: 'timeout' }, true],
        ['兩者都失敗', true, { ok: false, reason: 'timeout' }, false],
    ])('%s → delivered = %s', async (_name, databaseDown, reply, delivered) => {
        const db = createFakeSupabase({ tables: { notification_failures: [] } });
        if (databaseDown) db.failNext('notification_failures', 'insert');
        notifyGASServer.mockResolvedValue(reply);
        expect(await recordProblem(db, context, payload, '⚠️')).toEqual({ recorded: true, delivered });
    });

    it('重複發生時可以只更新時間：不另外記錄、不重複通知；更新失敗也不影響付款處理', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 30, 1) });
        const db = createFakeSupabase({ tables: { notification_failures: [] } });
        const again = () => recordProblem(db, context, payload, '⚠️', { dedupeKey: 'merchantTradeNo', refresh: true });
        await again();
        vi.setSystemTime(Date.UTC(2026, 11, 30, 2));
        expect(await again()).toEqual({ recorded: false, delivered: true });
        expect(rows(db)).toHaveLength(1);
        expect(rows(db)[0].failed_at).toBe('2026-12-30T02:00:00.000Z');
        expect(notifyGASServer).toHaveBeenCalledTimes(1);

        db.failNext('notification_failures', 'update');
        expect(await again()).toEqual({ recorded: false, delivered: true });
    });

    it('訂單列 id 就是訂單憑證：只存進資料庫，不寫進伺服器的執行紀錄', async () => {
        const db = createFakeSupabase({ tables: { notification_failures: [] } });
        const rowId = '11111111-2222-4333-8444-555555555555';
        await recordProblem(db, context, { ...payload, rowId }, '⚠️');
        expect(rows(db)[0].payload.rowId).toBe(rowId);
        const logged = JSON.stringify(console.error.mock.calls);
        expect(logged).toContain('ORD-123456');
        expect(logged).not.toContain(rowId);
        expect(logged).not.toContain(rows(db)[0].payload.alertToken);
    });

    it('提醒附上隨機碼，通知腳本才能回官網確認；每一則都不同', async () => {
        const db = createFakeSupabase({ tables: { notification_failures: [] } });
        await recordProblem(db, context, payload, '⚠️');
        await recordProblem(db, context, payload, '⚠️');
        const tokens = notifyGASServer.mock.calls.map(([body]) => body.alertToken);
        expect(rows(db).map(row => row.payload.alertToken)).toEqual(tokens);
        expect(new Set(tokens).size).toBe(2);
        for (const token of tokens) {
            expect(token).toMatch(/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
            expect(await isGenuineAlert(db, token)).toBe(true);
        }
    });

    it('紀錄沒寫進資料庫：提醒照送，但不附隨機碼（附了也查不到）', async () => {
        const db = createFakeSupabase({ tables: { notification_failures: [] } });
        db.failNext('notification_failures', 'insert');
        await recordProblem(db, context, payload, '⚠️');
        expect(notifyGASServer).toHaveBeenCalledExactlyOnceWith({ type: 'system_alert', message: '⚠️' }, `${context}_alert`);
    });

    it('資料庫與通知都丟出例外時也不會往外丟（不可影響付款處理）', async () => {
        const broken = { from: () => { throw new Error('client is broken'); } };
        notifyGASServer.mockRejectedValue(new Error('gas is broken'));
        expect(await recordProblem(broken, context, payload, '⚠️', { dedupeKey: 'merchantTradeNo' })).toEqual({ recorded: true, delivered: false });
    });
});

describe('isGenuineAlert：通知腳本回來確認提醒是不是官網送的', () => {
    const NOW = Date.UTC(2026, 11, 30, 4);
    const alert = (context, alertToken, minutesAgo = 0) => ({
        context, payload: { alertToken }, failed_at: new Date(NOW - minutesAgo * 60000).toISOString(),
    });

    it('只認後端寫入的分類、最近 10 分鐘內的紀錄', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now: NOW });
        const db = createFakeSupabase({ tables: { notification_failures: [
            alert('ecpay_duplicate_payment', 'A'), alert('linepay_order_exists', 'B', 9), alert('payment_item_mismatch', 'C'),
            alert('logistics_not_created', 'D'), alert('ecpay_duplicate_payment', 'OLD', 11),
            alert('webhook', 'E'), alert('my_ecpay_', 'F'), alert('', 'G'), // 前台任何人都能寫入的分類
        ] } });
        for (const token of ['A', 'B', 'C', 'D']) expect(await isGenuineAlert(db, token), token).toBe(true);
        for (const token of ['OLD', 'E', 'F', 'G', 'nope']) expect(await isGenuineAlert(db, token), token).toBe(false);
    });

    it('讀取失敗要讓呼叫端知道，不可當成假的或真的', async () => {
        const db = createFakeSupabase({ tables: { notification_failures: [] } });
        db.failNext('notification_failures', 'select', { message: 'down' });
        await expect(isGenuineAlert(db, 'A')).rejects.toMatchObject({ message: 'down' });
    });
});

describe('clearProblems：事情已經有結果', () => {
    const record = (id, context, merchantTradeNo) => ({ id, context, payload: { merchantTradeNo } });

    it('只刪除指定種類、指定識別值的紀錄', async () => {
        const db = createFakeSupabase({ tables: { notification_failures: [
            record(1, 'a', 'T1'), record(2, 'b', 'T1'), record(3, 'c', 'T1'), record(4, 'a', 'T2'),
        ] } });
        await clearProblems(db, ['a', 'b'], 'merchantTradeNo', 'T1');
        expect(db.tables.notification_failures.map(row => row.id)).toEqual([3, 4]);
    });

    it('資料庫錯誤要讓呼叫端知道', async () => {
        const db = createFakeSupabase({ tables: { notification_failures: [] } });
        db.failNext('notification_failures', 'delete', { message: 'down' });
        await expect(clearProblems(db, ['a'], 'merchantTradeNo', 'T1')).rejects.toMatchObject({ message: 'down' });
    });
});

describe('reportRenamedItems：品名和實際計價的商品不同', () => {
    const order = { id: '11111111-2222-4333-8444-555555555555', order_id: 'ORD-123456', payment_method: 'credit_card', total_amount: 560 };
    const items = [{ stated: '客製化大型燈箱', actual: '木質杯墊' }];

    it.each([[undefined], [null], [[]]])('沒有不同（%j）→ 不記錄、不通知', async (none) => {
        const db = createFakeSupabase({ tables: { notification_failures: [] } });
        await reportRenamedItems(db, order, none);
        expect(db.tables.notification_failures).toEqual([]);
        expect(notifyGASServer).not.toHaveBeenCalled();
    });

    it('記錄並通知店主兩個名稱；同一張訂單只通知一次', async () => {
        const db = createFakeSupabase({ tables: { notification_failures: [] } });
        await reportRenamedItems(db, order, items);
        await reportRenamedItems(db, order, items);
        expect(db.tables.notification_failures).toHaveLength(1);
        expect(db.tables.notification_failures[0]).toMatchObject({ context: 'payment_item_mismatch', payload: { orderId: 'ORD-123456', rowId: order.id, items } });
        expect(notifyGASServer).toHaveBeenCalledTimes(1);
        const [{ message }] = notifyGASServer.mock.calls[0];
        expect(message).toContain('客製化大型燈箱');
        expect(message).toContain('木質杯墊');
        expect(message).toContain('請勿照訂單上的品名出貨');
    });

    it('項目很多時只保存前 20 項', async () => {
        const db = createFakeSupabase({ tables: { notification_failures: [] } });
        await reportRenamedItems(db, order, Array.from({ length: 300 }, () => items[0]));
        expect(db.tables.notification_failures[0].payload.items).toHaveLength(20);
    });
});

describe('hasProblemRecord', () => {
    const row = (failedAt, value = 'T1') => ({ id: `${failedAt}-${value}`, context: 'c', payload: { key: value }, failed_at: failedAt });

    it('比對種類與識別值；可以只看最近一段時間', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 29, 12) });
        const db = createFakeSupabase({ tables: { notification_failures: [row('2026-12-29T10:00:00.000Z')] } });
        expect(await hasProblemRecord(db, 'c', 'key', 'T1')).toBe(true);
        expect(await hasProblemRecord(db, 'c', 'key', 'T2')).toBe(false);
        expect(await hasProblemRecord(db, 'other', 'key', 'T1')).toBe(false);
        expect(await hasProblemRecord(db, 'c', 'key', 'T1', { withinMs: 60 * 60 * 1000 })).toBe(false);
        expect(await hasProblemRecord(db, 'c', 'key', 'T1', { withinMs: 3 * 60 * 60 * 1000 })).toBe(true);
    });

    it('資料庫錯誤要讓呼叫端知道', async () => {
        const db = createFakeSupabase({ tables: { notification_failures: [] } });
        db.failNext('notification_failures', 'select', { message: 'down' });
        await expect(hasProblemRecord(db, 'c', 'key', 'T1')).rejects.toMatchObject({ message: 'down' });
    });
});
