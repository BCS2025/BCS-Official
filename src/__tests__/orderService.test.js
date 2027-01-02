import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { submitOrder, generateOrderId } from '../lib/orderService';

// ─── Mock Supabase ────────────────────────────────────────────────────────────
// vi.mock 必須在 import 之前宣告，Vitest 會自動 hoist

vi.mock('../lib/supabaseClient', () => {
    const insertMock = vi.fn();
    const fromMock = vi.fn(() => ({ insert: insertMock }));
    const rpcMock = vi.fn();

    return {
        supabase: {
            rpc: rpcMock,
            from: fromMock,
            // 讓測試可以直接取得 mock 函式
            _mocks: { rpcMock, fromMock, insertMock },
        },
    };
});

// ─── 取得 mock 參考（每次重置）────────────────────────────────────────────────

async function getMocks() {
    const { supabase } = await import('../lib/supabaseClient');
    return supabase._mocks;
}

// ─── 測試用假訂單資料 ──────────────────────────────────────────────────────────

const sampleOrder = {
    customer: { name: '王小明', phone: '0912345678' },
    items: [{ productId: 'p1', productName: '鑰匙圈', quantity: 2 }],
    totalAmount: 198,
    couponCode: null,
    discountAmount: 0,
};

const ORDER_ID_FORMAT = /^ORD-\d{6}$/;
const RECEIPT_FORMAT = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;

// 公開新增訂單時，資料庫規則（20261229_payment_hardening.sql）不允許瀏覽器寫入的欄位
const FORBIDDEN_COLUMNS = [
    'payment_ref', 'paid_at', 'shipped_at', 'completed_at', 'cancelled_at',
    'logistics_id', 'logistics_status', 'admin_notes',
];
const ALLOWED_COLUMNS = [
    'id', 'order_id', 'user_info', 'items', 'total_amount', 'coupon_code', 'discount_amount',
    'status', 'payment_method', 'payment_status',
    'logistics_sub_type', 'cvs_store_id', 'cvs_store_name', 'cvs_store_address', 'cvs_store_brand',
];

const uniqueViolation = () => ({
    data: null,
    error: {
        code: '23505',
        message: 'duplicate key value violates unique constraint "orders_order_id_key"',
        details: 'Key (order_id)=(ORD-000001) already exists.',
    },
});
const insertOk = () => ({ data: null, error: null });

/** 讓 generateOrderId 依序抽到指定的亂數（generateReceiptId 仍使用真正的 randomUUID） */
function stubRandomSequence(values) {
    const queue = [...values];
    const realCrypto = globalThis.crypto;
    const getRandomValues = vi.fn((array) => {
        if (queue.length === 0) throw new Error('測試準備的亂數不夠用');
        array[0] = queue.shift();
        return array;
    });
    vi.stubGlobal('crypto', {
        randomUUID: realCrypto.randomUUID.bind(realCrypto),
        getRandomValues,
    });
    return getRandomValues;
}

/** 第 n 次 insert 寫入的那一列（insert 收到的是只有一列的陣列） */
function insertedRow(mocks, callIndex = 0) {
    const rows = mocks.insertMock.mock.calls[callIndex][0];
    expect(Array.isArray(rows)).toBe(true);
    expect(rows).toHaveLength(1);
    return rows[0];
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

// ─── generateOrderId ──────────────────────────────────────────────────────────

describe('generateOrderId', () => {
    it('格式固定為 ORD- 加 6 位數字', () => {
        for (let i = 0; i < 200; i++) {
            expect(generateOrderId()).toMatch(ORDER_ID_FORMAT);
        }
    });

    it('不足 6 位數時前面補 0', () => {
        stubRandomSequence([42]);
        expect(generateOrderId()).toBe('ORD-000042');
    });

    it('亂數 0 與可接受的最大值分別對應 000000 與 999999', () => {
        stubRandomSequence([0, 4293999999]);
        expect(generateOrderId()).toBe('ORD-000000');
        expect(generateOrderId()).toBe('ORD-999999');
    });

    it('超出均勻範圍的亂數會丟掉重抽（不是直接取餘數）', () => {
        // 4294000000 與 4294967295 直接取餘數會得到 000000 與 967295；正確做法是重抽
        const getRandomValues = stubRandomSequence([4294000000, 4294967295, 123456]);
        expect(generateOrderId()).toBe('ORD-123456');
        expect(getRandomValues).toHaveBeenCalledTimes(3);
    });

    it('使用 crypto.getRandomValues，不使用可預測的時間或 Math.random', () => {
        const getRandomValues = stubRandomSequence([654321]);
        const now = vi.spyOn(Date, 'now');
        const random = vi.spyOn(Math, 'random');
        expect(generateOrderId()).toBe('ORD-654321');
        expect(getRandomValues).toHaveBeenCalledTimes(1);
        expect(getRandomValues.mock.calls[0][0]).toBeInstanceOf(Uint32Array);
        expect(now).not.toHaveBeenCalled();
        expect(random).not.toHaveBeenCalled();
    });
});

// ─── submitOrder ──────────────────────────────────────────────────────────────

describe('submitOrder', () => {
    let mocks;

    beforeEach(async () => {
        mocks = await getMocks();
        mocks.rpcMock.mockReset();
        mocks.insertMock.mockReset();
        mocks.fromMock.mockClear();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    it('庫存驗證通過 + DB insert 成功，回傳新產生的訂單編號與訂單憑證', async () => {
        // validate_cart_stock RPC → 無錯誤
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        // insert → 成功
        mocks.insertMock.mockResolvedValueOnce(insertOk());

        const result = await submitOrder(sampleOrder);

        expect(result.id).toBe('submitted');
        expect(result.orderId).toMatch(ORDER_ID_FORMAT);
        expect(result.receipt).toMatch(RECEIPT_FORMAT);
        // 其餘欄位原樣帶回
        expect(result.totalAmount).toBe(198);
        expect(result.customer).toBe(sampleOrder.customer);
    });

    it('寫入 orders 表，訂單列的 id 就是訂單憑證、order_id 就是回傳的訂單編號', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock.mockResolvedValueOnce(insertOk());

        const result = await submitOrder(sampleOrder);

        expect(mocks.fromMock).toHaveBeenCalledWith('orders');
        const row = insertedRow(mocks);
        expect(row.id).toBe(result.receipt);
        expect(row.order_id).toBe(result.orderId);
        expect(row.user_info).toBe(sampleOrder.customer);
        expect(row.items).toBe(sampleOrder.items);
        expect(row.total_amount).toBe(198);
    });

    it('呼叫端傳入的 orderId／receipt／id 一律不採用', async () => {
        stubRandomSequence([777777]);
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock.mockResolvedValueOnce(insertOk());

        const result = await submitOrder({
            ...sampleOrder,
            orderId: 'ORD-123456',
            receipt: '11111111-1111-4111-8111-111111111111',
            id: 'caller-supplied',
        });

        expect(result.orderId).toBe('ORD-777777');
        expect(result.id).toBe('submitted');
        expect(result.receipt).not.toBe('11111111-1111-4111-8111-111111111111');
        const row = insertedRow(mocks);
        expect(row.order_id).toBe('ORD-777777');
        expect(row.id).toBe(result.receipt);
    });

    it.each(['bank_transfer', 'line_pay', 'credit_card'])('%s 訂單都會產生訂單憑證並寫入為訂單列 id', async (paymentMethod) => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock.mockResolvedValueOnce(insertOk());

        const result = await submitOrder({ ...sampleOrder, paymentMethod });

        expect(result.receipt).toMatch(RECEIPT_FORMAT);
        const row = insertedRow(mocks);
        expect(row.id).toBe(result.receipt);
        expect(row.payment_method).toBe(paymentMethod);
        expect(row.status).toBe('pending');
        expect(row.payment_status).toBe('pending');
    });

    it('沒有指定付款方式時視為銀行轉帳，同樣有訂單憑證', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock.mockResolvedValueOnce(insertOk());

        const result = await submitOrder(sampleOrder);

        const row = insertedRow(mocks);
        expect(row.payment_method).toBe('bank_transfer');
        expect(row.id).toBe(result.receipt);
    });

    it('不在 insert 後面接 .select()（訪客不能讀回訂單）', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        const select = vi.fn();
        mocks.insertMock.mockReturnValueOnce({
            select,
            then: (resolve) => resolve(insertOk()),
        });

        await submitOrder(sampleOrder);

        expect(select).not.toHaveBeenCalled();
        expect(mocks.insertMock).toHaveBeenCalledTimes(1);
    });

    it('庫存驗證回傳錯誤列表時，throw 含商品名稱的中文錯誤訊息，且不寫入訂單', async () => {
        mocks.rpcMock.mockResolvedValueOnce({
            data: [
                { product_name: '鑰匙圈', reason: '庫存不足' },
            ],
            error: null,
        });

        let caughtMessage = '';
        try {
            await submitOrder(sampleOrder);
        } catch (e) {
            caughtMessage = e.message;
        }

        expect(caughtMessage).toContain('庫存不足，無法結帳');
        expect(caughtMessage).toContain('鑰匙圈');
        expect(mocks.insertMock).not.toHaveBeenCalled();
    });

    it('庫存驗證送出的是訂單品項', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock.mockResolvedValueOnce(insertOk());

        await submitOrder(sampleOrder);

        expect(mocks.rpcMock).toHaveBeenCalledWith('validate_cart_stock', { p_cart_items: sampleOrder.items });
    });

    it('RPC 自身發生錯誤時，fallback 繼續執行 insert（不直接 throw）', async () => {
        // RPC error → fallback
        mocks.rpcMock.mockResolvedValueOnce({ data: null, error: { message: 'rpc timeout' } });
        // insert 成功
        mocks.insertMock.mockResolvedValueOnce(insertOk());

        // 不應該 throw，應繼續走到 insert
        const result = await submitOrder(sampleOrder);
        expect(result.id).toBe('submitted');
        expect(mocks.insertMock).toHaveBeenCalledTimes(1);
    });

    it('DB insert 發生 check_positive_stock 約束錯誤時，throw 用戶友善中文訊息', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock.mockResolvedValueOnce({
            data: null,
            error: {
                message: 'violates check constraint "check_positive_stock"',
                details: null,
            },
        });

        await expect(submitOrder(sampleOrder)).rejects.toThrow('庫存不足！有商品已被搶購一空');
        expect(mocks.insertMock).toHaveBeenCalledTimes(1);
    });

    it('check_positive_stock 只出現在 details 時，同樣轉成中文訊息', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock.mockResolvedValueOnce({
            data: null,
            error: {
                code: '23514',
                message: 'new row for relation "materials" violates check constraint',
                details: 'Failing row violates check_positive_stock',
            },
        });

        await expect(submitOrder(sampleOrder)).rejects.toThrow('庫存不足！有商品已被搶購一空');
    });

    it('DB insert 發生其他錯誤時，原樣 re-throw，而且不重試', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        const dbError = { message: 'invalid input syntax for type integer', code: '22P02' };
        mocks.insertMock.mockResolvedValueOnce({ data: null, error: dbError });

        await expect(submitOrder(sampleOrder)).rejects.toBe(dbError);
        expect(mocks.insertMock).toHaveBeenCalledTimes(1);
    });

    it('被資料庫權限規則拒絕（42501）時不重試', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        const rlsError = { code: '42501', message: 'new row violates row-level security policy for table "orders"' };
        mocks.insertMock.mockResolvedValueOnce({ data: null, error: rlsError });

        await expect(submitOrder(sampleOrder)).rejects.toBe(rlsError);
        expect(mocks.insertMock).toHaveBeenCalledTimes(1);
    });

    it('有 couponCode 時正確帶入 insert payload', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock.mockResolvedValueOnce(insertOk());

        const orderWithCoupon = { ...sampleOrder, couponCode: 'SAVE100', discountAmount: 100 };
        await submitOrder(orderWithCoupon);

        const insertPayload = insertedRow(mocks);
        expect(insertPayload.coupon_code).toBe('SAVE100');
        expect(insertPayload.discount_amount).toBe(100);
    });

    it('couponCode 為 null 時，insert payload 中 coupon_code 也為 null', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock.mockResolvedValueOnce(insertOk());

        await submitOrder(sampleOrder);

        const insertPayload = insertedRow(mocks);
        expect(insertPayload.coupon_code).toBeNull();
        expect(insertPayload.discount_amount).toBe(0);
    });

    it('超商取貨門市與物流類型寫入對應欄位', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock.mockResolvedValueOnce(insertOk());

        await submitOrder({
            ...sampleOrder,
            logisticsSubType: 'UNIMARTC2C',
            cvsStore: { id: '131386', name: '永康門市', address: '台南市永康區', brand: 'UNIMARTC2C' },
        });

        const row = insertedRow(mocks);
        expect(row.logistics_sub_type).toBe('UNIMARTC2C');
        expect(row.cvs_store_id).toBe('131386');
        expect(row.cvs_store_name).toBe('永康門市');
        expect(row.cvs_store_address).toBe('台南市永康區');
        expect(row.cvs_store_brand).toBe('UNIMARTC2C');
    });

    // ── 訂單編號撞號（資料庫唯一索引 → 23505）──────────────────────────────────

    it('訂單編號撞號（23505）時，換一組新的訂單編號與訂單憑證再送一次', async () => {
        stubRandomSequence([111111, 222222]);
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock
            .mockResolvedValueOnce(uniqueViolation())
            .mockResolvedValueOnce(insertOk());

        const result = await submitOrder(sampleOrder);

        expect(mocks.insertMock).toHaveBeenCalledTimes(2);
        const first = insertedRow(mocks, 0);
        const second = insertedRow(mocks, 1);
        expect(first.order_id).toBe('ORD-111111');
        expect(second.order_id).toBe('ORD-222222');
        expect(first.id).toMatch(RECEIPT_FORMAT);
        expect(second.id).toMatch(RECEIPT_FORMAT);
        expect(second.id).not.toBe(first.id);
        // 回傳的是成功寫入的那一組
        expect(result.orderId).toBe('ORD-222222');
        expect(result.receipt).toBe(second.id);
        // 庫存預檢只做一次，不跟著重試
        expect(mocks.rpcMock).toHaveBeenCalledTimes(1);
    });

    it('連續撞號兩次，第三次成功', async () => {
        stubRandomSequence([111111, 222222, 333333]);
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock
            .mockResolvedValueOnce(uniqueViolation())
            .mockResolvedValueOnce(uniqueViolation())
            .mockResolvedValueOnce(insertOk());

        const result = await submitOrder(sampleOrder);

        expect(mocks.insertMock).toHaveBeenCalledTimes(3);
        expect(result.orderId).toBe('ORD-333333');
        const ids = [0, 1, 2].map(i => insertedRow(mocks, i).id);
        expect(new Set(ids).size).toBe(3);
        expect(result.receipt).toBe(ids[2]);
    });

    it('連續撞號三次就放棄：總共只嘗試 3 次，並丟出中文錯誤訊息', async () => {
        stubRandomSequence([111111, 222222, 333333, 444444]);
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock.mockResolvedValue(uniqueViolation());

        let caught = null;
        try {
            await submitOrder(sampleOrder);
        } catch (e) {
            caught = e;
        }

        expect(caught).toBeInstanceOf(Error);
        expect(caught.message).toBe('訂單編號產生失敗，請再按一次送出訂單。');
        expect(mocks.insertMock).toHaveBeenCalledTimes(3);
        const orderIds = [0, 1, 2].map(i => insertedRow(mocks, i).order_id);
        expect(orderIds).toEqual(['ORD-111111', 'ORD-222222', 'ORD-333333']);
    });

    it('撞號重試時不把資料庫的錯誤內容寫進 console（可能含別張訂單的編號）', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock
            .mockResolvedValueOnce(uniqueViolation())
            .mockResolvedValueOnce(insertOk());

        await submitOrder(sampleOrder);

        const logged = JSON.stringify([...console.error.mock.calls, ...console.warn.mock.calls]);
        expect(logged).not.toContain('ORD-000001');
        expect(console.error).not.toHaveBeenCalled();
    });

    it('撞號之後遇到其他錯誤：不再重試，原樣丟出', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        const dbError = { message: 'invalid input syntax for type integer', code: '22P02' };
        mocks.insertMock
            .mockResolvedValueOnce(uniqueViolation())
            .mockResolvedValueOnce({ data: null, error: dbError });

        await expect(submitOrder(sampleOrder)).rejects.toBe(dbError);
        expect(mocks.insertMock).toHaveBeenCalledTimes(2);
    });

    // ── 寫入欄位（對應資料庫的公開新增規則）────────────────────────────────────

    it('寫入的欄位只有規則允許的那幾個，狀態固定為待處理／待付款', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock.mockResolvedValueOnce(insertOk());

        await submitOrder({ ...sampleOrder, paymentMethod: 'credit_card' });

        const row = insertedRow(mocks);
        expect(Object.keys(row).sort()).toEqual([...ALLOWED_COLUMNS].sort());
        for (const column of FORBIDDEN_COLUMNS) {
            expect(row).not.toHaveProperty(column);
        }
        expect(row.status).toBe('pending');
        expect(row.payment_status).toBe('pending');
    });

    it('呼叫端就算帶了付款／出貨相關屬性，也不會被寫進訂單', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock.mockResolvedValueOnce(insertOk());

        await submitOrder({
            ...sampleOrder,
            paymentMethod: 'line_pay',
            status: 'paid',
            paymentStatus: 'paid',
            payment_status: 'paid',
            paymentRef: 'BC000000ABCDEFGH1234',
            payment_ref: 'BC000000ABCDEFGH1234',
            paid_at: '2026-12-29T00:00:00.000Z',
            shipped_at: '2026-12-29T00:00:00.000Z',
            completed_at: '2026-12-29T00:00:00.000Z',
            cancelled_at: '2026-12-29T00:00:00.000Z',
            logistics_id: 'L123',
            logistics_status: '300',
            admin_notes: 'x',
            timestamp: '2026-12-29T00:00:00.000Z',
            estimatedDate: '2027-01-05',
            totalQuantity: 2,
        });

        const row = insertedRow(mocks);
        expect(Object.keys(row).sort()).toEqual([...ALLOWED_COLUMNS].sort());
        for (const column of FORBIDDEN_COLUMNS) {
            expect(row).not.toHaveProperty(column);
        }
        expect(row.status).toBe('pending');
        expect(row.payment_status).toBe('pending');
        expect(row.payment_method).toBe('line_pay');
    });

    it('重試時每一列同樣只有允許的欄位', async () => {
        mocks.rpcMock.mockResolvedValueOnce({ data: [], error: null });
        mocks.insertMock
            .mockResolvedValueOnce(uniqueViolation())
            .mockResolvedValueOnce(insertOk());

        await submitOrder({ ...sampleOrder, paymentMethod: 'credit_card', payment_ref: 'x' });

        for (const callIndex of [0, 1]) {
            const row = insertedRow(mocks, callIndex);
            expect(Object.keys(row).sort()).toEqual([...ALLOWED_COLUMNS].sort());
            expect(row.status).toBe('pending');
            expect(row.payment_status).toBe('pending');
        }
    });
});

// ─── 沒有收到資料庫的答覆 ──────────────────────────────────────────────────────
//
// 訂單可能已經寫入，只是回應沒有送到客人的瀏覽器。這時若當成失敗、請客人再送一次，
// 就會成立兩張訂單、扣兩次庫存。以下用一個會真的保存資料列的假資料庫驗證「最後只有一張訂單」。

describe('submitOrder：網路中斷時不會成立兩張訂單', () => {
    const KEY = 'same-content';
    let mocks;
    let rows;
    let stock;
    let faults; // 每次寫入依序取一個：'lost' 有寫入但沒有回應、'dropped' 沒送到、其他物件直接當成回應

    const networkError = () => ({ data: null, error: { message: 'TypeError: Failed to fetch', details: '', hint: '', code: '' }, status: 0 });

    /** 與 Postgres 相同：先檢查主鍵，再檢查訂單編號，最後才扣庫存 */
    const store = (row) => {
        const duplicate = name => ({
            data: null,
            error: { code: '23505', message: `duplicate key value violates unique constraint "${name}"` },
            status: 409,
        });
        if (rows.some(r => r.id === row.id)) return duplicate('orders_pkey');
        if (rows.some(r => r.order_id === row.order_id)) return duplicate('orders_order_id_key');
        if (stock <= 0) {
            return { data: null, error: { code: '23514', message: 'violates check constraint "check_positive_stock"' }, status: 400 };
        }
        rows.push(row);
        stock -= 1;
        return { data: null, error: null, status: 201 };
    };

    /** 送出並推進時間，直到有結果 */
    const submit = async (order = sampleOrder, options = { attemptKey: KEY }) => {
        const pending = submitOrder(order, options).then(result => ({ result }), error => ({ error }));
        await vi.advanceTimersByTimeAsync(120000);
        return pending;
    };

    beforeEach(async () => {
        vi.useFakeTimers();
        mocks = await getMocks();
        mocks.rpcMock.mockReset().mockImplementation(async () => (
            stock > 0 ? { data: [], error: null } : { data: [{ product_name: '鑰匙圈', reason: '庫存不足' }], error: null }));
        mocks.fromMock.mockClear();
        rows = [];
        stock = 10;
        faults = [];
        mocks.insertMock.mockReset().mockImplementation(async ([row]) => {
            const fault = faults.shift();
            if (!fault) return store(row);
            if (fault === 'lost') { store(row); return networkError(); }
            if (fault === 'dropped') return networkError();
            if (fault === 'hang') { store(row); return new Promise(() => {}); }
            if (fault === 'throw') throw new TypeError('Failed to fetch');
            return fault;
        });
        const saved = new Map();
        vi.stubGlobal('sessionStorage', {
            getItem: key => saved.get(key) ?? null,
            setItem: (key, value) => { saved.set(key, String(value)); },
            removeItem: key => { saved.delete(key); },
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(async () => {
        await submit(sampleOrder, { attemptKey: 'cleanup' }); // 清掉模組內記住的那一組編號
        vi.useRealTimers();
    });

    it.each([
        ['已寫入但回應遺失', 'lost'],
        ['已寫入但一直沒有回應（逾時）', 'hang'],
        ['沒有送到', 'dropped'],
        ['連線函式庫直接丟出例外', 'throw'],
        ['資料庫連線中斷（08006）', { data: null, error: { message: 'connection failure', code: '08006' }, status: 503 }],
        ['閘道回 HTML 錯誤頁（502）', { data: null, error: { message: '<html>Bad gateway</html>' }, status: 502 }],
    ])('%s：自動用同一組編號重送，最後只有一張訂單', async (_, fault) => {
        faults = [fault];
        const { result, error } = await submit();

        expect(error).toBeUndefined();
        expect(rows).toHaveLength(1);
        expect(stock).toBe(9);
        expect(result.orderId).toBe(rows[0].order_id);
        expect(result.receipt).toBe(rows[0].id);
        expect(insertedRow(mocks, 1).id).toBe(insertedRow(mocks, 0).id);
        expect(insertedRow(mocks, 1).order_id).toBe(insertedRow(mocks, 0).order_id);
    });

    it('連續三次都沒有答覆：告訴客人訂單可能已成立（附編號），不說「送出失敗」', async () => {
        faults = ['lost', 'dropped', 'dropped'];
        const { error } = await submit();

        expect(mocks.insertMock).toHaveBeenCalledTimes(3);
        expect(error.message).toContain(rows[0].order_id);
        expect(error.message).toContain('還沒辦法確認訂單是否成立');
        expect(error.message).not.toMatch(/失敗|重新下單/);
    });

    it('客人照指示再按一次（內容相同）：認出原本那張訂單，不會多出一張', async () => {
        faults = ['lost', 'dropped', 'dropped'];
        await submit();
        const { result } = await submit();

        expect(rows).toHaveLength(1);
        expect(stock).toBe(9);
        expect(result.orderId).toBe(rows[0].order_id);
        expect(result.receipt).toBe(rows[0].id);
    });

    it('原本那次其實沒有寫入：再按一次時用同一組編號成立訂單', async () => {
        faults = ['dropped', 'dropped', 'dropped'];
        const first = await submit();
        expect(rows).toHaveLength(0);
        const { result } = await submit();
        expect(rows).toHaveLength(1);
        expect(first.error.message).toContain(result.orderId);
    });

    it('最後一件商品：第一次已成立並扣完庫存，再按一次不可回報「庫存不足」', async () => {
        stock = 1;
        faults = ['lost', 'dropped', 'dropped'];
        await submit();
        expect(stock).toBe(0);
        const { result, error } = await submit();
        expect(error).toBeUndefined();
        expect(result.orderId).toBe(rows[0].order_id);
        expect(rows).toHaveLength(1);
    });

    it('頁面重新整理（模組重新載入）後再送出同一份內容，仍認得原本那張訂單', async () => {
        faults = ['lost', 'dropped', 'dropped'];
        await submit();
        vi.resetModules();
        const fresh = await import('../lib/orderService');
        const remocked = (await import('../lib/supabaseClient')).supabase._mocks;
        remocked.rpcMock.mockImplementation(mocks.rpcMock.getMockImplementation());
        remocked.insertMock.mockImplementation(mocks.insertMock.getMockImplementation());

        const result = await fresh.submitOrder(sampleOrder, { attemptKey: KEY });
        expect(rows).toHaveLength(1);
        expect(result.orderId).toBe(rows[0].order_id);
    });

    it('內容改過、或已超過 30 分鐘：視為新的下單，使用新的編號', async () => {
        faults = ['dropped', 'dropped', 'dropped'];
        await submit();
        const changed = await submit(sampleOrder, { attemptKey: 'other-content' });
        expect(changed.result.receipt).not.toBe(insertedRow(mocks, 0).id);

        faults = ['dropped', 'dropped', 'dropped'];
        await submit();
        const unanswered = insertedRow(mocks, mocks.insertMock.mock.calls.length - 1).id;
        await vi.advanceTimersByTimeAsync(31 * 60 * 1000);
        expect((await submit()).result.receipt).not.toBe(unanswered);
    });

    it('訂單成立之後再買一次一樣的東西：是新的訂單', async () => {
        const first = await submit();
        const second = await submit();
        expect(rows).toHaveLength(2);
        expect(second.result.orderId).not.toBe(first.result.orderId);
        expect(second.result.receipt).not.toBe(first.result.receipt);
    });

    it('資料庫明確拒絕之後，下一次使用新的編號', async () => {
        faults = [{ data: null, error: { code: '42501', message: 'new row violates row-level security policy' }, status: 401 }];
        const { error } = await submit();
        expect(error.code).toBe('42501');
        expect(mocks.insertMock).toHaveBeenCalledTimes(1);
        await submit();
        expect(insertedRow(mocks, 1).id).not.toBe(insertedRow(mocks, 0).id);
    });

    it('請求太頻繁（429）：第一次就被拒收可以確定沒有寫入；前一次結果不明時則不能', async () => {
        const tooMany = { data: null, error: { message: 'Too many requests' }, status: 429 };
        faults = [tooMany];
        expect((await submit()).error).toBe(tooMany.error);
        expect(mocks.insertMock).toHaveBeenCalledTimes(1);

        faults = ['lost', tooMany, tooMany];
        const { error } = await submit();
        expect(rows).toHaveLength(1);
        expect(error.message).toContain(rows[0].order_id);
    });

    it('重送時撞到別人的訂單編號：代表自己那一筆沒有寫入，換一組新的編號', async () => {
        stubRandomSequence([111111, 222222, 333333, 444444]);
        faults = ['dropped'];
        rows.push({ id: 'someone-else', order_id: 'ORD-111111' });
        const { result } = await submit();
        expect(result.orderId).toBe('ORD-222222');
        expect(rows.filter(r => r.id !== 'someone-else')).toHaveLength(1);
    });

    it('庫存檢查一直沒有回應：不會卡住，照常送出', async () => {
        mocks.rpcMock.mockImplementationOnce(() => new Promise(() => {}));
        const { result } = await submit();
        expect(result.orderId).toBe(rows[0].order_id);
    });

    it('瀏覽器禁止使用儲存空間時照樣能下單，也照樣不會重複', async () => {
        const blocked = () => { throw new DOMException('denied', 'SecurityError'); };
        vi.stubGlobal('sessionStorage', { getItem: blocked, setItem: blocked, removeItem: blocked });
        faults = ['lost', 'dropped', 'dropped'];
        await submit();
        const { result } = await submit();
        expect(rows).toHaveLength(1);
        expect(result.orderId).toBe(rows[0].order_id);
    });

    it('暫存在瀏覽器的內容只有編號、憑證與識別碼，沒有個人資料', async () => {
        faults = ['dropped', 'dropped', 'dropped'];
        await submit();
        const saved = sessionStorage.getItem('bcs_order_attempt');
        expect(Object.keys(JSON.parse(saved)).sort()).toEqual(['at', 'key', 'orderId', 'receipt']);
        expect(saved).not.toContain('王小明');
        expect(saved).not.toContain('0912345678');
    });
});
