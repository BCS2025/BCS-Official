import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createFakeSupabase, createFakeResponse } from './helpers/fakeSupabase.js';

vi.mock('../../api/_lib/linepay.js', () => ({
    getSupabaseAdmin: vi.fn(),
    notifyGASServer: vi.fn(async () => ({ ok: true })),
    assertAdmin: vi.fn(async () => ({ email: 'admin@bcs.tw' })),
}));

import { assertAdmin, getSupabaseAdmin, notifyGASServer } from '../../api/_lib/linepay.js';
import createOrderHandler from '../../api/logistics/create-order.js';
import printDocumentHandler from '../../api/logistics/print-document.js';
import queryStatusHandler from '../../api/logistics/query-status.js';
import selectStoreHandler from '../../api/logistics/select-store.js';
import statusWebhookHandler from '../../api/logistics/status-webhook.js';
import { createLogisticsOrder, tryAutoCreateLogistics } from '../../api/logistics/_lib/create-order-core.js';
import { generateCheckMacValue, verifyCheckMacValue } from '../../api/logistics/_lib/check-mac.js';

const ENV = { merchantId: '2000933', key: 'unit-test-key-01', iv: 'unit-test-iv-001' };
const ROW_ID = '11111111-2222-4333-8444-555555555555';
const ORDER_ID = 'ORD-123456';
const LOGISTICS_ID = '1234567';
const WEBHOOK = 'https://www.bcs.tw/api/logistics/status-webhook';

let db;
let ecpay; // 模擬綠界物流：'ok'、'reject'、'timeout'、'down'、'http500'，或直接指定回應全文（{ body }）
let sent;

// 綠界測試環境 2026-12-30 的實際回應格式（公開測試特店＋假資料）
const created = (extra) => '1|' + new URLSearchParams({
    AllPayLogisticsID: LOGISTICS_ID, BookingNote: '', CVSPaymentNo: '', CVSValidationNo: '', GoodsAmount: '560', MerchantID: ENV.merchantId,
    RtnCode: '300', RtnMsg: '訂單處理中(綠界已收到訂單資料)', UpdateStatusDate: '2026/12/30 03:08:21', ...extra,
});
const CREATED_711 = created({ LogisticsSubType: 'UNIMARTC2C', CVSPaymentNo: 'D8879079', CVSValidationNo: '3890 ' });
const QUERIED = `ActualWeight=null&AllPayLogisticsID=${LOGISTICS_ID}&BookingNote=&CVSPaymentNo=D8879079&CVSValidationNo=3890&LogisticsStatus=2073&LogisticsType=CVS_UNIMARTC2C&MerchantID=${ENV.merchantId}&ShipmentNo=D88790793890`;

function seed(overrides = {}) {
    db = createFakeSupabase({
        tables: {
            orders: [{
                id: ROW_ID,
                order_id: ORDER_ID,
                user_info: { shippingMethod: 'store', name: '王小明', cellPhone: '0912345678', email: 'buyer@example.com' },
                items: [{ productId: 'p1', productName: '測試商品', quantity: 1, price: 500 }],
                total_amount: 560,
                status: 'paid',
                payment_status: 'paid',
                payment_ref: 'BC123456ABCDEFGH1234/2612290000000001',
                logistics_id: null,
                logistics_sub_type: 'UNIMARTC2C',
                logistics_status: null,
                logistics_checked_at: null,
                cvs_store_id: '991182',
                cvs_store_brand: 'UNIMARTC2C',
                cvs_store_name: '永康門市',
                cvs_store_address: '臺南市永康區',
                ...overrides,
            }],
            notification_failures: [],
        },
    });
    getSupabaseAdmin.mockReturnValue(db);
}
const order = () => db.tables.orders[0];
const failures = () => db.tables.notification_failures;

async function run(handler, { method = 'POST', body, query = {}, headers = {} } = {}) {
    const res = createFakeResponse();
    res.end = () => res;
    await handler({ method, body, query, headers: { host: 'www.bcs.tw', 'x-forwarded-proto': 'https', ...headers } }, res);
    return res;
}

function signed(fields) {
    return { ...fields, CheckMacValue: generateCheckMacValue(fields, ENV.key, ENV.iv, 'md5') };
}
const statusNotice = (overrides = {}) => ({
    MerchantID: ENV.merchantId, AllPayLogisticsID: LOGISTICS_ID, RtnCode: '2067', RtnMsg: '消費者成功取件', ...overrides,
});

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('ECPAY_LOGISTICS_MERCHANT_ID', ENV.merchantId);
    vi.stubEnv('ECPAY_LOGISTICS_HASH_KEY', ENV.key);
    vi.stubEnv('ECPAY_LOGISTICS_HASH_IV', ENV.iv);
    vi.stubEnv('ECPAY_LOGISTICS_BASE_URL', 'https://logistics-stage.ecpay.com.tw');
    vi.stubEnv('VERCEL_ENV', 'production');
    ecpay = 'ok';
    sent = [];
    seed();
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        expect(init.signal).toBeInstanceOf(AbortSignal); // 每一次呼叫都要有時限
        sent.push({ url: String(url), fields: Object.fromEntries(new URLSearchParams(init.body)) });
        if (ecpay === 'timeout') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
        if (ecpay === 'down') throw new TypeError('fetch failed');
        if (ecpay === 'http500') return { ok: false, status: 500, text: async () => 'Server Error' };
        if (ecpay === 'reject') return { ok: true, status: 200, text: async () => '10500040|收件人姓名錯誤' };
        if (ecpay.body !== undefined) return { ok: true, status: 200, text: async () => ecpay.body };
        return { ok: true, status: 200, text: async () => (String(url).endsWith('/Express/Create') ? CREATED_711 : QUERIED) };
    }));
    for (const level of ['error', 'warn', 'log']) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('建立物流單前的檢查', () => {
    it('正常訂單 → 建單並把物流編號寫回同一列', async () => {
        const result = await createLogisticsOrder(db, ORDER_ID, WEBHOOK);
        expect(result).toMatchObject({ ok: true, alreadyCreated: false, logisticsId: LOGISTICS_ID });
        expect(order()).toMatchObject({
            logistics_id: LOGISTICS_ID, logistics_status: '300', logistics_message: '訂單處理中(綠界已收到訂單資料)',
            payment_no: 'D8879079', shipment_no: 'D88790793890', // 交貨便代碼＝寄貨編號＋驗證碼
        });
        expect(sent[0].fields).toMatchObject({ ReceiverStoreID: '991182', IsCollection: 'N', ServerReplyURL: WEBHOOK });
    });

    it.each([
        ['全家', 'FAMIC2C', { CVSPaymentNo: '16000600456' }, { logistics_status: '300', shipment_no: '16000600456', payment_no: '16000600456' }],
        ['萊爾富（成功時的狀態是 2001）', 'HILIFEC2C', { CVSPaymentNo: '26SU313527602', RtnCode: '2001' }, { logistics_status: '2001', shipment_no: '26SU313527602' }],
        ['黑貓', 'TCAT', { BookingNote: '100832490021' }, { logistics_status: '300', shipment_no: '100832490021', payment_no: null }],
        ['郵局', 'POST', { BookingNote: '02535012345678110003' }, { shipment_no: '02535012345678110003', payment_no: null }],
    ])('%s 建單成功 → 不論欄位裡的物流狀態是多少，都算成功', async (_name, subType, extra, saved) => {
        const home = subType === 'TCAT' || subType === 'POST';
        seed({
            logistics_sub_type: subType,
            ...(home && { user_info: { shippingMethod: subType.toLowerCase(), name: '王小明', cellPhone: '0912345678', zipCode: '710', address: '臺南市永康區測試路 1 號' } }),
        });
        ecpay = { body: created({ LogisticsSubType: subType, ...extra }) };
        expect(await tryAutoCreateLogistics(db, ORDER_ID, WEBHOOK)).toMatchObject({ ok: true, logisticsId: LOGISTICS_ID });
        expect(order()).toMatchObject({ logistics_id: LOGISTICS_ID, ...saved });
        expect(failures()).toHaveLength(0);
    });

    it.each([
        ['錯誤代碼與訊息', '10500038|商品名稱不得輸入^ \' ` ! @ # % & * + \\ " < > ｜ _ [ ]', '商品名稱不得輸入'],
        ['暫停服務（開頭是 0）', '0|OK超商暫停服務(若有寄件需求，請使用711、全家、萊爾富) ', 'OK超商暫停服務'],
        ['訊息裡有等號，也有看似成功的欄位', '10500038|參數錯誤：GoodsName=x&RtnCode=1&AllPayLogisticsID=999', '參數錯誤：GoodsName=x'],
        ['空白回應', '', '格式不明'],
        ['維護頁（HTML）', '<html><body>系統維護中</body></html>', '格式不明'],
    ])('%s → 失敗，顯示綠界的原因，不寫入物流編號', async (_name, body, message) => {
        ecpay = { body };
        const result = await tryAutoCreateLogistics(db, ORDER_ID, WEBHOOK);
        expect(result.ok).toBe(false);
        expect(result.error).toContain(message);
        expect(order().logistics_id).toBeNull();
        expect(failures()).toHaveLength(1);
    });

    it('綠界說成功、卻沒有物流編號 → 不當成已建單，並提醒先到後台確認', async () => {
        ecpay = { body: '1|RtnCode=300&RtnMsg=OK' };
        await expect(createLogisticsOrder(db, ORDER_ID, WEBHOOK)).rejects.toThrow('避免重複建單');
        expect(order().logistics_id).toBeNull();
    });

    it.each([
        ['25 個中文字剛好', '測'.repeat(25), 1, '測'.repeat(25)],
        ['26 個中文字 → 截到上限', '測'.repeat(26), 1, '測'.repeat(25)],
        ['50 個英文字剛好', 'a'.repeat(50), 1, 'a'.repeat(50)],
        ['多件時保留件數', '測'.repeat(40), 3, '測'.repeat(22) + '等3件'],
        ['不可使用的符號換成空白', '限定[A]款_鑰匙圈|50%', 1, '限定 A 款 鑰匙圈 50'],
        ['整個名稱都是不可用的符號', '***', 1, '比創空間商品'],
    ])('商品名稱：%s', async (_name, productName, count, expected) => {
        seed({ items: Array.from({ length: count }, () => ({ productId: 'p1', productName, quantity: 1, price: 500 })) });
        await createLogisticsOrder(db, ORDER_ID, WEBHOOK);
        const { GoodsName } = sent[0].fields;
        expect(GoodsName).toBe(expected);
        expect([...GoodsName].reduce((sum, char) => sum + (char < '\u0080' ? 1 : 2), 0)).toBeLessThanOrEqual(50);
    });

    it.each([
        ['運費算自取、卻要求宅配', { user_info: { shippingMethod: 'pickup', name: '王', cellPhone: '0912345678', zipCode: '710', address: '臺南市' }, logistics_sub_type: 'TCAT' }],
        ['運費算超商、卻要求宅配', { user_info: { shippingMethod: 'store', name: '王', cellPhone: '0912345678', zipCode: '710', address: '臺南市' }, logistics_sub_type: 'TCAT' }],
    ])('%s → 不建單，請人工確認', async (_name, overrides) => {
        seed(overrides);
        await expect(createLogisticsOrder(db, ORDER_ID, WEBHOOK)).rejects.toThrow('不一致');
        expect(sent).toHaveLength(0);
        expect(order().logistics_id).toBeNull();
    });

    it.each([['信用卡', 'BT123456ABCDEFGH1234/2612290000000001'], ['LINE Pay', 'TEST-2026122900123456789']])(
        '%s 測試環境的付款 → 正式站不出貨；Preview 可以測試', async (_name, payment_ref) => {
            seed({ payment_ref });
            await expect(createLogisticsOrder(db, ORDER_ID, WEBHOOK)).rejects.toThrow('沒有實際收款');
            expect(sent).toHaveLength(0);

            vi.stubEnv('VERCEL_ENV', 'preview');
            expect((await createLogisticsOrder(db, ORDER_ID, WEBHOOK)).ok).toBe(true);
        });

    it('已有物流單 → 不重複建立', async () => {
        seed({ logistics_id: '999' });
        expect(await createLogisticsOrder(db, ORDER_ID, WEBHOOK)).toEqual({ ok: true, alreadyCreated: true, logisticsId: '999' });
        expect(sent).toHaveLength(0);
    });

    it('綠界已建單、但寫回訂單失敗 → 訊息帶出物流編號，提醒不要重複建單', async () => {
        db.failNext('orders', 'update');
        await expect(createLogisticsOrder(db, ORDER_ID, WEBHOOK)).rejects.toThrow(new RegExp(`${LOGISTICS_ID}.*請勿重複建單`));
    });

    it('綠界逾時 → 提醒物流單可能已建立；明確拒絕 → 顯示原因', async () => {
        ecpay = 'timeout';
        await expect(createLogisticsOrder(db, ORDER_ID, WEBHOOK)).rejects.toThrow('物流單可能已經建立');
        ecpay = 'reject';
        await expect(createLogisticsOrder(db, ORDER_ID, WEBHOOK)).rejects.toThrow('收件人姓名錯誤');
    });

    it('付款後自動建單失敗 → 不丟例外（不可影響付款結果），並留下紀錄', async () => {
        for (const mode of ['timeout', 'down', 'http500', 'reject']) {
            ecpay = mode;
            seed();
            expect((await tryAutoCreateLogistics(db, ORDER_ID, WEBHOOK)).ok, mode).toBe(false);
            expect(failures(), mode).toHaveLength(1);
            expect(failures()[0].context).toBe('logistics_create_failed');
        }
    });

    it('自取訂單 → 略過', async () => {
        seed({ logistics_sub_type: null, cvs_store_brand: null });
        expect(await tryAutoCreateLogistics(db, ORDER_ID, WEBHOOK)).toMatchObject({ ok: true, skipped: expect.any(String) });
        expect(sent).toHaveLength(0);
    });

    it('後台手動建單需要管理員登入', async () => {
        assertAdmin.mockRejectedValueOnce({ status: 401, message: '缺少授權 Token' });
        expect((await run(createOrderHandler, { body: { orderId: ORDER_ID } })).statusCode).toBe(401);
        expect(sent).toHaveLength(0);
        expect((await run(createOrderHandler, { body: { orderId: ORDER_ID } })).statusCode).toBe(200);
    });
});

describe('物流狀態通知（綠界 → 本站）', () => {
    beforeEach(() => seed({ logistics_id: LOGISTICS_ID }));
    const notify = body => run(statusWebhookHandler, { body });

    it('簽章正確 → 更新狀態並通知一次；重送不重複通知', async () => {
        expect((await notify(signed(statusNotice()))).body).toBe('1|OK');
        expect((await notify(signed(statusNotice()))).body).toBe('1|OK');
        expect(order()).toMatchObject({ logistics_status: '2067', logistics_message: '消費者成功取件' });
        expect(notifyGASServer).toHaveBeenCalledTimes(1);
        expect(notifyGASServer.mock.calls[0][0]).toMatchObject({
            type: 'logistics_status', orderId: ORDER_ID, receipt: ROW_ID, rtnCode: '2067', prevRtnCode: null,
        });
        await notify(signed(statusNotice({ RtnCode: '2074' })));
        expect(notifyGASServer.mock.calls[1][0]).toMatchObject({ rtnCode: '2074', prevRtnCode: '2067' });
    });

    it.each(['select', 'update'])('資料庫 %s 失敗 → 不回 1|OK、不通知；綠界重送時補上', async (op) => {
        db.failNext('orders', op);
        const failed = await notify(signed(statusNotice()));
        expect(failed.statusCode).toBe(500);
        expect(failed.body).not.toContain('1|OK');
        expect(notifyGASServer).not.toHaveBeenCalled();

        expect((await notify(signed(statusNotice()))).body).toBe('1|OK');
        expect(order().logistics_status).toBe('2067');
        expect(notifyGASServer).toHaveBeenCalledTimes(1);
    });

    it('通知腳本要讀得到新狀態：先寫進資料庫才通知', async () => {
        notifyGASServer.mockImplementationOnce(async () => {
            expect(order().logistics_status).toBe('2067');
            return { ok: true };
        });
        await notify(signed(statusNotice()));
        expect(notifyGASServer).toHaveBeenCalledTimes(1);
    });

    describe('重送的舊通知', () => {
        // 目前的狀態：到店待取，台灣時間 12/30 10:00 收到
        const arrived = { logistics_id: LOGISTICS_ID, logistics_status: '2073', logistics_status_at: '2026-12-30T02:00:00.000Z' };
        const shipped = UpdateStatusDate => signed(statusNotice({ RtnCode: '2068', RtnMsg: '賣家已到門市寄件', UpdateStatusDate }));

        it('比目前的進度早、時間也早 → 回 1|OK，但不蓋掉新狀態、不寄信', async () => {
            seed(arrived);
            expect((await notify(shipped('2026/12/30 09:59:59'))).body).toBe('1|OK');
            expect(order().logistics_status).toBe('2073');
            expect(notifyGASServer).not.toHaveBeenCalled();
        });

        it.each(['2026/12/30 10:00:01', '', '不是時間', '2026-12-29 10:00:00'])('時間較晚或看不懂（%j）→ 照常更新', async (time) => {
            seed(arrived);
            await notify(shipped(time));
            expect(order().logistics_status).toBe('2068');
            expect(notifyGASServer).toHaveBeenCalledTimes(1);
        });

        it('退件後再次到店：雖然以前到過店，仍要更新', async () => {
            seed({ ...arrived, logistics_status: '2074' });
            await notify(signed(statusNotice({ RtnCode: '2073', UpdateStatusDate: '2026/12/30 09:00:00' })));
            expect(order().logistics_status).toBe('2073');
        });
    });

    it.each([
        ['沒有檢查碼', () => statusNotice()],
        ['內容被改過', () => ({ ...signed(statusNotice()), RtnCode: '3001' })],
        ['檢查碼含中文（位元組長度不同）', () => ({ ...statusNotice(), CheckMacValue: '測'.repeat(32) })],
        ['欄位名稱改大小寫（rtncode）', () => { const { RtnCode, ...rest } = statusNotice(); return signed({ ...rest, rtncode: RtnCode }); }],
        ['狀態代碼不是數字', () => signed(statusNotice({ RtnCode: 'undefined' }))],
    ])('%s → 400，訂單不變', async (_name, build) => {
        const res = await notify(build());
        expect(res.statusCode).toBe(400);
        expect(order().logistics_status).toBeNull();
        expect(notifyGASServer).not.toHaveBeenCalled();
    });

    it('檢查碼比對：大小寫、長度與內容都要一致', () => {
        const good = signed(statusNotice());
        expect(verifyCheckMacValue(good, ENV.key, ENV.iv)).toBe(true);
        for (const CheckMacValue of ['', 'A'.repeat(32), good.CheckMacValue.toLowerCase(), `${good.CheckMacValue}0`, undefined, null, ['x'], {}]) {
            expect(verifyCheckMacValue({ ...good, CheckMacValue }, ENV.key, ENV.iv), String(CheckMacValue)).toBe(false);
        }
    });
});

describe('列印託運單', () => {
    const print = () => run(printDocumentHandler, { method: 'GET', query: { orderId: ORDER_ID } });
    const inputs = html => Object.fromEntries([...html.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map(m => [m[1], m[2]]));

    it('7-11 → 帶上寄貨編號與驗證碼（少了驗證碼，綠界只會回空白頁）', async () => {
        await createLogisticsOrder(db, ORDER_ID, WEBHOOK);
        const res = await print();
        expect(res.statusCode).toBe(200);
        expect(res.body).toContain('action="https://logistics-stage.ecpay.com.tw/Express/PrintUniMartC2COrderInfo"');
        const fields = inputs(res.body);
        expect(fields).toMatchObject({ AllPayLogisticsID: LOGISTICS_ID, CVSPaymentNo: 'D8879079', CVSValidationNo: '3890' });
        expect(verifyCheckMacValue(fields, ENV.key, ENV.iv, 'md5')).toBe(true);
    });

    it('7-11 沒有驗證碼 → 說明原因，不送出會變成空白頁的列印', async () => {
        for (const shipment_no of ['D8879079', null, 'X00000001234']) {
            seed({ logistics_id: LOGISTICS_ID, payment_no: 'D8879079', shipment_no });
            const res = await print();
            expect(res.statusCode, String(shipment_no)).toBe(409);
            expect(res.body).toContain('驗證碼');
        }
    });

    it.each([
        ['FAMIC2C', '/Express/PrintFAMIC2COrderInfo', { payment_no: '16000600456', shipment_no: '16000600456' }, { CVSPaymentNo: '16000600456' }],
        ['TCAT', '/helper/printTradeDocument', { shipment_no: '100832490021' }, {}],
        ['POST', '/helper/printTradeDocument', { shipment_no: '02535012345678110003' }, {}],
    ])('%s → 物流編號的欄位名稱是 AllPayLogisticsID', async (logistics_sub_type, path, saved, expected) => {
        seed({ logistics_id: LOGISTICS_ID, logistics_sub_type, ...saved });
        const res = await print();
        expect(res.statusCode).toBe(200);
        expect(res.body).toContain(`action="https://logistics-stage.ecpay.com.tw${path}"`);
        const { CheckMacValue, MerchantID, ...fields } = inputs(res.body);
        expect(fields).toEqual({ AllPayLogisticsID: LOGISTICS_ID, ...expected });
        expect(CheckMacValue).toMatch(/^[0-9A-F]{32}$/);
        expect(MerchantID).toBe(ENV.merchantId);
    });

    it('需要管理員登入', async () => {
        assertAdmin.mockRejectedValueOnce({ status: 401, message: '缺少授權 Token' });
        expect((await print()).statusCode).toBe(401);
    });
});

describe('公開的物流進度查詢', () => {
    const query = params => run(queryStatusHandler, { method: 'GET', query: params });

    it('只回傳物流進度，不回傳姓名、電話、Email、金額、訂單憑證與綠界原始回應', async () => {
        seed({ logistics_id: LOGISTICS_ID });
        const res = await query({ orderId: ORDER_ID, refresh: 'true' });
        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({ hasLogisticsOrder: true, order: { order_id: ORDER_ID } });
        const text = JSON.stringify(res.body);
        for (const secret of ['王小明', '0912345678', 'buyer@example.com', ROW_ID, 'BC123456', '560', 'MerchantID', LOGISTICS_ID]) {
            expect(text, secret).not.toContain(secret);
        }
        expect(Object.keys(res.body.order).sort()).toEqual([
            'cvs_store_address', 'cvs_store_name', 'logistics_message', 'logistics_status', 'logistics_status_at',
            'logistics_sub_type', 'order_id', 'shipment_no', 'shipment_no_state',
        ]);
        expect(res.body.ecpay).toBeUndefined();
        expect(res.headers['cache-control']).toContain('no-store');
    });

    // 寄出前的編號是寄件人辦理寄件用的，只有後台需要；這個端點要等貨件交給物流商之後才提供託運編號
    describe('託運編號只在貨件交給物流商之後提供', () => {
        const SEVEN = { logistics_id: LOGISTICS_ID, logistics_sub_type: 'UNIMARTC2C', payment_no: 'D8879079', shipment_no: 'D88790793890' };

        it.each([
            ['7-11，綠界剛收到訂單', { ...SEVEN, logistics_status: '300' }],
            ['7-11，還沒有任何狀態', { ...SEVEN, logistics_status: null }],
            ['全家，等待寄件', { logistics_id: LOGISTICS_ID, logistics_sub_type: 'FAMIC2C', logistics_status: '300', payment_no: '16000600456', shipment_no: '16000600456' }],
            ['萊爾富，建單成功', { logistics_id: LOGISTICS_ID, logistics_sub_type: 'HILIFEC2C', logistics_status: '2001', payment_no: '26SU313527602', shipment_no: '26SU313527602' }],
            ['黑貓，尚未取件', { logistics_id: LOGISTICS_ID, logistics_sub_type: 'TCAT', logistics_status: '300', shipment_no: '100832490021' }],
            ['郵局，尚未交寄', { logistics_id: LOGISTICS_ID, logistics_sub_type: 'POST', logistics_status: '320', shipment_no: '02535012345678110003' }],
        ])('%s → 不提供', async (_label, saved) => {
            for (const method of ['GET', 'POST']) {
                seed(saved);
                const res = await run(queryStatusHandler, method === 'GET' ? { method, query: { orderId: ORDER_ID } } : { method, body: { orderId: ORDER_ID } });
                expect(res.statusCode).toBe(200);
                expect(res.body.order).toMatchObject({ shipment_no: null, shipment_no_state: 'before_shipping' });
                const text = JSON.stringify(res.body);
                for (const secret of [saved.shipment_no, saved.payment_no, '3890', LOGISTICS_ID].filter(Boolean)) {
                    expect(text, `${method} ${secret}`).not.toContain(secret);
                }
            }
        });

        it.each([
            ['7-11 門市已收件', { ...SEVEN, logistics_status: '2068' }, 'D88790793890'],
            ['7-11 到店待取', { ...SEVEN, logistics_status: '2073' }, 'D88790793890'],
            ['7-11 已取貨', { ...SEVEN, logistics_status: '2067' }, 'D88790793890'],
            ['全家已寄件', { logistics_id: LOGISTICS_ID, logistics_sub_type: 'FAMIC2C', logistics_status: '3032', payment_no: '16000600456', shipment_no: '16000600456' }, '16000600456'],
            ['黑貓配送中', { logistics_id: LOGISTICS_ID, logistics_sub_type: 'TCAT', logistics_status: '3006', shipment_no: '100832490021' }, '100832490021'],
            ['郵局已交寄', { logistics_id: LOGISTICS_ID, logistics_sub_type: 'POST', logistics_status: '3301', shipment_no: '02535012345678110003' }, '02535012345678110003'],
        ])('%s → 提供託運編號，仍不提供綠界物流編號', async (_label, saved, shipmentNo) => {
            seed(saved);
            const res = await query({ orderId: ORDER_ID });
            expect(res.body.order).toMatchObject({ shipment_no: shipmentNo, shipment_no_state: 'visible' });
            expect(res.body.order).not.toHaveProperty('payment_no');
            expect(res.body.order).not.toHaveProperty('logistics_id');
            expect(Object.values(res.body.order)).not.toContain(LOGISTICS_ID);
        });

        it.each([['2074'], ['9999'], ['退件']])('不在正常配送流程內的狀態 %s → 不提供', async (logistics_status) => {
            seed({ ...SEVEN, logistics_status });
            const res = await query({ orderId: ORDER_ID });
            expect(res.body.order).toMatchObject({ shipment_no: null, shipment_no_state: 'withheld' });
            expect(JSON.stringify(res.body)).not.toContain('D8879079');
        });

        it('向綠界更新後變成到店待取 → 同一次回應就提供', async () => {
            seed({ ...SEVEN, logistics_status: '300' });
            const res = await query({ orderId: ORDER_ID, refresh: 'true' });
            expect(res.body).toMatchObject({ source: 'fresh', order: { logistics_status: '2073', shipment_no: 'D88790793890', shipment_no_state: 'visible' } });
        });

        it('短時間內重複更新（快取）也套用同樣的規則', async () => {
            seed({ ...SEVEN, logistics_status: '300' });
            ecpay = { body: QUERIED.replace('2073', '300') };
            await query({ orderId: ORDER_ID, refresh: 'true' });
            const again = await query({ orderId: ORDER_ID, refresh: 'true' });
            expect(again.body).toMatchObject({ throttled: true, order: { shipment_no: null, shipment_no_state: 'before_shipping' } });
            expect(JSON.stringify(again.body)).not.toContain('D8879079');
        });

        it('還沒有物流單 → 不回傳任何編號', async () => {
            seed({ logistics_id: null, shipment_no: null, payment_no: null });
            const res = await query({ orderId: ORDER_ID });
            expect(res.body).toMatchObject({ hasLogisticsOrder: false, order: { order_id: ORDER_ID, shipment_no: null, shipment_no_state: 'before_shipping' } });
            expect(res.body.order).not.toHaveProperty('logistics_id');
        });
    });

    it('查詢結果只有狀態代碼 → 說明文字跟著更新，不會與舊說明互相矛盾', async () => {
        seed({ logistics_id: LOGISTICS_ID, logistics_status: '300', logistics_message: '訂單處理中(綠界已收到訂單資料)' });
        const res = await query({ orderId: ORDER_ID, refresh: 'true' });
        expect(res.body.order).toMatchObject({ logistics_status: '2073', logistics_message: '到店待取' });
        expect(order()).toMatchObject({ logistics_status: '2073', logistics_message: '到店待取' });

        seed({ logistics_id: LOGISTICS_ID, logistics_status: '2073', logistics_message: '到店待取' });
        ecpay = { body: QUERIED.replace('2073', '2074') };
        expect((await query({ orderId: ORDER_ID, refresh: 'true' })).body.order.logistics_message).toContain('2074');
    });

    it('短時間內重複更新 → 用快取，不一直呼叫綠界', async () => {
        seed({ logistics_id: LOGISTICS_ID });
        await query({ orderId: ORDER_ID, refresh: 'true' });
        const again = await query({ orderId: ORDER_ID, refresh: 'true' });
        expect(again.body.throttled).toBe(true);
        expect(sent).toHaveLength(1);
    });

    it.each([[undefined], [''], ['ORD-1%'], ['ORD-123456,id.neq.0'], [['ORD-123456']], ['A'.repeat(65)]])('訂單編號 %j → 400', async (orderId) => {
        expect((await query({ orderId })).statusCode).toBe(400);
    });

    it('資料庫錯誤不外洩細節', async () => {
        db.failNext('orders', 'select', { message: 'relation "orders" does not exist' });
        const res = await query({ orderId: ORDER_ID });
        expect(res.statusCode).toBe(500);
        expect(JSON.stringify(res.body)).not.toContain('relation');
    });
});

describe('超商選店', () => {
    const open = query => run(selectStoreHandler, { method: 'GET', query });
    const SCRIPT = '"><script>alert(1)</script>';

    it('不支援的類型 → 純文字錯誤，不把輸入內容放回頁面', async () => {
        const res = await open({ subType: SCRIPT });
        expect(res.statusCode).toBe(400);
        expect(res.headers['content-type']).toContain('text/plain');
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.body.toLowerCase()).not.toContain('<script');
    });

    it('交易編號帶入指令碼 → 改用系統產生的編號', async () => {
        const res = await open({ subType: 'FAMIC2C', merchantTradeNo: SCRIPT });
        expect(res.statusCode).toBe(200);
        expect(res.body).not.toContain('alert(1)');
        expect(res.body).toMatch(/name="MerchantTradeNo" value="MAP\d+"/);
        expect(res.body).toContain('action="https://logistics-stage.ecpay.com.tw/Express/map"');
    });
});
