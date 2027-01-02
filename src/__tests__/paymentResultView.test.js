import { describe, expect, it } from 'vitest';
import {
    HINT_MEMO_TTL_MS,
    RESULT_VIEWS,
    classifyStatusError,
    customerMessage,
    decodeHintMemo,
    deriveResultView,
    describeCardStartError,
    describeLinePayConfirmError,
    describeLinePayStartError,
    encodeHintMemo,
    isFinalStatus,
    isSettled,
    linePayRetryTarget,
    nextPollDelay,
    normalizeCardStatus,
    parseOrderId,
    parseResultQuery,
    planRememberCapability,
    resolveCapability,
    resolveHint,
} from '../lib/paymentResultView';

const ORDER_ID = 'ORD-123456';
const RECEIPT = '11111111-2222-4333-8444-555555555555';
const PAYMENT_STATUSES = ['pending', 'paid', 'failed', 'refunded', 'partial_refunded'];
const ORDER_STATUSES = ['pending', 'paid', 'shipped', 'completed', 'cancelled'];

const rawStatus = (fields = {}) => {
    const paymentStatus = fields.paymentStatus ?? 'pending';
    return {
        orderId: ORDER_ID, orderStatus: 'pending', totalAmount: 460, canRetry: true, test: false,
        paid: paymentStatus === 'paid', ...fields, paymentStatus,
    };
};
const status = (fields) => normalizeCardStatus(rawStatus(fields), ORDER_ID);
const pendingCard = (fields) => ({ orderId: ORDER_ID, receipt: RECEIPT, paymentMethod: 'credit_card', totalAmount: 460, ...fields });
const apiError = (message, fields) => Object.assign(new Error(message), fields);
const textOf = (view) => [view.title, ...view.paragraphs, view.caution, view.notice?.title, view.notice?.text].filter(Boolean).join('\n');

describe('parseOrderId／parseResultQuery：網址上的訂單編號與提示', () => {
    it.each(['ORD-123456', 'ORD-000000'])('接受 %s', (value) => expect(parseOrderId(value)).toBe(value));

    it.each([
        ['少一碼', 'ORD-12345'], ['多一碼', 'ORD-1234567'], ['小寫', 'ord-123456'], ['前後有空白', ' ORD-123456'],
        ['夾帶換行', 'ORD-123456\n'], ['夾帶標籤', 'ORD-123456<script>'], ['全形數字', 'ORD-１２３４５６'], ['空字串', ''],
        ['null', null], ['陣列', ['ORD-123456']], ['數字', 123456],
    ])('拒絕：%s', (_label, value) => expect(parseOrderId(value)).toBeNull());

    it('提示只認得兩種，而且必須帶著合格的訂單編號', () => {
        expect(parseResultQuery('?orderId=ORD-123456&state=processing')).toEqual({ orderId: ORDER_ID, hint: 'processing' });
        expect(parseResultQuery('orderId=ORD-123456&state=duplicate')).toEqual({ orderId: ORDER_ID, hint: 'duplicate' });
        expect(parseResultQuery('?orderId=ORD-123456&state=paid')).toEqual({ orderId: ORDER_ID, hint: null });
        expect(parseResultQuery('?orderId=bad&state=processing')).toEqual({ orderId: null, hint: null });
        expect(parseResultQuery('')).toEqual({ orderId: null, hint: null });
        expect(parseResultQuery(undefined)).toEqual({ orderId: null, hint: null });
        expect(parseResultQuery(new URLSearchParams('orderId=ORD-123456'))).toEqual({ orderId: ORDER_ID, hint: null });
    });
});

describe('resolveCapability：用哪一組憑證查詢', () => {
    it('網址同時有訂單編號與憑證時優先使用', () => {
        expect(resolveCapability({ orderId: ORDER_ID, urlReceipt: 'from-url', pending: pendingCard() }))
            .toEqual({ orderId: ORDER_ID, receipt: 'from-url', source: 'url' });
    });
    it('網址只有訂單編號：用裝置上同一張訂單的憑證', () => {
        expect(resolveCapability({ orderId: ORDER_ID, pending: pendingCard() }))
            .toEqual({ orderId: ORDER_ID, receipt: RECEIPT, source: 'device' });
    });
    it('網址什麼都沒有：用裝置上記著的訂單', () => {
        expect(resolveCapability({ pending: pendingCard() })).toEqual({ orderId: ORDER_ID, receipt: RECEIPT, source: 'device' });
    });
    it('裝置上記著的是另一張訂單：不可拿來顯示', () => {
        expect(resolveCapability({ orderId: 'ORD-999999', pending: pendingCard() })).toBeNull();
    });
    it('只有憑證、沒有訂單編號：不採用網址的憑證', () => {
        expect(resolveCapability({ urlReceipt: 'from-url' })).toBeNull();
    });
    it.each([
        ['LINE Pay 訂單', pendingCard({ paymentMethod: 'line_pay' })],
        ['沒有憑證', pendingCard({ receipt: '' })],
        ['憑證型別不對', pendingCard({ receipt: 123 })],
        ['訂單編號格式不對', pendingCard({ orderId: 'nope' })],
        ['沒有紀錄', null],
    ])('裝置紀錄不可用：%s', (_label, pending) => expect(resolveCapability({ pending })).toBeNull());
    it('沒有任何輸入時不會當掉', () => expect(resolveCapability()).toBeNull());
});

describe('planRememberCapability：要不要把網址來的憑證記到裝置上', () => {
    const fromUrl = { orderId: ORDER_ID, receipt: RECEIPT, source: 'url' };
    it('裝置上沒有紀錄：記下來', () => {
        expect(planRememberCapability({ capability: fromUrl, saved: null })).toEqual({ write: true, totalAmount: null });
    });
    it('同一組憑證：更新並保留金額', () => {
        expect(planRememberCapability({ capability: fromUrl, saved: pendingCard() })).toEqual({ write: true, totalAmount: 460 });
        expect(planRememberCapability({ capability: fromUrl, saved: pendingCard({ totalAmount: 'x' }) })).toEqual({ write: true, totalAmount: null });
    });
    it('裝置上是另一張（或憑證不同的）訂單：不可擠掉客人付款中的紀錄', () => {
        expect(planRememberCapability({ capability: fromUrl, saved: pendingCard({ orderId: 'ORD-999999' }) }).write).toBe(false);
        expect(planRememberCapability({ capability: fromUrl, saved: pendingCard({ receipt: 'other' }) }).write).toBe(false);
    });
    it('憑證本來就是裝置上的、或沒有憑證：不必寫入', () => {
        expect(planRememberCapability({ capability: { ...fromUrl, source: 'device' }, saved: null }).write).toBe(false);
        expect(planRememberCapability({ capability: null, saved: null }).write).toBe(false);
    });
});

describe('normalizeCardStatus：伺服器回應的完整性檢查', () => {
    it('正常回應原樣整理', () => {
        expect(status()).toEqual({
            orderId: ORDER_ID, paymentStatus: 'pending', orderStatus: 'pending', totalAmount: 460, paid: false, canRetry: true, test: false,
        });
    });
    it.each([
        ['空物件（SPA 回傳的 HTML）', {}], ['null', null], ['字串', '<!doctype html>'],
        ['另一張訂單', rawStatus({ orderId: 'ORD-999999' })],
        ['不認得的付款狀態', { ...rawStatus(), paymentStatus: 'PAID' }],
        ['不認得的訂單狀態', rawStatus({ orderStatus: 'done' })],
        ['paid 不是布林', { ...rawStatus({ paymentStatus: 'paid' }), paid: 'true' }],
        ['說已付款但狀態是待付款', { ...rawStatus(), paid: true }],
        ['狀態是已付款但 paid=false', { ...rawStatus({ paymentStatus: 'paid' }), paid: false }],
    ])('不可採信：%s', (_label, raw) => expect(normalizeCardStatus(raw, ORDER_ID)).toBeNull());

    it('伺服器的 canRetry 有誤時，已收款或已關閉的訂單仍不可重新付款', () => {
        for (const paymentStatus of PAYMENT_STATUSES) {
            for (const orderStatus of ORDER_STATUSES) {
                const open = orderStatus === 'pending' && ['pending', 'failed'].includes(paymentStatus);
                expect(status({ paymentStatus, orderStatus, canRetry: true }).canRetry).toBe(open);
                expect(status({ paymentStatus, orderStatus, canRetry: false }).canRetry).toBe(false);
                expect(status({ paymentStatus, orderStatus, canRetry: 'true' }).canRetry).toBe(false);
            }
        }
    });
    it.each([[-1], ['460'], [NaN], [Infinity], [undefined]])('金額不合理（%s）時不顯示金額', (totalAmount) => {
        expect(status({ totalAmount }).totalAmount).toBeNull();
    });
});

describe('狀態判斷與自動查詢的節奏', () => {
    it('isSettled：已付款、已退款、部分退款', () => {
        expect(PAYMENT_STATUSES.filter(paymentStatus => isSettled({ paymentStatus }))).toEqual(['paid', 'refunded', 'partial_refunded']);
        expect(isSettled(null)).toBe(false);
    });
    it('isFinalStatus：訂單取消但綠界回報過刷卡結果時，仍要繼續查', () => {
        expect(isFinalStatus(status({ paymentStatus: 'paid' }))).toBe(true);
        expect(isFinalStatus(status({ orderStatus: 'cancelled' }))).toBe(true);
        expect(isFinalStatus(status({ orderStatus: 'cancelled' }), 'processing')).toBe(false);
        expect(isFinalStatus(status())).toBe(false);
        expect(isFinalStatus(null)).toBe(false);
    });
    it('錯誤分類', () => {
        expect(classifyStatusError(Object.assign(new Error('x'), { name: 'AbortError' }))).toBe('aborted');
        expect(classifyStatusError(apiError('x', { status: 404 }))).toBe('not_found');
        expect(classifyStatusError(apiError('x', { status: 400 }))).toBe('not_found');
        for (const code of [undefined, 0, 403, 429, 500, 503]) {
            expect(classifyStatusError(apiError('x', { status: code }))).toBe('unavailable');
        }
        expect(classifyStatusError(undefined)).toBe('unavailable');
    });

    const simulate = (hint, requestMs = 200) => {
        let elapsedMs = requestMs;
        let requests = 1;
        for (;;) {
            const delay = nextPollDelay({ hint, status: status(), elapsedMs });
            if (delay === null) return { requests, elapsedMs };
            elapsedMs += delay + requestMs;
            requests += 1;
            if (requests > 500) throw new Error('自動查詢沒有停止');
        }
    };
    it('一般情況約 20 秒內停止；有提示時約 2 分鐘內停止，而且次數有限', () => {
        const normal = simulate(null);
        expect(normal.elapsedMs).toBeLessThanOrEqual(21000);
        expect(normal.requests).toBeLessThanOrEqual(8);
        const hinted = simulate('processing');
        expect(hinted.elapsedMs).toBeGreaterThan(90000);
        expect(hinted.elapsedMs).toBeLessThanOrEqual(121000);
        expect(hinted.requests).toBeLessThanOrEqual(30);
    });
    it('有結果、連續失敗三次、或客人手動查詢時停止', () => {
        expect(nextPollDelay({ status: status({ paymentStatus: 'paid' }), hint: 'processing' })).toBeNull();
        expect(nextPollDelay({ failures: 3 })).toBeNull();
        expect(nextPollDelay({ failures: 2 })).toBe(3000);
        expect(nextPollDelay({ manual: true })).toBeNull();
    });
});

describe('提示保留在裝置上', () => {
    const now = 1_800_000_000_000;
    const memo = (fields) => encodeHintMemo({ orderId: ORDER_ID, hint: 'processing', now, ...fields });

    it('30 分鐘內有效，超過就失效；時間倒退也不採用', () => {
        expect(decodeHintMemo(memo(), now)).toEqual({ orderId: ORDER_ID, hint: 'processing' });
        expect(decodeHintMemo(memo(), now + HINT_MEMO_TTL_MS)).not.toBeNull();
        expect(decodeHintMemo(memo(), now + HINT_MEMO_TTL_MS + 1)).toBeNull();
        expect(decodeHintMemo(memo(), now - 1)).toBeNull();
    });
    it.each([
        ['不是 JSON', '{'], ['空值', null], ['陣列', '[]'], ['不認得的提示', memo({ hint: 'paid' })], ['訂單編號不合格', memo({ orderId: 'x' })],
        ['沒有時間', JSON.stringify({ orderId: ORDER_ID, hint: 'processing' })],
    ])('內容不對時忽略：%s', (_label, raw) => expect(decodeHintMemo(raw, now)).toBeNull());

    it('網址的提示優先；裝置上的提示只用在同一張訂單', () => {
        const saved = { orderId: ORDER_ID, hint: 'processing' };
        expect(resolveHint({ orderId: ORDER_ID, urlHint: 'duplicate', memo: saved })).toBe('duplicate');
        expect(resolveHint({ orderId: ORDER_ID, memo: saved })).toBe('processing');
        expect(resolveHint({ orderId: 'ORD-999999', memo: saved })).toBeNull();
        expect(resolveHint({ orderId: null, memo: saved })).toBeNull();
        expect(resolveHint({ orderId: ORDER_ID, urlHint: 'paid', memo: null })).toBeNull();
    });
});

describe('deriveResultView：任何組合都必須守住的安全規則', () => {
    // 伺服器狀態 × 提示 × 查詢錯誤 × 查詢中 × 付款鎖定，全部組合一次檢查
    const combinations = [];
    const statuses = [null];
    for (const paymentStatus of PAYMENT_STATUSES) {
        for (const orderStatus of ORDER_STATUSES) {
            for (const canRetry of [true, false]) statuses.push(status({ paymentStatus, orderStatus, canRetry }));
        }
    }
    const locks = [null, { kind: 'needs_review', message: '請洽客服' }, { kind: 'settled', message: null }];
    for (const current of statuses) {
        for (const hint of [null, 'processing', 'duplicate']) {
            for (const error of [null, 'unavailable', 'not_found']) {
                for (const activity of ['idle', 'polling', 'rechecking']) {
                    for (const payLock of locks) {
                        for (const hasCapability of [true, false]) {
                            combinations.push({ hasCapability, status: current, hint, error, activity, payLock });
                        }
                    }
                }
            }
        }
    }
    const each = (check) => combinations.forEach((input) => {
        try {
            check(input, deriveResultView(input));
        } catch (err) {
            err.message = `${JSON.stringify(input)}\n${err.message}`;
            throw err;
        }
    });

    it('涵蓋的組合數量', () => expect(combinations.length).toBe(51 * 3 * 3 * 3 * 3 * 2));

    it('只有伺服器說已付款，才會顯示「付款成功」或「已收到」', () => {
        each((input, view) => {
            const saysPaid = view.view === RESULT_VIEWS.PAID || view.tone === 'success' || /付款成功$/.test(view.title);
            if (saysPaid) expect(input.hasCapability && input.status?.paid).toBe(true);
        });
    });

    it('付款按鈕只在「訂單開放、伺服器允許、沒有任何已扣款跡象」時出現', () => {
        each((input, view) => {
            const allowed = input.hasCapability && input.error !== 'not_found' && !!input.status?.canRetry && !input.hint && !input.payLock;
            expect(view.canPay).toBe(allowed);
            expect(view.payLabel !== null).toBe(allowed);
        });
    });

    it('款項可能已扣、但還沒確認時，一定提醒「請勿重複付款」', () => {
        each((input, view) => {
            if (!input.hasCapability || !input.status || input.error === 'not_found' || isSettled(input.status)) return;
            if (input.hint || (input.payLock && input.status.orderStatus !== 'cancelled')) {
                expect(textOf(view)).toContain('請勿重複付款');
            }
        });
    });

    it('沒有憑證、或查不到訂單時，不顯示任何訂單資料', () => {
        each((input, view) => {
            if (input.hasCapability && input.error !== 'not_found') return;
            expect(view.view).toBe(RESULT_VIEWS.UNKNOWN);
            expect(view).toMatchObject({ showSummary: false, showTracking: false, canPay: false });
            expect(textOf(view)).not.toMatch(/ORD-|460/);
        });
    });

    it('每一種畫面都有標題與說明，沒有漏字', () => {
        each((_input, view) => {
            expect(view.view).toBeTruthy();
            expect(view.title.length).toBeGreaterThan(3);
            expect(view.paragraphs.length).toBeGreaterThan(0);
            expect(textOf(view)).not.toMatch(/undefined|null|NaN|\[object/);
        });
    });

    it('物流進度只在已付款且訂單沒有取消時顯示', () => {
        each((input, view) => {
            if (view.showTracking) expect(input.status.paid && input.status.orderStatus !== 'cancelled').toBe(true);
        });
    });

    it('可以付款時，一定提供重新查詢並提醒先確認', () => {
        each((_input, view) => {
            if (!view.canPay) return;
            expect(view.canRecheck).toBe(true);
            expect(view.payWarning).toContain('不要重複付款');
        });
    });
});

describe('deriveResultView：各種畫面', () => {
    const view = (fields) => deriveResultView({ hasCapability: true, ...fields });

    it('第一次查詢中 → 載入；查詢失敗 → 不代表付款失敗', () => {
        expect(view({ activity: 'polling' }).view).toBe('loading');
        const failed = view({ error: 'unavailable' });
        expect(failed).toMatchObject({ view: 'error', canRecheck: true, canPay: false });
        expect(textOf(failed)).toContain('這不代表付款失敗');
    });

    it('已付款', () => {
        expect(view({ status: status({ paymentStatus: 'paid', orderStatus: 'paid' }) })).toMatchObject({
            view: 'paid', tone: 'success', title: '付款成功', amountLabel: '付款金額', showTracking: true, notice: null,
        });
    });

    it('已付款但訂單先前取消：不承諾出貨', () => {
        const result = view({ status: status({ paymentStatus: 'paid', orderStatus: 'cancelled' }) });
        expect(result).toMatchObject({ view: 'paid', tone: 'warning', showTracking: false });
        expect(textOf(result)).toContain('退款');
        expect(textOf(result)).not.toContain('製作與出貨');
    });

    it('測試環境的付款會標示沒有實際扣款', () => {
        expect(textOf(view({ status: status({ paymentStatus: 'paid', orderStatus: 'paid', test: true }) }))).toContain('不會實際扣款');
        expect(textOf(view({ status: status({ paymentStatus: 'paid', orderStatus: 'paid' }) }))).not.toContain('測試環境');
    });

    it('重複付款：已付款的畫面加上「多刷的款項會退還」', () => {
        const result = view({ status: status({ paymentStatus: 'paid', orderStatus: 'paid' }), hint: 'duplicate' });
        expect(result.view).toBe('paid');
        expect(result.notice.title).toContain('退還');
    });

    it('綠界回報過刷卡結果但還沒入帳：顯示確認中，即使狀態是付款失敗', () => {
        for (const paymentStatus of ['pending', 'failed']) {
            expect(view({ status: status({ paymentStatus }), hint: 'processing', activity: 'polling' }))
                .toMatchObject({ view: 'processing', canPay: false, spinning: true, canRecheck: false });
            expect(view({ status: status({ paymentStatus }), hint: 'processing' })).toMatchObject({ spinning: false, canRecheck: true });
        }
    });

    it('已取消的訂單還在確認刷卡結果：不說會寄付款成功信', () => {
        for (const activity of ['polling', 'idle']) {
            const result = view({ status: status({ orderStatus: 'cancelled' }), hint: 'processing', activity });
            expect(result.view).toBe('processing');
            expect(textOf(result)).toContain('已經取消');
            expect(textOf(result)).not.toContain('付款成功通知信');
        }
    });

    it('退款與部分退款', () => {
        expect(view({ status: status({ paymentStatus: 'refunded', orderStatus: 'cancelled' }) })).toMatchObject({ view: 'refunded', title: '此訂單已退款' });
        expect(view({ status: status({ paymentStatus: 'partial_refunded', orderStatus: 'paid' }) })).toMatchObject({ view: 'partial_refunded', title: '此訂單已部分退款' });
    });

    it('尚未付款與付款失敗：可以重新刷卡，並說明國外卡限制', () => {
        expect(view({ status: status() })).toMatchObject({ view: 'unpaid', canPay: true, payLabel: '前往刷卡付款', amountLabel: '應付金額' });
        const failed = view({ status: status({ paymentStatus: 'failed' }) });
        expect(failed).toMatchObject({ view: 'failed', canPay: true, payLabel: '重新刷卡付款' });
        expect(textOf(failed)).toContain('國內發行的信用卡');
    });

    it('線上刷卡暫時關閉：訂單保留，請客人稍後再試', () => {
        const result = view({ status: status({ canRetry: false }) });
        expect(result).toMatchObject({ view: 'unpaid', canPay: false, canRecheck: true });
        expect(textOf(result)).toContain('暫時無法使用信用卡付款');
    });

    it('店家已手動處理的訂單：說明不需要再付一次', () => {
        const result = view({ status: status({ orderStatus: 'shipped' }) });
        expect(result).toMatchObject({ view: 'unpaid', canPay: false, title: '此訂單目前無法線上付款' });
    });

    it('已取消且沒有刷卡跡象', () => {
        expect(view({ status: status({ orderStatus: 'cancelled' }) })).toMatchObject({ view: 'closed', canPay: false });
    });

    it('伺服器表示需要人工確認／不需再付款', () => {
        expect(view({ status: status(), payLock: { kind: 'needs_review', message: '客服處理中' } })).toMatchObject({
            view: 'review', paragraphs: ['客服處理中'], caution: '請勿重複付款。', canPay: false,
        });
        expect(view({ status: status(), payLock: { kind: 'needs_review' } }).caution).toBeNull(); // 預設說明已包含這句話
        expect(view({ status: status(), payLock: { kind: 'settled' } })).toMatchObject({ view: 'settling', canPay: false });
    });

    it('最近一次查詢失敗時，保留前一次的畫面並標示不是最新', () => {
        expect(view({ status: status(), error: 'unavailable' })).toMatchObject({ view: 'unpaid', stale: true });
        expect(view({ status: status() }).stale).toBe(false);
    });

    it('互相矛盾的狀態不可採信（就算沒有先經過 normalizeCardStatus）', () => {
        expect(view({ status: { ...status(), paid: true } }).view).toBe('error');
    });

    it('沒有任何輸入時顯示「找不到紀錄」', () => expect(deriveResultView().view).toBe('unknown'));
});

describe('customerMessage：只顯示寫給客人看的訊息', () => {
    it.each([
        ['瀏覽器的英文錯誤', new TypeError('Failed to fetch')], ['空訊息', new Error('')], ['沒有錯誤物件', undefined],
        ['訊息不是字串', { message: { a: 1 } }], ['過長', new Error('錯'.repeat(201))],
    ])('%s → 改用預設說法', (_label, err) => expect(customerMessage(err, '預設')).toBe('預設'));

    it('中文訊息原樣顯示；可以放寬長度上限（例如列出多項庫存不足）', () => {
        expect(customerMessage(new Error(' 庫存不足 '), '預設')).toBe('庫存不足');
        const long = '錯'.repeat(500);
        expect(customerMessage(new Error(long), '預設', { maxLength: 2000 })).toBe(long);
    });
});

describe('describeCardStartError：按下刷卡按鈕失敗', () => {
    it('已付款：鎖住付款按鈕，不顯示錯誤', () => {
        expect(describeCardStartError(apiError('已付款', { code: 'already_paid' }))).toEqual({ lock: { kind: 'settled', message: null }, feedback: null });
    });
    it('需要人工確認：鎖住付款按鈕並顯示說明', () => {
        expect(describeCardStartError(apiError('請洽客服', { code: 'needs_review' })).lock).toEqual({ kind: 'needs_review', message: '請洽客服' });
        expect(describeCardStartError(apiError('oops', { code: 'needs_review' })).lock.message).toContain('請勿重複付款');
    });
    it('上一筆還在確認：請客人先等', () => {
        const result = describeCardStartError(apiError('', { code: 'confirming' }));
        expect(result.lock).toBeNull();
        expect(result.feedback).toMatchObject({ tone: 'warning' });
        expect(result.feedback.text).toContain('不要重複付款');
    });
    it('刷卡功能關閉：不叫已成立的訂單「改用其他付款方式」', () => {
        const { feedback } = describeCardStartError(apiError('目前無法使用信用卡付款，請改用其他付款方式', { code: 'unavailable', status: 503 }));
        expect(feedback.text).not.toContain('改用其他付款方式');
        expect(feedback.text).toContain('訂單已為您保留');
    });
    it.each([[new TypeError('Failed to fetch')], [apiError('Internal', { status: 500 })], [undefined]])('其他錯誤（%s）：可再試一次', (err) => {
        expect(describeCardStartError(err)).toEqual({ lock: null, feedback: { tone: 'error', text: '暫時無法建立付款，請確認網路連線後再試一次。' } });
    });
    it('伺服器的中文說明原樣顯示', () => {
        expect(describeCardStartError(apiError('這筆訂單已關閉', { code: 'order_closed', status: 409 })).feedback.text).toBe('這筆訂單已關閉');
    });
});

describe('LINE Pay：重新付款', () => {
    const pendingLinePay = pendingCard({ paymentMethod: 'line_pay' });

    it('只有裝置上記著的同一張 LINE Pay 訂單才能重新付款', () => {
        expect(linePayRetryTarget(pendingLinePay, ORDER_ID)).toBe(pendingLinePay);
        expect(linePayRetryTarget(pendingLinePay, 'ORD-999999')).toBeNull();
        expect(linePayRetryTarget(pendingLinePay, null)).toBeNull();
        expect(linePayRetryTarget(pendingCard(), ORDER_ID)).toBeNull();
        expect(linePayRetryTarget({ ...pendingLinePay, receipt: '' }, ORDER_ID)).toBeNull();
        expect(linePayRetryTarget(null, ORDER_ID)).toBeNull();
    });

    it('已付款：不再提供付款按鈕（含舊版伺服器只回中文訊息的情況）', () => {
        expect(describeLinePayStartError(apiError('x', { code: 'already_paid', status: 409 }))).toMatchObject({ settled: true, tone: 'info' });
        expect(describeLinePayStartError(apiError('此訂單已完成付款', { status: 409 })).settled).toBe(true);
        expect(describeLinePayStartError(apiError('這筆訂單已關閉', { code: 'order_closed', status: 409 })).settled).toBe(false);
    });
    it('上一筆還在確認：請客人先等', () => {
        const result = describeLinePayStartError(apiError('', { code: 'confirming', status: 409 }));
        expect(result).toMatchObject({ settled: false, tone: 'warning' });
        expect(result.text).toContain('不要重複付款');
    });
    it('LINE Pay 關閉與其他錯誤', () => {
        expect(describeLinePayStartError(apiError('請改用其他付款方式', { code: 'unavailable', status: 503 })).text).toContain('重新下單');
        expect(describeLinePayStartError(new TypeError('Failed to fetch')).text).toContain('網路連線');
        expect(describeLinePayStartError(undefined)).toMatchObject({ settled: false, tone: 'error' });
    });
});

describe('describeLinePayConfirmError：分辨「沒扣款」與「不知道有沒有扣款」', () => {
    it.each(['declined', 'mismatch', 'bad_request'])('伺服器明確表示沒有請款（%s）→ 可以重新付款', (code) => {
        expect(describeLinePayConfirmError(apiError('沒有完成付款', { code, status: 409 }))).toEqual({
            kind: 'rejected', title: '付款沒有完成', message: '沒有完成付款', canRetry: true,
        });
    });
    it('訂單已關閉：沒有扣款，但也不能重新付款', () => {
        expect(describeLinePayConfirmError(apiError('這筆訂單已關閉', { code: 'order_closed', status: 409 }))).toMatchObject({ kind: 'rejected', canRetry: false });
    });
    it.each([
        ['伺服器說還不確定', apiError('還沒辦法確認', { code: 'unconfirmed', status: 503 })],
        ['LINE Pay 功能關閉', apiError('目前無法使用 LINE Pay', { code: 'unavailable', status: 503 })],
        ['連不上伺服器', new TypeError('Failed to fetch')],
        ['伺服器逾時', apiError('', { status: 504 })],
        ['沒有代碼的 500', apiError('內部錯誤', { status: 500 })],
        ['看不懂的代碼', apiError('怪怪的', { code: 'something_new', status: 409 })],
        ['有代碼但沒有中文說明', apiError('declined', { code: 'declined', status: 502 })],
        ['200 但內容不對', new Error('unexpected confirm response')],
        ['沒有錯誤物件', undefined],
    ])('%s → 一律只能重新確認，不可引導重新付款', (_label, err) => {
        const result = describeLinePayConfirmError(err);
        expect(result).toMatchObject({ kind: 'unconfirmed', canRetry: false });
        expect(result.message).toContain('請勿重新付款');
    });
});
