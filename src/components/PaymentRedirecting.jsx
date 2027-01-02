import { AlertTriangle, Loader2 } from 'lucide-react';
import { pendingPaymentRoute } from '../lib/checkoutFlow';
import { PAYMENT_METHODS } from '../lib/paymentService';

/**
 * 線上付款的訂單已成立、瀏覽器正要前往付款頁。
 *
 * 這時購物車已經清空，若照常顯示「購物車是空的」，客人會以為訂單沒送出而重新下單。
 * stalled：過了一段時間還停在本站，代表付款頁沒有開起來（常見於 App 內建瀏覽器）。
 */
export default function PaymentRedirecting({ orderId, paymentMethod, stalled = false }) {
    const destination = paymentMethod === PAYMENT_METHODS.LINE_PAY ? 'LINE Pay' : '綠界科技（ECPay）';
    return (
        <div role="status" aria-live="polite" className="container mx-auto px-4 py-20 max-w-xl text-center space-y-4">
            {stalled
                ? <AlertTriangle size={48} className="mx-auto text-yellow-600" aria-hidden="true" />
                : <Loader2 size={48} className="mx-auto animate-spin text-store-500" aria-hidden="true" />}
            <h2 className="text-2xl font-bold text-bcs-black">
                {stalled ? '付款頁沒有自動開啟' : `訂單已成立，正在前往 ${destination} 付款頁…`}
            </h2>
            <p className="text-sm text-bcs-muted">
                訂單編號 <span className="font-mono font-bold text-bcs-black">{orderId}</span>
            </p>
            {stalled ? (
                <>
                    <p className="text-sm text-bcs-muted leading-relaxed">
                        您的訂單已經保留，不需要重新下單。請按下面的按鈕繼續付款。
                    </p>
                    {/* 用一般連結整頁載入，卡在「正在前往」的狀態才會一併清掉 */}
                    <a
                        href={pendingPaymentRoute({ orderId, paymentMethod })}
                        className="inline-flex items-center justify-center rounded-md bg-store-500 px-6 py-2 text-sm font-medium text-white shadow-sm hover:bg-store-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-store-300"
                    >
                        繼續付款
                    </a>
                </>
            ) : (
                <p className="text-sm text-bcs-muted">請勿關閉或重新整理此頁面。</p>
            )}
        </div>
    );
}
