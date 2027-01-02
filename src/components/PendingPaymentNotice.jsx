import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Info } from 'lucide-react';
import { pendingPaymentRoute } from '../lib/checkoutFlow';
import { getPaymentMethodLabel, onPendingOrderChange, readPendingOrder } from '../lib/paymentService';

/**
 * 這台裝置上有一張線上付款還沒確認完成的訂單時，在購物車頁提醒。
 *
 * 客人在付款頁按「上一頁」會回到已經清空的購物車；沒有這個提醒，他很可能重新下單，變成兩張訂單。
 * 裝置不知道款項是否已經付清（例如付完款就關掉分頁），所以用字不說「尚未付款」。
 */
export default function PendingPaymentNotice({ className = '' }) {
    const [pending, setPending] = useState(() => readPendingOrder());
    useEffect(() => onPendingOrderChange(() => setPending(readPendingOrder())), []);
    if (!pending) return null;
    return (
        <div role="note" className={`flex gap-3 rounded-lg border border-blue-200 bg-blue-50 p-4 text-left text-sm text-blue-900 ${className}`}>
            <Info size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div>
                <p>
                    您有一張以 {getPaymentMethodLabel(pending.paymentMethod)} 付款的訂單
                    <span className="mx-1 font-mono font-bold">{pending.orderId}</span>
                    已經成立。如果還沒有完成付款，可以直接繼續付款，不需要重新下單。
                </p>
                <Link to={pendingPaymentRoute(pending)} className="mt-2 inline-block font-bold underline hover:text-blue-700">
                    查看付款狀態／繼續付款
                </Link>
            </div>
        </div>
    );
}
