import { describe, expect, it, vi } from 'vitest';
import { mergeStoredCart } from '../lib/cartItems.js';
import { createCartStorage } from '../lib/cartStorage.js';

const item = (id, extra = {}) => ({ _id: id, productId: 'cup', productName: '杯墊', quantity: 1, price: 120, ...extra });

/** 兩個分頁共用的儲存空間 */
function sharedStorage(initial) {
    const values = new Map(initial === undefined ? [] : [['cart', initial]]);
    return {
        getItem: key => values.get(key) ?? null,
        setItem: vi.fn((key, value) => { values.set(key, value); }),
        removeItem: key => { values.delete(key); },
        get cart() { return JSON.parse(values.get('cart') ?? 'null'); },
    };
}

/** 一個分頁：和 useCart 相同的用法（收到通知時讀回來合併，每次渲染後存檔） */
function openTab(shared) {
    const storage = createCartStorage(() => shared);
    let cart = storage.read() ?? [];
    return {
        get cart() { return cart; },
        receive() { cart = mergeStoredCart(cart, storage.read()); }, // storage 事件
        rendered() { storage.save(cart); },                          // useEffect：畫面更新後
        change(next) { cart = next; storage.save(cart); },
    };
}

describe('購物車存檔', () => {
    it('有變動才寫入，內容相同不重複寫', () => {
        const shared = sharedStorage();
        const tab = openTab(shared);
        tab.rendered();
        expect(shared.setItem).not.toHaveBeenCalled();

        tab.change([item('a')]);
        tab.rendered();
        expect(shared.setItem).toHaveBeenCalledTimes(1);
        expect(shared.cart).toEqual([item('a')]);

        tab.change([]);
        expect(shared.cart).toEqual([]);
    });

    it('重新開啟頁面時讀回上次的內容', () => {
        const shared = sharedStorage(JSON.stringify([item('a')]));
        expect(openTab(shared).cart).toEqual([item('a')]);
    });

    it('存檔內容損壞時當作空的，之後仍可正常使用', () => {
        const shared = sharedStorage('{壞掉');
        const tab = openTab(shared);
        expect(tab.cart).toEqual([]);
        tab.change([item('a')]);
        expect(shared.cart).toEqual([item('a')]);
    });

    it('瀏覽器停用儲存空間時不會出錯', () => {
        const storage = createCartStorage(() => { throw new Error('SecurityError'); });
        expect(storage.read()).toBeNull();
        expect(() => storage.save([item('a')])).not.toThrow();
    });
});

describe('同時開著兩個分頁', () => {
    it('另一個分頁連續改了兩次，這個分頁不可以把中間的舊內容寫回去', () => {
        const shared = sharedStorage(JSON.stringify([]));
        const [a, b] = [openTab(shared), openTab(shared)];

        a.change([item('1')]);
        b.receive();                        // B 收到第一次變更，還沒更新完畫面
        a.change([item('1'), item('2')]);   // A 又加了一件
        b.rendered();                       // B 的畫面更新完才輪到存檔
        expect(shared.cart).toEqual([item('1'), item('2')]);

        b.receive();
        b.rendered();
        expect(b.cart).toEqual([item('1'), item('2')]);
        expect(shared.cart).toEqual([item('1'), item('2')]);
    });

    it('儲存空間被清空後立刻又加入商品 → 新加入的商品要留著', () => {
        const shared = sharedStorage(JSON.stringify([item('old')]));
        const [a, b] = [openTab(shared), openTab(shared)];

        shared.removeItem('cart');
        b.receive();
        a.change([item('new')]);
        b.rendered();
        expect(shared.cart).toEqual([item('new')]);
    });

    it('一個分頁結帳清空後，另一個分頁跟著清空；之後在任一分頁加入商品都會存下來', () => {
        const shared = sharedStorage(JSON.stringify([item('1')]));
        const [a, b] = [openTab(shared), openTab(shared)];

        a.change([]);
        b.receive();
        b.rendered();
        expect(b.cart).toEqual([]);

        b.change([item('2')]);
        expect(shared.cart).toEqual([item('2')]);
        a.receive();
        a.rendered();
        expect(a.cart).toEqual([item('2')]);
    });
});
