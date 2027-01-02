import { useState } from 'react';
import { useSearchParams, useNavigate, Link } from 'react-router-dom';
import { Home, MessageCircle, ShoppingBag, Smartphone } from 'lucide-react';
import { Button } from '../components/ui/Button';
import LinePayRetry from '../components/LinePayRetry';
import { usePageMeta } from '../hooks/usePageMeta';
import { readPendingOrder } from '../lib/paymentService';
import { linePayRetryTarget, parseOrderId } from '../lib/paymentResultView';

// 販創所的官方 LINE（與訂單完成頁相同）
const STORE_LINE_URL = 'https://lin.ee/ax9WURy';

/**
 * LINE Pay 尚未完成付款：客人在 LINE Pay 按了取消、按了上一頁，或從購物車的提醒進來。
 * 這一頁不會、也沒有辦法知道款項是否已經付清，所以不說「已取消」；重新付款時由伺服器把關。
 *
 * 這台裝置上沒有這張訂單的付款紀錄時（付款完成後會清除、超過 24 小時、或不是在這個瀏覽器下單），
 * 連「尚未完成付款」都不能說：客人可能已經付清，只是按了上一頁回到這裡。
 */
export default function PaymentCancelPage() {
    usePageMeta('LINE Pay 付款・販創所', '查看 LINE Pay 付款狀態，或繼續完成付款。', { noindex: true });
    const [params] = useSearchParams();
    const navigate = useNavigate();
    const orderId = parseOrderId(params.get('orderId'));
    const [retryTarget] = useState(() => linePayRetryTarget(orderId ? readPendingOrder(orderId) : null, orderId));

    return (
        <div className="min-h-[60vh] flex flex-col items-center justify-center p-6">
            <div className="bg-white max-w-md w-full rounded-2xl shadow-xl p-8 space-y-6 border border-bcs-border text-center">
                <div className="w-20 h-20 bg-yellow-100 text-yellow-600 rounded-full flex items-center justify-center mx-auto">
                    <Smartphone size={40} strokeWidth={2.5} aria-hidden="true" />
                </div>
                <h2 className="text-2xl font-serif font-bold text-bcs-black">
                    {retryTarget ? '尚未完成 LINE Pay 付款' : '無法在這裡確認付款狀態'}
                </h2>
                {retryTarget ? (
                    <p className="text-sm leading-relaxed text-bcs-muted">
                        訂單 <span className="font-mono font-bold text-bcs-black">{orderId}</span> 已為您保留。完成付款後，我們才會開始安排製作與出貨。
                    </p>
                ) : (
                    <div className="space-y-3 text-left text-sm leading-relaxed text-bcs-muted">
                        <p>
                            這個瀏覽器沒有
                            {orderId ? <>訂單 <span className="font-mono font-bold text-bcs-black">{orderId}</span> </> : '這張訂單'}
                            的付款紀錄。
                        </p>
                        <p>已經完成付款的話，您會收到付款成功的通知信，不需要再付一次。</p>
                        <p>還沒有付款的話，請回到下單時使用的瀏覽器繼續付款，或透過官方 LINE 與我們聯繫，並提供訂單編號。</p>
                    </div>
                )}

                {retryTarget && <LinePayRetry order={retryTarget} />}

                {retryTarget && (
                    <p className="text-xs leading-relaxed text-bcs-muted">
                        已成立的訂單無法更換付款方式。若想改用其他方式付款，請重新下單，或透過官方 LINE 與我們聯繫。
                    </p>
                )}
                <div className="flex flex-col gap-2">
                    <Link to="/store/products">
                        <Button variant={retryTarget ? 'outline' : 'primary'} className="w-full"><ShoppingBag size={18} className="mr-2" />繼續逛逛</Button>
                    </Link>
                    <Button variant="outline" onClick={() => navigate('/')} className="w-full">
                        <Home size={18} className="mr-2" />返回首頁
                    </Button>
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
