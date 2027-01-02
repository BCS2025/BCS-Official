import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

// google_script_v2.js 是整份貼到 Google Apps Script 執行的腳本。
// 這裡用只含 GAS 服務替身的沙盒載入它，驗證訂單確認信的匯款資訊行為與課程報名通知。
// 沙盒刻意不提供 CacheService、LockService 與寄信額度查詢：這些服務異常時，通知仍要照常寄出。
// 通知查證、信用卡訂單、付款成功／退款／物流通知與內容跳脫，另見 gasPaymentVerify.test.js。
const source = fs.readFileSync(fileURLToPath(new URL('../../google_script_v2.js', import.meta.url)), 'utf8');

const LINE_PUSH_URL = 'https://api.line.me/v2/bot/message/push';
const VERIFY_PATH = '/api/ecpay?action=verify';
const RECEIPT = '887f6b32-ec2c-405d-9a5c-89ac65cf15e9';
const BANK = { bank: '測試銀行 (999)', account: '9081-7263-5544', accountName: '測試戶名' };
// 新版官網 API：收件信箱與訂單相符時才會回 recipientVerified，並附上資料庫中的訂單金額
const VERIFIED = { ...BANK, recipientVerified: true, totalAmount: 2478 };

function httpResponse(status, body = '', headers = {}) {
    return {
        getResponseCode: () => status,
        getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)),
        getHeaders: () => headers,
    };
}

/** 官網的訂單紀錄（查證 API 的回覆） */
function siteOrder(overrides = {}) {
    return {
        orderId: 'ORD-123456',
        recipientVerified: true,
        customerName: '王小明',
        items: [{ productId: 'p1', productName: '壓克力燈', quantity: 2 }],
        paymentMethod: 'bank_transfer',
        paymentStatus: 'pending',
        orderStatus: 'pending',
        paid: false,
        totalAmount: 2478,
        refunds: [],
        transactionId: null,
        paidAt: null,
        test: false,
        logistics: null,
        ...overrides,
    };
}
const siteHas = overrides => () => httpResponse(200, siteOrder(overrides));

/**
 * @param {object} [options]
 * @param {Function} [options.respond]  匯款資訊 API 的回應
 * @param {Function} [options.verify]   查證 API 的回應；預設有一張還沒付款的銀行轉帳訂單
 */
function loadGas({ respond, verify = siteHas(), properties = {}, ownerEmail = 'owner@example.com' } = {}) {
    const mails = [];
    const linePushes = [];
    const verifyRequests = [];
    const bankRequests = [];
    const props = { LINE_CHANNEL_ACCESS_TOKEN: 'token', LINE_USER_ID: 'admin', ...properties };
    const sandbox = {
        console: { log() {}, warn() {}, error() {} },
        Logger: { log() {} },
        PropertiesService: { getScriptProperties: () => ({ getProperty: key => props[key] ?? null }) },
        ContentService: { createTextOutput: text => ({ text }) },
        MailApp: { sendEmail: mail => mails.push(mail) },
        Session: { getEffectiveUser: () => ({ getEmail: () => ownerEmail }) },
        Utilities: { formatDate: () => '2026/12/27 12:00', sleep() {} },
        UrlFetchApp: {
            fetch(url, options) {
                if (url === LINE_PUSH_URL) {
                    linePushes.push(JSON.parse(options.payload));
                    return httpResponse(200, '{}');
                }
                if (url.endsWith(VERIFY_PATH)) {
                    verifyRequests.push({ url, options });
                    return verify(url, options);
                }
                bankRequests.push({ url, options });
                if (!respond) throw new Error('unexpected request to ' + url);
                return respond(url, options);
            },
        },
    };
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox, { filename: 'google_script_v2.js' });
    const post = data => JSON.parse(sandbox.doPost({ postData: { contents: JSON.stringify(data) } }).text);
    const alerts = () => linePushes.flatMap(p => p.messages).filter(m => m.type === 'text').map(m => m.text);
    const cards = () => linePushes.flatMap(p => p.messages).filter(m => m.type === 'flex');
    return { sandbox, post, mails, linePushes, verifyRequests, bankRequests, alerts, cards };
}

function order(overrides = {}) {
    return {
        orderId: 'ORD-123456',
        receipt: RECEIPT,
        paymentMethod: 'bank_transfer',
        totalAmount: 2478,
        customer: { name: '王小明', email: 'customer@example.com', phone: '0900000000', shippingMethod: 'store' },
        items: [{ productId: 'p1', productName: '壓克力燈', quantity: 2 }],
        ...overrides,
    };
}
const SENT = { status: 'success', type: 'new_order', id: 'ORD-123456' };
const NOT_VERIFIED = { status: 'undelivered', type: 'new_order', id: 'ORD-123456', reason: 'unverified' };

const ACCOUNT_LIKE = /\d{3,}[-\s]?\d{3,}[-\s]?\d{4,}/;
function paymentSection(html) {
    const start = html.indexOf('下一步：付款與確認');
    const end = html.indexOf('查看物流追蹤');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return html.slice(start, end);
}

describe('GAS 腳本原始碼', () => {
    it('不含任何寫死的匯款帳號或佔位 LINE 帳號', () => {
        expect(source).not.toContain('123-456-7890');
        expect(source).not.toContain('822 (中信)');
        expect(source).not.toContain('@bcs_official');
        expect(source).not.toMatch(/匯至[^\n]*\d{3}[-\s]?\d{3}[-\s]?\d{4}/);
    });
});

describe('訂單確認信：銀行轉帳', () => {
    it('以訂單編號＋憑證向官網查詢，並把查到的銀行、帳號、戶名寫進信件', () => {
        const gas = loadGas({
            properties: { BCS_BASE_URL: 'https://www.bcs.tw' },
            respond: () => httpResponse(200, VERIFIED),
        });
        expect(gas.post(order())).toEqual(SENT);

        expect(gas.verifyRequests.map(request => request.url)).toEqual(['https://www.bcs.tw/api/ecpay?action=verify']);
        expect(gas.bankRequests).toHaveLength(1);
        const [{ url, options }] = gas.bankRequests;
        expect(url).toBe('https://www.bcs.tw/api/payment/bank-transfer');
        expect(options.method).toBe('post');
        expect(options.contentType).toBe('application/json');
        expect(options.followRedirects).toBe(false);
        expect(JSON.parse(options.payload)).toEqual({ orderId: 'ORD-123456', receipt: RECEIPT, email: 'customer@example.com' });

        expect(gas.mails).toHaveLength(1);
        expect(gas.mails[0].to).toBe('customer@example.com');
        const section = paymentSection(gas.mails[0].htmlBody);
        expect(section).toContain('測試銀行 (999)');
        expect(section).toContain('9081-7263-5544');
        expect(section).toContain('測試戶名');
        expect(section).toContain('https://lin.ee/ax9WURy');
        expect(gas.alerts()).toEqual([]);
    });

    it('未設定戶名時不顯示戶名欄', () => {
        const gas = loadGas({ respond: () => httpResponse(200, { bank: BANK.bank, account: BANK.account, recipientVerified: true, totalAmount: 2478 }) });
        gas.post(order());
        const section = paymentSection(gas.mails[0].htmlBody);
        expect(section).toContain('9081-7263-5544');
        expect(section).not.toContain('戶名');
    });

    it('預設網址 bcs.tw 的 307 轉址會以相同 POST 內容跟到 www.bcs.tw', () => {
        const gas = loadGas({
            respond: url => (url === 'https://bcs.tw/api/payment/bank-transfer'
                ? httpResponse(307, 'Redirecting...', { location: 'https://www.bcs.tw/api/payment/bank-transfer' })
                : httpResponse(200, VERIFIED)),
        });
        gas.post(order());
        expect(gas.bankRequests.map(r => r.url)).toEqual([
            'https://bcs.tw/api/payment/bank-transfer',
            'https://www.bcs.tw/api/payment/bank-transfer',
        ]);
        expect(gas.bankRequests[1].options.method).toBe('post');
        expect(gas.bankRequests[1].options.payload).toBe(gas.bankRequests[0].options.payload);
        expect(paymentSection(gas.mails[0].htmlBody)).toContain('9081-7263-5544');
    });

    it('轉址到官網以外的網域時不跟隨、不顯示帳號', () => {
        const gas = loadGas({
            respond: url => (url.startsWith('https://bcs.tw/')
                ? httpResponse(302, '', { Location: 'https://evil.example/api/payment/bank-transfer' })
                : httpResponse(200, { bank: '假銀行', account: '5550-1234-9999' })),
        });
        gas.post(order());
        expect(gas.bankRequests).toHaveLength(1);
        const section = paymentSection(gas.mails[0].htmlBody);
        expect(section).not.toContain('假銀行');
        expect(section).not.toMatch(ACCOUNT_LIKE);
        expect(gas.alerts()).toHaveLength(1);
    });

    const failures = [
        ['官網查無訂單 (404)', () => httpResponse(404, { error: '查無待轉帳訂單。' }), '查無這筆待轉帳訂單'],
        ['官網未設定匯款資訊 (503)', () => httpResponse(503, { error: '請稍後再試' }), 'HTTP 503'],
        ['官網回傳非 JSON', () => httpResponse(200, '<html>Just a moment...</html>'), '不完整'],
        ['官網回傳缺帳號', () => httpResponse(200, { bank: BANK.bank }), '不完整'],
        ['連線失敗', () => { throw new Error('DNS error'); }, '無法連線'],
        ['官網回傳佔位帳號 123-456-7890', () => httpResponse(200, { bank: '822 (中信)', account: '123-456-7890' }), '佔位'],
        ['官網回傳佔位帳號 0000000000', () => httpResponse(200, { bank: BANK.bank, account: '0000000000' }), '佔位'],
        ['官網未確認收件信箱（舊版 API 只回帳號）', () => httpResponse(200, BANK), '收件信箱已驗證'],
        ['收件信箱與訂單紀錄不符 (403)', () => httpResponse(403, { error: '收件信箱與訂單不符。' }), '與訂單紀錄不符'],
        ['官網未回傳訂單金額', () => httpResponse(200, { ...BANK, recipientVerified: true }), '缺少訂單金額'],
    ];
    it.each(failures)('%s → 信件不顯示任何帳號，並通知管理員', (_name, respond, reason) => {
        const gas = loadGas({ respond });
        expect(gas.post(order())).toEqual(SENT);

        expect(gas.mails).toHaveLength(1);
        const section = paymentSection(gas.mails[0].htmlBody);
        expect(section).not.toMatch(ACCOUNT_LIKE);
        expect(section).not.toContain('822');
        expect(section).toContain('下單完成頁面');
        expect(section).toContain('ORD-123456');
        expect(section).toContain('https://lin.ee/ax9WURy');

        const alerts = gas.alerts();
        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toContain('ORD-123456');
        expect(alerts[0]).toContain('沒有附上匯款帳號');
        expect(alerts[0]).toContain(reason);
        // 管理員仍會收到原本的新訂單 Flex 通知
        expect(gas.cards()).toHaveLength(1);
    });

    it.each([
        ['沒有憑證（舊版前端）', { receipt: undefined }],
        ['憑證格式不符', { receipt: 'not-a-uuid' }],
        ['訂單編號格式不符', { orderId: 'ORD-1' }],
    ])('%s → 不呼叫官網、不寄信，並通知管理員', (_name, overrides) => {
        const gas = loadGas({ respond: () => httpResponse(200, VERIFIED) });
        expect(gas.post(order(overrides))).toMatchObject({ status: 'undelivered', reason: 'unverified' });
        expect(gas.verifyRequests).toHaveLength(0);
        expect(gas.bankRequests).toHaveLength(0);
        expect(gas.mails).toHaveLength(0);
        expect(gas.alerts()).toHaveLength(1);
    });

    it('付款方式以官網的訂單紀錄為準：通知沒帶或寫成別的，都照紀錄處理', () => {
        for (const paymentMethod of [undefined, 'line_pay', 'something_new']) {
            const gas = loadGas({ respond: () => httpResponse(200, VERIFIED) });
            gas.post(order({ paymentMethod }));
            expect(gas.bankRequests).toHaveLength(1);
            expect(paymentSection(gas.mails[0].htmlBody)).toContain('9081-7263-5544');
        }
    });

    it('官網的查證功能連不上時不顯示帳號，也不去查詢帳號', () => {
        const gas = loadGas({ respond: () => httpResponse(200, VERIFIED), verify: () => httpResponse(503, 'x') });
        expect(gas.post(order())).toEqual(NOT_VERIFIED);
        expect(gas.bankRequests).toHaveLength(0);
        const section = paymentSection(gas.mails[0].htmlBody);
        expect(section).not.toMatch(ACCOUNT_LIKE);
        expect(section).toContain('下單完成頁面');
        expect(section).toContain('ORD-123456');
        expect(JSON.stringify(gas.cards()[0])).toContain('未經查證');
    });
});

describe('訂單確認信：收件人與金額綁定訂單紀錄', () => {
    it('附有帳號的信，金額採用官網回傳的訂單金額，而不是通知自報的金額', () => {
        const gas = loadGas({ respond: () => httpResponse(200, VERIFIED) });
        gas.post(order({ totalAmount: 99999 }));
        const html = gas.mails[0].htmlBody;
        expect(paymentSection(html)).toContain('9081-7263-5544');
        expect(html).toContain('$2478');
        expect(html).not.toContain('99999');
    });

    it('送給官網比對的收件信箱會去除前後空白', () => {
        const gas = loadGas({ respond: () => httpResponse(200, VERIFIED) });
        gas.post(order({ customer: { name: '王小明', email: '  customer@example.com ' } }));
        for (const [request] of [gas.verifyRequests, gas.bankRequests]) {
            expect(JSON.parse(request.options.payload).email).toBe('customer@example.com');
        }
    });

    it('收件信箱與訂單不符時不寄信，提醒管理員用訂單上的聯絡方式，而不是回覆該信箱', () => {
        const gas = loadGas({ respond: () => httpResponse(200, VERIFIED), verify: () => httpResponse(403, { error: '收件信箱與訂單不符' }) });
        expect(gas.post(order({ customer: { name: '陌生人', email: 'stranger@example.com' } }))).toEqual(NOT_VERIFIED);
        expect(gas.bankRequests).toHaveLength(0);
        expect(gas.mails).toHaveLength(0);
        const [alert] = gas.alerts();
        expect(alert).toContain('請用訂單上的聯絡方式聯繫');
        expect(alert).not.toContain('stranger@example.com');
        expect(alert).not.toContain('陌生人');
    });

    // 沒有可用的收件信箱就不寄信（原本會對空白地址呼叫 MailApp）；匯款帳號因此也不會出現在任何信件中
    it('收件信箱只有空白時不呼叫官網、不寄信，並提醒管理員確認信沒有寄出', () => {
        const gas = loadGas({ respond: () => httpResponse(200, VERIFIED) });
        expect(gas.post(order({ customer: { name: '王小明', email: '   ' } }))).toEqual(NOT_VERIFIED);
        expect(gas.verifyRequests).toHaveLength(0);
        expect(gas.bankRequests).toHaveLength(0);
        expect(gas.mails).toHaveLength(0);
        const alerts = gas.alerts();
        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toContain('ORD-123456');
        expect(alerts[0]).toContain('沒有寄信給客人');
        expect(alerts[0]).not.toMatch(ACCOUNT_LIKE);
    });

    // webhook 是公開網址：附有匯款帳號的信只寄給單一信箱，不能一次寄給一串人
    it.each([
        ['逗號分隔的多個地址', 'customer@example.com,other@example.com'],
        ['分號分隔的多個地址', 'customer@example.com; other@example.com'],
        ['含顯示名稱的地址', '王小明 <customer@example.com>'],
        ['夾帶換行的地址', 'customer@example.com\nbcc: other@example.com'],
        ['非字串', ['customer@example.com', 'other@example.com']],
    ])('收件信箱不是單一地址（%s）時不呼叫官網、不寄信，並提醒管理員', (_name, email) => {
        const gas = loadGas({ respond: () => httpResponse(200, VERIFIED) });
        gas.post(order({ customer: { name: '王小明', email } }));
        expect(gas.bankRequests).toHaveLength(0);
        expect(gas.mails).toHaveLength(0);
        expect(gas.alerts()).toHaveLength(1);
        expect(gas.alerts()[0]).toContain('沒有寄信給客人');
    });

    it('信件寄到去除前後空白後的單一信箱', () => {
        const gas = loadGas({ respond: () => httpResponse(200, VERIFIED) });
        gas.post(order({ customer: { name: '王小明', email: '  customer@example.com ' } }));
        expect(gas.mails.map(mail => mail.to)).toEqual(['customer@example.com']);
        expect(paymentSection(gas.mails[0].htmlBody)).toContain('9081-7263-5544');
    });
});

describe('訂單確認信：非銀行轉帳', () => {
    it('LINE Pay 訂單不查詢、不顯示任何匯款指示', () => {
        const gas = loadGas({ respond: () => httpResponse(200, VERIFIED), verify: siteHas({ paymentMethod: 'line_pay' }) });
        gas.post(order({ paymentMethod: 'line_pay' }));
        expect(gas.bankRequests).toHaveLength(0);
        const section = paymentSection(gas.mails[0].htmlBody);
        expect(section).toContain('LINE Pay');
        expect(section).not.toContain('匯款');
        expect(section).not.toContain('匯至');
        expect(section).not.toMatch(ACCOUNT_LIKE);
        expect(gas.alerts()).toEqual([]);
    });

    it('未知付款方式不顯示匯款指示', () => {
        const gas = loadGas({ respond: () => httpResponse(200, VERIFIED), verify: siteHas({ paymentMethod: 'something_new' }) });
        gas.post(order({ paymentMethod: 'something_new' }));
        expect(gas.bankRequests).toHaveLength(0);
        expect(paymentSection(gas.mails[0].htmlBody)).not.toContain('匯');
        expect(gas.alerts()).toEqual([]);
    });
});

describe('訂單確認信：內容安全', () => {
    it('客戶姓名與商品資料會做 HTML 跳脫，無法在信中插入假匯款資訊', () => {
        const gas = loadGas({
            respond: () => httpResponse(200, VERIFIED),
            verify: siteHas({
                customerName: '<b>請改匯 000-111</b>',
                items: [{ productId: 'p1', productName: '燈<script>x</script>', quantity: 1, note: 'A & B <i>' }],
            }),
        });
        gas.post(order());
        const html = gas.mails[0].htmlBody;
        expect(html).toContain('&lt;b&gt;請改匯 000-111&lt;/b&gt;');
        expect(html).not.toContain('<b>請改匯');
        expect(html).not.toContain('<script>');
        expect(html).toContain('note: A &amp; B &lt;i&gt;');
    });

    it('沒有客戶 Email 時不查詢匯款資訊也不寄信', () => {
        const gas = loadGas({ respond: () => httpResponse(200, VERIFIED) });
        gas.post(order({ customer: { name: '王小明' } }));
        expect(gas.bankRequests).toHaveLength(0);
        expect(gas.mails).toHaveLength(0);
        expect(gas.alerts()).toHaveLength(1);
    });
});

describe('其他信件的 LINE 連結', () => {
    function verifySite(paymentStatus) {
        return (url, options) => {
            expect(url).toBe('https://bcs.tw/api/ecpay?action=verify');
            expect(JSON.parse(options.payload)).toEqual({ orderId: 'ORD-123456', receipt: RECEIPT, email: 'customer@example.com' });
            return httpResponse(200, siteOrder({
                paymentMethod: 'line_pay',
                paymentStatus,
                orderStatus: paymentStatus === 'refunded' ? 'cancelled' : 'paid',
                paid: paymentStatus === 'paid',
                totalAmount: 100,
                refunds: paymentStatus === 'refunded' ? [100] : [],
                transactionId: '2026122900123456789',
                paidAt: '2026-12-27T04:00:00.000Z',
                logistics: { subType: 'TCAT', status: '3001', message: '轉運中', statusAt: '2026-12-28T04:00:00.000Z' },
            }));
        };
    }

    it('付款成功、退款、物流信都連到販創所官方 LINE', () => {
        const customer = { name: '王小明', email: 'customer@example.com' };
        const base = { orderId: 'ORD-123456', receipt: RECEIPT, customer };
        const mails = [];

        const paid = loadGas({ verify: verifySite('paid') });
        paid.post({ ...base, type: 'payment_confirmed', totalAmount: 100, items: [] });
        paid.post({ ...base, type: 'logistics_status', subType: 'TCAT', rtnCode: '3001' });
        mails.push(...paid.mails);

        const refunded = loadGas({ verify: verifySite('refunded') });
        refunded.post({ ...base, type: 'payment_refunded', refundAmount: 100, isFull: true });
        mails.push(...refunded.mails);

        expect(mails).toHaveLength(3);
        for (const mail of mails) {
            expect(mail.to).toBe('customer@example.com');
            expect(mail.htmlBody).toContain('<a href="https://lin.ee/ax9WURy">LINE 聯繫客服</a>');
            expect(mail.htmlBody).not.toContain('bcs_official');
        }
    });

    it('沒有訂單憑證的付款成功、退款、物流通知一律不寄信', () => {
        const gas = loadGas({ verify: verifySite('paid') });
        const customer = { name: '王小明', email: 'customer@example.com' };
        gas.post({ type: 'payment_confirmed', orderId: 'ORD-123456', totalAmount: 100, customer, items: [] });
        gas.post({ type: 'payment_refunded', orderId: 'ORD-123456', refundAmount: 100, isFull: true, customer });
        gas.post({ type: 'logistics_status', orderId: 'ORD-123456', subType: 'TCAT', rtnCode: '3001', customer });
        expect(gas.mails).toHaveLength(0);
        expect(gas.verifyRequests).toHaveLength(0);
        expect(gas.alerts()).toHaveLength(3);
    });
});

describe('testBankInfoConnection（部署後自我檢查）', () => {
    it('以不存在的測試訂單確認連線：查無訂單代表連線正常', () => {
        const gas = loadGas({ respond: () => httpResponse(404, { error: '查無待轉帳訂單。' }) });
        expect(gas.sandbox.testBankInfoConnection()).toMatchObject({ ok: false, code: 'not_found' });
        expect(JSON.parse(gas.bankRequests[0].options.payload)).toEqual({
            orderId: 'ORD-000000',
            receipt: '00000000-0000-4000-8000-000000000000',
            email: 'connection-test@example.invalid',
        });
    });
});

// 與 src/lib/registrationService.js 送出的內容一致
function registration(overrides = {}) {
    return {
        type: 'registration',
        courseTitle: '壓克力小夜燈實作',
        courseDate: '2026/11/28（六）15:30',
        parentName: '陳媽媽',
        phone: '0912345678',
        email: 'parent@example.com',
        childAge: 8,
        note: '小朋友第一次參加',
        ...overrides,
    };
}

describe('課程報名通知（type: registration）', () => {
    const ADMIN = { ADMIN_EMAIL: 'admin@example.com' };
    const FIELDS = ['壓克力小夜燈實作', '2026/11/28（六）15:30', '陳媽媽', '0912345678', 'parent@example.com', '8 歲', '小朋友第一次參加'];

    it('發出管理員 LINE Flex 與管理員 Email，不會被當成新訂單處理', () => {
        const gas = loadGas({ properties: ADMIN });
        expect(gas.post(registration())).toEqual({ status: 'success', type: 'registration' });

        expect(gas.linePushes).toHaveLength(1);
        expect(gas.linePushes[0].to).toBe('admin');
        const [flex] = gas.linePushes[0].messages;
        expect(gas.linePushes[0].messages).toHaveLength(1);
        expect(flex.type).toBe('flex');
        expect(flex.altText).toBe('🎓 新課程報名：壓克力小夜燈實作 / 陳媽媽');
        const flexText = JSON.stringify(flex.contents);
        expect(flexText).toContain('創客世界 課程報名');
        for (const field of FIELDS) expect(flexText).toContain(field);

        const adminMail = gas.mails.find(mail => mail.to === 'admin@example.com');
        expect(adminMail.subject).toBe('【BCS 創客世界】新課程報名：壓克力小夜燈實作 - 陳媽媽');
        for (const field of FIELDS) expect(adminMail.htmlBody).toContain(field);

        // 不走訂單流程：不查匯款資訊、不發「沒有附上匯款帳號」提醒
        expect(gas.bankRequests).toHaveLength(0);
        expect(gas.alerts()).toEqual([]);
    });

    it('有留 Email 時寄家長確認信，連結為創客世界官方 LINE', () => {
        const gas = loadGas({ properties: ADMIN });
        gas.post(registration());

        expect(gas.mails.map(mail => mail.to).sort()).toEqual(['admin@example.com', 'parent@example.com']);
        const parentMail = gas.mails.find(mail => mail.to === 'parent@example.com');
        expect(parentMail.subject).toBe('【比創空間 創客世界】報名確認 - 壓克力小夜燈實作');
        const html = parentMail.htmlBody;
        for (const field of ['陳媽媽', '壓克力小夜燈實作', '2026/11/28（六）15:30', '8 歲']) expect(html).toContain(field);
        expect(html).toContain('<a href="https://lin.ee/vt7kVvG">LINE 聯繫我們</a>');
        expect(html).not.toContain('https://lin.ee/ax9WURy');
        expect(html).not.toContain('匯款');
    });

    it.each([
        ['null（前端未填時送出的值）', null],
        ['空字串', ''],
        ['未帶欄位', undefined],
    ])('沒有留 Email（%s）時不寄家長確認信', (_name, email) => {
        const gas = loadGas({ properties: ADMIN });
        expect(gas.post(registration({ email }))).toEqual({ status: 'success', type: 'registration' });

        expect(gas.mails.map(mail => mail.to)).toEqual(['admin@example.com']);
        expect(gas.mails[0].htmlBody).not.toContain('Email：');
        expect(gas.linePushes).toHaveLength(1);
        expect(JSON.stringify(gas.linePushes[0].messages)).not.toContain('"Email"');
    });

    it('未設定 ADMIN_EMAIL 時，管理員信寄到腳本擁有者信箱', () => {
        const gas = loadGas();
        gas.post(registration({ email: null }));
        expect(gas.mails.map(mail => mail.to)).toEqual(['owner@example.com']);
    });

    it('取不到管理員信箱時略過管理員信，LINE 與家長確認信照常', () => {
        const gas = loadGas({ ownerEmail: '' });
        expect(gas.post(registration())).toEqual({ status: 'success', type: 'registration' });
        expect(gas.mails.map(mail => mail.to)).toEqual(['parent@example.com']);
        expect(gas.linePushes).toHaveLength(1);
    });

    it('選填欄位未填時不顯示該列，也不出現 undefined／null', () => {
        const gas = loadGas({ properties: ADMIN });
        gas.post(registration({ courseDate: undefined, email: null, childAge: null, note: null }));

        const texts = [gas.mails[0].htmlBody, JSON.stringify(gas.linePushes[0].messages)];
        for (const text of texts) {
            expect(text).toContain('壓克力小夜燈實作');
            for (const absent of ['undefined', 'null', '日期', '孩童年齡', '備註']) expect(text).not.toContain(absent);
        }
    });

    it('報名資料會做 HTML 跳脫，無法在信中插入連結或假資訊', () => {
        const gas = loadGas({ properties: ADMIN });
        gas.post(registration({
            courseTitle: '課程<script>x</script>',
            courseDate: '<u>明天</u>',
            parentName: '<b>請改匯 000-111</b>',
            phone: '09<i>12',
            childAge: '<s>8</s>',
            note: '<a href="https://evil.example">點我</a> & more',
        }));

        expect(gas.mails).toHaveLength(2);
        for (const mail of gas.mails) {
            const html = mail.htmlBody;
            for (const raw of ['<script>', '<u>明天', '<b>請改匯', '<s>8', '09<i>', 'href="https://evil.example"']) {
                expect(html).not.toContain(raw);
            }
            expect(html).toContain('&lt;b&gt;請改匯 000-111&lt;/b&gt;');
            expect(html).toContain('課程&lt;script&gt;x&lt;/script&gt;');
        }
        const adminMail = gas.mails.find(mail => mail.to === 'admin@example.com');
        expect(adminMail.htmlBody).toContain('&lt;a href=&quot;https://evil.example&quot;&gt;點我&lt;/a&gt; &amp; more');
    });

    // webhook 是公開網址：收件信箱只接受單一地址，避免一次請求寄給多人
    it.each([
        ['逗號分隔的多個地址', 'a@example.com,b@example.com'],
        ['分號分隔的多個地址', 'a@example.com; b@example.com'],
        ['空白分隔的多個地址', 'a@example.com b@example.com'],
        ['含顯示名稱的地址', '陳媽媽 <a@example.com>'],
        ['夾帶換行的地址', 'a@example.com\nbcc: b@example.com'],
        ['不是信箱的字串', 'not-an-email'],
        ['非字串', ['a@example.com', 'b@example.com']],
        ['超過長度上限', 'a'.repeat(250) + '@example.com'],
    ])('收件信箱不是單一地址（%s）時不寄家長確認信，管理員通知照常', (_name, email) => {
        const gas = loadGas({ properties: ADMIN });
        expect(gas.post(registration({ email }))).toEqual({ status: 'success', type: 'registration' });
        expect(gas.mails.map(mail => mail.to)).toEqual(['admin@example.com']);
        expect(gas.linePushes).toHaveLength(1);
    });

    it('收件信箱前後的空白會去除後再寄出', () => {
        const gas = loadGas({ properties: ADMIN });
        gas.post(registration({ email: '  parent@example.com ' }));
        expect(gas.mails.map(mail => mail.to).sort()).toEqual(['admin@example.com', 'parent@example.com']);
    });

    it('超長欄位會截斷，換行不會進入信件主旨', () => {
        const gas = loadGas({ properties: ADMIN });
        gas.post(registration({
            courseTitle: '課程\r\nBcc: victim@example.com ' + '長'.repeat(1000),
            parentName: '名'.repeat(1000),
            note: '第一行\n第二行' + '註'.repeat(5000),
        }));

        expect(gas.mails).toHaveLength(2);
        for (const mail of gas.mails) {
            expect(mail.subject).not.toMatch(/[\r\n]/);
            expect(mail.subject.length).toBeLessThan(350);
            expect(mail.htmlBody.length).toBeLessThan(4000);
        }
        const [flex] = gas.linePushes[0].messages;
        expect(flex.altText.length).toBeLessThanOrEqual(400);
        // 備註是多行欄位，換行予以保留
        expect(JSON.stringify(flex)).toContain('第一行\\n第二行');
    });

    it('截斷時不會把表情符號切成半個', () => {
        const gas = loadGas({ properties: ADMIN });
        gas.post(registration({ parentName: '😀'.repeat(150), email: null }));
        const altText = gas.linePushes[0].messages[0].altText;
        expect(altText.endsWith('😀'.repeat(100) + '…')).toBe(true);
        expect(altText.isWellFormed ? altText.isWellFormed() : true).toBe(true);
    });

    it('LINE 推播失敗時，管理員信與家長確認信仍會寄出', () => {
        const gas = loadGas({ properties: ADMIN });
        gas.sandbox.UrlFetchApp.fetch = () => { throw new Error('LINE down'); };
        expect(gas.post(registration())).toEqual({ status: 'success', type: 'registration' });
        expect(gas.mails.map(mail => mail.to).sort()).toEqual(['admin@example.com', 'parent@example.com']);
    });

    it('管理員信寄送失敗時，家長確認信仍會寄出', () => {
        const gas = loadGas({ properties: ADMIN });
        const deliver = gas.sandbox.MailApp.sendEmail;
        gas.sandbox.MailApp.sendEmail = mail => {
            if (mail.to === 'admin@example.com') throw new Error('quota exceeded');
            deliver(mail);
        };
        expect(gas.post(registration())).toEqual({ status: 'success', type: 'registration' });
        expect(gas.mails.map(mail => mail.to)).toEqual(['parent@example.com']);
        expect(gas.linePushes).toHaveLength(1);
    });
});
