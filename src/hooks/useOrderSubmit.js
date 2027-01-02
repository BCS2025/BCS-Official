import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { MESSAGES } from '../constants/messages';
import { buildConfirmMessage, paymentFailureRoute, pendingPaymentRoute, summarizeCheckout } from '../lib/checkoutFlow';
import { toReadableItem } from '../lib/itemNames';
import { submitOrder as createOrder } from '../lib/orderService';
import { customerMessage, describeCardStartError, describeLinePayStartError } from '../lib/paymentResultView';
import { PAYMENT_METHODS, isOnlinePayment, readPendingOrder, startOnlinePayment, verifyOrderAmount } from '../lib/paymentService';
import { placeOrder } from '../lib/placeOrder';
import { uploadFile } from '../lib/storageService';
import { supabase } from '../lib/supabaseClient';
import { notifyGAS } from '../lib/webhookService';

// 送往付款頁之後，這麼久還停在本站，就當作付款頁沒有開起來（與付款結果頁一致）
const LEAVE_TIMEOUT_MS = 15000;
const PLACED_ORDER_KEY = 'bcs_placed_order';

/**
 * 銀行轉帳的訂單完成頁要留得住：客人會切到銀行 App 轉帳，手機瀏覽器回到分頁時常會重新載入，
 * 匯款帳號與訂單編號不可以因此消失。只記在目前這個分頁，關閉分頁就清除。
 *
 * 線上付款的訂單不記：付款狀態會變，重新載入後應該由付款結果頁向伺服器查詢，不能沿用舊的畫面。
 */
function savePlacedOrder(placed) {
    try {
        if (placed?.paymentMethod === PAYMENT_METHODS.BANK_TRANSFER) {
            window.sessionStorage.setItem(PLACED_ORDER_KEY, JSON.stringify(placed));
        } else {
            window.sessionStorage.removeItem(PLACED_ORDER_KEY);
        }
    } catch { /* 存不了就算了：訂單確認信裡也有匯款資訊 */ }
}

function readPlacedOrder() {
    try {
        const saved = JSON.parse(window.sessionStorage.getItem(PLACED_ORDER_KEY) || 'null');
        return typeof saved?.orderId === 'string' && saved.paymentMethod === PAYMENT_METHODS.BANK_TRANSFER ? saved : null;
    } catch {
        return null;
    }
}

async function uploadOrderFile(file, item) {
    try {
        return await uploadFile(file);
    } catch (err) {
        console.error(`Failed to upload file for item ${item.productName}:`, err);
        throw new Error(MESSAGES.UPLOAD.FAILED);
    }
}

/** 下單後檢查原料庫存，低於安全量時通知店家 */
async function alertLowStock() {
    const { data: criticalMaterials, error } = await supabase.rpc('check_low_stock');
    if (error) throw error;
    if (!criticalMaterials?.length) return;

    const describe = m => `- ${m.name}: 剩餘 ${m.current_stock} (安全量: ${m.safety_stock})`;
    const outOfStock = criticalMaterials.filter(m => m.current_stock <= 0);
    const lowStock = criticalMaterials.filter(m => m.current_stock > 0);

    let message = '⚠️ 庫存警報通知 (Inventory Alert)\n';
    if (outOfStock.length > 0) message += `\n⛔ 庫存用罄 (Out of Stock):\n${outOfStock.map(describe).join('\n')}\n`;
    if (lowStock.length > 0) message += `\n⚠️ 庫存告急 (Low Stock):\n${lowStock.map(describe).join('\n')}`;
    await notifyGAS({ type: 'system_alert', message }, 'low_stock_alert', { keepalive: true });
}

export function useOrderSubmit() {
    const navigate = useNavigate();
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [successData, setSuccessData] = useState(readPlacedOrder);
    // 線上付款的訂單已成立、瀏覽器正要離開本站：{ orderId, paymentMethod, stalled }
    const [redirecting, setRedirecting] = useState(null);

    const inFlight = useRef(false);   // 擋連點：state 要等下一次渲染才生效
    const leavingFor = useRef(null);  // 已經送往付款頁的訂單；hadRecord：當時這台裝置上記得到它的付款紀錄
    const leaveTimer = useRef(null);

    // 在付款頁按「上一頁」時，瀏覽器可能直接還原離開前的畫面（bfcache），停在「正在前往付款頁」。
    // 訂單已經成立，所以帶客人去查看付款狀態／重新付款的頁面，而不是回到空的購物車。
    useEffect(() => {
        const onPageShow = (event) => {
            const order = leavingFor.current;
            if (!event.persisted || !order) return;
            if (order.paymentMethod === PAYMENT_METHODS.LINE_PAY && order.hadRecord && !readPendingOrder(order.orderId)) {
                // 離開時有記到、現在不見了：付款確認頁已經收到款項並清掉紀錄。
                // 不可以再帶客人去「尚未完成付款」的頁面，重新載入購物車即可
                window.location.reload();
                return;
            }
            window.location.replace(pendingPaymentRoute(order));
        };
        window.addEventListener('pageshow', onPageShow);
        return () => {
            window.removeEventListener('pageshow', onPageShow);
            window.clearTimeout(leaveTimer.current);
        };
    }, []);

    const release = () => {
        inFlight.current = false;
        setIsSubmitting(false);
    };

    /**
     * @param {object} input
     * @param {Array<object>} input.cart           已用目前售價重新計價的購物車
     * @param {object} input.customer
     * @param {Array<object>} input.products
     * @param {object|null} input.shippingMethod   客人選的運送方式（shipping_methods 的一列）
     * @param {object|null} input.coupon           已套用的優惠碼（validate_coupon 的回傳值）
     * @param {string} input.paymentMethod
     * @param {Function} [input.onSuccess]         訂單成立時呼叫（清空購物車與表單）
     */
    const submitOrder = async ({
        cart,
        customer,
        products,
        shippingMethod,
        coupon = null,
        paymentMethod = PAYMENT_METHODS.BANK_TRANSFER,
        onSuccess,
    }) => {
        if (inFlight.current) return;
        if (!shippingMethod) {
            alert(MESSAGES.ORDER.SHIPPING_NOT_READY);
            return;
        }

        const summary = summarizeCheckout({ cart, coupon, shippingMethod });
        if (!confirm(buildConfirmMessage({ summary, paymentMethod, shippingMethod }))) return;

        inFlight.current = true;
        leavingFor.current = null;
        window.clearTimeout(leaveTimer.current);
        setIsSubmitting(true);
        setRedirecting(null);

        let leaving = false;
        try {
            const result = await placeOrder({ cart, customer, products, shippingMethod, summary, paymentMethod }, {
                verifyOrderAmount,
                uploadFile: uploadOrderFile,
                createOrder,
                // receipt（訂單憑證）讓 GAS 能向本站查證訂單、取得匯款資訊或付款連結寫進確認信；
                // 匯款帳號本身不經過前端，也不可放進這個 payload。
                notifyOrder: order => notifyGAS({
                    ...order,
                    items: order.items.map(item => toReadableItem(item, products.find(p => p.id === item.productId))),
                }, 'order_notify', { keepalive: true }),
                checkLowStock: alertLowStock,
                startOnlinePayment,
                onPlaced: (placed) => {
                    setSuccessData(placed);
                    savePlacedOrder(placed);
                    if (isOnlinePayment(paymentMethod)) {
                        setRedirecting({ orderId: placed.orderId, paymentMethod, stalled: false });
                    }
                    onSuccess?.();
                },
            });

            if (result.status === 'blocked') {
                alert(result.message);
                return;
            }

            const { placed } = result;
            if (result.status === 'leaving') {
                // 按鈕維持停用，避免跳轉途中又送出一張訂單
                leaving = true;
                leavingFor.current = { ...placed, hadRecord: readPendingOrder(placed.orderId) !== null };
                leaveTimer.current = window.setTimeout(() => {
                    release();
                    setRedirecting(current => current && { ...current, stalled: true });
                }, LEAVE_TIMEOUT_MS);
                return;
            }

            if (result.status === 'payment_not_started') {
                console.error('Failed to start the online payment:', result.error);
                setRedirecting(null);
                if (paymentMethod === PAYMENT_METHODS.CREDIT_CARD) {
                    const reason = describeCardStartError(result.error).feedback?.text || '暫時無法建立付款。';
                    alert(`訂單 ${placed.orderId} 已成立，但信用卡付款頁沒有開啟。\n\n${reason}\n\n不需要重新下單，接下來的頁面可以重新付款。`);
                } else {
                    setSuccessData({ ...placed, paymentError: describeLinePayStartError(result.error).text });
                }
                navigate(paymentFailureRoute(placed));
                return;
            }

            navigate('/store/thank-you');
        } catch (error) {
            // placeOrder 保證訂單成立之後不會再丟錯誤。走到這裡是訂單沒有建立，或網路中斷而無法確認；
            // 後者的訊息會請客人直接再按一次，orderService 會沿用同一組訂單編號，不會多出一張訂單
            console.error('Error submitting order:', error);
            alert(customerMessage(error, MESSAGES.ORDER.SUBMIT_FAILED, { maxLength: 2000 }));
        } finally {
            if (!leaving) release();
        }
    };

    const clearSuccessData = () => {
        setSuccessData(null);
        savePlacedOrder(null);
    };

    return { submitOrder, isSubmitting, redirecting, successData, clearSuccessData };
}
