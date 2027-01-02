import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase } from './helpers/fakeSupabase';

const client = vi.hoisted(() => ({ current: null }));
vi.mock('../lib/supabaseClient', () => ({
    supabase: {
        from: table => client.current.from(table),
        auth: { getSession: () => client.current.getSession() },
    },
}));

import {
    changeOrderStatus,
    deleteOrders,
    fetchFailureRecords,
    fetchOrder,
    fetchOrders,
    fetchProductNames,
    getAdminAccessToken,
    saveOrderNotes,
} from '../lib/adminOrderActions';

const ID = '3f2b8c1e-5d4a-4e6f-8a9b-0c1d2e3f4a5b';
const OTHER_ID = '11111111-2222-4333-8444-555555555555';

const cardOrder = (overrides = {}) => ({
    id: ID,
    order_id: 'ORD-123456',
    status: 'pending',
    payment_method: 'credit_card',
    payment_status: 'pending',
    payment_ref: 'BC123456M5X1K2ZA9F3C',
    paid_at: null,
    total_amount: 480,
    admin_notes: '',
    ...overrides,
});
const transferOrder = overrides => cardOrder({ payment_method: 'bank_transfer', payment_ref: null, ...overrides });

const other = { ...cardOrder(), id: OTHER_ID, order_id: 'ORD-999999' };

function useOrders(...rows) {
    const db = createFakeSupabase({ tables: { orders: [...rows, other] } });
    client.current = db;
    return db;
}
const rowOf = (db, id = ID) => db.tables.orders.find(row => row.id === id);

beforeEach(() => { client.current = null; });

describe('getAdminAccessToken', () => {
    it('回傳目前登入者的權杖', async () => {
        client.current = { getSession: async () => ({ data: { session: { access_token: 'token-abc' } } }) };
        await expect(getAdminAccessToken()).resolves.toBe('token-abc');
    });

    it.each([
        ['沒有登入', { data: { session: null } }],
        ['讀不到登入狀態', { data: null, error: { message: 'x' } }],
        ['權杖是空的', { data: { session: { access_token: '' } } }],
    ])('%s → 丟出 session_expired，不會用空的權杖呼叫 API', async (_name, response) => {
        client.current = { getSession: async () => response };
        await expect(getAdminAccessToken()).rejects.toMatchObject({ code: 'session_expired' });
    });
});

describe('changeOrderStatus：只有訂單仍與畫面相同時才更新', () => {
    it('銀行轉帳改為已付款：更新狀態、付款狀態與入帳時間，並回傳資料庫的最新內容', async () => {
        const db = useOrders(transferOrder());
        const result = await changeOrderStatus(transferOrder(), 'paid');

        expect(result.updated).toBe(true);
        expect(result.order).toMatchObject({ id: ID, status: 'paid', payment_status: 'paid' });
        expect(result.order.paid_at).toBeTruthy();
        expect(rowOf(db)).toMatchObject({ status: 'paid', payment_status: 'paid' });
        expect(rowOf(db, OTHER_ID)).toEqual(other);
    });

    it('畫面還是「待付款」，但客人剛刷卡成功 → 不可取消這張已收款的訂單', async () => {
        const db = useOrders(cardOrder({ status: 'paid', payment_status: 'paid' }));
        const result = await changeOrderStatus(cardOrder(), 'cancelled');

        expect(result.updated).toBe(false);
        expect(result.order).toMatchObject({ status: 'paid', payment_status: 'paid' });
        expect(rowOf(db)).toMatchObject({ status: 'paid', payment_status: 'paid' });
        expect(rowOf(db).cancelled_at).toBeUndefined();
    });

    it('訂單狀態相同、但付款狀態已經改變（例如已退款）→ 一樣不更新', async () => {
        const db = useOrders(cardOrder({ status: 'shipped', payment_status: 'partial_refunded' }));
        const result = await changeOrderStatus(cardOrder({ status: 'shipped', payment_status: 'paid' }), 'completed');

        expect(result.updated).toBe(false);
        expect(rowOf(db).status).toBe('shipped');
    });

    it('更新的瞬間別人先改了 → 只有先到的那一次生效', async () => {
        const db = useOrders(cardOrder());
        db.onUpdate('orders', (rows) => {
            Object.assign(rows.find(row => row.id === ID), { status: 'paid', payment_status: 'paid' });
        });
        const result = await changeOrderStatus(cardOrder(), 'cancelled');
        expect(result.updated).toBe(false);
        expect(rowOf(db).status).toBe('paid');
    });

    it('舊訂單的付款狀態是 null 也能更新（資料庫的等於比不到 null）', async () => {
        const db = useOrders(transferOrder({ payment_status: null, payment_method: null }));
        const result = await changeOrderStatus(transferOrder({ payment_status: null, payment_method: null }), 'paid');
        expect(result.updated).toBe(true);
        expect(rowOf(db)).toMatchObject({ status: 'paid', payment_status: 'paid' });
    });

    it('訂單已被刪除 → 回報沒有更新，最新內容是 null', async () => {
        useOrders();
        await expect(changeOrderStatus(cardOrder(), 'shipped')).resolves.toEqual({ updated: false, order: null });
    });

    it('不認得的狀態 → 丟出錯誤，不送出更新', async () => {
        const db = useOrders(cardOrder());
        await expect(changeOrderStatus(cardOrder(), 'refunded')).rejects.toThrow('無法辨識');
        expect(db.log).toEqual([]);
    });

    it('資料庫回報錯誤 → 丟出，不當成「已被別人更新」', async () => {
        const db = useOrders(cardOrder());
        db.failNext('orders', 'update', { message: 'permission denied' });
        await expect(changeOrderStatus(cardOrder(), 'shipped')).rejects.toMatchObject({ message: 'permission denied' });
        expect(rowOf(db).status).toBe('pending');
    });
});

describe('saveOrderNotes：不可蓋掉編輯期間新增的內容', () => {
    it('備註沒有被改過 → 儲存', async () => {
        const db = useOrders(cardOrder({ admin_notes: '測試單' }));
        const result = await saveOrderNotes({ id: ID, base: '測試單', draft: '測試單，請勿出貨' });
        expect(result.saved).toBe(true);
        expect(result.order.admin_notes).toBe('測試單，請勿出貨');
        expect(rowOf(db).admin_notes).toBe('測試單，請勿出貨');
        expect(rowOf(db, OTHER_ID)).toEqual(other);
    });

    it.each([['空字串', ''], ['null', null]])('原本沒有備註（%s）也能儲存', async (_name, stored) => {
        const db = useOrders(cardOrder({ admin_notes: stored }));
        const result = await saveOrderNotes({ id: ID, base: '', draft: '急件' });
        expect(result.saved).toBe(true);
        expect(rowOf(db).admin_notes).toBe('急件');
    });

    it('可以清空備註', async () => {
        const db = useOrders(cardOrder({ admin_notes: '急件' }));
        await expect(saveOrderNotes({ id: ID, base: '急件', draft: '' })).resolves.toMatchObject({ saved: true });
        expect(rowOf(db).admin_notes).toBe('');
    });

    it('編輯期間系統寫入了退款紀錄 → 不儲存，並回傳最新備註', async () => {
        const withRefund = '急件\n🔁 2026/12/30 由 管理員 記錄信用卡部分退款 $100（於綠界廠商後台退刷）';
        const db = useOrders(cardOrder({ admin_notes: withRefund }));
        const result = await saveOrderNotes({ id: ID, base: '急件', draft: '急件，已聯絡客人' });
        expect(result.saved).toBe(false);
        expect(result.order.admin_notes).toBe(withRefund);
        expect(rowOf(db).admin_notes).toBe(withRefund);
    });

    it('讀取之後、寫入之前剛好被更新 → 一樣不覆蓋', async () => {
        const db = useOrders(cardOrder({ admin_notes: '急件' }));
        db.onUpdate('orders', (rows) => { rows.find(row => row.id === ID).admin_notes = '急件\n🔁 退款紀錄'; });
        const result = await saveOrderNotes({ id: ID, base: '急件', draft: '改掉' });
        expect(result.saved).toBe(false);
        expect(rowOf(db).admin_notes).toBe('急件\n🔁 退款紀錄');
    });

    it('訂單已被刪除 → 沒有儲存', async () => {
        useOrders();
        await expect(saveOrderNotes({ id: ID, base: '', draft: 'x' })).resolves.toEqual({ saved: false, order: null });
    });

    describe('備註很長（放進比對條件會超過網址長度上限，只比對開頭與結尾）', () => {
        const LONG = `${'甲'.repeat(3000)}%_\\結尾`;

        it('沒有被改過 → 儲存', async () => {
            const db = useOrders(cardOrder({ admin_notes: LONG }));
            await expect(saveOrderNotes({ id: ID, base: LONG, draft: '精簡過的備註' })).resolves.toMatchObject({ saved: true });
            expect(rowOf(db).admin_notes).toBe('精簡過的備註');
        });

        it('寫入的瞬間系統剛好在最後加了退款紀錄 → 不覆蓋', async () => {
            const db = useOrders(cardOrder({ admin_notes: LONG }));
            const withRefund = `${LONG}\n🔁 退款紀錄`;
            db.onUpdate('orders', (rows) => { rows.find(row => row.id === ID).admin_notes = withRefund; });
            await expect(saveOrderNotes({ id: ID, base: LONG, draft: '精簡過的備註' })).resolves.toMatchObject({ saved: false });
            expect(rowOf(db).admin_notes).toBe(withRefund);
        });
    });

    it('讀取或寫入失敗 → 丟出錯誤，備註維持原樣', async () => {
        const db = useOrders(cardOrder({ admin_notes: '急件' }));
        db.failNext('orders', 'select');
        await expect(saveOrderNotes({ id: ID, base: '急件', draft: 'x' })).rejects.toMatchObject({ message: 'simulated database error' });
        db.failNext('orders', 'update');
        await expect(saveOrderNotes({ id: ID, base: '急件', draft: 'x' })).rejects.toMatchObject({ message: 'simulated database error' });
        expect(rowOf(db).admin_notes).toBe('急件');
    });
});

describe('deleteOrders：永久刪除', () => {
    const SECOND_ID = '22222222-3333-4444-8555-666666666666';
    const trashed = overrides => transferOrder({ is_archived: true, ...overrides });
    const second = overrides => trashed({ id: SECOND_ID, order_id: 'ORD-222222', ...overrides });

    it('只刪除選取的訂單，其他訂單不受影響', async () => {
        const db = useOrders(trashed(), second({ payment_status: null }));
        await expect(deleteOrders([trashed(), second({ payment_status: null })])).resolves.toEqual([]);
        expect(db.tables.orders).toEqual([other]);
    });

    it('按下確定之前客人剛好付款成功 → 那一張不刪除，並且回報', async () => {
        const db = useOrders(trashed({ payment_status: 'paid', status: 'paid' }), second());
        const kept = await deleteOrders([trashed(), second()]);
        expect(kept.map(order => order.order_id)).toEqual(['ORD-123456']);
        expect(db.tables.orders.map(row => row.id)).toEqual([ID, OTHER_ID]);
    });

    it('已經從垃圾桶還原的訂單不刪除', async () => {
        const db = useOrders(trashed({ is_archived: false }));
        await expect(deleteOrders([trashed()])).resolves.toHaveLength(1);
        expect(rowOf(db)).toBeTruthy();
    });

    it('沒有刪除權限時資料庫不會報錯、只是沒有刪到 → 回報沒有刪除的訂單', async () => {
        useOrders();
        await expect(deleteOrders([trashed()])).resolves.toMatchObject([{ order_id: 'ORD-123456' }]);
    });

    it('資料庫錯誤 → 丟出錯誤', async () => {
        const db = useOrders(trashed());
        db.failNext('orders', 'delete', { message: 'permission denied' });
        await expect(deleteOrders([trashed()])).rejects.toMatchObject({ message: 'permission denied' });
        expect(rowOf(db)).toBeTruthy();
    });

    it('沒有訂單時不送出任何刪除', async () => {
        const db = useOrders(trashed());
        await expect(deleteOrders([])).resolves.toEqual([]);
        expect(db.log).toEqual([]);
    });
});

describe('fetchProductNames', () => {
    it('商品編號 → 名稱', async () => {
        client.current = createFakeSupabase({ tables: { products: [{ id: 'p1', name: '木質杯墊', price: 100 }, { id: 'p2', name: '壁燈' }] } });
        await expect(fetchProductNames()).resolves.toEqual(new Map([['p1', '木質杯墊'], ['p2', '壁燈']]));
    });

    it('讀取失敗 → 丟出錯誤', async () => {
        client.current = createFakeSupabase({ tables: { products: [] } });
        client.current.failNext('products', 'select');
        await expect(fetchProductNames()).rejects.toBeTruthy();
    });
});

describe('fetchFailureRecords：通知失敗與異常記錄', () => {
    const record = (id, context, minutesAgo) => ({
        id, context, payload: {}, failed_at: new Date(Date.UTC(2026, 11, 30) - minutesAgo * 60000).toISOString(),
    });
    /** 假資料庫不會排序；先照時間排好，limit 才會取到最新的幾筆 */
    const useRecords = (records) => {
        client.current = createFakeSupabase({
            tables: { notification_failures: [...records].sort((a, b) => Date.parse(b.failed_at) - Date.parse(a.failed_at)) },
        });
    };

    it('大量的訪客紀錄不會把較早的金流異常擠出清單', async () => {
        useRecords([
            ...Array.from({ length: 150 }, (_, i) => record(i + 1, 'inquiry', i)),
            record(900, 'ecpay_duplicate_payment', 5000),
            record(901, 'linepay_confirm_unknown_alert', 6000),
        ]);
        const { records, truncated } = await fetchFailureRecords(100);
        expect(records).toHaveLength(102);
        expect(records.slice(-2).map(item => item.id)).toEqual([900, 901]);
        expect(truncated).toBe(true);
    });

    it('兩次查詢都讀到的紀錄只列一次，依時間由新到舊', async () => {
        useRecords([record(1, 'inquiry', 30), record(2, 'ecpay_duplicate_payment', 20), record(3, 'order_notify', 10)]);
        const { records, truncated } = await fetchFailureRecords(100);
        expect(records.map(item => item.id)).toEqual([3, 2, 1]);
        expect(truncated).toBe(false);
    });

    it('讀取失敗 → 丟出錯誤，不可顯示成「目前沒有紀錄」', async () => {
        useRecords([]);
        client.current.failNext('notification_failures', 'select', { message: 'permission denied' });
        await expect(fetchFailureRecords()).rejects.toMatchObject({ message: 'permission denied' });
    });
});

describe('fetchOrders', () => {
    it('一次讀取多張；已經刪除的不會出現', async () => {
        useOrders(cardOrder());
        await expect(fetchOrders([ID, 'nope', OTHER_ID])).resolves.toMatchObject([{ order_id: 'ORD-123456' }, { order_id: 'ORD-999999' }]);
    });

    it('讀取失敗 → 丟出錯誤', async () => {
        const db = useOrders(cardOrder());
        db.failNext('orders', 'select');
        await expect(fetchOrders([ID])).rejects.toBeTruthy();
    });
});

describe('fetchOrder', () => {
    it('找得到回傳整列；找不到回傳 null', async () => {
        useOrders(cardOrder());
        await expect(fetchOrder(ID)).resolves.toMatchObject({ order_id: 'ORD-123456', total_amount: 480 });
        await expect(fetchOrder('nope')).resolves.toBeNull();
    });
});
