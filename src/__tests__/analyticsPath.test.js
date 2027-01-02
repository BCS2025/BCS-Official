import { describe, expect, it } from 'vitest';
import { analyticsPage, isPrivatePath } from '../lib/analyticsPath';

const ORIGIN = 'https://www.bcs.tw';
const RECEIPT = '887f6b32-ec2c-405d-9a5c-89ac65cf15e9';

const page = (pathname, search = '') => analyticsPage({ origin: ORIGIN, pathname, search });

describe('analyticsPage：私人頁面不送查詢字串', () => {
    it.each([
        ['信用卡付款結果頁', '/store/payment/result', '?orderId=ORD-123456&state=processing'],
        ['LINE Pay 付款確認頁', '/store/payment/confirm', '?orderId=ORD-123456&transactionId=2026123000000000001'],
        ['LINE Pay 取消頁', '/store/payment/cancel', '?orderId=ORD-123456'],
        ['物流追蹤頁', '/store/track', '?orderId=ORD-123456'],
        ['訂單完成頁', '/store/thank-you', '?utm_source=line'],
        ['購物車（超商選店回來帶著門市與地址）', '/store/cart', '?cvs_store_id=131386&cvs_store_name=%E6%B0%B8%E5%BA%B7%E9%96%80%E5%B8%82&cvs_store_address=%E5%8F%B0%E5%8D%97%E5%B8%82'],
        ['後台首頁', '/admin', '?tab=orders'],
        ['後台訂單頁', '/admin/orders', '?search=0912345678'],
        ['後台登入頁', '/admin/login', '?next=%2Fadmin%2Forders'],
    ])('%s', (_name, pathname, search) => {
        expect(page(pathname, search)).toEqual({
            page_location: `${ORIGIN}${pathname}`,
            page_path: pathname,
        });
    });

    it('路徑大小寫、結尾斜線、重複斜線、%xx 編碼都視為同一個私人頁面', () => {
        for (const pathname of [
            '/Store/Payment/Result',
            '/store/payment/result/',
            '/store//payment/result',
            '/store/%70ayment/result',
            '/STORE/TRACK/',
            '/Admin/Orders',
        ]) {
            expect(page(pathname, '?orderId=ORD-123456').page_path).toBe(pathname);
        }
    });

    it('只認完整的路徑區段：名稱相近的公開頁面不受影響', () => {
        expect(isPrivatePath('/store/tracking-guide')).toBe(false);
        expect(isPrivatePath('/store/payment-methods')).toBe(false);
        expect(isPrivatePath('/store/cart-tips')).toBe(false);
        expect(isPrivatePath('/store/products')).toBe(false);
        expect(isPrivatePath('/')).toBe(false);
        expect(page('/store/tracking-guide', '?utm_source=ig').page_path).toBe('/store/tracking-guide?utm_source=ig');
    });

    it('isPrivatePath 對私人頁面的子路徑也成立', () => {
        expect(isPrivatePath('/store/payment')).toBe(true);
        expect(isPrivatePath('/store/payment/result/extra')).toBe(true);
        expect(isPrivatePath('/store/thank-you/')).toBe(true);
        expect(isPrivatePath('/admin')).toBe(true);
    });
});

describe('analyticsPage：公開頁面保留查詢字串，但拿掉敏感參數', () => {
    it('一般參數（分類、utm）原樣保留', () => {
        expect(page('/store/products', '?cat=lamp&utm_source=line&utm_campaign=xmas')).toEqual({
            page_location: `${ORIGIN}/store/products?cat=lamp&utm_source=line&utm_campaign=xmas`,
            page_path: '/store/products?cat=lamp&utm_source=line&utm_campaign=xmas',
        });
    });

    it.each(['receipt', 'orderId', 'order_id', 'transactionId', 'token', 'email', 'phone'])(
        '移除 %s 參數',
        (name) => {
            expect(page('/store/products', `?cat=lamp&${name}=abc123&utm_source=line`).page_path)
                .toBe('/store/products?cat=lamp&utm_source=line');
        },
    );

    it('參數名稱不分大小寫', () => {
        const search = '?RECEIPT=a&OrderID=b&ORDER_ID=c&TransactionId=d&Token=e&EMAIL=f&Phone=g&cat=lamp';
        expect(page('/store/products', search).page_path).toBe('/store/products?cat=lamp');
    });

    it('參數名稱經過 %xx 編碼或用 + 代替空白也認得出來', () => {
        expect(page('/', '?%6FrderId=ORD-123456&a=1').page_path).toBe('/?a=1');
        expect(page('/', '?+email+=x&a=1').page_path).toBe('/?a=1');
    });

    it('同名參數出現多次時全部移除', () => {
        expect(page('/', '?token=1&a=1&token=2').page_path).toBe('/?a=1');
    });

    it('敏感參數全部拿掉後不留下多餘的 ?', () => {
        expect(page('/store/products', '?orderId=ORD-123456&email=a%40b.tw')).toEqual({
            page_location: `${ORIGIN}/store/products`,
            page_path: '/store/products',
        });
    });

    it('保留下來的參數維持原本的順序與編碼', () => {
        const search = '?q=%E5%A3%93%E5%85%8B%E5%8A%9B+%E7%87%88&token=x&b=2&a=1&flag';
        expect(page('/store/products', search).page_path)
            .toBe('/store/products?q=%E5%A3%93%E5%85%8B%E5%8A%9B+%E7%87%88&b=2&a=1&flag');
    });

    it('參數名稱不在清單上，但內容是訂單憑證、訂單編號或 Email 時也移除', () => {
        expect(page('/', `?r=${RECEIPT}&a=1`).page_path).toBe('/?a=1');
        expect(page('/', `?next=%2Fstore%2Fpayment%2Fresult%23receipt%3D${RECEIPT}&a=1`).page_path).toBe('/?a=1');
        expect(page('/', '?ref=ORD-123456&a=1').page_path).toBe('/?a=1');
        expect(page('/', '?contact=someone%40example.com&a=1').page_path).toBe('/?a=1');
        expect(page('/', '?ORD-654321&a=1').page_path).toBe('/?a=1');
    });

    it('解不開的編碼無法判斷內容，寧可不送', () => {
        expect(page('/', '?bad=%E0%A4%A&a=1').page_path).toBe('/?a=1');
        expect(page('/', '?%=1&a=1').page_path).toBe('/?a=1');
    });

    it('空的查詢字串、只有 ? 或多餘的 & 都不會產生多餘字元', () => {
        expect(page('/about', '').page_path).toBe('/about');
        expect(page('/about', '?').page_path).toBe('/about');
        expect(page('/about', '?&&a=1&').page_path).toBe('/about?a=1');
        expect(page('/about', 'a=1').page_path).toBe('/about?a=1');
        expect(page('/about', undefined).page_path).toBe('/about');
    });
});

describe('analyticsPage：永遠不帶 # 之後的內容', () => {
    it.each([
        ['查詢字串後面接著 #', '/store/products', `?cat=lamp#receipt=${RECEIPT}`],
        ['路徑後面直接接著 #', `/store/payment/result#receipt=${RECEIPT}`, ''],
        ['路徑裡混著 ? 與 #', `/store/products?token=1#receipt=${RECEIPT}`, ''],
        ['公開頁面的 # 區段', '/about', '#team'],
    ])('%s', (_name, pathname, search) => {
        const result = page(pathname, search);
        expect(result.page_location).not.toContain('#');
        expect(result.page_path).not.toContain('#');
        expect(result.page_location).not.toContain(RECEIPT);
        expect(result.page_path).not.toContain(RECEIPT);
    });

    it('付款導回的完整網址：只剩下路徑', () => {
        expect(page('/store/payment/result', `?orderId=ORD-123456&state=duplicate#receipt=${RECEIPT}`)).toEqual({
            page_location: `${ORIGIN}/store/payment/result`,
            page_path: '/store/payment/result',
        });
    });
});

describe('analyticsPage：page_location = origin + page_path', () => {
    it('origin 結尾的斜線不會造成重複', () => {
        expect(analyticsPage({ origin: 'https://www.bcs.tw/', pathname: '/about', search: '' }).page_location)
            .toBe('https://www.bcs.tw/about');
    });

    it('預覽網址（非正式網域）照樣使用傳入的 origin', () => {
        const result = analyticsPage({ origin: 'https://preview.example.test', pathname: '/store', search: '?utm_source=line' });
        expect(result.page_location).toBe(`https://preview.example.test${result.page_path}`);
    });

    it('origin 若被誤傳成完整網址，也不會把查詢字串或 # 帶進來', () => {
        const result = analyticsPage({ origin: `https://www.bcs.tw/?orderId=ORD-123456#receipt=${RECEIPT}`, pathname: '/about' });
        expect(result.page_location).toBe('https://www.bcs.tw/about');
    });

    it('缺少資料時不會丟例外', () => {
        expect(analyticsPage()).toEqual({ page_location: '/', page_path: '/' });
        expect(analyticsPage({ origin: ORIGIN })).toEqual({ page_location: `${ORIGIN}/`, page_path: '/' });
        expect(analyticsPage({ origin: ORIGIN, pathname: 'about' }).page_path).toBe('/about');
    });
});
