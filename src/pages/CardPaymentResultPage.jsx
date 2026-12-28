import { useCallback, useEffect, useState } from 'react';
import { useLocation, useSearchParams, Link } from 'react-router-dom';
import { Loader2, CheckCircle, Clock, XCircle, CreditCard, ShoppingBag, Truck } from 'lucide-react';
import { Button } from '../components/ui/Button';
import LogisticsTracking from '../components/LogisticsTracking';
import { getCardPaymentStatus, initiatePayment, readCardOrder, PAYMENT_METHODS } from '../lib/paymentService';
import { formatCurrency } from '../lib/pricing';
import { usePageMeta } from '../hooks/usePageMeta';

// 綠界的伺服器通知可能比客人晚幾秒到，待付款時先自動多查幾次
const POLL_DELAYS_MS = [2000, 3000, 5000, 8000];

const VIEWS = {
    paid: { Icon: CheckCircle, tone: 'bg-green-100 text-green-600', title: '信用卡付款成功！', text: '付款確認信會寄到您的 Email，我們將盡快為您製作與出貨。' },
    failed: { Icon: XCircle, tone: 'bg-red-100 text-red-600', title: '付款沒有成功', text: '這次沒有扣款，訂單已為您保留，可以重新刷卡。' },
    pending: { Icon: Clock, tone: 'bg-yellow-100 text-yellow-600', title: '尚未收到付款結果', text: '如果您已經看到付款成功，請稍等幾分鐘再重新整理，不要重複刷卡。還沒付款的話，可以重新前往刷卡。' },
    unknown: { Icon: Clock, tone: 'bg-yellow-100 text-yellow-600', title: '無法顯示付款結果', text: '付款成功會收到確認信。如有疑問，請透過官方 LINE 附上訂單編號聯繫我們，先不要重複刷卡。' },
};

export default function CardPaymentResultPage() {
    usePageMeta('信用卡付款結果・販創所', '比創空間・販創所信用卡付款結果。', { noindex: true });
    const [params] = useSearchParams();
    const { hash } = useLocation();
    const [ref] = useState(() => readCardOrder(params.get('orderId'), hash));
    const [order, setOrder] = useState(null);
    const [isLoading, setIsLoading] = useState(!!ref);
    const [isRetrying, setIsRetrying] = useState(false);
    const [retryError, setRetryError] = useState('');

    useEffect(() => {
        if (!ref) return;
        let cancelled = false;
        let timer;
        async function load(attempt) {
            let latest = null;
            try {
                latest = await getCardPaymentStatus(ref);
            } catch (err) {
                console.error('getCardPaymentStatus failed:', err);
            }
            if (cancelled) return;
            if (latest) setOrder(latest);
            const settled = latest && latest.paymentStatus !== 'pending';
            if (settled || attempt >= POLL_DELAYS_MS.length) {
                setIsLoading(false);
                return;
            }
            timer = setTimeout(() => load(attempt + 1), POLL_DELAYS_MS[attempt]);
        }
        load(0);
        return () => { cancelled = true; clearTimeout(timer); };
    }, [ref]);

    const retry = useCallback(async () => {
        setIsRetrying(true);
        setRetryError('');
        try {
            await initiatePayment({ ...ref, paymentMethod: PAYMENT_METHODS.CREDIT_CARD });
        } catch (err) {
            setRetryError(err.message);
            setIsRetrying(false);
        }
    }, [ref]);

    if (isLoading) {
        return (
            <div className="min-h-[60vh] flex flex-col items-center justify-center p-6 text-center">
                <Loader2 className="animate-spin text-store-500 mb-4" size={48} />
                <h2 className="text-xl font-bold text-bcs-black">正在確認付款結果...</h2>
                <p className="text-sm text-bcs-muted mt-2">請勿關閉此頁面。</p>
            </div>
        );
    }

    const view = VIEWS[order?.paymentStatus] || VIEWS.unknown;
    const { Icon } = view;

    return (
        <div className="min-h-[60vh] flex flex-col items-center justify-center p-6">
            <div className="bg-white max-w-md w-full rounded-2xl shadow-xl p-8 space-y-6 border border-bcs-border text-center">
                <div className={`w-20 h-20 rounded-full flex items-center justify-center mx-auto ${view.tone}`}>
                    <Icon size={40} strokeWidth={2.5} />
                </div>
                <h2 className="text-2xl font-serif font-bold text-bcs-black">{view.title}</h2>
                {order && (
                    <div className="bg-store-50 p-4 rounded-lg space-y-2 text-left text-sm">
                        <div className="flex justify-between">
                            <span className="text-bcs-muted">訂單編號</span>
                            <span className="font-mono font-bold">{order.orderId}</span>
                        </div>
                        <div className="flex justify-between">
                            <span className="text-bcs-muted">訂單金額</span>
                            <span className="font-bold text-red-600">{formatCurrency(order.totalAmount)}</span>
                        </div>
                    </div>
                )}
                <p className="text-sm text-bcs-muted">{view.text}</p>
                {retryError && <p className="text-sm text-red-600">{retryError}</p>}

                {order?.paymentStatus === 'paid' && (
                    <div className="space-y-3 border-t border-bcs-border pt-6 text-left">
                        <h3 className="font-bold text-bcs-black flex items-center gap-2">
                            <Truck size={18} className="text-bcs-muted" />
                            物流追蹤
                        </h3>
                        <LogisticsTracking orderId={order.orderId} />
                    </div>
                )}

                <div className="flex flex-col gap-2">
                    {order?.canRetry && (
                        <Button onClick={retry} disabled={isRetrying} className="w-full">
                            <CreditCard size={18} className="mr-2" />
                            {isRetrying ? '前往付款頁...' : '重新前往刷卡'}
                        </Button>
                    )}
                    <Link to="/store/products">
                        <Button variant="outline" className="w-full"><ShoppingBag size={18} className="mr-2" />繼續逛逛</Button>
                    </Link>
                    <a href="https://lin.ee/ax9WURy" target="_blank" rel="noopener noreferrer" className="text-sm text-store-500 underline">
                        透過官方 LINE 聯繫我們
                    </a>
                </div>
            </div>
        </div>
    );
}
