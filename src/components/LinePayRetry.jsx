import { useEffect, useRef, useState } from 'react';
import { Loader2, Smartphone } from 'lucide-react';
import { Button } from './ui/Button';
import { describeLinePayStartError } from '../lib/paymentResultView';
import { PAYMENT_METHODS, clearPendingOrder, readPendingOrder, startOnlinePayment } from '../lib/paymentService';

// 送往 LINE Pay 之後，這麼久還停在這一頁，就當作付款頁沒有開起來
const LEAVE_TIMEOUT_MS = 15000;
const STALLED = {
    settled: false,
    tone: 'warning',
    text: 'LINE Pay 付款頁似乎沒有開啟，請再試一次。如果還是打不開，請改用 Safari 或 Chrome 開啟本站。',
};
const TONES = {
    info: 'border-blue-200 bg-blue-50 text-blue-900',
    warning: 'border-yellow-300 bg-yellow-50 text-yellow-900',
    error: 'border-red-200 bg-red-50 text-red-800',
};

/**
 * 「重新前往 LINE Pay 付款」按鈕（同一張訂單，不必重新下單）。
 *
 * @param {object} props
 * @param {{ orderId: string, receipt: string, totalAmount?: number|null }} props.order
 */
export default function LinePayRetry({ order, className = '' }) {
    const [busy, setBusy] = useState(false);
    const [outcome, setOutcome] = useState(null); // describeLinePayStartError() 的結果
    const guard = useRef(false);                  // 擋連點：state 要等下一次渲染才生效
    const mounted = useRef(false);
    const leaveTimer = useRef(null);
    const leftFor = useRef(null);                 // 前往 LINE Pay 時，這台裝置上記著的訂單編號

    const release = () => {
        window.clearTimeout(leaveTimer.current);
        guard.current = false;
        setBusy(false);
    };

    useEffect(() => {
        mounted.current = true;
        // 從 LINE Pay 按「上一頁」回來時，瀏覽器可能直接還原離開前的畫面，按鈕還停在停用狀態
        const onPageShow = (event) => {
            if (!event.persisted) return;
            // 離開時有記到、現在不見了：付款確認頁已經收到款項並清掉紀錄，這個畫面是舊的
            if (leftFor.current && !readPendingOrder(leftFor.current)) window.location.reload();
            else release();
        };
        window.addEventListener('pageshow', onPageShow);
        return () => {
            mounted.current = false;
            window.removeEventListener('pageshow', onPageShow);
            window.clearTimeout(leaveTimer.current);
        };
    }, []);

    const handleClick = async () => {
        if (guard.current) return;
        guard.current = true;
        setBusy(true);
        setOutcome(null);
        try {
            await startOnlinePayment({
                orderId: order.orderId,
                receipt: order.receipt,
                paymentMethod: PAYMENT_METHODS.LINE_PAY,
                totalAmount: order.totalAmount ?? undefined,
            });
        } catch (err) {
            console.error('Failed to start LINE Pay:', err);
            if (!mounted.current) return;
            const next = describeLinePayStartError(err);
            if (next.settled) clearPendingOrder(order.orderId);
            setOutcome(next);
            release();
            return;
        }
        // 瀏覽器正要前往 LINE Pay；按鈕維持停用，避免跳轉途中又建立一筆付款
        leftFor.current = readPendingOrder(order.orderId) ? order.orderId : null;
        if (!mounted.current) return;
        leaveTimer.current = window.setTimeout(() => {
            setOutcome(STALLED);
            release();
        }, LEAVE_TIMEOUT_MS);
    };

    return (
        <div className={`space-y-3 ${className}`}>
            {outcome && (
                <p role="alert" className={`rounded-lg border p-3 text-left text-sm leading-relaxed ${TONES[outcome.tone] || TONES.error}`}>
                    {outcome.text}
                </p>
            )}
            {!outcome?.settled && (
                <Button type="button" onClick={handleClick} disabled={busy} aria-busy={busy} className="w-full">
                    {busy
                        ? <><Loader2 size={18} className="mr-2 animate-spin" aria-hidden="true" />正在前往 LINE Pay…</>
                        : <><Smartphone size={18} className="mr-2" aria-hidden="true" />重新前往 LINE Pay 付款</>}
                </Button>
            )}
        </div>
    );
}
