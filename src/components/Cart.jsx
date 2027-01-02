import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import OrderList from './OrderList';
import CustomerInfo from './CustomerInfo';
import PaymentMethodSelector from './PaymentMethodSelector';
import PaymentRedirecting from './PaymentRedirecting';
import PendingPaymentNotice from './PendingPaymentNotice';
import ProductForm from './ProductForm';
import { Button } from './ui/Button';
import { Send, ArrowLeft, X } from 'lucide-react';
import { formatCurrency } from '../lib/pricing';
import { calculateLeadDays, getEstimatedShipDate } from '../lib/utils';
import { couponService } from '../lib/couponService'; // New Coupon Service
import { getProofItems } from '../lib/cartHelpers';
import { describeCheckoutBlocker, describeCoupon, describeNeedsEdit, listPaymentOptions, submitLabel, summarizeCheckout } from '../lib/checkoutFlow';
import { isCustomerEmail } from '../lib/customerEmail';
import { PAYMENT_METHODS, getPaymentConfig } from '../lib/paymentService';
import { MESSAGES } from '../constants/messages';
import { Input } from './ui/Input';
import { Loader2 } from 'lucide-react';
import { usePageMeta } from '../hooks/usePageMeta';
import { useLogisticsStore } from '../hooks/useLogisticsStore';

export default function Cart({
    cart, // 已用目前售價重新計價（App.jsx 的 refreshCart）
    products,
    catalogue, // 商品資料的載入狀態：'loading' | 'failed' | 'ready'
    customer,
    onUpdateItem, // Changed from onEdit
    onDelete,
    onCustomerChange,
    onSubmit,
    isSubmitting,
    redirecting = null, // 線上付款的訂單已成立、正要離開本站
    priceChanged = false,
    unavailableItems = [],
    needsEdit = [], // 選項已失效或檔案遺失的品項，要重新選擇後才能結帳
    shippingMethod = null, // 目前選擇的運送方式；還沒載入時為 null
    shippingMethods = [],
    allowedShippingIds = null,
}) {
    const intersectionEmpty = Array.isArray(allowedShippingIds) && allowedShippingIds.length === 0;
    usePageMeta('購物車・販創所', '比創空間・販創所購物車——檢視訂購商品、選擇運送方式、填寫聯絡資訊。', { noindex: true });
    const [editingItem, setEditingItem] = useState(null);
    const { pendingStore, consumePendingStore, clearStore } = useLogisticsStore();

    const [couponCode, setCouponCode] = useState('');
    const [appliedCoupon, setAppliedCoupon] = useState(null);
    const [couponError, setCouponError] = useState(null);
    const [isValidatingCoupon, setIsValidatingCoupon] = useState(false);
    const [preferredMethod, setPreferredMethod] = useState(PAYMENT_METHODS.BANK_TRANSFER);
    const [paymentConfig, setPaymentConfig] = useState(null); // 還沒讀到時只提供銀行轉帳

    useEffect(() => {
        const controller = new AbortController();
        getPaymentConfig(controller.signal).then((config) => {
            if (!controller.signal.aborted) setPaymentConfig(config);
        });
        return () => controller.abort();
    }, []);

    // Calculate total quantity for lead time
    const totalQuantity = cart.reduce((sum, item) => sum + parseInt(item.quantity || 0, 10), 0);

    // 購物車內所有需對稿（後台 needsProof=true）的品項
    const proofItems = getProofItems(cart, products);

    // 金額（折扣、運費、總額）一律取自 summarizeCheckout：送出訂單與伺服器扣款前的核對用的是同一份規則，
    // 不可在這裡另外計算，否則會出現「畫面顯示的金額付不了款」。
    const summary = summarizeCheckout({ cart, coupon: appliedCoupon, shippingMethod });
    const { itemsTotal } = summary;
    const couponStatus = describeCoupon(appliedCoupon, summary);

    // 免運進度依目前運送方式的門檻
    const freeShippingThreshold = shippingMethod?.free_shipping_threshold ?? null;
    const isFreeShipping = summary.freeShippingReason === 'threshold';
    const showFreeShippingProgress = freeShippingThreshold != null && freeShippingThreshold > 0;
    const remainingForFreeShipping = showFreeShippingProgress ? Math.max(0, freeShippingThreshold - itemsTotal) : 0;

    // 客人選的付款方式若變成不可用（設定剛載入、或總額變成 0 元），自動退回銀行轉帳
    const { options: paymentOptions, note: paymentNote } = listPaymentOptions({ config: paymentConfig, total: summary.total });
    const paymentMethod = paymentOptions.some(option => option.method === preferredMethod)
        ? preferredMethod
        : PAYMENT_METHODS.BANK_TRANSFER;

    const handleApplyCoupon = async () => {
        if (!couponCode.trim()) return;
        setIsValidatingCoupon(true);
        setCouponError(null);

        try {
            const result = await couponService.validate(couponCode);
            if (!result.valid) {
                setCouponError(result.reason || '無效的優惠碼');
                setAppliedCoupon(null);
            } else {
                // Check min spend immediately
                if (result.min_spend > 0 && itemsTotal < result.min_spend) {
                    setCouponError(`未達最低消費門檻 $${result.min_spend}`);
                    setAppliedCoupon(null);
                } else {
                    setAppliedCoupon(result);
                    setCouponCode(''); // Clear input on success? Or keep it? Usually keep to show what's applied.
                    // Actually clearer to clear input and show "Applied: CODE" badge.
                }
            }
        } catch (err) {
            console.error(err);
            setCouponError(MESSAGES.CART.COUPON_VALIDATE_FAILED);
        } finally {
            setIsValidatingCoupon(false);
        }
    };

    const handleRemoveCoupon = () => {
        setAppliedCoupon(null);
        setCouponCode('');
        setCouponError(null);
    };

    const isValid = cart.length > 0 &&
        shippingMethod &&
        customer.name &&
        customer.phone && /^09\d{8}$/.test(customer.phone) &&
        isCustomerEmail(customer.email) &&
        (
            (customer.shippingMethod === 'store' && customer.cvsStoreId && customer.cvsStoreBrand) ||
            (
                (customer.shippingMethod === 'tcat' || customer.shippingMethod === 'post') &&
                customer.zipCode && /^\d{3}(\d{2})?$/.test(String(customer.zipCode).trim()) &&
                customer.city && customer.district && customer.address
            ) ||
            (customer.shippingMethod === 'pickup' && customer.pickupLocation && customer.pickupTime)
        );
    const blocker = describeCheckoutBlocker({
        catalogue,
        cartNeedsAction: intersectionEmpty || unavailableItems.length > 0 || needsEdit.length > 0,
        formComplete: Boolean(isValid),
    });

    // 訂單已成立，瀏覽器離開本站前還會停留幾秒。付款頁沒有開起來時，若購物車裡還有其他商品，讓客人可以繼續結帳
    if (redirecting && (cart.length === 0 || !redirecting.stalled)) return <PaymentRedirecting {...redirecting} />;

    // If cart is empty
    if (cart.length === 0) {
        return (
            <div className="container mx-auto px-4 py-20 max-w-4xl text-center">
                <PendingPaymentNotice className="mx-auto mb-10 max-w-xl" />
                <div className="mb-6">
                    <span className="text-6xl">🛒</span>
                </div>
                <h2 className="text-2xl font-bold text-bcs-black mb-4">購物車是空的</h2>
                <p className="text-bcs-muted mb-8">看起來您還沒有選購任何商品。</p>
                <Link to="/store/products">
                    <Button>前往逛逛</Button>
                </Link>
            </div>
        );
    }

    return (
        <div className="container mx-auto px-4 py-8 max-w-4xl space-y-8">
            <Link to="/store/products" className="inline-flex items-center gap-2 text-store-500 hover:text-store-700 transition-colors">
                <ArrowLeft size={20} />
                繼續購物
            </Link>

            <h1 className="text-3xl font-serif font-bold text-bcs-black border-b border-bcs-border pb-4">
                結帳
            </h1>

            <PendingPaymentNotice />

            {priceChanged && (
                <div role="note" className="bg-blue-50 border border-blue-200 p-3 rounded-lg text-sm text-blue-800">
                    購物車內有商品的售價在您加入之後有調整，以下已更新為目前的售價。
                </div>
            )}
            {unavailableItems.length > 0 && (
                <div role="alert" className="bg-red-50 border border-red-200 p-3 rounded-lg text-sm text-red-700">
                    ⚠️ 「{unavailableItems.map(item => item.productName).join('」、「')}」已經下架，請從購物車移除後再結帳。
                </div>
            )}

            {needsEdit.map(entry => (
                <div key={entry.item._id} role="alert" className="flex items-start justify-between gap-3 bg-red-50 border border-red-200 p-3 rounded-lg text-sm text-red-700">
                    <span>⚠️ {describeNeedsEdit(entry)}</span>
                    <Button size="sm" variant="outline" className="shrink-0" onClick={() => setEditingItem(entry.item)}>重新選擇</Button>
                </div>
            ))}

            {/* Free Shipping Progress（依當前選擇物流的門檻） */}
            {showFreeShippingProgress && !isFreeShipping && itemsTotal > 0 && (
                <div className="bg-orange-50 border border-orange-200 p-3 rounded-lg flex items-center justify-between text-sm text-orange-800">
                    <span>
                        目前運送方式（{customer.shippingMethod === 'tcat' ? '黑貓宅配'
                            : customer.shippingMethod === 'post' ? '中華郵政'
                            : customer.shippingMethod === 'pickup' ? '自取'
                            : '超商店到店'}）滿 <span className="font-bold text-orange-600">${freeShippingThreshold}</span> 免運，再買 <span className="font-bold text-orange-600">${remainingForFreeShipping}</span> 即享！
                    </span>
                    <span className="text-xs bg-orange-200 px-2 py-1 rounded-full shrink-0 ml-2">差一點點</span>
                </div>
            )}
            {isFreeShipping && itemsTotal > 0 && (
                <div className="bg-green-50 border border-green-200 p-3 rounded-lg flex items-center justify-center gap-2 text-sm text-green-800">
                    <span className="bg-green-100 p-1 rounded-full">🎉</span>
                    <span className="font-bold">{MESSAGES.CART.FREE_SHIPPING_QUALIFIED}</span>
                </div>
            )}

            {intersectionEmpty && (
                <div className="bg-red-50 border border-red-200 p-3 rounded-lg text-sm text-red-700">
                    ⚠️ 購物車內的商品沒有共同可用的運送方式，無法一起寄送。請先移除其中一項商品，或透過官方 LINE 與我們聯繫，由我們為您安排。
                </div>
            )}

            <div className="bg-white p-6 rounded-lg shadow-sm border border-bcs-border">
                <h3 className="text-lg font-serif font-bold text-bcs-black mb-4">
                    商品清單
                </h3>
                {/* 
                  OrderList expects 'getLabel'. 
                  Since we are now multi-product, 'OrderList' might need update or we pass a smart getLabel.
                  We will leave getLabel prop empty or handle it in App.jsx. 
                */}
                <OrderList
                    items={cart}
                    products={products}
                    onEdit={setEditingItem}
                    onDelete={onDelete}
                // getLabel passed from App or handled inside
                />
                <div className="mt-6 pt-4 border-t border-bcs-border flex justify-between items-center text-lg font-bold text-bcs-black">
                    <span>商品小計</span>
                    <span>{formatCurrency(itemsTotal)}</span>
                </div>
            </div>

            <CustomerInfo
                data={customer}
                onChange={onCustomerChange}
                totalQuantity={totalQuantity}
                proofItems={proofItems}
                products={products}
                pendingStore={pendingStore}
                onConsumePendingStore={consumePendingStore}
                onClearStore={clearStore}
                shippingMethods={shippingMethods}
                allowedShippingIds={allowedShippingIds}
                itemsTotal={itemsTotal}
            />

            {/* Coupon Section */}
            <div className="bg-white p-6 rounded-lg shadow-sm border border-bcs-border">
                <h3 className="text-lg font-serif font-bold text-bcs-black mb-4">
                    優惠代碼
                </h3>

                {couponStatus ? (
                    <div className={`flex justify-between items-center border p-3 rounded ${couponStatus.applied ? 'bg-green-50 border-green-200 text-green-800' : 'bg-yellow-50 border-yellow-200 text-yellow-900'}`}>
                        <div className="flex items-center gap-2">
                            <span className={`font-bold px-2 py-0.5 rounded text-xs ${couponStatus.applied ? 'bg-green-200' : 'bg-yellow-200'}`}>
                                {appliedCoupon.code}
                            </span>
                            <span className="text-sm">{couponStatus.text}</span>
                        </div>
                        <Button size="sm" variant="ghost" onClick={handleRemoveCoupon} aria-label="移除優惠碼" className="text-red-500 hover:text-red-700 h-8 w-8 p-0">
                            <X size={18} />
                        </Button>
                    </div>
                ) : (
                    <div className="flex gap-2 items-start">
                        <div className="flex-1">
                            <Input
                                placeholder="請輸入優惠碼"
                                value={couponCode}
                                onChange={(e) => setCouponCode(e.target.value)}
                                disabled={isValidatingCoupon}
                                error={couponError}
                            />
                        </div>
                        <Button
                            onClick={handleApplyCoupon}
                            disabled={!couponCode || isValidatingCoupon}
                            variant="outline"
                            className="bg-store-50 hover:bg-store-100"
                        >
                            {isValidatingCoupon ? <Loader2 className="animate-spin w-4 h-4" /> : '套用'}
                        </Button>
                    </div>
                )}
            </div>

            <PaymentMethodSelector
                options={paymentOptions}
                note={paymentNote}
                selected={paymentMethod}
                onSelect={setPreferredMethod}
            />

            <div className="bg-store-50 p-6 rounded-lg border border-bcs-border">
                <div className="flex justify-between mb-2 text-bcs-muted">
                    <span>商品總計</span>
                    <span>{formatCurrency(itemsTotal)}</span>
                </div>

                {/* Discount Line Item */}
                {summary.discount > 0 && (
                    <div className="flex justify-between mb-2 text-green-600 font-bold">
                        <span>優惠折抵 ({appliedCoupon.code})</span>
                        <span>-{formatCurrency(summary.discount)}</span>
                    </div>
                )}

                <div className="flex justify-between mb-4 text-bcs-muted">
                    <span>運費 ({(
                        shippingMethod?.name
                        ?? { store: '超商店到店', tcat: '黑貓宅配', post: '中華郵政', pickup: '自取' }[customer.shippingMethod]
                        ?? ''
                    )})</span>
                    <span className={summary.freeShippingReason ? 'text-red-500 font-bold' : ''}>
                        {!shippingMethod ? '載入中…' : summary.freeShippingReason ? '免運' : formatCurrency(summary.shipping)}
                    </span>
                </div>
                <div className="border-t border-bcs-border pt-4 flex justify-between text-xl font-bold text-bcs-black">
                    <span>結帳總金額</span>
                    <span>{formatCurrency(summary.total)}</span>
                </div>

                {/* Estimated Date */}
                <div className="mt-4 pt-4 border-t border-bcs-border text-sm text-bcs-black">
                    <div className="flex justify-between">
                        <span>預計出貨/取貨日期</span>
                        <span className="font-bold">
                            {customer.shippingMethod === 'pickup' && customer.pickupDate
                                ? customer.pickupDate
                                : (() => {
                                    const leadDays = calculateLeadDays(totalQuantity);
                                    const estDate = getEstimatedShipDate(leadDays);
                                    return `${estDate} (約 ${leadDays} 個工作天)`;
                                })()
                            }
                        </span>
                    </div>
                </div>
            </div>

            <Button
                size="lg"
                className="w-full text-lg py-6 shadow-md"
                onClick={() => onSubmit({ coupon: appliedCoupon, paymentMethod })}
                disabled={blocker !== null || isSubmitting}
            >
                {isSubmitting ? '處理中...' : (
                    <span className="flex items-center gap-2">
                        <Send size={20} />
                        {submitLabel(paymentMethod)}
                    </span>
                )}
            </Button>

            <p className="text-center text-xs text-bcs-muted leading-relaxed">
                送出訂單即表示您已閱讀並同意
                <Link to="/terms" className="text-store-500 hover:text-store-700 underline mx-1">服務條款</Link>
                與
                <Link to="/returns" className="text-store-500 hover:text-store-700 underline mx-1">退換貨政策</Link>
                。客製化商品依法不適用 7 日鑑賞期，請於下單前確認規格。
            </p>

            {blocker && (
                <p role="status" className="text-center text-sm text-red-500">
                    {blocker}
                </p>
            )}

            {/* Edit Modal */}
            {editingItem && products.some(p => p.id === editingItem.productId) && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm animate-in fade-in duration-200">
                    <div className="relative w-full max-w-2xl max-h-[90vh] overflow-y-auto bg-white rounded-xl shadow-2xl animate-in zoom-in-95 duration-200">
                        <div className="absolute top-4 right-4 z-10">
                            <Button variant="ghost" size="sm" onClick={() => setEditingItem(null)} className="h-8 w-8 p-0 rounded-full bg-white/80 hover:bg-store-100">
                                <X size={20} />
                            </Button>
                        </div>
                        <div className="p-1">
                            <ProductForm
                                product={products.find(p => p.id === editingItem.productId)}
                                initialData={editingItem}
                                onAddToCart={(updatedItem) => {
                                    onUpdateItem(updatedItem);
                                    setEditingItem(null);
                                }}
                                onCancelEdit={() => setEditingItem(null)}
                            />
                        </div>
                    </div>
                </div>
            )}
        </div >
    );
}
