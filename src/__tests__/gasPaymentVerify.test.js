import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createFakeResponse, createFakeSupabase } from './helpers/fakeSupabase.js';

vi.mock('../../api/_lib/linepay.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getSupabaseAdmin: vi.fn(),
    notifyGASServer: vi.fn(async () => ({ ok: true })),
    assertAdmin: vi.fn(),
}));
vi.mock('../../api/logistics/_lib/create-order-core.js', () => ({
    tryAutoCreateLogistics: vi.fn(async () => ({ ok: true })),
}));

import ecpayApi from '../../api/ecpay.js';
import statusWebhook from '../../api/logistics/status-webhook.js';
import { generateCheckMacValue } from '../../api/logistics/_lib/check-mac.js';
import { recordProblem } from '../../api/_lib/alerts.js';
import { assertAdmin, getSupabaseAdmin, notifyGASServer } from '../../api/_lib/linepay.js';
import { compactId, signFields } from '../../api/_lib/ecpay-payment.js';
import { buildOrderData } from '../lib/placeOrder.js';

// google_script_v2.js 是整份貼到 Google Apps Script 執行的腳本，webhook 是公開網址，任何人都能對它送通知。
// 這裡驗證：訂單、付款、退款、物流通知都要先向官網查證才寄信、內容採用官網的紀錄、信件不能被夾帶內容，
// 以及 LINE 或寄信額度用完時通知不會無聲消失。訂單確認信的匯款資訊與課程報名另見 gasOrderEmail.test.js。
const source = fs.readFileSync(fileURLToPath(new URL('../../google_script_v2.js', import.meta.url)), 'utf8');

const LINE_PUSH_URL = 'https://api.line.me/v2/bot/message/push';
const VERIFY_URL = 'https://bcs.tw/api/ecpay?action=verify';
const ORDER_ID = 'ORD-123456';
const RECEIPT = '887f6b32-ec2c-405d-9a5c-89ac65cf15e9';
const EMAIL = 'customer@example.com';
const PAY_URL = `https://bcs.tw/store/payment/result?orderId=${ORDER_ID}#receipt=${RECEIPT}`;

function httpResponse(status, body = '', headers = {}) {
    return {
        getResponseCode: () => status,
        getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)),
        getHeaders: () => headers,
    };
}

/** 官網查證 API 的回覆（欄位與 api/ecpay.js 的 verify 相同；檔案最後有一組測試直接接上真正的 API） */
function siteRecord(overrides = {}) {
    return {
        orderId: ORDER_ID,
        recipientVerified: true,
        customerName: '王小明',
        items: [{ productId: 'p1', productName: '壓克力燈', quantity: 2, price: 500 }],
        paymentMethod: 'credit_card',
        paymentStatus: 'paid',
        orderStatus: 'paid',
        paid: true,
        totalAmount: 560,
        refunds: [],
        transactionId: '2612290000000001',
        paidAt: '2026-12-29T04:00:00.000Z',
        test: false,
        logistics: null,
        ...overrides,
    };
}

/** 剛成立、還沒付款的訂單 */
const UNPAID = { paid: false, paymentStatus: 'pending', orderStatus: 'pending', transactionId: null, paidAt: null };

/** 官網紀錄裡的物流狀態 */
function shipment(overrides = {}) {
    return {
        subType: 'UNIMARTC2C',
        status: '2073',
        message: '包裹配達取件門市',
        statusAt: '2026-12-30T02:00:00.000Z',
        logisticsId: '1234567',
        shipmentNo: 'C998877661234',
        storeName: '永康勝華門市',
        storeAddress: '台南市永康區某路 1 號',
        ...overrides,
    };
}

/**
 * @param {object} [options]
 * @param {Function} [options.respond]  官網的回應：(url, options, 第幾次請求) => httpResponse
 * @param {Function} [options.line]     LINE 推播的回應；丟例外＝LINE 拒收
 * @param {number|null} [options.mailQuota]  當天剩餘的寄信額度；null＝查不到
 */
function loadGas({ respond, line = () => httpResponse(200, '{}'), mailQuota = 100, properties = {}, ownerEmail = 'owner@example.com' } = {}) {
    const mails = [];
    const linePushes = [];
    const requests = [];
    const waits = [];
    const consoleLines = [];
    const clock = { now: Date.parse('2026-12-30T02:10:00Z') };
    const quota = { left: mailQuota };
    const cache = new Map();
    const locks = { taken: 0, held: 0 };
    const props = { LINE_CHANNEL_ACCESS_TOKEN: 'line-token', LINE_USER_ID: 'admin', ...properties };
    const record = (...args) => consoleLines.push(args.map(String).join(' '));

    class ScriptDate extends Date {
        constructor(...args) { super(...(args.length ? args : [clock.now])); }
        static now() { return clock.now; }
    }

    const sandbox = {
        Date: ScriptDate,
        console: { log: record, warn: record, error: record },
        Logger: { log: record },
        PropertiesService: { getScriptProperties: () => ({ getProperty: key => props[key] ?? null }) },
        CacheService: { getScriptCache: () => ({ get: key => cache.get(key) ?? null, put: (key, value) => { cache.set(key, value); } }) },
        LockService: {
            getScriptLock: () => ({
                waitLock() { locks.taken += 1; locks.held += 1; },
                releaseLock() { locks.held -= 1; },
            }),
        },
        ContentService: { createTextOutput: text => ({ text }) },
        MailApp: {
            sendEmail(mail) {
                if (quota.left !== null) {
                    if (quota.left <= 0) throw new Error('Service invoked too many times for one day: email.');
                    quota.left -= 1;
                }
                mails.push(mail);
            },
            getRemainingDailyQuota() {
                if (quota.left === null) throw new Error('quota unavailable');
                return quota.left;
            },
        },
        Session: { getEffectiveUser: () => ({ getEmail: () => ownerEmail }) },
        Utilities: {
            formatDate: (date, zone, pattern) => `${date.toISOString()}|${zone}|${pattern}`,
            sleep: ms => waits.push(ms),
        },
        UrlFetchApp: {
            fetch(url, options) {
                if (url === LINE_PUSH_URL) {
                    const push = JSON.parse(options.payload);
                    const response = line(push, linePushes.length + 1);
                    linePushes.push(push);
                    return response;
                }
                requests.push({ url, options });
                if (!respond) throw new Error('unexpected request to ' + url);
                return respond(url, options, requests.length);
            },
        },
    };
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox, { filename: 'google_script_v2.js' });

    const postRaw = contents => JSON.parse(sandbox.doPost({ postData: { contents } }).text);
    const messages = () => linePushes.flatMap(push => push.messages);
    return {
        sandbox, mails, linePushes, requests, waits, consoleLines, clock, quota, cache, locks, postRaw,
        post: data => postRaw(JSON.stringify(data)),
        texts: () => messages().filter(message => message.type === 'text').map(message => message.text),
        flexes: () => messages().filter(message => message.type === 'flex'),
        customerMails: () => mails.filter(mail => mail.to === EMAIL),
        ownerMails: () => mails.filter(mail => mail.to === 'owner@example.com'),
    };
}

const answer = record => () => httpResponse(200, record);

function paidNotice(overrides = {}) {
    return {
        type: 'payment_confirmed',
        orderId: ORDER_ID,
        receipt: RECEIPT,
        totalAmount: 560,
        paymentMethod: 'credit_card',
        transactionId: '2612290000000001',
        customer: { name: '王小明', email: EMAIL, phone: '0911222333' },
        items: [{ productId: 'p1', productName: '壓克力燈', quantity: 2, price: 500 }],
        ...overrides,
    };
}

function refundNotice(overrides = {}) {
    return {
        type: 'payment_refunded',
        orderId: ORDER_ID,
        receipt: RECEIPT,
        paymentMethod: 'credit_card',
        refundAmount: 560,
        isFull: true,
        refundedBy: 'owner@example.com',
        refundTransactionId: null,
        customer: { name: '王小明', email: EMAIL },
        ...overrides,
    };
}

function logisticsNotice(overrides = {}) {
    return {
        type: 'logistics_status',
        orderId: ORDER_ID,
        receipt: RECEIPT,
        subType: 'UNIMARTC2C',
        rtnCode: '2073',
        rtnMsg: '包裹配達取件門市',
        shipmentNo: 'C998877661234',
        paymentNo: 'C99887766',
        storeName: '永康勝華門市',
        storeAddress: '台南市永康區某路 1 號',
        customer: { name: '王小明', email: EMAIL, phone: '0911222333' },
        ts: '2026-12-30T02:00:00.000Z',
        ...overrides,
    };
}

function newOrder(overrides = {}) {
    return {
        orderId: ORDER_ID,
        receipt: RECEIPT,
        paymentMethod: 'credit_card',
        totalAmount: 560,
        customer: { name: '王小明', email: EMAIL, phone: '0911222333', shippingMethod: 'store' },
        items: [{ productId: 'p1', productName: '壓克力燈', quantity: 2, price: 500 }],
        ...overrides,
    };
}

/** 看起來像已經收到錢的說法：線上付款還沒完成的信裡不可以出現 */
const CLAIMS_PAID = /已收到您的(付款|款項|信用卡|LINE Pay)|付款成功<\/h1>|我們已收到您透過/;

// ─── 付款成功 ─────────────────────────────────────────────────────────────────

describe('付款成功通知：先向官網查證', () => {
    it('查證時送出訂單編號、訂單憑證與收件信箱，不跟隨自動轉址', () => {
        const gas = loadGas({ respond: answer(siteRecord()) });
        expect(gas.post(paidNotice())).toEqual({ status: 'success', type: 'payment_confirmed', id: ORDER_ID });

        expect(gas.requests).toHaveLength(1);
        const [{ url, options }] = gas.requests;
        expect(url).toBe(VERIFY_URL);
        expect(options.method).toBe('post');
        expect(options.contentType).toBe('application/json');
        expect(options.followRedirects).toBe(false);
        expect(JSON.parse(options.payload)).toEqual({ orderId: ORDER_ID, receipt: RECEIPT, email: EMAIL });
    });

    it('信件與 LINE 一律採用官網的金額、付款方式、交易編號、付款時間，不採用通知自報的內容', () => {
        const gas = loadGas({ respond: answer(siteRecord()) });
        gas.post(paidNotice({
            totalAmount: 99999, paymentMethod: 'line_pay', transactionId: 'FAKE-TRANSACTION', paidAt: '2020-01-01T00:00:00Z', test: true,
            customer: { name: '冒名者', email: EMAIL, phone: '0911222333' }, items: [{ productName: '假商品', quantity: 9 }],
        }));

        expect(gas.mails).toHaveLength(1);
        const [mail] = gas.mails;
        expect(mail.to).toBe(EMAIL);
        expect(mail.subject).toBe(`【BCS 付款成功】${ORDER_ID} - 已收到您的信用卡付款`);
        for (const text of ['$560', '信用卡（綠界科技 ECPay）', '綠界交易編號', '2612290000000001', '2026-12-29T04:00:00.000Z|Asia/Taipei|yyyy/MM/dd HH:mm', '王小明', '壓克力燈']) {
            expect(mail.htmlBody).toContain(text);
        }

        expect(gas.flexes()).toHaveLength(1);
        const flex = JSON.stringify(gas.flexes()[0]);
        for (const text of ['信用卡 付款成功', '$560', '綠界交易編號', '2612290000000001', '王小明', '0911222333']) expect(flex).toContain(text);

        for (const content of [mail.subject, mail.htmlBody, flex]) {
            for (const lie of ['99999', 'FAKE-TRANSACTION', 'LINE Pay', '2020-01-01', '測試', '冒名者', '假商品']) expect(content).not.toContain(lie);
        }
        expect(gas.texts()).toEqual([]);
    });

    it('LINE Pay 付款：文字與交易編號名稱都是 LINE Pay', () => {
        const gas = loadGas({ respond: answer(siteRecord({ paymentMethod: 'line_pay', transactionId: '2026122900123456789' })) });
        gas.post(paidNotice({ paymentMethod: 'line_pay' }));
        const [mail] = gas.mails;
        expect(mail.subject).toBe(`【BCS 付款成功】${ORDER_ID} - 已收到您的 LINE Pay 付款`);
        expect(mail.htmlBody).toContain('LINE Pay 交易編號：<b style="font-family:monospace;">2026122900123456789</b>');
        expect(mail.htmlBody).not.toContain('綠界');
        expect(gas.flexes()[0].altText).toBe(`✅ LINE Pay 付款成功 ${ORDER_ID} $560`);
    });

    it('測試環境的交易：主旨、信件、LINE 都標示【測試】，並說明沒有實際扣款', () => {
        const gas = loadGas({ respond: answer(siteRecord({ test: true })) });
        gas.post(paidNotice());
        const [mail] = gas.mails;
        expect(mail.subject.startsWith('【測試】')).toBe(true);
        expect(mail.htmlBody).toContain('沒有實際扣款');
        expect(gas.flexes()[0].altText).toContain('【測試】');
        expect(JSON.stringify(gas.flexes()[0])).toContain('請勿出貨');
    });

    it('官網沒有付款時間或交易編號時不顯示該列', () => {
        const gas = loadGas({ respond: answer(siteRecord({ paidAt: null, transactionId: null })) });
        gas.post(paidNotice({ paidAt: '2020-01-01T00:00:00Z' }));
        const [mail] = gas.mails;
        for (const absent of ['付款時間', '交易編號', 'null', 'undefined']) expect(mail.htmlBody).not.toContain(absent);
        for (const absent of ['付款時間', '交易編號', 'null', 'undefined']) expect(JSON.stringify(gas.flexes()[0])).not.toContain(absent);
    });

    it('信件裡沒有任何手續費或加價的字句（綠界規定不得轉嫁）', () => {
        const gas = loadGas({ respond: answer(siteRecord()) });
        gas.post(paidNotice());
        gas.post(newOrder());
        for (const mail of gas.mails) expect(mail.htmlBody).not.toMatch(/手續費|服務費|加價/);
    });
});

describe('同一則通知重複送達', () => {
    it('付款成功：只寄一封信、只推一次，並照常回覆成功', () => {
        const gas = loadGas({ respond: answer(siteRecord()) });
        for (let i = 0; i < 5; i++) expect(gas.post(paidNotice())).toEqual({ status: 'success', type: 'payment_confirmed', id: ORDER_ID });
        expect(gas.mails).toHaveLength(1);
        expect(gas.linePushes).toHaveLength(1);
        expect(gas.locks).toEqual({ taken: 5, held: 0 });
    });

    it('先收到查證不過的通知，不會擋掉後來真正的通知', () => {
        let ready = false;
        const gas = loadGas({ respond: () => (ready ? httpResponse(200, siteRecord()) : httpResponse(404, { error: '查無訂單' })) });
        expect(gas.post(paidNotice())).toMatchObject({ status: 'undelivered' });
        ready = true;
        expect(gas.post(paidNotice())).toMatchObject({ status: 'success' });
        expect(gas.mails).toHaveLength(1);
    });

    it('登記服務或鎖定服務異常時照常寄送，不會漏掉通知', () => {
        for (const broken of ['CacheService', 'LockService']) {
            const gas = loadGas({ respond: answer(siteRecord()) });
            gas.sandbox[broken] = undefined;
            expect(gas.post(paidNotice()), broken).toMatchObject({ status: 'success' });
            expect(gas.mails, broken).toHaveLength(1);
        }
    });
});

describe('付款成功通知：查證不過就不寄信，只提醒店主', () => {
    const refusals = [
        ['沒有訂單憑證（外部偽造）', { receipt: undefined }, null, '沒有訂單憑證', '可能是偽造'],
        ['訂單憑證格式不對', { receipt: 'abc' }, null, '沒有訂單憑證', '可能是偽造'],
        ['訂單編號格式不對', { orderId: 'ORD-1 OR 1=1' }, null, '訂單編號格式不符', '可能是偽造'],
        ['收件人塞了兩個信箱', { customer: { email: `${EMAIL},evil@example.com` } }, null, '必須是單一信箱', '可能是偽造'],
        ['收件人塞了標頭換行', { customer: { email: `${EMAIL}\nBcc: evil@example.com` } }, null, '必須是單一信箱', '可能是偽造'],
        ['官網查無訂單', {}, () => httpResponse(404, { error: '查無訂單' }), '查無這筆訂單', '可能是偽造'],
        ['收件信箱與訂單不符', {}, () => httpResponse(403, { error: '收件信箱與訂單不符' }), '收件信箱與訂單紀錄不符', '可能是偽造'],
        ['官網紀錄還沒付款', {}, answer(siteRecord({ paid: false, paymentStatus: 'pending', orderStatus: 'pending' })), '待付款', '已略過'],
        ['官網紀錄已退款', {}, answer(siteRecord({ paid: false, paymentStatus: 'refunded', orderStatus: 'cancelled' })), '已退款', '已略過'],
        ['官網只說 paid、狀態卻不是已付款', {}, answer(siteRecord({ paid: true, paymentStatus: 'failed' })), '付款失敗', '已略過'],
        ['官網沒有確認收件信箱', {}, answer(siteRecord({ recipientVerified: 'true' })), '收件信箱已驗證', '必要時手動通知客人'],
        ['官網回覆的是別張訂單', {}, answer(siteRecord({ orderId: 'ORD-999999' })), '訂單編號與通知不同', '必要時手動通知客人'],
        ['官網沒有回覆金額', {}, answer(siteRecord({ totalAmount: '560' })), '缺少訂單金額', '必要時手動通知客人'],
        ['防火牆擋下（403 但不是查證 API 的回覆）', {}, () => httpResponse(403, '<html>Attention Required</html>'), 'HTTP 403', '必要時手動通知客人'],
    ];

    it.each(refusals)('%s', (_name, overrides, respond, reason, advice) => {
        const gas = loadGas({ respond });
        expect(gas.post(paidNotice(overrides))).toMatchObject({ status: 'undelivered', type: 'payment_confirmed', reason: 'unverified' });
        expect(gas.mails).toEqual([]);
        expect(gas.flexes()).toEqual([]);
        expect(gas.texts()).toHaveLength(1);
        const [text] = gas.texts();
        expect(text).toContain('「付款成功」通知無法查證，沒有寄信給客人');
        expect(text).toContain(reason);
        expect(text).toContain(advice);
        // 明確的答案不重試
        expect(gas.waits).toEqual([]);
        expect(gas.requests.length).toBeLessThanOrEqual(1);
    });

    it('提醒與執行紀錄都不含訂單憑證與客人的信箱', () => {
        const gas = loadGas({ respond: () => httpResponse(404, { error: '查無訂單' }) });
        gas.post(paidNotice());
        for (const text of [...gas.texts(), ...gas.consoleLines]) {
            expect(text).not.toContain(RECEIPT);
            expect(text).not.toContain(EMAIL);
        }
    });

    it('官網還沒部署新版（HTTP 200 但回首頁 HTML）→ 重試 3 次後視為無法查證', () => {
        const gas = loadGas({ respond: () => httpResponse(200, '<!doctype html><html></html>') });
        expect(gas.post(paidNotice())).toMatchObject({ status: 'undelivered', reason: 'unverified' });
        expect(gas.requests).toHaveLength(3);
        expect(gas.waits).toEqual([1000, 2000]);
        expect(gas.mails).toEqual([]);
        expect(gas.texts()[0]).toContain('官網可能尚未部署新版');
    });

    it.each([
        ['HTTP 503 一次後恢復', attempt => (attempt === 1 ? httpResponse(503, 'Service Unavailable') : httpResponse(200, siteRecord())), 2],
        ['連線失敗兩次後恢復', attempt => { if (attempt < 3) throw new Error('DNS error'); return httpResponse(200, siteRecord()); }, 3],
    ])('官網暫時異常（%s）→ 重試成功，信只寄一次', (_name, respond, expectedRequests) => {
        const gas = loadGas({ respond: (_url, _options, attempt) => respond(attempt) });
        expect(gas.post(paidNotice())).toMatchObject({ status: 'success' });
        expect(gas.requests).toHaveLength(expectedRequests);
        expect(gas.mails).toHaveLength(1);
        expect(gas.flexes()).toHaveLength(1);
        expect(gas.texts()).toEqual([]);
    });

    it('bcs.tw 轉到 www.bcs.tw 時跟隨，並維持相同的 POST 內容', () => {
        const gas = loadGas({
            respond: url => (url === VERIFY_URL
                ? httpResponse(308, 'Redirecting...', { Location: 'https://www.bcs.tw/api/ecpay?action=verify' })
                : httpResponse(200, siteRecord())),
        });
        gas.post(paidNotice());
        expect(gas.requests.map(request => request.url)).toEqual([VERIFY_URL, 'https://www.bcs.tw/api/ecpay?action=verify']);
        expect(gas.requests[1].options.payload).toBe(gas.requests[0].options.payload);
        expect(gas.mails).toHaveLength(1);
    });

    it.each([
        'https://evil.example/api/ecpay?action=verify',
        'http://www.bcs.tw/api/ecpay?action=verify',
        'https://bcs.tw.evil.example/api/ecpay?action=verify',
        'https://bcs.tw@evil.example/api/ecpay?action=verify',
    ])('轉到官網以外的網址（%s）不跟隨，訂單憑證不會送出去', (location) => {
        const gas = loadGas({ respond: url => (url === VERIFY_URL ? httpResponse(302, '', { Location: location }) : httpResponse(200, siteRecord())) });
        expect(gas.post(paidNotice())).toMatchObject({ status: 'undelivered' });
        expect(gas.requests.map(request => request.url)).toEqual([VERIFY_URL]);
        expect(gas.mails).toEqual([]);
    });
});

// ─── 退款 ─────────────────────────────────────────────────────────────────────

describe('退款通知', () => {
    const refunded = { paid: false, paymentStatus: 'refunded', orderStatus: 'cancelled', refunds: [560] };
    const partly = { paid: false, paymentStatus: 'partial_refunded', orderStatus: 'paid', refunds: [100] };

    it('信用卡全額退款：退回原信用卡、入帳時間依發卡銀行', () => {
        const gas = loadGas({ respond: answer(siteRecord(refunded)) });
        expect(gas.post(refundNotice({ paymentMethod: 'line_pay' }))).toEqual({ status: 'success', type: 'payment_refunded', id: ORDER_ID });
        const [mail] = gas.mails;
        expect(mail.to).toBe(EMAIL);
        expect(mail.subject).toBe(`【BCS 全額退款通知】${ORDER_ID}`);
        for (const text of ['原本刷卡的那張信用卡', '發卡銀行', '$560', '全額退款（訂單已取消）', '信用卡（綠界科技 ECPay）']) {
            expect(mail.htmlBody).toContain(text);
        }
        expect(mail.htmlBody).not.toContain('LINE Pay');
        expect(mail.htmlBody).not.toContain('退款交易編號');
        const flex = JSON.stringify(gas.flexes()[0]);
        expect(flex).toContain('全額退款');
        expect(flex).toContain('owner@example.com');
    });

    it('LINE Pay 退款：由 LINE Pay 退回，附上退款交易編號', () => {
        const gas = loadGas({ respond: answer(siteRecord({ ...refunded, paymentMethod: 'line_pay' })) });
        gas.post(refundNotice({ refundTransactionId: '2026123000999999999' }));
        const [mail] = gas.mails;
        expect(mail.htmlBody).toContain('款項將由 LINE Pay');
        expect(mail.htmlBody).toContain('退款交易編號');
        expect(mail.htmlBody).toContain('2026123000999999999');
        expect(mail.htmlBody).not.toContain('發卡銀行');
    });

    it('部分退款', () => {
        const gas = loadGas({ respond: answer(siteRecord(partly)) });
        gas.post(refundNotice({ refundAmount: 100, isFull: false }));
        const [mail] = gas.mails;
        expect(mail.subject).toBe(`【BCS 部分退款通知】${ORDER_ID}`);
        expect(mail.htmlBody).toContain('$100');
        expect(mail.htmlBody).toContain('退款類型：<b>部分退款</b>');
        expect(mail.htmlBody).not.toContain('訂單已取消');
    });

    it('分次退款的最後一次：說明款項已全數退還，金額是「本次」的金額', () => {
        const gas = loadGas({ respond: answer(siteRecord({ ...refunded, refunds: [100, 460] })) });
        gas.post(refundNotice({ refundAmount: 460, isFull: true }));
        const [mail] = gas.mails;
        expect(mail.htmlBody).toContain('本次退款金額：<b>$460</b>');
        expect(mail.htmlBody).toContain('款項已全數退還');
        expect(mail.htmlBody).not.toContain('全額退款');
    });

    it('通知說全額、官網紀錄只是部分退款 → 不對客人說已全數退還', () => {
        const gas = loadGas({ respond: answer(siteRecord(partly)) });
        gas.post(refundNotice({ refundAmount: 100, isFull: true }));
        expect(gas.mails[0].htmlBody).toContain('退款類型：<b>部分退款</b>');
        expect(gas.mails[0].htmlBody).not.toMatch(/全額|全數/);
    });

    it.each([
        ['官網沒有記錄過的金額', 500], ['比訂單金額多', 561], ['零', 0], ['負數', -100], ['小數', 10.5], ['字串', '560'], ['沒有填', undefined], ['空值', null],
    ])('退款金額與官網的紀錄不符（%s）→ 不寄信，提醒店主', (_name, refundAmount) => {
        const gas = loadGas({ respond: answer(siteRecord(refunded)) });
        expect(gas.post(refundNotice({ refundAmount }))).toMatchObject({ status: 'undelivered', reason: 'unverified' });
        expect(gas.mails).toEqual([]);
        expect(gas.texts()[0]).toContain('退款金額與官網的退款紀錄不符');
    });

    it('同一次退款重複通知只寄一封；金額相同的第二次退款照常寄', () => {
        let refunds = [100];
        const gas = loadGas({ respond: () => httpResponse(200, siteRecord({ ...partly, refunds })) });
        const notice = refundNotice({ refundAmount: 100, isFull: false });
        for (let i = 0; i < 3; i++) expect(gas.post(notice)).toEqual({ status: 'success', type: 'payment_refunded', id: ORDER_ID });
        expect(gas.mails).toHaveLength(1);
        expect(gas.linePushes).toHaveLength(1);

        refunds = [100, 100];
        gas.post(notice);
        expect(gas.mails).toHaveLength(2);
        expect(gas.linePushes).toHaveLength(2);
    });

    it.each(['paid', 'pending', 'failed'])('官網紀錄沒有退款（%s）→ 不寄信', (paymentStatus) => {
        const gas = loadGas({ respond: answer(siteRecord({ paymentStatus, paid: paymentStatus === 'paid' })) });
        expect(gas.post(refundNotice())).toMatchObject({ status: 'undelivered' });
        expect(gas.mails).toEqual([]);
        expect(gas.texts()[0]).toContain('沒有退款');
    });

    it('測試環境的退款標示【測試】', () => {
        const gas = loadGas({ respond: answer(siteRecord({ ...refunded, test: true })) });
        gas.post(refundNotice());
        expect(gas.mails[0].subject.startsWith('【測試】')).toBe(true);
        expect(gas.flexes()[0].altText).toContain('【測試】');
    });
});

// ─── 物流 ─────────────────────────────────────────────────────────────────────

describe('物流通知', () => {
    const shipped = (overrides) => siteRecord({ logistics: shipment(overrides) });

    it('查證通過、到店待取 → 寄信給客人，並附上取件門市', () => {
        const gas = loadGas({ respond: answer(shipped()) });
        expect(gas.post(logisticsNotice())).toEqual({ status: 'success', type: 'logistics_status', id: ORDER_ID, milestone: 'arrived' });
        expect(gas.mails).toHaveLength(1);
        expect(gas.mails[0].to).toBe(EMAIL);
        for (const text of ['到店待取', '永康勝華門市', '台南市永康區某路 1 號', 'C998877661234']) expect(gas.mails[0].htmlBody).toContain(text);
        expect(gas.flexes()).toHaveLength(1);
    });

    it('狀態、門市、託運單號一律採用官網的紀錄，不採用通知自報的內容', () => {
        const gas = loadGas({ respond: answer(shipped()) });
        const reply = gas.post(logisticsNotice({
            subType: 'TCAT', rtnCode: '3003', rtnMsg: '請改匯至假帳號', shipmentNo: 'FAKE-1', logisticsId: 'FAKE-2',
            storeName: '假門市', storeAddress: '假地址', customer: { name: '冒名者', email: EMAIL, phone: '0911222333' },
        }));
        expect(reply).toMatchObject({ status: 'success', milestone: 'arrived' });
        const flex = JSON.stringify(gas.flexes()[0]);
        expect(flex).toContain('0911222333');
        for (const content of [gas.mails[0].subject, gas.mails[0].htmlBody, flex]) {
            expect(content).toContain('到店待取');
            for (const lie of ['假帳號', 'FAKE', '假門市', '假地址', '冒名者', '黑貓']) expect(content).not.toContain(lie);
        }
    });

    it('還沒有交貨便代碼時顯示物流編號', () => {
        const gas = loadGas({ respond: answer(shipped({ shipmentNo: null })) });
        gas.post(logisticsNotice());
        expect(gas.mails[0].htmlBody).toContain('1234567');
        expect(JSON.stringify(gas.flexes()[0])).toContain('1234567');
    });

    it('同一個里程碑的後續狀態不重複寄信，里程碑改變才寄；店主每次都會收到', () => {
        let status;
        const gas = loadGas({ respond: () => httpResponse(200, shipped({ status })) });
        const step = (prevRtnCode, rtnCode) => {
            status = rtnCode;
            return gas.post(logisticsNotice({ prevRtnCode, rtnCode }));
        };
        expect(step('300', '2068')).toMatchObject({ status: 'success', milestone: 'shipped' });
        expect(step('2068', '2030')).toMatchObject({ status: 'success', milestone: 'shipped' });
        expect(step('2030', '2041')).toMatchObject({ status: 'success', milestone: 'shipped' });
        expect(gas.mails).toHaveLength(1);
        expect(step('2041', '2073')).toMatchObject({ status: 'success', milestone: 'arrived' });
        expect(step('2073', '2067')).toMatchObject({ status: 'success', milestone: 'delivered' });
        expect(gas.mails.map(mail => mail.subject.replace(/^.*ORD-\S+ /, ''))).toEqual(['已寄件', '到店待取', '已取貨']);
        expect(gas.flexes()).toHaveLength(5);
    });

    it('同一個狀態重複通知只處理一次；之後再回到同一個狀態（例如重新配達）照常通知', () => {
        let statusAt = '2026-12-30T02:00:00.000Z';
        const gas = loadGas({ respond: () => httpResponse(200, shipped({ statusAt })) });
        const notice = logisticsNotice({ prevRtnCode: '2041' });
        for (let i = 0; i < 3; i++) expect(gas.post(notice)).toEqual({ status: 'success', type: 'logistics_status', id: ORDER_ID, milestone: 'arrived' });
        expect(gas.mails).toHaveLength(1);
        expect(gas.linePushes).toHaveLength(1);

        statusAt = '2026-12-31T02:00:00.000Z';
        gas.post(notice);
        expect(gas.mails).toHaveLength(2);
        expect(gas.linePushes).toHaveLength(2);
    });

    it('逾期未取、退件等狀態只通知店主，不會跟客人說「已送達」', () => {
        for (const [subType, status, message] of [
            ['UNIMARTC2C', '2074', '買家未取包裹，將退回物流中心'], ['FAMIC2C', '3020', '買家未取包裹，將退回物流中心'],
            ['TCAT', '5008', '退貨配完'], ['POST', '3310', '已退回寄件人'], ['HILIFEC2C', '325', '退貨訂單處理中'],
        ]) {
            const gas = loadGas({ respond: answer(shipped({ subType, status, message })) });
            expect(gas.post(logisticsNotice({ subType, rtnCode: status, rtnMsg: message })), subType).toMatchObject({ status: 'success', milestone: 'unknown' });
            expect(gas.mails, subType).toEqual([]);
            expect(JSON.stringify(gas.flexes()[0]), subType).toContain(message);
        }
    });

    it('不需要通知客人的狀態只推 LINE 給店主', () => {
        const gas = loadGas({ respond: answer(shipped({ status: '300' })) });
        expect(gas.post(logisticsNotice({ rtnCode: '300' }))).toMatchObject({ status: 'success', milestone: 'created' });
        expect(gas.mails).toEqual([]);
        expect(gas.flexes()).toHaveLength(1);
    });

    it.each([
        ['查證不過', () => httpResponse(403, { error: '收件信箱與訂單不符' }), '收件信箱與訂單紀錄不符'],
        ['官網的訂單紀錄沒有物流狀態', answer(siteRecord()), '官網的訂單紀錄沒有物流狀態'],
    ])('%s → 不寄信也不發正常的物流通知', (_name, respond, reason) => {
        const gas = loadGas({ respond });
        expect(gas.post(logisticsNotice())).toMatchObject({ status: 'undelivered', reason: 'unverified', milestone: 'arrived' });
        expect(gas.mails).toEqual([]);
        expect(gas.flexes()).toEqual([]);
        expect(gas.texts()[0]).toContain('「物流狀態」通知無法查證');
        expect(gas.texts()[0]).toContain('未經查證');
        expect(gas.texts()[0]).toContain(reason);
    });
});

// ─── 新訂單 ───────────────────────────────────────────────────────────────────

describe('新訂單：信用卡訂單的確認信', () => {
    it.each(['pending', 'failed'])('尚未付款（%s）→ 附上「前往付款」按鈕，網址只由訂單編號與憑證組成', (paymentStatus) => {
        const gas = loadGas({ respond: answer(siteRecord({ ...UNPAID, paymentStatus })) });
        expect(gas.post(newOrder({ payUrl: 'https://evil.example', paymentUrl: 'https://evil.example' })))
            .toEqual({ status: 'success', type: 'new_order', id: ORDER_ID });
        const html = gas.mails[0].htmlBody;
        expect(html).toContain('🛒 下一步：付款與確認');
        expect(html).toContain(`<a href="${PAY_URL}"`);
        expect(html).toContain('>前往付款</a>');
        expect(html).toContain('信用卡（綠界科技 ECPay）');
        expect(html).toContain('請勿重複付款');
        expect(html).not.toContain('evil.example');
        expect(html).not.toMatch(CLAIMS_PAID);
    });

    it.each([
        ['已經付清', { paid: true, paymentStatus: 'paid', orderStatus: 'paid' }, '這張訂單已經完成付款，<b>請勿重複付款</b>', '已完成付款'],
        ['已取消', { orderStatus: 'cancelled' }, '這張訂單目前不需要付款', '訂單狀態已經變更'],
        ['已退款', { paymentStatus: 'refunded', orderStatus: 'cancelled' }, '這張訂單目前不需要付款', '訂單狀態已經變更'],
        ['應付金額是 0 元', { totalAmount: 0 }, '應付金額是 <b>0 元，不需要付款</b>', '核對金額'],
    ])('%s → 不請客人付款、不附按鈕，並讓店主知道', (_name, overrides, text, ownerNote) => {
        for (const paymentMethod of ['credit_card', 'line_pay', 'bank_transfer']) {
            const gas = loadGas({ respond: answer(siteRecord({ ...UNPAID, ...overrides, paymentMethod })) });
            expect(gas.post(newOrder({ paymentMethod })), paymentMethod).toMatchObject({ status: 'success' });
            const html = gas.mails[0].htmlBody;
            expect(html, paymentMethod).toContain(text);
            for (const absent of ['下一步', '前往付款', RECEIPT, '匯款', '完成刷卡']) expect(html, paymentMethod).not.toContain(absent);
            const flex = JSON.stringify(gas.flexes()[0]);
            expect(flex, paymentMethod).toContain(ownerNote);
            expect(flex, paymentMethod).not.toContain('尚未付款');
            // 不需要付款的訂單，不必去查匯款帳號
            expect(gas.requests, paymentMethod).toHaveLength(1);
            expect(gas.texts(), paymentMethod).toEqual([]);
        }
    });

    it('LINE 新訂單通知提醒店主：線上付款還沒完成，先不要製作', () => {
        for (const paymentMethod of ['credit_card', 'line_pay']) {
            const gas = loadGas({ respond: answer(siteRecord({ ...UNPAID, paymentMethod })) });
            gas.post(newOrder({ paymentMethod }));
            expect(JSON.stringify(gas.flexes()[0])).toContain('尚未付款');
            expect(gas.mails[0].htmlBody).not.toMatch(CLAIMS_PAID);
        }
    });
});

describe('新訂單：內容採用官網的訂單紀錄', () => {
    it('姓名、商品、金額、付款方式都不採用通知自報的內容', () => {
        const gas = loadGas({ respond: answer(siteRecord({ ...UNPAID, paymentMethod: 'line_pay' })) });
        gas.post(newOrder({
            paymentMethod: 'bank_transfer', totalAmount: 1,
            customer: { name: '請改匯 000-111', email: EMAIL, phone: '0911222333', shippingMethod: 'store' },
            items: [{ productName: '詐騙內容', quantity: 1, note: '請點 https://evil.example' }],
        }));
        expect(gas.mails).toHaveLength(1);
        expect(gas.mails[0].to).toBe(EMAIL);
        const flex = JSON.stringify(gas.flexes()[0]);
        for (const content of [gas.mails[0].htmlBody, flex]) {
            for (const text of ['王小明', '壓克力燈', '$560', 'LINE Pay']) expect(content).toContain(text);
            for (const lie of ['改匯', '詐騙內容', 'evil', '匯款']) expect(content).not.toContain(lie);
        }
        expect(flex).toContain('0911222333'); // 官網查證時不回傳電話，這一項只給店主參考
    });

    it('重複送出同一張訂單的通知：只寄一封確認信、只推一次', () => {
        const gas = loadGas({ respond: answer(siteRecord(UNPAID)) });
        for (let i = 0; i < 5; i++) expect(gas.post(newOrder())).toEqual({ status: 'success', type: 'new_order', id: ORDER_ID });
        expect(gas.mails).toHaveLength(1);
        expect(gas.linePushes).toHaveLength(1);
    });

    it.each([
        ['官網查無訂單', {}, () => httpResponse(404, { error: '查無訂單' }), '查無這筆訂單'],
        ['收件信箱與訂單不符', {}, () => httpResponse(403, { error: '收件信箱與訂單不符' }), '收件信箱與訂單紀錄不符'],
        ['沒有訂單憑證（舊分頁送出）', { receipt: undefined }, null, '沒有訂單憑證'],
    ])('%s → 不寄信、不發新訂單卡片，請店主查一次', (_name, overrides, respond, reason) => {
        const gas = loadGas({ respond });
        expect(gas.post(newOrder(overrides))).toEqual({ status: 'undelivered', type: 'new_order', id: ORDER_ID, reason: 'unverified' });
        expect(gas.mails).toEqual([]);
        expect(gas.flexes()).toEqual([]);
        expect(gas.texts()).toHaveLength(1);
        for (const text of ['「新訂單」通知無法查證，沒有寄信給客人', ORDER_ID, reason, '客人沒有收到確認信', '這是偽造的通知，可以忽略']) {
            expect(gas.texts()[0]).toContain(text);
        }
    });

    it('有上百筆品項時，信件不會超過 Google 的單封上限（200 KB），並註明還有幾項', () => {
        const items = Array.from({ length: 500 }, (_, i) => ({
            productId: 'p1', productName: `壓克力燈 ${i}`, quantity: 1, engraving: '祝福的話'.repeat(120), note: '備註'.repeat(200),
        }));
        const gas = loadGas({ respond: answer(siteRecord({ ...UNPAID, items })) });
        expect(gas.post(newOrder())).toMatchObject({ status: 'success' });
        const html = gas.mails[0].htmlBody;
        expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(200 * 1024);
        const shown = html.match(/壓克力燈 \d+/g).length;
        expect(html).toContain(`…另有 ${500 - shown} 項商品沒有列在信中`);
        expect(html).toContain('前往付款</a>');
        expect(Buffer.byteLength(JSON.stringify(gas.flexes()[0]), 'utf8')).toBeLessThan(30 * 1024);
    });
});

describe('新訂單：店主通知上的配送資料', () => {
    const rowsFor = (customer) => {
        const gas = loadGas({ respond: answer(siteRecord(UNPAID)) });
        gas.post(newOrder({ customer: { name: '王小明', email: EMAIL, phone: '0911222333', ...customer } }));
        const texts = JSON.stringify(gas.flexes()[0]).match(/"text":"[^"]*"/g).map(entry => entry.slice(8, -1));
        return texts.slice(texts.findIndex(text => text.startsWith('客戶:')));
    };

    it.each([
        ['超商店到店', { shippingMethod: 'store', cvsStoreBrand: 'FAMIC2C', cvsStoreName: '永康門市', address: '不相關的地址', needProof: 'yes' },
            ['客戶: 王小明', '電話: 0911222333', '配送: 超商店到店', '門市: 全家店到店 永康門市', '對稿: 需要對稿，請先傳設計稿給客人確認']],
        ['黑貓宅配', { shippingMethod: 'tcat', address: '臺南市永康區測試路 1 號', needProof: 'no' },
            ['客戶: 王小明', '電話: 0911222333', '配送: 黑貓宅配', '地址: 臺南市永康區測試路 1 號', '對稿: 不需對稿']],
        ['自取', { shippingMethod: 'pickup', pickupDate: '2027-01-08', pickupTime: '19:00', pickupLocation: '永康工作室', needProof: 'na' },
            ['客戶: 王小明', '電話: 0911222333', '配送: 自取', '取貨: 2027-01-08 19:00 永康工作室']],
    ])('%s', (_name, customer, expected) => {
        expect(rowsFor(customer)).toEqual(expected);
    });
});

describe('新訂單：官網暫時連不上', () => {
    const outages = [
        ['HTTP 503', () => httpResponse(503, 'Service Unavailable')],
        ['還沒部署新版', () => httpResponse(200, '<!doctype html><html></html>')],
        ['被防火牆擋下', () => httpResponse(403, '<html>Attention Required</html>')],
        ['連線失敗', () => { throw new Error('DNS error'); }],
    ];

    it.each(outages)('%s → 確認信只有訂單編號與固定文字；店主收到標示「未經查證」的內容', (_name, respond) => {
        const gas = loadGas({ respond });
        expect(gas.post(newOrder({
            customer: { name: '王小明', email: EMAIL, phone: '0911222333', shippingMethod: 'store' },
            items: [{ productName: '請點 evil.example', quantity: 1 }],
        }))).toEqual({ status: 'undelivered', type: 'new_order', id: ORDER_ID, reason: 'unverified' });

        expect(gas.mails).toHaveLength(1);
        expect(gas.mails[0].to).toBe(EMAIL);
        const html = gas.mails[0].htmlBody;
        for (const text of [ORDER_ID, '沒有列出商品與金額', '信用卡（綠界科技 ECPay）']) expect(html).toContain(text);
        for (const absent of ['王小明', 'evil', '560', '訂單明細', '前往付款</a>', RECEIPT, 'null', 'undefined']) expect(html).not.toContain(absent);

        expect(gas.flexes()).toHaveLength(1);
        const flex = JSON.stringify(gas.flexes()[0]);
        for (const text of ['未經查證', '王小明', '0911222333', '$560', '請主動聯繫客人']) expect(flex).toContain(text);
        expect(gas.flexes()[0].altText).toContain('（未經查證）');
    });

    it('同一張訂單只處理一次；外人趁機濫用時每小時最多 20 筆', () => {
        const gas = loadGas({ respond: () => httpResponse(503, 'x') });
        for (let i = 0; i < 3; i++) gas.post(newOrder());
        expect(gas.mails).toHaveLength(1);
        for (let i = 0; i < 50; i++) gas.post(newOrder({ orderId: `ORD-${200000 + i}` }));
        expect(gas.mails).toHaveLength(20);
        expect(gas.flexes()).toHaveLength(20);
        expect(JSON.stringify(gas.flexes().at(-1))).toContain('整點前不再推送');
    });

    it('官網恢復後再送一次，會寄出完整的確認信', () => {
        let down = true;
        const gas = loadGas({ respond: () => (down ? httpResponse(503, 'x') : httpResponse(200, siteRecord(UNPAID))) });
        gas.post(newOrder());
        down = false;
        expect(gas.post(newOrder())).toMatchObject({ status: 'success' });
        expect(gas.mails).toHaveLength(2);
        expect(gas.mails[1].htmlBody).toContain('前往付款</a>');
    });

    it.each([
        ['商品不是陣列', { items: 'oops' }], ['商品是 null', { items: null }], ['商品裡有 null', { items: [null, 5, 'x'] }],
        ['金額不是數字', { totalAmount: { a: 1 } }], ['付款方式不認得', { paymentMethod: ['x'] }],
    ])('通知內容格式不正常（%s）也不會讓店主漏掉', (_name, overrides) => {
        const gas = loadGas({ respond: () => httpResponse(503, 'x') });
        gas.post(newOrder(overrides));
        expect(gas.flexes()).toHaveLength(1);
        expect(gas.mails).toHaveLength(1);
    });
});

// ─── 內容安全 ─────────────────────────────────────────────────────────────────

describe('外部文字不能在信件裡變成 HTML', () => {
    const EVIL = '<img src=x onerror=alert(1)>"\'&';
    const evilCustomer = {
        name: EVIL, email: EMAIL, phone: EVIL, lineId: EVIL, address: EVIL, shippingMethod: 'post',
    };
    const evilItems = [{
        productId: 'p1', productName: EVIL, quantity: EVIL, price: 500, note: EVIL, [EVIL]: EVIL,
        art: 'javascript:alert(1)', art_filename: EVIL,
        photo: 'https://evil.example/a.png', photo_filename: 'photo.png',
        doc: 'https://demo.supabase.co/storage/v1/object/public/order-uploads/a.png?x="onmouseover=1', doc_filename: 'doc.png',
        ok: 'https://demo.supabase.co/storage/v1/object/public/order-uploads/ok.png', ok_filename: 'ok.png',
    }];

    // 訂單的姓名與品項是客人自己填的，所以官網回覆的訂單紀錄同樣不可信
    const evilOrder = { customerName: EVIL, items: evilItems };

    const notices = [
        ['新訂單（信用卡）', newOrder({ customer: evilCustomer }), siteRecord({ ...UNPAID, ...evilOrder })],
        ['新訂單（LINE Pay）', newOrder({ customer: evilCustomer }), siteRecord({ ...UNPAID, ...evilOrder, paymentMethod: 'line_pay' })],
        ['新訂單（不認得的付款方式）', newOrder({ customer: evilCustomer }), siteRecord({ ...UNPAID, ...evilOrder, paymentMethod: EVIL })],
        ['付款成功', paidNotice({ customer: evilCustomer }), siteRecord({ ...evilOrder, transactionId: EVIL })],
        ['退款', refundNotice({ customer: evilCustomer, refundTransactionId: EVIL, refundedBy: EVIL }), siteRecord({ ...evilOrder, paid: false, paymentStatus: 'refunded', refunds: [560] })],
        ['物流', logisticsNotice({ customer: evilCustomer }), siteRecord({ ...evilOrder, logistics: shipment({ message: EVIL, storeName: EVIL, storeAddress: EVIL, shipmentNo: EVIL }) })],
        ['詢價', { type: 'custom_quote', quote_id: EVIL, method: EVIL, material: EVIL, dimensions: { dimX: EVIL, dimY: EVIL, dimZ: EVIL }, specifications: { infill: EVIL }, notes: EVIL, file_url: 'javascript:alert(1)', customer: evilCustomer }, null],
        ['課程報名', { type: 'registration', courseTitle: EVIL, courseDate: EVIL, parentName: EVIL, phone: EVIL, email: EMAIL, childAge: EVIL, note: EVIL }, null],
    ];

    it.each(notices)('%s', (_name, notice, record) => {
        const gas = loadGas({ respond: record ? answer(record) : undefined });
        expect(gas.post(notice)).toMatchObject({ status: 'success' });
        expect(gas.mails.length).toBeGreaterThan(0);
        for (const mail of gas.mails) {
            expect(mail.htmlBody).not.toContain('<img');
            expect(mail.htmlBody).toContain('&lt;img');
            expect(mail.htmlBody).not.toMatch(/href="(?!https:\/\/)/);
            expect(mail.htmlBody).not.toContain('javascript:alert');
            expect(mail.htmlBody).not.toContain('https://evil.example');
            expect(mail.htmlBody).not.toMatch(/"\s*onmouseover/);
            expect(mail.subject).not.toMatch(/[\r\n]/);
        }
        // LINE 只接受 https 連結，其他一律不能變成按鈕
        const uris = JSON.stringify(gas.linePushes).match(/"uri":"[^"]*"/g) || [];
        for (const uri of uris) expect(uri).toMatch(/"uri":"https:\/\/[^"]*supabase\.co\//);
    });

    it('自家儲存空間的檔案維持可以點開', () => {
        const gas = loadGas({ respond: answer(siteRecord({ items: evilItems })) });
        gas.post(paidNotice());
        expect(gas.mails[0].htmlBody).toContain('<a href="https://demo.supabase.co/storage/v1/object/public/order-uploads/ok.png"');
    });

    it('外部文字裡的網址與信箱不會被信件軟體變成連結；一般文字與小數不受影響', () => {
        const LINKS = 'https://evil.example/pay www.evil.com.tw evil.example help@evil.example';
        const record = siteRecord({
            customerName: LINKS, items: [{ productId: 'p1', productName: LINKS, quantity: 1, engraving: LINKS, size: '3.5mm' }],
            logistics: shipment({ storeName: LINKS }),
        });
        const cases = [
            [newOrder(), { ...record, ...UNPAID }], [paidNotice(), record], [logisticsNotice(), record],
            [{ type: 'custom_quote', quote_id: 'QT-123', material: LINKS, customer: { name: LINKS, email: EMAIL } }, null],
            [{ type: 'registration', courseTitle: LINKS, courseDate: LINKS, parentName: LINKS, childAge: LINKS, phone: '0911222333', email: EMAIL }, null],
        ];
        for (const [notice, site] of cases) {
            const gas = loadGas({ respond: site ? answer(site) : undefined });
            gas.post(notice);
            const [mail] = gas.customerMails();
            const visible = mail.htmlBody.replace(/<[^>]*>/g, ' ');
            expect(visible).toContain('evil');
            for (const text of [mail.subject, visible]) expect(text).not.toMatch(/:\/\/|evil\.(example|com)/);
        }
        const gas = loadGas({ respond: answer(record) });
        gas.post(paidNotice());
        expect(gas.mails[0].htmlBody).toContain('size: 3.5mm');
    });

    it('編號夾帶換行或其他文字時，不會進入信件主旨', () => {
        const gas = loadGas();
        gas.post(newOrder({ orderId: 'ORD-123456\r\nBcc: evil@example.com' }));
        expect(gas.mails).toEqual([]);
        expect(gas.texts()[0]).not.toContain('evil');
        // 編號本身就不對，沒有東西可以查
        expect(gas.texts()[0]).not.toContain('查這個編號');

        gas.post({ type: 'custom_quote', quote_id: 'QT-1\r\nBcc: evil@example.com', customer: { name: '王小明', email: EMAIL } });
        gas.post({ type: 'custom_quote', quote_id: 'QT-1735500000000', customer: { name: '王小明', email: EMAIL } });
        gas.post({ type: 'custom_quote', quote_id: 'QT-123456', customer: { name: '王小明', email: EMAIL } });
        expect(gas.mails.map(mail => mail.subject)).toEqual([
            '【BCS 鍛造工坊】已收到您的報價需求', '【BCS 鍛造工坊】已收到您的報價需求', '【BCS 鍛造工坊】QT-123456 - 已收到您的報價需求',
        ]);
    });

    it('沒有查證過的回覆信，外部文字只留短短一段', () => {
        const LONG = '騙'.repeat(1000);
        const gas = loadGas();
        gas.post({ type: 'custom_quote', quote_id: 'QT-1', material: LONG, dimensions: { dimX: LONG, dimY: LONG, dimZ: LONG }, customer: { name: LONG, email: EMAIL } });
        gas.post({ type: 'registration', courseTitle: LONG, courseDate: LONG, parentName: LONG, childAge: LONG, note: LONG, phone: '0911222333', email: EMAIL });
        expect(gas.customerMails()).toHaveLength(2);
        for (const mail of gas.customerMails()) {
            expect(`${mail.subject}${mail.htmlBody}`.match(/騙+/g).every(part => part.length < 80)).toBe(true);
        }
    });

    it('收件人塞了多個信箱時不寄出（公開網址不能拿來群發）', () => {
        const recipients = `${EMAIL}, a@example.com; b@example.com`;
        const gas = loadGas();
        gas.post(newOrder({ paymentMethod: 'line_pay', customer: { name: '王小明', email: recipients } }));
        gas.post({ type: 'custom_quote', quote_id: 'Q-1', customer: { name: '王小明', email: recipients } });
        gas.post({ type: 'registration', courseTitle: '課程', parentName: '王小明', phone: '0911222333', email: recipients });
        expect(gas.mails.filter(mail => mail.to !== 'owner@example.com')).toEqual([]);
    });

    it.each([
        ['商品不是陣列', { items: 'oops' }], ['商品是 null', { items: null }], ['商品裡有 null', { items: [null, 5, 'x', []] }],
        ['姓名不是文字', { customerName: { a: 1 } }], ['沒有姓名', { customerName: null }],
    ])('訂單紀錄的內容格式不正常（%s）也不會讓新訂單通知消失', (_name, overrides) => {
        const gas = loadGas({ respond: answer(siteRecord({ ...UNPAID, ...overrides })) });
        expect(gas.post(newOrder())).toMatchObject({ status: 'success' });
        expect(gas.flexes()).toHaveLength(1);
        expect(gas.mails).toHaveLength(1);
        expect(gas.mails[0].htmlBody).not.toMatch(/undefined|null|\[object/);
    });

    it.each([['客人資料是字串', 'oops'], ['沒有客人資料', undefined], ['客人資料是陣列', []]])('通知裡的%s → 不寄信，但店主會知道', (_name, customer) => {
        const gas = loadGas({ respond: answer(siteRecord(UNPAID)) });
        expect(gas.post(newOrder({ customer }))).toMatchObject({ status: 'undelivered', reason: 'unverified' });
        expect(gas.mails).toEqual([]);
        expect(gas.texts()).toHaveLength(1);
        expect(gas.texts()[0]).toContain(ORDER_ID);
    });
});

describe('通知種類', () => {
    it('不認得的種類不會被當成新訂單、不寄訂單確認信', () => {
        const gas = loadGas({ respond: answer(siteRecord()) });
        expect(gas.post(newOrder({ type: 'payment_expired' }))).toEqual({ status: 'error', message: '無法辨識的通知種類' });
        expect(gas.mails).toEqual([]);
        expect(gas.linePushes).toEqual([]);
    });

    it.each(['null', '"text"', '[]', '5', 'not json', ''])('內容不是通知（%s）→ 回報失敗，不透露內部錯誤', (contents) => {
        const gas = loadGas({ respond: answer(siteRecord()) });
        const reply = gas.postRaw(contents);
        expect(['error', 'undelivered']).toContain(reply.status);
        if (reply.status === 'error') expect(reply).toEqual({ status: 'error', message: '通知處理失敗' });
        expect(JSON.stringify(reply)).not.toMatch(/TypeError|SyntaxError|undefined/);
        expect(gas.mails).toEqual([]);
    });
});

// ─── 通知不漏接、不被濫用 ──────────────────────────────────────────────────────

describe('LINE 推播失敗時改寄信給店主', () => {
    const quotaUsedUp = () => { throw new Error('Request failed for https://api.line.me returned code 429. Truncated server response: {"message":"You have reached your monthly limit."}'); };

    it('付款成功：客人照樣收到信，店主改由信件得知', () => {
        const gas = loadGas({ respond: answer(siteRecord()), line: quotaUsedUp });
        expect(gas.post(paidNotice())).toEqual({ status: 'success', type: 'payment_confirmed', id: ORDER_ID });
        expect(gas.customerMails()).toHaveLength(1);
        expect(gas.ownerMails()).toHaveLength(1);
        const [mail] = gas.ownerMails();
        expect(mail.subject).toContain(`付款成功 ${ORDER_ID} $560`);
        expect(mail.body).toContain('LINE 官方帳號本月的免費訊息則數已用完');
        expect(mail.htmlBody).toBeUndefined();
    });

    it('只有卡片格式被拒收時，改推純文字，不寄信', () => {
        const gas = loadGas({
            respond: answer(siteRecord()),
            line: push => { if (push.messages[0].type === 'flex') throw new Error('400'); return httpResponse(200, '{}'); },
        });
        expect(gas.post(paidNotice())).toMatchObject({ status: 'success' });
        expect(gas.texts()).toHaveLength(1);
        expect(gas.texts()[0]).toContain(`✅ 付款成功 ${ORDER_ID} $560`);
        expect(gas.ownerMails()).toEqual([]);
    });

    it('金流異常提醒、查證不過的提醒、客服詢問也一樣', () => {
        const gas = loadGas({ respond: () => httpResponse(404, { error: '查無訂單' }), line: quotaUsedUp });
        expect(gas.post({ type: 'system_alert', message: '⚠️ 訂單 ORD-1 重複付款' })).toEqual({ status: 'success', type: 'alert' });
        gas.post(paidNotice());
        gas.post({ type: 'inquiry', brand: '販創所', contact: '0911222333', messages: ['請問可以客製嗎？'] });
        expect(gas.ownerMails()).toHaveLength(3);
        expect(gas.ownerMails()[0].body).toContain('重複付款');
        expect(gas.ownerMails()[1].body).toContain('無法查證');
        expect(gas.ownerMails()[2].body).toContain('請問可以客製嗎？');
        expect(gas.ownerMails()[2].body).toContain('0911222333');
    });

    it('LINE 沒有設定時也改寄信', () => {
        const gas = loadGas({ respond: answer(siteRecord()), properties: { LINE_USER_ID: '' } });
        expect(gas.post(paidNotice())).toMatchObject({ status: 'success' });
        expect(gas.linePushes).toEqual([]);
        expect(gas.ownerMails()).toHaveLength(1);
    });

    it('兩個管道都不通 → 如實回覆官網沒有送達', () => {
        const paid = loadGas({ respond: answer(siteRecord()), line: quotaUsedUp, ownerEmail: '' });
        expect(paid.post(paidNotice())).toEqual({ status: 'undelivered', type: 'payment_confirmed', id: ORDER_ID, reason: 'owner_alert_failed' });
        expect(paid.customerMails()).toHaveLength(1);

        const alert = loadGas({ line: quotaUsedUp, ownerEmail: '' });
        expect(alert.post({ type: 'system_alert', message: 'x' })).toEqual({ status: 'error', message: '通知處理失敗' });
    });
});

describe('客人的信寄不出去時', () => {
    it.each([
        ['付款成功', paidNotice(), siteRecord(), 'payment_confirmed'],
        ['退款', refundNotice(), siteRecord({ paid: false, paymentStatus: 'refunded', refunds: [560] }), 'payment_refunded'],
        ['物流狀態：到店待取', logisticsNotice(), siteRecord({ logistics: shipment() }), 'logistics_status'],
    ])('%s → 提醒店主自行通知客人，並回覆官網沒有送達', (label, notice, record, type) => {
        const gas = loadGas({ respond: answer(record), mailQuota: 0 });
        expect(gas.post(notice)).toMatchObject({ status: 'undelivered', type, id: ORDER_ID, reason: 'mail_failed' });
        expect(gas.flexes()).toHaveLength(1);
        expect(gas.texts()).toHaveLength(1);
        expect(gas.texts()[0]).toContain(`訂單 ${ORDER_ID} 的「${label}」通知信沒有寄給客人`);
        expect(gas.texts()[0]).toContain('自行通知客人');
    });

    it('訂單確認信 → 提醒店主主動聯繫；銀行轉帳要一併提供匯款資訊', () => {
        const card = loadGas({ respond: answer(siteRecord(UNPAID)), mailQuota: 0 });
        expect(card.post(newOrder())).toEqual({ status: 'undelivered', type: 'new_order', id: ORDER_ID, reason: 'mail_failed' });
        expect(card.texts()).toHaveLength(1);
        expect(card.texts()[0]).toContain('確認信「沒有寄出」');
        expect(card.texts()[0]).not.toContain('匯款');

        const bank = loadGas({
            respond: url => (url === VERIFY_URL ? httpResponse(200, siteRecord({ ...UNPAID, paymentMethod: 'bank_transfer' })) : httpResponse(503, 'x')),
            mailQuota: 0,
        });
        bank.post(newOrder({ paymentMethod: 'bank_transfer' }));
        expect(bank.texts()).toHaveLength(1);
        expect(bank.texts()[0]).toContain('提供匯款資訊');
    });
});

describe('寄信額度保留給已查證的通知', () => {
    /** 官網上每一個編號都有一張還沒付款的訂單 */
    const anyOrder = (_url, options) => httpResponse(200, siteRecord({ ...UNPAID, orderId: JSON.parse(options.payload).orderId }));

    it('詢價與報名信用到剩 40 封就停、訂單確認信剩 20 封停；付款成功信仍然寄得出去', () => {
        let respond = anyOrder;
        const gas = loadGas({ respond: (...args) => respond(...args), mailQuota: 46 });
        for (let round = 0; round < 30; round++) {
            gas.post({ type: 'custom_quote', quote_id: 'QT-1', method: 'laser', customer: { name: '王小明', email: EMAIL } });
            gas.post({ type: 'registration', courseTitle: '課程', parentName: '王小明', phone: '0911222333', email: EMAIL });
            gas.post(newOrder({ orderId: `ORD-${100000 + round}` }));
        }
        expect(gas.quota.left).toBe(20);
        const isOrderMail = mail => mail.subject.includes('訂單確認');
        expect(gas.mails.slice(0, 6).some(mail => !isOrderMail(mail))).toBe(true);
        expect(gas.mails.slice(6)).toHaveLength(20);
        expect(gas.mails.slice(6).every(isOrderMail)).toBe(true);

        respond = answer(siteRecord());
        expect(gas.post(paidNotice())).toMatchObject({ status: 'success' });
        expect(gas.mails.at(-1)).toMatchObject({ to: EMAIL, subject: expect.stringContaining('付款成功') });
        expect(gas.quota.left).toBe(19);
    });

    it('LINE 額度也用完時，匿名通知的備援信同樣不可動用保留額度', () => {
        const gas = loadGas({ respond: answer(siteRecord()), mailQuota: 22, line: () => { throw new Error('429'); } });
        for (let i = 0; i < 10; i++) gas.post({ type: 'inquiry', contact: '0911222333', messages: [`第 ${i} 則`] });
        expect(gas.quota.left).toBe(20);
        expect(gas.post(paidNotice())).toMatchObject({ status: 'success' });
        expect(gas.quota.left).toBe(18); // 客人的付款成功信 + 店主的備援信
    });

    it('查不到剩餘額度時照常寄送', () => {
        const gas = loadGas({ respond: anyOrder, mailQuota: null });
        gas.post(newOrder());
        expect(gas.mails).toHaveLength(1);
    });
});

describe('系統提醒的每小時上限', () => {
    const alertOnce = (gas, message = '⚠️ 庫存警報') => gas.post({ type: 'system_alert', message });

    it('一般情況原樣推送，並註明以後台資料為準', () => {
        const gas = loadGas();
        expect(alertOnce(gas, '⚠️ 庫存警報通知\n- 壓克力板: 剩餘 2')).toEqual({ status: 'success', type: 'alert' });
        expect(gas.texts()).toHaveLength(1);
        expect(gas.texts()[0]).toContain('⚠️ 庫存警報通知\n- 壓克力板: 剩餘 2');
        expect(gas.texts()[0]).toContain('以後台資料為準');
        expect(gas.requests).toEqual([]);
    });

    it.each([['很長的文字', '警'.repeat(20000)], ['拆開網址後會變長的文字', 'a.bb'.repeat(5000)]])(
        '%s：截斷在 LINE 的上限以內，警語不會被擠掉', (_name, message) => {
            const gas = loadGas();
            for (let i = 0; i < 20; i++) alertOnce(gas, message);
            for (const text of gas.texts()) {
                expect(text.length).toBeLessThanOrEqual(5000);
                expect(text).toContain('以後台資料為準');
            }
            expect(gas.texts().at(-1)).toContain('若您沒有在做測試，可能有人在濫用通知網址。');
        },
    );

    it('第 20 則附上暫停說明，之後不再推送並回覆 throttled；下一個小時恢復', () => {
        const gas = loadGas();
        for (let i = 1; i <= 19; i++) alertOnce(gas, `第 ${i} 則`);
        expect(gas.texts().some(text => text.includes('整點前不再推送'))).toBe(false);
        expect(alertOnce(gas, '第 20 則')).toEqual({ status: 'success', type: 'alert' });
        expect(gas.texts().at(-1)).toContain('第 20 則');
        expect(gas.texts().at(-1)).toContain('整點前不再推送');

        for (let i = 21; i <= 200; i++) {
            expect(alertOnce(gas, `第 ${i} 則`)).toEqual({ status: 'undelivered', type: 'alert', reason: 'throttled' });
        }
        expect(gas.texts()).toHaveLength(20);

        gas.clock.now += 60 * 60 * 1000;
        expect(alertOnce(gas, '下一個小時')).toEqual({ status: 'success', type: 'alert' });
        expect(gas.texts()).toHaveLength(21);
    });

    it('偽造的付款通知灌爆時一樣設限，但不影響系統提醒與真正的付款通知', () => {
        let forged = true;
        const gas = loadGas({ respond: () => (forged ? httpResponse(404, { error: '查無訂單' }) : httpResponse(200, siteRecord())) });
        for (let i = 0; i < 60; i++) gas.post(paidNotice());
        expect(gas.texts()).toHaveLength(20);
        expect(gas.texts().at(-1)).toContain('整點前不再推送');

        expect(alertOnce(gas)).toEqual({ status: 'success', type: 'alert' });
        forged = false;
        expect(gas.post(paidNotice())).toMatchObject({ status: 'success' });
        expect(gas.flexes()).toHaveLength(1);
        expect(gas.mails).toHaveLength(1);
    });

    it('計數服務異常時照常推送', () => {
        const gas = loadGas();
        gas.sandbox.CacheService.getScriptCache = () => { throw new Error('cache down'); };
        for (let i = 0; i < 30; i++) alertOnce(gas);
        expect(gas.texts()).toHaveLength(30);
    });
});

describe('官網後端送出的系統提醒（附有查證碼）', () => {
    const TOKEN = '3f2b8a52-6c0e-4d6b-9a37-1f0c5d9e7a21';
    const FOOTER = '沒有身分驗證';
    const alertWith = (alertToken, message = '⚠️ 訂單 ORD-123456 重複付款，請到 https://vendor.ecpay.com.tw 退款') => (
        { type: 'system_alert', message, alertToken });

    it('官網確認過 → 原樣推送，不附警語', () => {
        const gas = loadGas({ respond: answer({ alertVerified: true }) });
        expect(gas.post(alertWith(TOKEN))).toEqual({ status: 'success', type: 'alert' });
        expect(gas.requests).toHaveLength(1);
        expect(gas.requests[0].url).toBe(VERIFY_URL);
        expect(JSON.parse(gas.requests[0].options.payload)).toEqual({ alertToken: TOKEN });
        expect(gas.texts()).toEqual(['⚠️ 訂單 ORD-123456 重複付款，請到 https://vendor.ecpay.com.tw 退款']);
    });

    it.each([
        ['查無這則提醒', () => httpResponse(404, { error: '查無這則提醒' })],
        ['官網連不上', () => httpResponse(503, 'x')],
        ['官網沒有明確說是真的', answer({ alertVerified: 'true' })],
        ['拿訂單的查證結果來冒充', answer(siteRecord())],
    ])('%s → 仍然推送，但附上警語、網址不可點', (_name, respond) => {
        const gas = loadGas({ respond });
        expect(gas.post(alertWith(TOKEN))).toEqual({ status: 'success', type: 'alert' });
        expect(gas.texts()).toHaveLength(1);
        expect(gas.texts()[0]).toContain('重複付款');
        expect(gas.texts()[0]).toContain(FOOTER);
        expect(gas.texts()[0]).not.toContain('https://');
    });

    it.each([['格式不對', 'abc'], ['不是文字', { a: 1 }], ['空值', null]])('查證碼%s → 不詢問官網，當成來路不明', (_name, alertToken) => {
        const gas = loadGas({ respond: answer({ alertVerified: true }) });
        gas.post(alertWith(alertToken));
        expect(gas.requests).toEqual([]);
        expect(gas.texts()[0]).toContain(FOOTER);
    });

    it('外人灌爆提醒之後，真正的提醒仍然推得出去；自己的上限是每小時 60 則', () => {
        const gas = loadGas({ respond: answer({ alertVerified: true }) });
        for (let i = 0; i < 40; i++) gas.post({ type: 'system_alert', message: '垃圾' });
        expect(gas.texts()).toHaveLength(20);
        for (let i = 1; i <= 59; i++) gas.post(alertWith(TOKEN, `第 ${i} 則`));
        expect(gas.texts().at(-1)).toBe('第 59 則');
        expect(gas.post(alertWith(TOKEN, '第 60 則'))).toMatchObject({ status: 'success' });
        expect(gas.texts().at(-1)).toContain('同類提醒已達 60 則');
        expect(gas.post(alertWith(TOKEN, '第 61 則'))).toEqual({ status: 'undelivered', type: 'alert', reason: 'throttled' });
        expect(gas.texts()).toHaveLength(80);
    });

    it('LINE 送不出去時改寄信，可以動用保留的寄信額度', () => {
        const gas = loadGas({ respond: answer({ alertVerified: true }), mailQuota: 5, line: () => { throw new Error('429'); } });
        expect(gas.post(alertWith(TOKEN))).toEqual({ status: 'success', type: 'alert' });
        expect(gas.ownerMails()).toHaveLength(1);
        expect(gas.post({ type: 'system_alert', message: '垃圾' })).toEqual({ status: 'error', message: '通知處理失敗' });
        expect(gas.ownerMails()).toHaveLength(1);
    });
});

describe('詢價、客服詢問、課程報名：沒有送達時如實回覆', () => {
    const quote = { type: 'custom_quote', quote_id: 'QT-1', customer: { name: '王小明', email: EMAIL } };
    const inquiry = { type: 'inquiry', contact: '0911222333', messages: ['請問'] };
    const registration = { type: 'registration', courseTitle: '課程', parentName: '王小明', phone: '0911222333', email: null };

    it('正常情況回覆成功', () => {
        const gas = loadGas();
        expect(gas.post(quote)).toEqual({ status: 'success', id: 'QT-1' });
        expect(gas.post(inquiry)).toEqual({ status: 'success', type: 'inquiry' });
        expect(gas.post(registration)).toEqual({ status: 'success', type: 'registration' });
    });

    it('LINE 與管理員信箱都不通 → 不說成功', () => {
        const gas = loadGas({ line: () => { throw new Error('429'); }, ownerEmail: '' });
        expect(gas.post(quote)).toEqual({ status: 'undelivered', type: 'custom_quote', id: 'QT-1', reason: 'owner_alert_failed' });
        expect(gas.post(inquiry)).toEqual({ status: 'undelivered', type: 'inquiry', reason: 'owner_alert_failed' });
        expect(gas.customerMails()).toHaveLength(1); // 客人的詢價回覆照寄
    });
});

describe('testPaymentVerifyConnection（部署後自我檢查）', () => {
    const run = respond => {
        const gas = loadGas({ respond });
        const result = gas.sandbox.testPaymentVerifyConnection();
        return { gas, result, log: gas.consoleLines.join('\n') };
    };

    it('官網以 JSON 回覆「查無訂單」＝連線正常', () => {
        const { gas, result, log } = run(() => httpResponse(404, { error: '查無訂單' }));
        expect(result.reason).toBe('not_found');
        expect(log).toContain('✅');
        expect(gas.mails).toEqual([]);
        expect(gas.linePushes).toEqual([]);
    });

    it.each([
        ['官網還沒有這支 API（回首頁）', () => httpResponse(200, '<html></html>'), '還沒部署'],
        ['官網的 404 頁面', () => httpResponse(404, 'The page could not be found'), '還沒部署'],
        ['連不上', () => { throw new Error('DNS error'); }, '連不上官網'],
        ['官網 5xx', () => httpResponse(500, 'x'), '連不上官網'],
    ])('%s → 顯示 ❌ 與原因', (_name, respond, hint) => {
        const { log } = run(respond);
        expect(log).toContain('❌');
        expect(log).toContain(hint);
        expect(log).toContain('訂單確認信也不會列出商品、金額與匯款帳號');
        expect(log).not.toContain('✅');
    });
});

// ─── 與官網後端接起來 ─────────────────────────────────────────────────────────

describe('與官網後端的實際資料對接', () => {
    const STAGE = { merchantId: '3002607', hashKey: 'pwFHCqoQZGmho4w6', hashIv: 'EkRm7iFT261dpevs' }; // 綠界公開的測試特店
    const TRADE_NO = '2612290000000001';
    let db;

    const call = async (action, body, headers = {}) => {
        const res = createFakeResponse();
        await ecpayApi({
            method: 'POST', query: { action }, url: `/api/ecpay?action=${action}`, body,
            headers: { host: 'preview.example.test', 'x-forwarded-proto': 'https', ...headers },
        }, res);
        return res;
    };
    /** 官網後端實際送給 GAS 的內容（經過 JSON 傳輸） */
    const sentNotice = type => JSON.parse(JSON.stringify(notifyGASServer.mock.calls.map(([payload]) => payload).find(payload => payload.type === type)));
    /**
     * 讓通知腳本問真正的查證 API。GAS 的網路呼叫是同步的，所以分兩次執行：
     * 第一次記下它會問什麼，拿這個問題取得 API 的回答後，再完整處理一次。
     */
    async function deliverToGas(notice) {
        let question = null;
        loadGas({ respond: (_url, options) => { question = options.payload; return httpResponse(503, ''); } }).post(notice);
        const verified = await call('verify', JSON.parse(question));
        const gas = loadGas({
            respond: (url, options) => {
                expect([url, options.payload]).toEqual([VERIFY_URL, question]);
                return httpResponse(verified.statusCode, verified.body);
            },
        });
        return { gas, reply: gas.post(notice) };
    }

    beforeEach(async () => {
        vi.clearAllMocks();
        for (const [name, value] of Object.entries({
            ECPAY_PAYMENT_ENABLED: 'true',
            ECPAY_PAYMENT_MERCHANT_ID: STAGE.merchantId,
            ECPAY_PAYMENT_HASH_KEY: STAGE.hashKey,
            ECPAY_PAYMENT_HASH_IV: STAGE.hashIv,
            ECPAY_PAYMENT_BASE_URL: 'https://payment-stage.ecpay.com.tw',
            ECPAY_PAYMENT_CALLBACK_BASE_URL: '',
            VERCEL_ENV: 'preview',
            LINE_PAY_CHANNEL_ID: '',
            LINE_PAY_CHANNEL_SECRET: '',
        })) vi.stubEnv(name, value);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'log').mockImplementation(() => {});
        assertAdmin.mockResolvedValue({ id: 'admin', email: 'owner@example.com' });

        db = createFakeSupabase({
            tables: {
                orders: [{
                    id: RECEIPT, order_id: ORDER_ID, total_amount: 560, coupon_code: null, status: 'pending',
                    items: [{ productId: 'p1', productName: '壓克力燈', quantity: 1, price: 500 }],
                    user_info: { shippingMethod: 'store', email: EMAIL, name: '王小明', phone: '0911222333' },
                    payment_method: 'credit_card', payment_status: 'pending', payment_ref: null, paid_at: null, admin_notes: '',
                }],
                products: [{
                    id: 'p1', name: '壓克力燈', price: 500, sale_price: null, pricing_logic: null,
                    config_schema: [{ name: 'size', label: '尺寸', options: [{ value: 'l', label: '大（20 公分）' }] }],
                    is_active: true, allowed_shipping_methods: ['store'],
                }],
                shipping_methods: [{ id: 'store', price: 60, free_shipping_threshold: 599, is_active: true }],
                notification_failures: [],
            },
        });
        getSupabaseAdmin.mockReturnValue(db);
    });

    /** 走一次真正的付款：結帳 → 綠界的付款成功通知 */
    async function payByCard() {
        const checkout = await call('checkout', { orderId: ORDER_ID, receipt: RECEIPT });
        const merchantTradeNo = checkout.body.fields.MerchantTradeNo;
        // 綠界的查詢結果：已付款
        const trade = {
            CustomField1: compactId(RECEIPT), MerchantID: STAGE.merchantId, MerchantTradeNo: merchantTradeNo,
            TradeAmt: '560', TradeNo: TRADE_NO, TradeStatus: '1', PaymentDate: '2026/12/29 12:00:00', PaymentType: 'Credit_CreditCard',
        };
        trade.CheckMacValue = signFields(trade, STAGE);
        vi.stubGlobal('fetch', vi.fn(async () => ({
            ok: true, status: 200, text: async () => Object.entries(trade).map(([key, value]) => `${key}=${value}`).join('&'),
        })));
        const paid = {
            CustomField1: compactId(RECEIPT), MerchantID: STAGE.merchantId, MerchantTradeNo: merchantTradeNo, RtnCode: '1', RtnMsg: '交易成功',
            TradeNo: TRADE_NO, TradeAmt: '560', PaymentDate: '2026/12/29 12:00:00', PaymentType: 'Credit_CreditCard', SimulatePaid: '0',
        };
        paid.CheckMacValue = signFields(paid, STAGE);
        const ack = await call('notify', paid);
        expect(ack.body).toBe('1|OK');
    }

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('下單 → 結帳頁送出的通知能通過查證，確認信的商品與金額來自資料庫', async () => {
        const items = [{ productId: 'p1', productName: '壓克力燈', size: 'l', quantity: 1, price: 500 }];
        db.tables.orders[0].items = items;
        const customer = {
            name: '王小明', phone: '0911222333', email: EMAIL, shippingMethod: 'store', needProof: 'no',
            cvsStoreBrand: 'UNIMARTC2C', cvsStoreId: '991182', cvsStoreName: '永康門市', cvsStoreAddress: '臺南市永康區',
        };
        const placed = buildOrderData({
            items, customer, products: db.tables.products, paymentMethod: 'credit_card',
            summary: { shipping: 60, total: 560, couponCode: null, discount: 0 },
        });
        const { gas, reply } = await deliverToGas(JSON.parse(JSON.stringify({ ...placed, orderId: ORDER_ID, receipt: RECEIPT })));
        expect(reply).toEqual({ status: 'success', type: 'new_order', id: ORDER_ID });
        const [mail] = gas.customerMails();
        for (const text of ['王小明', '壓克力燈', '大（20 公分）', '$560', `<a href="${PAY_URL}"`]) expect(mail.htmlBody).toContain(text);
        const flex = JSON.stringify(gas.flexes()[0]);
        for (const text of ['大（20 公分）', '7-11', '永康門市', '尚未付款', '0911222333']) expect(flex).toContain(text);
        expect(gas.texts()).toEqual([]);
    });

    it('綠界物流通知 → 官網先更新訂單，再由通知腳本寄出「到店待取」', async () => {
        const logistics = { merchantId: '2000933', key: 'unit-test-key-01', iv: 'unit-test-iv-001' };
        vi.stubEnv('ECPAY_LOGISTICS_MERCHANT_ID', logistics.merchantId);
        vi.stubEnv('ECPAY_LOGISTICS_HASH_KEY', logistics.key);
        vi.stubEnv('ECPAY_LOGISTICS_HASH_IV', logistics.iv);
        vi.stubEnv('ECPAY_LOGISTICS_BASE_URL', 'https://logistics-stage.ecpay.com.tw');
        Object.assign(db.tables.orders[0], {
            status: 'shipped', logistics_id: '1234567', logistics_sub_type: 'UNIMARTC2C', logistics_status: '2030',
            logistics_status_at: '2026-12-29T04:00:00.000Z', shipment_no: 'D88790793890', cvs_store_name: '永康門市', cvs_store_address: '臺南市永康區',
        });
        const fields = {
            MerchantID: logistics.merchantId, AllPayLogisticsID: '1234567', RtnCode: '2073', RtnMsg: '包裹配達取件門市',
            UpdateStatusDate: '2026/12/30 10:00:00',
        };
        const res = createFakeResponse();
        await statusWebhook({
            method: 'POST', headers: {}, body: { ...fields, CheckMacValue: generateCheckMacValue(fields, logistics.key, logistics.iv, 'md5') },
        }, res);
        expect(res.body).toBe('1|OK');

        const { gas, reply } = await deliverToGas(sentNotice('logistics_status'));
        expect(reply).toEqual({ status: 'success', type: 'logistics_status', id: ORDER_ID, milestone: 'arrived' });
        for (const text of ['到店待取', '永康門市', '臺南市永康區', 'D88790793890']) expect(gas.customerMails()[0].htmlBody).toContain(text);
    });

    it('後端的店主提醒帶有查證碼 → 原樣推送；外人照抄內容、沒有查證碼時會附上警語', async () => {
        await recordProblem(db, 'ecpay_duplicate_payment', { orderId: ORDER_ID }, '⚠️ 訂單 ORD-123456 重複付款');
        const alert = sentNotice('system_alert');
        const genuine = await deliverToGas(alert);
        expect(genuine.reply).toEqual({ status: 'success', type: 'alert' });
        expect(genuine.gas.texts()).toEqual(['⚠️ 訂單 ORD-123456 重複付款']);

        const copied = await deliverToGas({ ...alert, alertToken: '3f2b8a52-6c0e-4d6b-9a37-1f0c5d9e7a21' });
        expect(copied.gas.texts()[0]).toContain('沒有身分驗證');
    });

    it('刷卡成功 → 後端送出的通知能通過查證，客人收到的金額與交易編號正確', async () => {
        await payByCard();
        const { gas, reply } = await deliverToGas(sentNotice('payment_confirmed'));
        expect(reply).toEqual({ status: 'success', type: 'payment_confirmed', id: ORDER_ID });
        const [mail] = gas.customerMails();
        expect(mail.subject).toBe(`【測試】【BCS 付款成功】${ORDER_ID} - 已收到您的信用卡付款`); // 測試特店的交易
        for (const text of ['$560', TRADE_NO, '壓克力燈', '王小明', '信用卡（綠界科技 ECPay）']) expect(mail.htmlBody).toContain(text);
    });

    it('後台記錄部分退款、再退完 → 兩封信的說法各自正確', async () => {
        await payByCard();
        const headers = { authorization: 'Bearer admin-token' };
        expect((await call('refund', { orderId: ORDER_ID, rowId: RECEIPT, refundAmount: 100 }, headers)).statusCode).toBe(200);
        const partial = await deliverToGas(sentNotice('payment_refunded'));
        expect(partial.reply).toMatchObject({ status: 'success', type: 'payment_refunded' });
        expect(partial.gas.customerMails()[0].htmlBody).toContain('退款類型：<b>部分退款</b>');
        expect(partial.gas.customerMails()[0].htmlBody).toContain('$100');

        notifyGASServer.mockClear();
        expect((await call('refund', { orderId: ORDER_ID, rowId: RECEIPT, refundAmount: 460 }, headers)).statusCode).toBe(200);
        const lastNotice = sentNotice('payment_refunded');
        const final = await deliverToGas(lastNotice);
        expect(final.reply).toMatchObject({ status: 'success' });
        expect(final.gas.customerMails()[0].htmlBody).toContain('本次退款金額：<b>$460</b>');
        expect(final.gas.customerMails()[0].htmlBody).toContain('款項已全數退還');

        // 拿真正的通知改金額：官網沒有這筆退款紀錄，不會寄出
        const altered = await deliverToGas({ ...lastNotice, refundAmount: 300 });
        expect(altered.reply).toMatchObject({ status: 'undelivered', reason: 'unverified' });
        expect(altered.gas.mails).toEqual([]);
    });

    it('別人拿不到憑證就無法冒用：憑證、信箱任何一個不對，GAS 都不寄信', async () => {
        await payByCard();
        const notice = sentNotice('payment_confirmed');
        const wrongReceipt = await deliverToGas({ ...notice, receipt: '11111111-2222-4333-8444-555555555555' });
        expect(wrongReceipt.reply).toMatchObject({ status: 'undelivered', reason: 'unverified' });
        expect(wrongReceipt.gas.mails).toEqual([]);

        const wrongEmail = await deliverToGas({ ...notice, customer: { ...notice.customer, email: 'evil@example.com' } });
        expect(wrongEmail.reply).toMatchObject({ status: 'undelivered', reason: 'unverified' });
        expect(wrongEmail.gas.mails).toEqual([]);
    });
});
