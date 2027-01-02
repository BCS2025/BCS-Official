import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { Button } from '../ui/Button';
import { getAdminAccessToken } from '../../lib/adminOrderActions';
import {
    adminActionErrorMessage,
    buildCardRefundRequest,
    canRecordCardRefund,
    cardRefundConfirmText,
    checkMerchantTradeNoInput,
    describeAuditResult,
    describePaymentRef,
    describeReconcileResult,
    describeRefundResult,
    isOutcomeUnknown,
    moneyText,
    normalizePaymentMethod,
    normalizePaymentStatus,
    paymentMethodLabel,
    paymentStatusLabel,
} from '../../lib/adminOrderView';
import { auditOrderAmount, reconcileCardPayment, recordCardRefund } from '../../lib/paymentService';

// 查詢太頻繁時，綠界會停用這家店的查詢約 30 分鐘，所以每次核對之後按鈕先停用一小段時間
const RECONCILE_COOLDOWN_MS = 10000;

const TONES = {
    success: 'border-green-200 bg-green-50 text-green-900',
    warning: 'border-yellow-300 bg-yellow-50 text-yellow-900',
    danger: 'border-red-200 bg-red-50 text-red-800',
    neutral: 'border-gray-200 bg-white text-gray-700',
};

function ToolResult({ result }) {
    if (!result) return null;
    return (
        <div role="status" className={`rounded border p-3 text-sm ${TONES[result.tone] || TONES.neutral}`}>
            <p className="font-medium whitespace-pre-line">{result.message}</p>
            {result.details.map(line => <p key={line} className="mt-1 text-xs">{line}</p>)}
        </div>
    );
}

function Fact({ label, children, wide = false }) {
    return <p className={wide ? 'col-span-2' : ''}><span className="text-gray-500">{label}:</span> {children}</p>;
}

/**
 * 訂單詳情的金流區塊：付款資訊，以及「核對金額／向綠界核對付款／記錄退款」三個工具。
 * 這裡的任何按鈕都不會動到款項；信用卡退刷一律由店主到綠界廠商後台操作。
 *
 * 使用時請以 key={order.id} 掛載，換一張訂單時輸入與結果才會重置。
 *
 * @param {object} props
 * @param {object} props.order
 * @param {() => Promise<object|null>} props.onReload  重新讀取這張訂單並更新畫面，回傳最新內容
 */
export function OrderPaymentPanel({ order, onReload }) {
    const [busy, setBusy] = useState(null); // 'audit' | 'reconcile' | 'refund'
    const [results, setResults] = useState({});
    const [coolingDown, setCoolingDown] = useState(false);
    const [tradeNo, setTradeNo] = useState('');
    const [refundOpen, setRefundOpen] = useState(false);
    const [amountText, setAmountText] = useState('');
    const [fullyRefunded, setFullyRefunded] = useState(null);
    const running = useRef(false); // 擋連點：state 要等下一次渲染才生效
    const cooldownTimer = useRef(null);
    useEffect(() => () => window.clearTimeout(cooldownTimer.current), []);

    const ref = describePaymentRef(order);
    const isCard = normalizePaymentMethod(order) === 'credit_card';
    const wasPartial = normalizePaymentStatus(order) === 'partial_refunded';
    const canRefund = canRecordCardRefund(order);

    const show = (tool, result) => setResults(prev => ({ ...prev, [tool]: result }));
    const showError = (tool, message) => show(tool, { tone: 'danger', message, details: [] });

    /** 執行一個工具：同一時間只跑一個，失敗時把原因顯示在該工具下方 */
    const run = async (tool, action) => {
        if (running.current) return;
        running.current = true;
        setBusy(tool);
        show(tool, null);
        try {
            show(tool, await action(await getAdminAccessToken()));
        } catch (err) {
            console.error(`[admin] ${tool} failed:`, err);
            showError(tool, adminActionErrorMessage(err));
        } finally {
            running.current = false;
            setBusy(null);
        }
    };

    const target = { orderId: order.order_id, rowId: order.id };

    const handleAudit = () => run('audit', async (accessToken) => {
        const result = describeAuditResult(await auditOrderAmount({ ...target, accessToken }));
        return {
            tone: result.ok ? 'success' : 'danger',
            message: result.message,
            details: [`訂單上的金額 ${result.storedText}／系統重算 ${result.expectedText}`],
        };
    });

    const handleReconcile = () => {
        const input = checkMerchantTradeNoInput(tradeNo);
        if (!input.ok) return showError('reconcile', input.error);
        return run('reconcile', async (accessToken) => {
            setCoolingDown(true);
            cooldownTimer.current = window.setTimeout(() => setCoolingDown(false), RECONCILE_COOLDOWN_MS);
            const result = await reconcileCardPayment({ ...target, merchantTradeNo: input.merchantTradeNo, accessToken });
            return describeReconcileResult(result, await onReload());
        });
    };

    const handleRefund = (event) => {
        event.preventDefault();
        const request = buildCardRefundRequest(order, { amountText, fullyRefunded });
        if (!request.ok) return showError('refund', request.error);
        if (!confirm(cardRefundConfirmText(order, request))) return undefined;
        return run('refund', async (accessToken) => {
            let result;
            try {
                result = await recordCardRefund({
                    ...target, refundAmount: request.refundAmount, fullyRefunded: request.fullyRefunded, accessToken,
                });
            } catch (err) {
                await onReload();
                if (!isOutcomeUnknown(err)) throw err;
                console.error('[admin] refund record outcome unknown:', err);
                return {
                    tone: 'warning',
                    message: `${adminActionErrorMessage(err)}\n這次可能其實已經記錄成功：請先看上方的付款狀態與內部備註，確認沒有這筆退款才重試。`,
                    details: [],
                };
            }
            setRefundOpen(false);
            setAmountText('');
            setFullyRefunded(null);
            await onReload();
            return describeRefundResult(result, order);
        });
    };

    return (
        <div className="p-4 bg-blue-50 rounded-lg border border-blue-100 space-y-4">
            <h4 className="font-bold text-blue-800 flex items-center gap-2">💳 金流資訊</h4>

            <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                <Fact label="付款方式">{paymentMethodLabel(order)}</Fact>
                <Fact label="付款狀態"><span className="font-bold">{paymentStatusLabel(order)}</span></Fact>
                {ref.merchantTradeNo && <Fact label="特店交易編號" wide><span className="font-mono text-xs">{ref.merchantTradeNo}</span></Fact>}
                {ref.tradeNo && <Fact label="綠界交易編號" wide><span className="font-mono text-xs">{ref.tradeNo}</span></Fact>}
                {ref.transactionId && <Fact label="LINE Pay 交易編號" wide><span className="font-mono text-xs">{ref.transactionId}</span></Fact>}
                {order.paid_at && <Fact label="付款時間" wide>{new Date(order.paid_at).toLocaleString()}</Fact>}
            </div>

            {ref.test && (
                <p className="flex items-start gap-2 rounded border border-yellow-300 bg-yellow-50 p-3 text-sm font-bold text-yellow-900">
                    <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                    這是測試環境的交易，沒有實際收款，請勿出貨。
                </p>
            )}

            {/* 核對金額 */}
            <div className="space-y-2 border-t border-blue-200 pt-3">
                <div className="flex flex-wrap items-center gap-3">
                    <Button variant="outline" onClick={handleAudit} disabled={!!busy} className="h-8 bg-white">
                        {busy === 'audit' && <Loader2 size={14} className="mr-1 animate-spin" />}核對金額
                    </Button>
                    <p className="flex-1 min-w-[14rem] text-xs text-gray-600">
                        訂單總額是客人的瀏覽器寫入的，可能被改過。信用卡與 LINE Pay 在付款前會自動核對；銀行轉帳訂單請在出貨前按一次。
                    </p>
                </div>
                <ToolResult result={results.audit} />
            </div>

            {/* 向綠界核對付款 */}
            {isCard && (
                <div className="space-y-2 border-t border-blue-200 pt-3">
                    <div className="flex flex-wrap items-center gap-2">
                        <Button variant="outline" onClick={handleReconcile} disabled={!!busy || coolingDown} className="h-8 bg-white">
                            {busy === 'reconcile' && <Loader2 size={14} className="mr-1 animate-spin" />}向綠界核對付款
                        </Button>
                        <input
                            type="text"
                            value={tradeNo}
                            onChange={e => setTradeNo(e.target.value)}
                            maxLength={30}
                            aria-label="特店交易編號（選填）"
                            placeholder="特店交易編號（選填）"
                            className="h-8 w-56 rounded border border-gray-300 bg-white px-2 font-mono text-xs outline-none focus:border-blue-400"
                        />
                    </div>
                    <p className="text-xs text-gray-600">
                        客人說刷卡成功、訂單卻還是「待付款」時使用：系統會去問綠界，確認已付款就自動入帳並通知客人。
                        編號留空＝核對最近一次付款；客人刷過不只一次時，可填入綠界廠商後台查到的編號。
                        綠界會限制查詢頻率，請勿連續點擊。
                    </p>
                    <ToolResult result={results.reconcile} />
                </div>
            )}

            {/* 記錄退款 */}
            {(canRefund || results.refund) && (
                <div className="space-y-2 border-t border-blue-200 pt-3">
                    {canRefund && !refundOpen && (
                        <div className="flex flex-wrap items-center gap-3">
                            <Button variant="outline" onClick={() => setRefundOpen(true)} disabled={!!busy} className="h-8 bg-white">記錄退款</Button>
                            <p className="flex-1 min-w-[14rem] text-xs text-gray-600">
                                這個按鈕不會退任何款項。請先到綠界廠商後台完成退刷，再回來記錄，系統才會更新訂單並通知客人。
                            </p>
                        </div>
                    )}
                    {canRefund && refundOpen && (
                        <form onSubmit={handleRefund} className="space-y-3 rounded border border-gray-200 bg-white p-3 text-sm">
                            <ol className="list-decimal space-y-1 pl-5 text-gray-700">
                                <li>先到「綠界廠商後台」對這筆交易完成退刷（這裡不會退任何款項）。</li>
                                <li>回到這裡填寫金額並按「記錄退款」：更新付款狀態、寫入備註、寄退款通知信給客人。</li>
                            </ol>
                            <p className="rounded bg-yellow-50 p-2 text-xs text-yellow-900">
                                客人重複刷卡、您只退掉多刷的那一筆時，請不要在這裡記錄：這張訂單仍是有效的已付款訂單。
                            </p>
                            <label className="block">
                                <span className="font-bold text-gray-700">{wasPartial ? '本次退款金額' : '退款金額'}</span>
                                <input
                                    type="text"
                                    inputMode="numeric"
                                    value={amountText}
                                    onChange={e => setAmountText(e.target.value)}
                                    placeholder={wasPartial ? '必填' : `留空＝全額 ${moneyText(order.total_amount)}`}
                                    className="mt-1 block h-9 w-56 rounded border border-gray-300 px-2 outline-none focus:border-blue-400"
                                />
                            </label>
                            {wasPartial && (
                                <fieldset className="space-y-1">
                                    <legend className="font-bold text-gray-700">這次退完之後，這張訂單的款項是否已經全數退還？</legend>
                                    <label className="flex items-center gap-2">
                                        <input type="radio" name="fullyRefunded" checked={fullyRefunded === false} onChange={() => setFullyRefunded(false)} />
                                        還沒有（訂單狀態不變）
                                    </label>
                                    <label className="flex items-center gap-2">
                                        <input type="radio" name="fullyRefunded" checked={fullyRefunded === true} onChange={() => setFullyRefunded(true)} />
                                        已全數退還（訂單會改為「已取消」）
                                    </label>
                                </fieldset>
                            )}
                            <div className="flex gap-2">
                                <Button type="submit" disabled={!!busy} className="h-8 bg-blue-600 hover:bg-blue-700">
                                    {busy === 'refund' && <Loader2 size={14} className="mr-1 animate-spin" />}記錄退款
                                </Button>
                                <Button type="button" variant="outline" onClick={() => { setRefundOpen(false); show('refund', null); }} disabled={!!busy} className="h-8">
                                    先不記錄
                                </Button>
                            </div>
                        </form>
                    )}
                    <ToolResult result={results.refund} />
                </div>
            )}
        </div>
    );
}
