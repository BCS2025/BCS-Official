import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
    AlertTriangle,
    Ban,
    CheckCircle,
    Clock,
    CreditCard,
    HelpCircle,
    Home,
    Info,
    Loader2,
    MessageCircle,
    RefreshCw,
    ShoppingBag,
    Truck,
    XCircle,
} from 'lucide-react';
import { Button } from '../components/ui/Button';
import InAppBrowserNotice from '../components/InAppBrowserNotice';
import LogisticsTracking from '../components/LogisticsTracking';
import { usePageMeta } from '../hooks/usePageMeta';
import { formatCurrency } from '../lib/pricing';
import {
    PAYMENT_METHODS,
    clearPendingOrder,
    clearReceiptFromUrl,
    getCardPaymentStatus,
    getPaymentMethodLabel,
    markOrderSettled,
    readPendingOrder,
    readReceiptFromUrl,
    readSettledOrder,
    rememberPendingOrder,
    startOnlinePayment,
} from '../lib/paymentService';
import {
    RESULT_VIEWS,
    classifyStatusError,
    decodeHintMemo,
    deriveResultView,
    describeCardStartError,
    encodeHintMemo,
    isSettled,
    nextPollDelay,
    normalizeCardStatus,
    parseResultQuery,
    planRememberCapability,
    resolveCapability,
    resolveHint,
} from '../lib/paymentResultView';

// 販創所的官方 LINE（與訂單完成頁相同）
const STORE_LINE_URL = 'https://lin.ee/ax9WURy';
const HINT_MEMO_KEY = 'bcs_card_result_hint';
// 付款表單送出後，這麼久還停在本頁，就當作付款頁沒有開起來
const LEAVE_TIMEOUT_MS = 15000;
const STALLED_TEXT = '付款頁似乎沒有開啟，請再試一次。如果還是打不開，請改用 Safari 或 Chrome 開啟訂單確認信裡的「前往付款」連結。';

const TONES = {
    success: { badge: 'bg-green-100 text-green-600', Icon: CheckCircle },
    progress: { badge: 'bg-blue-100 text-blue-600', Icon: Clock },
    pending: { badge: 'bg-yellow-100 text-yellow-600', Icon: CreditCard },
    danger: { badge: 'bg-red-100 text-red-600', Icon: XCircle },
    warning: { badge: 'bg-yellow-100 text-yellow-600', Icon: AlertTriangle },
    info: { badge: 'bg-blue-100 text-blue-600', Icon: Info },
    muted: { badge: 'bg-gray-100 text-gray-500', Icon: HelpCircle },
};
const VIEW_ICONS = { [RESULT_VIEWS.CLOSED]: Ban };

const FEEDBACK_TONES = {
    error: 'border-red-200 bg-red-50 text-red-800',
    warning: 'border-yellow-300 bg-yellow-50 text-yellow-900',
};

// 導覽用的是連結（<a>）而不是按鈕，外觀比照 ui/Button
const LINK_BUTTON = 'inline-flex w-full items-center justify-center rounded-md px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-store-300';
const LINK_PRIMARY = `${LINK_BUTTON} bg-store-500 text-white shadow-sm hover:bg-store-700`;
const LINK_OUTLINE = `${LINK_BUTTON} border border-bcs-border bg-transparent text-bcs-black hover:bg-store-50`;

// ─── 「綠界回報過刷卡結果」的提示：記在這台裝置上（不含訂單憑證）─────────────────

function readHintMemo() {
    try {
        return decodeHintMemo(window.localStorage.getItem(HINT_MEMO_KEY), Date.now());
    } catch {
        return null; // 隱私模式或停用儲存空間
    }
}

function writeHintMemo(orderId, hint) {
    try {
        window.localStorage.setItem(HINT_MEMO_KEY, encodeHintMemo({ orderId, hint, now: Date.now() }));
    } catch { /* 存不了就算了：網址上的提示在這次造訪仍然有效 */ }
}

function clearHintMemo(orderId) {
    try {
        const memo = decodeHintMemo(window.localStorage.getItem(HINT_MEMO_KEY), Date.now());
        if (memo && memo.orderId !== orderId) return; // 那是另一張訂單的提示，不要動
        window.localStorage.removeItem(HINT_MEMO_KEY);
    } catch { /* ignore */ }
}

/**
 * 伺服器不認得這組「訂單編號＋訂單憑證」：把它從這台裝置清掉。
 * 只清「剛剛被否定的那一組」——裝置上若記著同一張訂單的另一組憑證（客人自己下單時記下的），不受影響。
 */
function forgetCapability({ orderId, receipt }) {
    const saved = readPendingOrder(orderId);
    if (saved && saved.receipt === receipt) clearPendingOrder(orderId);
}

/**
 * 信用卡（綠界）付款結果頁：/store/payment/result
 *
 * 客人會從三個地方來到這裡：在綠界付款後被導回、結帳時無法前往付款頁、或從訂單確認信的「前往付款」連結。
 * 這一頁只顯示伺服器查得到的付款狀態，並在確定尚未付款時提供（重新）刷卡。
 */
export default function CardPaymentResultPage() {
    usePageMeta('付款結果・販創所', '查看販創所訂單的信用卡付款結果，或完成尚未付款的訂單。', { noindex: true });
    const [params] = useSearchParams();
    const { orderId, hint } = parseResultQuery(params);
    // 這一頁已經開著，又從訂單確認信點「前往付款」時，瀏覽器只會換掉 # 之後的內容，不會重新載入。
    // 重新載入，才會由 index.html 最前面的程式收下訂單憑證，並從網址列移除。
    useEffect(() => {
        const onHashChange = () => { if (readReceiptFromUrl()) window.location.reload(); };
        window.addEventListener('hashchange', onHashChange);
        return () => window.removeEventListener('hashchange', onHashChange);
    }, []);
    // 網址換成另一張訂單時整個重來，不沿用上一張訂單的憑證與查詢結果
    return <CardPaymentResult key={`${orderId}|${hint}`} urlOrderId={orderId} urlHint={hint} />;
}

function CardPaymentResult({ urlOrderId, urlHint }) {
    // 訂單憑證放在網址的 # 之後。初始化時只讀不改，從網址列移除的動作放在 effect：
    // React 開發模式（StrictMode）會把初始化與 effect 各執行兩次，這兩個函式就是為這種用法設計的。
    const [urlReceipt] = useState(readReceiptFromUrl);
    useEffect(() => { clearReceiptFromUrl(); }, []);

    // 這次造訪使用的「訂單編號＋訂單憑證」，只在進入頁面時決定一次：
    // 之後即使清掉裝置上的紀錄（付款完成時），畫面仍然知道自己在看哪一張訂單。
    const [capability] = useState(() => resolveCapability({
        orderId: urlOrderId,
        urlReceipt,
        pending: urlOrderId
            ? readPendingOrder(urlOrderId) || readSettledOrder(urlOrderId)
            : readPendingOrder(),
    }));
    const [hint] = useState(() => resolveHint({
        orderId: capability?.orderId ?? null,
        urlHint,
        memo: readHintMemo(),
    }));

    // cycle 每換一次就重新查詢一輪；manual 代表客人按「重新查詢」，只查一次
    const [cycle, setCycle] = useState({ id: 0, manual: false });
    const [poll, setPoll] = useState(() => ({ status: null, error: null, activity: capability ? 'polling' : 'idle' }));
    const [pay, setPay] = useState({ busy: false, leaving: false, lock: null, feedback: null });

    const mounted = useRef(false);
    const payGuard = useRef(false);
    const leaveTimer = useRef(null);
    const rememberLater = useRef(false);
    const hintSaved = useRef(false);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            window.clearTimeout(leaveTimer.current);
        };
    }, []);

    // 憑證是從網址來的：記到這台裝置，# 被移除後重新整理才查得到。
    // 裝置上若記著另一組訂單憑證，先不覆蓋，等伺服器確認這組有效再說（見 planRememberCapability）。
    useEffect(() => {
        const plan = planRememberCapability({ capability, saved: readPendingOrder() });
        if (plan.write) {
            rememberPendingOrder({
                orderId: capability.orderId,
                receipt: capability.receipt,
                paymentMethod: PAYMENT_METHODS.CREDIT_CARD,
                totalAmount: plan.totalAmount,
            });
        } else {
            rememberLater.current = capability?.source === 'url';
        }
    }, [capability]);

    // 查詢付款狀態（自動輪詢）。離開頁面或重新開始一輪時，取消進行中的請求與計時器；
    // 下一次查詢一定等上一次結束才排程，不會同時有兩個請求。
    useEffect(() => {
        if (!capability) return undefined;
        const { orderId, receipt } = capability;
        const controller = new AbortController();
        const startedAt = Date.now();
        let active = true;
        let timer = null;
        let failures = 0;

        const syncDeviceMemory = (status) => {
            if (isSettled(status)) {
                // 已經收款：不再提醒付款，憑證只留在這個分頁，重新整理才看得到結果
                markOrderSettled({ orderId, receipt });
            } else if (rememberLater.current) {
                rememberLater.current = false;
                rememberPendingOrder({
                    orderId,
                    receipt,
                    paymentMethod: PAYMENT_METHODS.CREDIT_CARD,
                    totalAmount: status.totalAmount,
                });
            }
            if (isSettled(status)) {
                clearHintMemo(orderId);
            } else if (urlHint && !hintSaved.current) {
                // 伺服器認得這組憑證之後才記：亂編的連結無法在客人的裝置上留下提示
                hintSaved.current = true;
                writeHintMemo(orderId, urlHint);
            }
        };

        const check = async () => {
            timer = null;
            let status = null;
            let failure = null;
            try {
                const raw = await getCardPaymentStatus({ orderId, receipt, signal: controller.signal });
                status = normalizeCardStatus(raw, orderId);
                if (!status) failure = 'unavailable';
            } catch (err) {
                failure = classifyStatusError(err);
            }
            if (!active || failure === 'aborted') return;

            if (failure === 'not_found') {
                forgetCapability(capability);
                setPoll({ status: null, error: 'not_found', activity: 'idle' });
                return;
            }

            if (status) {
                failures = 0;
                syncDeviceMemory(status);
            } else {
                failures += 1;
            }
            const delay = nextPollDelay({
                hint,
                status,
                elapsedMs: Date.now() - startedAt,
                failures,
                manual: cycle.manual,
            });
            setPoll(prev => ({
                // 查詢失敗時保留上一次查到的狀態，畫面會註明不是最新結果
                status: status || prev.status,
                error: status ? null : 'unavailable',
                activity: delay === null ? 'idle' : prev.activity,
            }));
            if (delay !== null) timer = window.setTimeout(check, delay);
        };

        check();
        return () => {
            active = false;
            controller.abort();
            if (timer !== null) window.clearTimeout(timer);
        };
    }, [capability, hint, urlHint, cycle]);

    const restart = useCallback((manual) => {
        setPoll(prev => ({ ...prev, activity: manual ? 'rechecking' : 'polling' }));
        setCycle(prev => ({ id: prev.id + 1, manual }));
    }, []);

    // 從綠界按「上一頁」回來時，瀏覽器可能直接還原離開前的畫面（bfcache）：
    // 付款按鈕還停在「正在前往付款頁」的停用狀態，付款狀態也是離開前的舊資料。
    useEffect(() => {
        if (!capability) return undefined;
        const onPageShow = (event) => {
            if (!event.persisted) return;
            window.clearTimeout(leaveTimer.current);
            payGuard.current = false;
            setPay(prev => ({ ...prev, busy: false, leaving: false }));
            restart(false);
        };
        window.addEventListener('pageshow', onPageShow);
        return () => window.removeEventListener('pageshow', onPageShow);
    }, [capability, restart]);

    // 已經查到過狀態：只查一次、立刻給答案。從來沒查到過：照進入頁面時的節奏重新來一輪。
    const handleRecheck = () => restart(poll.status !== null);

    const handlePay = async () => {
        // 用 ref 擋連點：state 要等下一次渲染才生效，連續兩次點擊可能落在同一個畫面上
        if (payGuard.current || !capability) return;
        payGuard.current = true;
        setPay(prev => ({ ...prev, busy: true, leaving: false, feedback: null }));
        try {
            await startOnlinePayment({
                orderId: capability.orderId,
                receipt: capability.receipt,
                paymentMethod: PAYMENT_METHODS.CREDIT_CARD,
                totalAmount: poll.status?.totalAmount ?? undefined,
            });
        } catch (err) {
            payGuard.current = false;
            if (!mounted.current) return;
            const outcome = describeCardStartError(err);
            setPay(prev => ({ busy: false, leaving: false, lock: outcome.lock || prev.lock, feedback: outcome.feedback }));
            // 不論失敗原因，都重新查一次狀態：訂單可能已經付款、關閉或金額有變
            restart(true);
            return;
        }
        if (!mounted.current) return;
        // 走到這裡代表付款表單已送出，瀏覽器正要前往綠界。按鈕維持停用，避免跳轉途中又建立一筆付款。
        setPay(prev => ({ ...prev, leaving: true }));
        leaveTimer.current = window.setTimeout(() => {
            // 過了一段時間還停在這一頁：付款頁沒有開起來（常見於 App 內建瀏覽器），放開按鈕讓客人再試
            payGuard.current = false;
            setPay(prev => ({ ...prev, busy: false, leaving: false, feedback: { tone: 'warning', text: STALLED_TEXT } }));
        }, LEAVE_TIMEOUT_MS);
    };

    const status = poll.status;
    const view = deriveResultView({
        hasCapability: capability !== null,
        status,
        hint,
        error: poll.error,
        activity: poll.activity,
        payLock: pay.lock,
    });
    const tone = TONES[view.tone] || TONES.muted;
    const Icon = view.spinning ? Loader2 : (VIEW_ICONS[view.view] || tone.Icon);

    return (
        <div className="min-h-[60vh] flex flex-col items-center justify-center p-4 sm:p-6">
            <div className="bg-white max-w-md w-full rounded-2xl shadow-xl p-6 sm:p-8 space-y-6 border border-bcs-border text-center">
                <div className={`w-20 h-20 rounded-full flex items-center justify-center mx-auto ${tone.badge}`}>
                    <Icon size={40} strokeWidth={2.5} className={view.spinning ? 'animate-spin' : undefined} aria-hidden="true" />
                </div>

                <div role="status" aria-live="polite" className="space-y-2">
                    <h1 className="text-2xl font-serif font-bold text-bcs-black">{view.title}</h1>
                    {view.statusLine && (
                        <p className="flex items-center justify-center gap-2 text-sm text-bcs-muted">
                            <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                            {view.statusLine}
                        </p>
                    )}
                </div>

                {view.showSummary && status && (
                    <dl className="bg-store-50 p-4 rounded-lg space-y-2 text-left text-sm">
                        <div className="flex items-center justify-between gap-4">
                            <dt className="text-bcs-muted">訂單編號</dt>
                            <dd className="font-mono font-bold text-bcs-black">{status.orderId}</dd>
                        </div>
                        {status.totalAmount !== null && (
                            <div className="flex items-center justify-between gap-4">
                                <dt className="text-bcs-muted">{view.amountLabel}</dt>
                                <dd className="font-bold text-red-600">{formatCurrency(status.totalAmount)}</dd>
                            </div>
                        )}
                        <div className="flex items-center justify-between gap-4">
                            <dt className="text-bcs-muted">付款方式</dt>
                            <dd className="flex items-center gap-2 font-bold text-bcs-black">
                                {getPaymentMethodLabel(PAYMENT_METHODS.CREDIT_CARD)}
                                {status.test && (
                                    <span className="rounded bg-yellow-100 px-2 py-0.5 text-xs font-bold text-yellow-800">測試交易</span>
                                )}
                            </dd>
                        </div>
                    </dl>
                )}

                {view.notice && (
                    <div role="note" className="flex gap-3 rounded-lg border border-yellow-300 bg-yellow-50 p-4 text-left text-sm text-yellow-900">
                        <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
                        <div>
                            <p className="font-bold">{view.notice.title}</p>
                            <p className="mt-1 leading-relaxed">{view.notice.text}</p>
                        </div>
                    </div>
                )}

                <div className="space-y-3 text-left text-sm leading-relaxed text-bcs-muted">
                    {view.paragraphs.map(text => <p key={text}>{text}</p>)}
                    {view.caution && <p className="font-bold text-red-600">{view.caution}</p>}
                    {view.stale && <p className="text-xs">剛才沒有查到最新狀態，以上是前一次查詢的結果。</p>}
                </div>

                {view.showPayFeedback && pay.feedback && (
                    <p role="alert" className={`rounded-lg border p-3 text-left text-sm leading-relaxed ${FEEDBACK_TONES[pay.feedback.tone] || FEEDBACK_TONES.error}`}>
                        {pay.feedback.text}
                    </p>
                )}

                {view.canPay && (
                    <div className="space-y-3">
                        <InAppBrowserNotice />
                        <Button type="button" className="w-full" onClick={handlePay} disabled={pay.busy} aria-busy={pay.busy}>
                            {pay.busy ? (
                                <>
                                    <Loader2 size={18} className="mr-2 animate-spin" aria-hidden="true" />
                                    {pay.leaving ? '正在前往綠界付款頁…' : '正在建立付款…'}
                                </>
                            ) : (
                                <>
                                    <CreditCard size={18} className="mr-2" aria-hidden="true" />
                                    {view.payLabel}
                                </>
                            )}
                        </Button>
                        <p className="rounded-md border border-yellow-200 bg-yellow-50 p-3 text-left text-xs leading-relaxed text-yellow-900">
                            {view.payWarning}
                        </p>
                        <p className="text-left text-xs leading-relaxed text-bcs-muted">
                            按下後會前往綠界科技（ECPay）的付款頁輸入卡號，本站不會取得或儲存您的卡片資料。
                        </p>
                    </div>
                )}

                {view.canRecheck && (
                    <Button type="button" variant="outline" className="w-full" onClick={handleRecheck} disabled={view.rechecking} aria-busy={view.rechecking}>
                        <RefreshCw size={18} className={view.rechecking ? 'mr-2 animate-spin' : 'mr-2'} aria-hidden="true" />
                        {view.rechecking ? '查詢中…' : '重新查詢'}
                    </Button>
                )}

                {view.showTracking && status && (
                    <div className="space-y-3 border-t border-bcs-border pt-6 text-left">
                        <h2 className="font-bold text-bcs-black flex items-center gap-2">
                            <Truck size={18} className="text-bcs-muted" aria-hidden="true" />
                            物流追蹤
                        </h2>
                        <LogisticsTracking orderId={status.orderId} paid />
                    </div>
                )}

                {view.view !== RESULT_VIEWS.LOADING && (
                    <div className="flex flex-col gap-2">
                        {view.view === RESULT_VIEWS.PAID ? (
                            <>
                                <Link to="/store/products" className={LINK_PRIMARY}>
                                    <ShoppingBag size={18} className="mr-2" aria-hidden="true" />繼續逛逛
                                </Link>
                                <Link to="/" className={LINK_OUTLINE}>
                                    <Home size={18} className="mr-2" aria-hidden="true" />返回首頁
                                </Link>
                            </>
                        ) : (
                            <Link to="/store/products" className={LINK_OUTLINE}>
                                <ShoppingBag size={18} className="mr-2" aria-hidden="true" />回到商品頁
                            </Link>
                        )}
                        <a
                            href={STORE_LINE_URL}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="mt-2 inline-flex items-center justify-center gap-1 text-xs font-medium text-store-700 underline hover:text-store-500"
                        >
                            <MessageCircle size={14} aria-hidden="true" />
                            需要協助？透過官方 LINE 聯絡我們
                        </a>
                    </div>
                )}
            </div>
        </div>
    );
}
