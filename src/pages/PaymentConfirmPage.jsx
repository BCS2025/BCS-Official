import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams, Link, useNavigate } from 'react-router-dom';
import { AlertTriangle, CheckCircle, Home, Loader2, MessageCircle, RefreshCw, ShoppingBag, Truck, XCircle } from 'lucide-react';
import { Button } from '../components/ui/Button';
import LinePayRetry from '../components/LinePayRetry';
import LogisticsTracking from '../components/LogisticsTracking';
import { usePageMeta } from '../hooks/usePageMeta';
import { clearPendingOrder, confirmLinePayPayment, readPendingOrder } from '../lib/paymentService';
import { describeLinePayConfirmError, linePayRetryTarget, parseOrderId } from '../lib/paymentResultView';
import { formatCurrency } from '../lib/pricing';

// 販創所的官方 LINE（與訂單完成頁相同）
const STORE_LINE_URL = 'https://lin.ee/ax9WURy';

const BAD_LINK = {
    kind: 'rejected',
    title: '無法確認付款',
    message: '這個頁面的網址不完整，無法對應到您的 LINE Pay 付款，所以沒有進行扣款。',
    canRetry: true,
};

/**
 * LINE Pay 付款確認頁：客人在 LINE Pay 按下同意後會被導到這裡，這一步才會真的請款。
 *
 * 確認失敗時，畫面必須分清楚兩種情況（判斷在 paymentResultView.describeLinePayConfirmError）：
 *   rejected     伺服器明確表示沒有扣款 → 可以重新付款
 *   unconfirmed  不知道有沒有扣款       → 只能重新確認，不可引導客人再付一次
 */
export default function PaymentConfirmPage() {
    usePageMeta('付款確認中・販創所', '比創空間・販創所正在確認您的 LINE Pay 付款結果。', { noindex: true });
    const [params] = useSearchParams();
    const navigate = useNavigate();
    const orderId = parseOrderId(params.get('orderId'));
    const transactionId = params.get('transactionId');

    const [status, setStatus] = useState('loading'); // 'loading' | 'success' | 'error'
    const [failure, setFailure] = useState(null);
    const [result, setResult] = useState(null);
    const [retryTarget] = useState(() => linePayRetryTarget(orderId ? readPendingOrder(orderId) : null, orderId));
    const busy = useRef(false);
    const started = useRef(false);

    const confirmPayment = useCallback(() => {
        if (busy.current) return;
        if (!orderId || !transactionId) {
            setFailure(BAD_LINK);
            setStatus('error');
            return;
        }
        busy.current = true;
        setStatus('loading');
        confirmLinePayPayment({ orderId, transactionId })
            .then((data) => {
                if (data?.success !== true) throw new Error('unexpected confirm response');
                clearPendingOrder(orderId);
                setResult(data);
                setStatus('success');
            })
            .catch((err) => {
                console.error('confirmLinePayPayment error:', err);
                setFailure(describeLinePayConfirmError(err));
                setStatus('error');
            })
            .finally(() => { busy.current = false; });
    }, [orderId, transactionId]);

    useEffect(() => {
        // React 開發模式會把 effect 執行兩次；請款只能送出一次
        if (started.current) return;
        started.current = true;
        confirmPayment();
    }, [confirmPayment]);

    if (status === 'loading') {
        return (
            <div role="status" className="min-h-[60vh] flex flex-col items-center justify-center p-6 text-center">
                <Loader2 className="animate-spin text-store-500 mb-4" size={48} aria-hidden="true" />
                <h2 className="text-xl font-bold text-bcs-black">正在確認 LINE Pay 付款...</h2>
                <p className="text-sm text-bcs-muted mt-2">請勿關閉或重新整理此頁面。</p>
            </div>
        );
    }

    if (status === 'error') {
        const unconfirmed = failure.kind === 'unconfirmed';
        return (
            <div className="min-h-[60vh] flex flex-col items-center justify-center p-6 text-center">
                <div className="bg-white max-w-md w-full rounded-2xl shadow-xl p-8 space-y-6 border border-bcs-border">
                    <div className={`w-20 h-20 rounded-full flex items-center justify-center mx-auto ${unconfirmed ? 'bg-yellow-100 text-yellow-600' : 'bg-red-100 text-red-600'}`}>
                        {unconfirmed
                            ? <AlertTriangle size={40} strokeWidth={2.5} aria-hidden="true" />
                            : <XCircle size={40} strokeWidth={2.5} aria-hidden="true" />}
                    </div>
                    <h2 className="text-2xl font-serif font-bold text-bcs-black">{failure.title}</h2>
                    {orderId && (
                        <p className="text-sm text-bcs-muted">
                            訂單編號 <span className="font-mono font-bold text-bcs-black">{orderId}</span>
                        </p>
                    )}
                    <p role="alert" className="text-sm leading-relaxed text-bcs-muted">{failure.message}</p>

                    {unconfirmed && (
                        <Button type="button" onClick={confirmPayment} className="w-full">
                            <RefreshCw size={18} className="mr-2" aria-hidden="true" />重新確認付款
                        </Button>
                    )}
                    {failure.canRetry && retryTarget && <LinePayRetry order={retryTarget} />}

                    <p className="text-xs leading-relaxed text-bcs-muted">
                        若款項已扣除，請透過 LINE 聯繫客服（附上訂單編號），我們將為您處理。
                    </p>
                    <div className="flex flex-col gap-2">
                        <Link to="/store/products">
                            <Button variant="outline" className="w-full"><ShoppingBag size={18} className="mr-2" />回到商品頁</Button>
                        </Link>
                        <a
                            href={STORE_LINE_URL}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="mt-2 inline-flex items-center justify-center gap-1 text-xs font-medium text-store-700 underline hover:text-store-500"
                        >
                            <MessageCircle size={14} aria-hidden="true" />透過官方 LINE 聯絡我們
                        </a>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="min-h-[60vh] flex flex-col items-center justify-center p-6">
            <div className="bg-white max-w-md w-full rounded-2xl shadow-xl p-8 space-y-6 border border-bcs-border text-center">
                <div className="w-20 h-20 bg-green-100 text-green-600 rounded-full flex items-center justify-center mx-auto">
                    <CheckCircle size={40} strokeWidth={2.5} />
                </div>
                <h2 className="text-2xl font-serif font-bold text-bcs-black">
                    {result?.alreadyPaid ? '此訂單已完成付款' : 'LINE Pay 付款成功！'}
                </h2>
                <div className="bg-store-50 p-4 rounded-lg space-y-2 text-left">
                    <div className="flex justify-between text-sm">
                        <span className="text-bcs-muted">訂單編號</span>
                        <span className="font-mono font-bold">{result?.orderId}</span>
                    </div>
                    {result?.totalAmount && (
                        <div className="flex justify-between text-sm">
                            <span className="text-bcs-muted">付款金額</span>
                            <span className="font-bold text-red-600">{formatCurrency(result.totalAmount)}</span>
                        </div>
                    )}
                    {result?.transactionId && (
                        <div className="flex justify-between text-sm">
                            <span className="text-bcs-muted">LINE Pay 交易</span>
                            <span className="font-mono text-xs">{result.transactionId}</span>
                        </div>
                    )}
                </div>
                {result?.test && (
                    <p className="rounded-lg border border-yellow-300 bg-yellow-50 p-3 text-sm text-yellow-900">這是測試環境的交易，不會實際扣款。</p>
                )}
                <p className="text-sm text-bcs-muted">
                    訂單明細已寄至您的 Email，我們將盡快為您製作與出貨。
                </p>

                {result?.orderId && (
                    <div className="space-y-3 border-t border-bcs-border pt-6 text-left">
                        <h3 className="font-bold text-bcs-black flex items-center gap-2">
                            <Truck size={18} className="text-bcs-muted" />
                            物流追蹤
                        </h3>
                        <LogisticsTracking orderId={result.orderId} paid />
                    </div>
                )}

                <div className="flex flex-col gap-2">
                    <Link to="/store/products">
                        <Button className="w-full"><ShoppingBag size={18} className="mr-2" />繼續逛逛</Button>
                    </Link>
                    <Button variant="outline" onClick={() => navigate('/')} className="w-full">
                        <Home size={18} className="mr-2" />返回首頁
                    </Button>
                </div>
            </div>
        </div>
    );
}
