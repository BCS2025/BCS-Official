import { useState, useEffect, useMemo, lazy, Suspense } from 'react';
import { Routes, Route, Navigate, useNavigate, useLocation } from 'react-router-dom';
import { ChevronUp } from 'lucide-react';
import { refreshCart } from './lib/checkoutFlow';
import { fetchProducts } from './lib/productService';
import { fetchActiveShippingMethods, getAllowedShippingMethodIds } from './lib/shippingService';
import { useCart } from './hooks/useCart';
import { useOrderSubmit } from './hooks/useOrderSubmit';
import { useGA4PageView } from './hooks/useAnalytics';
import { usePrivateRouteRobots } from './hooks/usePageMeta';
import Navbar from './components/Navbar';
import ProductGallery from './components/ProductGallery';
import ProductDetail from './components/ProductDetail';
import Cart from './components/Cart';
import ThankYouPage from './components/ThankYouPage';
// 付款結果頁 / 物流追蹤 / 後台頁面改為動態載入（見下方 lazy 區塊）
import Home from './pages/Home';
import AboutUs from './pages/AboutUs';
import Store from './pages/Store';
import Forge from './pages/Forge';
import Terms from './pages/Terms';
import Returns from './pages/Returns';
import Footer from './components/Footer';
import MakerWorld from './pages/MakerWorld';
import CourseDetail from './pages/CourseDetail';
import InquiryWidget from './components/InquiryWidget';
// （後台頁面 lazy 載入，見下方）

// 非預渲染、訪客較少觸及的頁面 → 動態載入，縮小公開頁初始 bundle
const PaymentConfirmPage = lazy(() => import('./pages/PaymentConfirmPage'));
const PaymentCancelPage = lazy(() => import('./pages/PaymentCancelPage'));
const CardPaymentResultPage = lazy(() => import('./pages/CardPaymentResultPage'));
const TrackOrderPage = lazy(() => import('./pages/TrackOrderPage'));

// 後台（/admin/*）：一般訪客永遠不會載入，獨立成 chunk
const AdminLayout = lazy(() => import('./components/admin/AdminLayout').then(m => ({ default: m.AdminLayout })));
const AdminOrders = lazy(() => import('./pages/admin/AdminOrders').then(m => ({ default: m.AdminOrders })));
const AdminProducts = lazy(() => import('./pages/admin/AdminProducts').then(m => ({ default: m.AdminProducts })));
const AdminCoupons = lazy(() => import('./pages/admin/AdminCoupons').then(m => ({ default: m.AdminCoupons })));
const AdminInventory = lazy(() => import('./pages/admin/AdminInventory').then(m => ({ default: m.AdminInventory })));
const AdminQuoteMaterials = lazy(() => import('./pages/admin/AdminQuoteMaterials').then(m => ({ default: m.AdminQuoteMaterials })));
const AdminLogin = lazy(() => import('./pages/admin/AdminLogin').then(m => ({ default: m.AdminLogin })));
const AdminCourses = lazy(() => import('./pages/admin/AdminCourses').then(m => ({ default: m.AdminCourses })));
const AdminLocations = lazy(() => import('./pages/admin/AdminLocations').then(m => ({ default: m.AdminLocations })));
const AdminRegistrations = lazy(() => import('./pages/admin/AdminRegistrations').then(m => ({ default: m.AdminRegistrations })));
const AdminForgePortfolio = lazy(() => import('./pages/admin/AdminForgePortfolio').then(m => ({ default: m.AdminForgePortfolio })));
const AdminNotificationFailures = lazy(() => import('./pages/admin/AdminNotificationFailures').then(m => ({ default: m.AdminNotificationFailures })));
const AdminPublish = lazy(() => import('./pages/admin/AdminPublish').then(m => ({ default: m.AdminPublish })));
const AdminShippingSettings = lazy(() => import('./pages/admin/AdminShippingSettings').then(m => ({ default: m.AdminShippingSettings })));

function App() {
    const navigate = useNavigate();
    const location = useLocation();
    const isAdminPage = location.pathname.startsWith('/admin');
    // Reserve space while public catalogue and course data load.
    const stableContentFrame = /^\/(?:store\/products|store\/product\/[^/]+|makerworld\/[^/]+)\/?$/.test(location.pathname);
    useGA4PageView();
    usePrivateRouteRobots();
    const [products, setProducts] = useState([]);
    const [isLoading, setIsLoading] = useState(true);
    const [productsError, setProductsError] = useState(false);
    const [customer, setCustomer] = useState({
        name: '',
        phone: '',
        email: '',
        address: '',
        shippingMethod: 'store',
        // 綠界 C2C 賣貨便（線上選店後自動帶入）
        cvsStoreId: '',
        cvsStoreName: '',
        cvsStoreAddress: '',
        cvsStoreBrand: '',
        // 黑貓 / 郵政
        zipCode: '',
        city: '',
        district: '',
        // 自取
        pickupLocation: '',
        pickupDate: '',
        pickupTime: '',
        // 不在此預設 needProof：由 CustomerInfo 依購物車內容動態決定
    });
    const [shippingMethods, setShippingMethods] = useState([]);

    const [showScrollTop, setShowScrollTop] = useState(false);

    useEffect(() => {
        const handleScroll = () => setShowScrollTop(window.scrollY > 500);
        window.addEventListener('scroll', handleScroll, { passive: true });
        return () => window.removeEventListener('scroll', handleScroll);
    }, []);

    const { cart, setCart, handleAddToCart, handleDeleteItem } = useCart();
    const { submitOrder, isSubmitting, redirecting, successData, clearSuccessData } = useOrderSubmit();

    useEffect(() => {
        let cancelled = false;
        async function loadProducts() {
            try {
                const data = await fetchProducts({ throwOnError: true });
                if (!cancelled) setProducts(data);
            } catch (error) {
                console.error('Failed to load products:', error);
                if (!cancelled) setProductsError(true);
            } finally {
                if (!cancelled) setIsLoading(false);
            }
        }
        async function loadShipping() {
            try {
                const methods = await fetchActiveShippingMethods();
                if (!cancelled) setShippingMethods(methods);
            } catch (error) {
                console.error('Failed to load shipping methods:', error);
            }
        }
        loadProducts();
        loadShipping();
        return () => { cancelled = true; };
    }, []);

    // 購物車存在客人的瀏覽器裡，售價可能已經調整：結帳一律使用以目前售價重新計價的內容
    const { items: checkoutCart, priceChanged, unavailable, needsEdit } = useMemo(
        () => refreshCart(cart, products),
        [cart, products]
    );

    // 沒有商品資料就無法確認目前的售價，不可以結帳
    const catalogue = isLoading ? 'loading' : (productsError || products.length === 0 ? 'failed' : 'ready');

    // 依購物車內所有商品的 allowedShippingMethods 取交集；cart 為空回傳 null（不限制）
    const allowedShippingIds = useMemo(
        () => getAllowedShippingMethodIds(checkoutCart, products),
        [checkoutCart, products]
    );

    // 目前選擇的運送方式（運費、免運門檻都由它決定）
    const currentMethod = shippingMethods.find(m => m.id === customer.shippingMethod) || null;

    // 目前選的運送方式若已停用、或不適用於購物車內的商品，自動切到第一個可用的選項
    useEffect(() => {
        const usable = shippingMethods.filter(m => !allowedShippingIds || allowedShippingIds.includes(m.id));
        if (usable.length === 0 || usable.some(m => m.id === customer.shippingMethod)) return;
        setCustomer(prev => ({ ...prev, shippingMethod: usable[0].id }));
    }, [allowedShippingIds, shippingMethods, customer.shippingMethod]);

    const handleCustomerChange = (field, value) => {
        setCustomer(prev => ({ ...prev, [field]: value }));
    };

    const handleSubmit = ({ paymentMethod, coupon }) => {
        const orderedIds = new Set(checkoutCart.map(item => item._id));
        submitOrder({
            cart: checkoutCart,
            customer,
            products,
            shippingMethod: currentMethod,
            coupon,
            paymentMethod,
            onSuccess: () => {
                // 只移除這次訂購的品項：訂單處理中的幾秒內，客人可能又加入了別的商品
                setCart(current => current.filter(item => !orderedIds.has(item._id)));
                setCustomer(prev => ({
                    ...prev,
                    name: '',
                    phone: '',
                    email: '',
                    address: '',
                    cvsStoreId: '',
                    cvsStoreName: '',
                    cvsStoreAddress: '',
                    cvsStoreBrand: '',
                    zipCode: '',
                    pickupLocation: '',
                    pickupTime: '',
                    pickupDate: '',
                    needProof: undefined, // 下一張訂單重新選擇是否需要對稿
                }));
                try { sessionStorage.removeItem('bcs_cvs_store'); } catch { /* noop */ }
            },
        });
    };

    return (
        <div className="min-h-screen bg-white font-sans flex flex-col">
            <Navbar cartCount={cart.length} />

            <div className={stableContentFrame ? 'flex-1 min-h-screen' : 'flex-1'}>
            <Suspense fallback={<div className="flex items-center justify-center py-32 text-bcs-muted">載入中…</div>}>
            <Routes>
                {/* 品牌首頁 */}
                <Route path="/" element={<Home />} />

                {/* 販創所（/store/*） */}
                <Route path="/store" element={<Store />} />
                <Route path="/store/products" element={<ProductGallery products={products} isLoading={isLoading} loadError={productsError} shippingMethods={shippingMethods} />} />
                <Route path="/store/product/:id" element={
                    <ProductDetail
                        products={products}
                        isLoading={isLoading}
                        loadError={productsError}
                        cart={cart}
                        onAddToCart={(item) => handleAddToCart(item, products)}
                    />
                } />
                <Route path="/store/cart" element={
                    <Cart
                        cart={checkoutCart}
                        products={products}
                        catalogue={catalogue}
                        customer={customer}
                        onUpdateItem={(item) => handleAddToCart(item, products)}
                        onDelete={handleDeleteItem}
                        onCustomerChange={handleCustomerChange}
                        onSubmit={handleSubmit}
                        isSubmitting={isSubmitting}
                        redirecting={redirecting}
                        priceChanged={priceChanged}
                        unavailableItems={unavailable}
                        needsEdit={needsEdit}
                        shippingMethod={currentMethod}
                        shippingMethods={shippingMethods}
                        allowedShippingIds={allowedShippingIds}
                    />
                } />
                <Route path="/store/thank-you" element={
                    successData ? (
                        <ThankYouPage
                            orderId={successData.orderId}
                            receipt={successData.receipt}
                            needProof={successData.needProof}
                            estimatedDate={successData.estimatedDate}
                            totalAmount={successData.totalAmount}
                            paymentMethod={successData.paymentMethod}
                            paymentError={successData.paymentError}
                            hasLateUpload={successData.hasLateUpload}
                            onHome={() => {
                                clearSuccessData();
                                navigate('/');
                            }}
                        />
                    ) : (
                        <Navigate to="/store/products" replace />
                    )
                } />

                {/* LINE Pay 付款結果頁 */}
                <Route path="/store/payment/confirm" element={<PaymentConfirmPage />} />
                <Route path="/store/payment/cancel" element={<PaymentCancelPage />} />

                {/* 信用卡（綠界）付款結果頁：從綠界付款頁返回時顯示，也可在此重新付款 */}
                <Route path="/store/payment/result" element={<CardPaymentResultPage />} />

                {/* 物流追蹤（從通知信件連結進入） */}
                <Route path="/store/track" element={<TrackOrderPage />} />

                {/* 舊路由向後相容重定向 */}
                <Route path="/product/:id" element={<Navigate to="/store/products" replace />} />
                <Route path="/cart" element={<Navigate to="/store/cart" replace />} />
                <Route path="/thank-you" element={<Navigate to="/store/products" replace />} />

                {/* 關於我們 */}
                <Route path="/about" element={<AboutUs />} />

                {/* 法律頁面 */}
                <Route path="/terms" element={<Terms />} />
                <Route path="/returns" element={<Returns />} />

                {/* 鍛造工坊 */}
                <Route path="/forge" element={<Forge />} />
                <Route path="/quote" element={<Navigate to="/forge" replace />} />

                {/* 創客世界 */}
                <Route path="/makerworld" element={<MakerWorld />} />
                <Route path="/makerworld/:courseId" element={<CourseDetail />} />

                {/* Admin Routes */}
                <Route path="/admin" element={<AdminLayout />}>
                    <Route index element={
                        <div className="text-xl font-bold text-gray-400 mt-10 ml-4">請選擇左側功能選單</div>
                    } />
                    <Route path="orders" element={<AdminOrders />} />
                    <Route path="products" element={<AdminProducts />} />
                    <Route path="coupons" element={<AdminCoupons />} />
                    <Route path="inventory" element={<AdminInventory />} />
                    <Route path="quote-materials" element={<AdminQuoteMaterials />} />
                    <Route path="courses" element={<AdminCourses />} />
                    <Route path="locations" element={<AdminLocations />} />
                    <Route path="registrations" element={<AdminRegistrations />} />
                    <Route path="forge-portfolio" element={<AdminForgePortfolio />} />
                    <Route path="notification-failures" element={<AdminNotificationFailures />} />
                    <Route path="shipping" element={<AdminShippingSettings />} />
                    <Route path="publish" element={<AdminPublish />} />
                </Route>
                <Route path="/admin/login" element={<AdminLogin />} />
            </Routes>
            </Suspense>
            </div>
            {!isAdminPage && <Footer />}

            {/* 回到頂部按鈕（避開右下浮動客服按鈕） */}
            {!isAdminPage && showScrollTop && (
                <button
                    onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
                    className="fixed bottom-24 right-6 z-40 w-11 h-11 bg-bcs-black text-white rounded-full flex items-center justify-center shadow-lg hover:bg-neutral-700 transition-all duration-200 hover:scale-110"
                    aria-label="回到頂部"
                >
                    <ChevronUp size={20} />
                </button>
            )}

            {/* 客服詢問 Widget（admin 後台不顯示） */}
            {!isAdminPage && <InquiryWidget products={products} />}
        </div>
    );
}


export default App;
