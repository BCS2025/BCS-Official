import { useState, useEffect } from 'react';
import { supabase } from '../../lib/supabaseClient';
import { Button } from '../../components/ui/Button';
import { OrderNotesEditor } from '../../components/admin/OrderNotesEditor';
import { OrderPaymentPanel } from '../../components/admin/OrderPaymentPanel';
import { Eye, X, Archive, RefreshCw, Trash2, Undo2, Printer, Truck } from 'lucide-react';
import {
    changeOrderStatus,
    deleteOrders,
    fetchOrder,
    fetchOrders as fetchOrdersById,
    fetchProductNames,
    getAdminAccessToken,
} from '../../lib/adminOrderActions';
import {
    MAX_ITEMS_SHOWN,
    ORDER_STATUS_LABELS,
    adminActionErrorMessage,
    batchDeleteConfirmText,
    checkLinePayRefundInput,
    describeCustomer,
    describeItem,
    itemsNotice,
    linePayRefundErrorText,
    logisticsBrandLabel,
    moneyText,
    orderBreakdown,
    paymentBadge,
    safeItems,
    statusChangeConfirmText,
    storageOrigins,
    willCreateLogistics,
} from '../../lib/adminOrderView';
import { refundLinePay } from '../../lib/paymentService';

// 訂單內容是訪客寫入的：只有指向本站上傳空間的連結與圖片才可以點、才會載入
const TRUSTED_ORIGINS = storageOrigins(import.meta.env.VITE_SUPABASE_URL);

const PAYMENT_BADGE_TONES = {
    neutral: 'bg-gray-100 text-gray-700',
    waiting: 'bg-yellow-100 text-yellow-800',
    success: 'bg-green-100 text-green-800',
    danger: 'bg-red-100 text-red-800',
    muted: 'bg-gray-100 text-gray-500',
};

function PaymentBadge({ order }) {
    const badge = paymentBadge(order);
    return (
        <div className="mt-1 flex flex-wrap gap-1 text-[11px] font-medium">
            <span className={`rounded px-1.5 py-0.5 ${PAYMENT_BADGE_TONES[badge.tone]}`}>{badge.text}</span>
            {badge.test && <span className="rounded bg-yellow-200 px-1.5 py-0.5 font-bold text-yellow-900">測試交易</span>}
        </div>
    );
}

function CustomerInfoPanel({ order }) {
    const customer = describeCustomer(order);
    return (
        <div className="p-4 bg-gray-50 rounded-lg border border-gray-100">
            <h4 className="font-bold text-gray-700 mb-2 flex items-center gap-2">👤 客戶資訊</h4>
            <div className="grid grid-cols-2 gap-4 text-sm">
                <p><span className="text-gray-500">姓名:</span> {customer.name}</p>
                <p><span className="text-gray-500">電話:</span> {customer.phone}</p>
                <p className="break-all"><span className="text-gray-500">Email:</span> {customer.email}</p>
                <p><span className="text-gray-500">寄送:</span> {customer.shippingLabel}</p>
                {customer.shippingMethod === 'pickup' && customer.pickupLocation && (
                    <p className="col-span-2 border-t border-gray-200 pt-2 mt-1">
                        <span className="text-gray-500">自取門市:</span> {customer.pickupLocation}
                        {(customer.pickupDate || customer.pickupTime) && `（${`${customer.pickupDate} ${customer.pickupTime}`.trim()}）`}
                    </p>
                )}
                {customer.address && (
                    <p className="col-span-2 border-t border-gray-200 pt-2 mt-1">
                        <span className="text-gray-500">地址:</span> {customer.zipCode} {customer.address}
                    </p>
                )}
                {customer.proofText && (
                    <p className="col-span-2 border-t border-gray-200 pt-2 mt-1">
                        <span className="text-gray-500">對稿:</span> <span className="font-bold">{customer.proofText}</span>
                    </p>
                )}
            </div>
        </div>
    );
}

function OrderItem({ item }) {
    return (
        <div className="flex gap-4 p-3 border border-gray-200 rounded-lg hover:border-blue-300">
            {item.imageUrl && (
                <div className="w-16 h-16 rounded overflow-hidden flex-shrink-0 border border-gray-100">
                    <img src={item.imageUrl} alt={item.name} className="w-full h-full object-cover" />
                </div>
            )}
            <div className="flex-1 min-w-0">
                <div className="flex justify-between">
                    <h5 className="font-bold text-gray-800">{item.name}</h5>
                    <span className="text-sm font-bold text-gray-600">x{item.quantityText}</span>
                </div>
                {item.actualName && (
                    <p className="mt-1 text-xs font-bold text-red-700">
                        實際計價的商品是「{item.actualName}」，和訂單上的品名不同。最近沒有改過商品名稱的話，請先核對再出貨。
                    </p>
                )}
                <div className="mt-1 flex flex-wrap gap-2">
                    {item.specs.map(spec => (
                        <span key={spec.key} className="text-xs bg-gray-100 px-2 py-0.5 rounded text-gray-600 break-all">
                            {spec.key}: {spec.value}
                        </span>
                    ))}
                    {item.hiddenSpecs > 0 && <span className="text-xs text-gray-400">（另有 {item.hiddenSpecs} 個欄位沒有列出）</span>}
                </div>
                {item.files.map((file, index) => (
                    <div key={index} className="mt-2 space-y-1">
                        {file.href ? (
                            <a href={file.href} target="_blank" rel="noopener noreferrer"
                               className="text-xs text-blue-600 underline inline-flex items-center gap-1 break-all">
                                下載檔案：{file.filename}
                                <span className="bg-gray-200 text-gray-700 text-[10px] px-1.5 py-0.5 rounded">{file.ext}</span>
                            </a>
                        ) : (
                            <p className="text-xs text-red-700 break-all">
                                檔案「{file.filename}」的連結不是本站的上傳空間，請勿開啟{file.blockedUrl && `：${file.blockedUrl}`}
                            </p>
                        )}
                        {file.previewUrl && (
                            <img src={file.previewUrl} alt={file.filename} className="max-w-[120px] max-h-[120px] mt-1 border rounded" />
                        )}
                    </div>
                ))}
                {item.proofFileLater && (
                    <div className="mt-2 inline-block bg-orange-100 text-orange-700 text-xs px-2 py-0.5 rounded">
                        ⚠️ 客戶選擇稍後上傳，待補件
                    </div>
                )}
            </div>
            <div className="text-right font-bold text-gray-700">{moneyText(item.total)}</div>
        </div>
    );
}

function OrderItems({ order, productNames }) {
    const items = safeItems(order).slice(0, MAX_ITEMS_SHOWN).map(item => describeItem(item, TRUSTED_ORIGINS, productNames));
    const notice = itemsNotice(order);
    return (
        <div>
            <h4 className="font-bold text-gray-700 mb-3 border-l-4 border-blue-500 pl-2">📦 訂購商品</h4>
            {notice && <p className="mb-3 rounded border border-red-200 bg-red-50 p-3 text-sm text-red-800">{notice}</p>}
            <div className="space-y-3">
                {items.map((item, index) => <OrderItem key={index} item={item} />)}
            </div>
        </div>
    );
}

function OrderTotals({ order }) {
    const { itemsTotal, discount, couponCode, shipping } = orderBreakdown(order);
    return (
        <div className="border-t border-gray-200 pt-4 flex flex-col items-end space-y-1">
            <p className="text-sm text-gray-500">商品小計: {moneyText(itemsTotal)}</p>
            {(discount > 0 || couponCode) && (
                <p className="text-sm text-gray-500">優惠折抵{couponCode && `（${couponCode}）`}: -{moneyText(discount)}</p>
            )}
            <p className="text-sm text-gray-500">運費: {shipping === null ? '訂單沒有記錄' : moneyText(shipping)}</p>
            <p className="text-xl font-bold text-gray-900 border-t border-gray-300 w-40 text-right pt-2 mt-2">
                {moneyText(order.total_amount)}
            </p>
        </div>
    );
}

export const AdminOrders = () => {
    const [orders, setOrders] = useState([]);
    const [isLoading, setIsLoading] = useState(true);
    const [loadError, setLoadError] = useState(null);
    const [productNames, setProductNames] = useState(null); // 用來核對訂單上的品名；讀不到就不核對
    const [detailId, setDetailId] = useState(null); // 正在看詳情的訂單
    const [viewMode, setViewMode] = useState('active'); // 'active' | 'archived'
    const [selectedOrderIds, setSelectedOrderIds] = useState([]);
    const [isRefunding, setIsRefunding] = useState(false);
    const [isPrintingLabel, setIsPrintingLabel] = useState(false);
    const [isRefreshingLogistics, setIsRefreshingLogistics] = useState(false);

    // Fetch Orders
    useEffect(() => {
        fetchOrders();
        fetchProductNames().then(setProductNames, error => console.error('Error fetching product names:', error));
    }, []);

    async function fetchOrders() {
        setIsLoading(true);
        try {
            const { data, error } = await supabase
                .from('orders')
                .select('*')
                .order('created_at', { ascending: false });

            if (error) throw error;
            setOrders(data);
            setLoadError(null);
        } catch (error) {
            console.error('Error fetching orders:', error);
            setLoadError(adminActionErrorMessage(error, '讀取失敗，請稍後再試。'));
        } finally {
            setIsLoading(false);
        }
    }

    /** 把畫面上的那張訂單換成資料庫的最新內容（latest 為 null 代表已被刪除） */
    const applyOrder = (id, latest) => {
        setOrders(prev => (latest ? prev.map(o => (o.id === id ? latest : o)) : prev.filter(o => o.id !== id)));
    };

    /** 重新讀取一張訂單並更新畫面，回傳最新內容；讀不到時回傳 null */
    const reloadOrder = async (id) => {
        try {
            const latest = await fetchOrder(id);
            applyOrder(id, latest);
            return latest;
        } catch (error) {
            console.error('Error reloading order:', error);
            alert('無法讀取這張訂單的最新內容，畫面可能不是最新的。請關閉詳情、按「重整列表」後再繼續操作。');
            return null;
        }
    };

    const updateOrderStatus = async (order, newStatus) => {
        if (!confirm(statusChangeConfirmText(order, newStatus))) return;

        let result;
        try {
            result = await changeOrderStatus(order, newStatus);
        } catch (error) {
            console.error('Error updating status:', error);
            alert(`更新失敗：${adminActionErrorMessage(error)}`);
            return;
        }
        applyOrder(order.id, result.order);
        if (!result.updated) {
            alert(result.order
                ? '這張訂單在您開啟頁面之後已經被更新（例如客人剛完成付款），所以這次沒有更改。\n\n畫面已換成最新內容，請確認後再操作一次。'
                : '這張訂單已經被刪除。');
            return;
        }

        // 確認入帳時向綠界建立物流單（自取、已建單的不會）。失敗只跳訊息，不影響狀態更新。
        if (newStatus === 'paid' && willCreateLogistics(result.order)) await createLogistics(result.order);
    };

    const createLogistics = async (order) => {
        try {
            const accessToken = await getAdminAccessToken();
            const res = await fetch('/api/logistics/create-order', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${accessToken}`,
                },
                body: JSON.stringify({ orderId: order.order_id }),
            });
            const json = await res.json().catch(() => ({}));
            if (!res.ok) throw Object.assign(new Error(json.error || `綠界建單失敗（${res.status}）`), { status: res.status });
        } catch (err) {
            console.error('auto create logistics failed:', err);
            alert(`訂單已改為「已付款」，但物流單沒有建立成功：${adminActionErrorMessage(err)}\n\n`
                + '請先到綠界物流後台確認這張訂單「沒有」託運單，再重試：把狀態改回「待付款」，然後重新改為「已付款」。');
        }
        await reloadOrder(order.id);
    };

    // Status Helper
    const styles = {
        pending: 'bg-yellow-100 text-yellow-800 border-yellow-200',
        paid: 'bg-blue-100 text-blue-800 border-blue-200',
        shipped: 'bg-purple-100 text-purple-800 border-purple-200',
        completed: 'bg-green-100 text-green-800 border-green-200',
        cancelled: 'bg-gray-100 text-gray-800 border-gray-200'
    };

    if (isLoading) return <div className="p-8 text-center text-gray-500">載入中...</div>;

    const selectedOrder = orders.find(o => o.id === detailId) || null;
    const filteredOrders = orders.filter(o => 
        viewMode === 'archived' ? o.is_archived === true : o.is_archived !== true
    );

    const toggleSelectAll = () => {
        if (selectedOrderIds.length === filteredOrders.length) {
            setSelectedOrderIds([]);
        } else {
            setSelectedOrderIds(filteredOrders.map(o => o.id));
        }
    };

    const toggleSelect = (id) => {
        setSelectedOrderIds(prev => 
            prev.includes(id) ? prev.filter(v => v !== id) : [...prev, id]
        );
    };

    /** 移至垃圾桶／還原 */
    const handleBatchArchive = async (isArchived) => {
        if (selectedOrderIds.length === 0) return;
        if (!confirm(`確定要將這 ${selectedOrderIds.length} 筆訂單${isArchived ? '移至垃圾桶' : '還原'}嗎？`)) return;

        setIsLoading(true);
        try {
            const { error } = await supabase.from('orders').update({ is_archived: isArchived }).in('id', selectedOrderIds);
            if (error) throw error;
            setSelectedOrderIds([]);
            await fetchOrders();
            // Don't alert here to keep flow fast, just let UI reflex the removal
        } catch (error) {
            console.error('Batch archive failed:', error);
            alert(`批次操作失敗：${adminActionErrorMessage(error)}`);
            setIsLoading(false);
        }
    };

    /** 永久刪除：先讀取最新內容再請店主確認，確認之後付款狀態又改變的訂單不刪除 */
    const handleBatchDelete = async () => {
        if (selectedOrderIds.length === 0) return;
        try {
            const latest = await fetchOrdersById(selectedOrderIds);
            if (latest.length > 0) {
                if (!confirm(batchDeleteConfirmText(latest))) return;
                const kept = await deleteOrders(latest);
                if (kept.length > 0) {
                    alert(`有 ${kept.length} 筆訂單沒有刪除（${kept.slice(0, 5).map(order => order.order_id).join('、')}）：`
                        + '付款狀態在您確認的期間改變了、訂單已經還原，或目前的帳號沒有刪除權限。請查看訂單內容後再決定。');
                }
            }
            setSelectedOrderIds([]);
        } catch (error) {
            console.error('Batch delete failed:', error);
            alert(`刪除沒有完成：${adminActionErrorMessage(error)}`);
        }
        await fetchOrders();
    };

    const handleRefund = async (order) => {
        if (order.payment_method !== 'line_pay') return;
        if (order.payment_status !== 'paid') {
            alert('此訂單不在「已付款」狀態，無法退款。');
            return;
        }

        const input = prompt(
            `確定要對訂單 ${order.order_id} 執行 LINE Pay 退款嗎？\n\n` +
            `原訂單金額：${moneyText(order.total_amount)}\n` +
            `留空 = 全額退款；或輸入要退款的金額（部分退款）：`,
            String(order.total_amount)
        );
        if (input === null) return;

        const request = checkLinePayRefundInput(order, input);
        if (!request.ok) {
            alert(request.error);
            return;
        }
        if (!confirm(`即將執行退款 ${moneyText(request.displayAmount)}，確定嗎？\n\n`
            + '此動作會呼叫 LINE Pay，把款項退還給客人，無法撤銷。部分退款之後若要再退其餘款項，只能到 LINE Pay 商家後台操作。')) {
            return;
        }

        setIsRefunding(true);
        try {
            const result = await refundLinePay({
                orderId: order.order_id,
                rowId: order.id,
                refundAmount: request.refundAmount,
                accessToken: await getAdminAccessToken(),
            });
            alert(result.alreadyRefunded
                ? result.message
                : `退款成功（${result.isFull ? '全額' : '部分'} ${moneyText(result.refundAmount)}）`);
        } catch (err) {
            console.error('Refund failed:', err);
            alert(linePayRefundErrorText(err));
        }
        // 不論成功與否都重新讀取：結果不明時，伺服器可能已經先把訂單標記為退款
        await reloadOrder(order.id);
        setIsRefunding(false);
    };

    const handlePrintLabel = async (order) => {
        if (!order?.logistics_id) {
            alert('此訂單尚未建立綠界物流單，無法列印託運單。');
            return;
        }
        setIsPrintingLabel(true);
        let blobUrl = null;
        try {
            const accessToken = await getAdminAccessToken();
            const res = await fetch('/api/logistics/print-document', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${accessToken}`,
                },
                body: JSON.stringify({ orderId: order.order_id }),
            });
            if (!res.ok) {
                const text = await res.text().catch(() => '');
                throw new Error(text || `列印請求失敗 (${res.status})`);
            }
            const html = await res.text();
            const blob = new Blob([html], { type: 'text/html' });
            blobUrl = URL.createObjectURL(blob);
            const win = window.open(blobUrl, '_blank', 'width=900,height=700');
            if (!win) {
                throw new Error('無法開啟新視窗，請在瀏覽器允許彈出視窗。');
            }
            setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
        } catch (err) {
            if (blobUrl) URL.revokeObjectURL(blobUrl);
            console.error('print label failed:', err);
            alert('列印失敗：' + err.message);
        } finally {
            setIsPrintingLabel(false);
        }
    };

    const handleRefreshLogistics = async (order) => {
        if (!order?.logistics_id) {
            alert('此訂單尚未建立綠界物流單。');
            return;
        }
        setIsRefreshingLogistics(true);
        try {
            const url = `/api/logistics/query-status?orderId=${encodeURIComponent(order.order_id)}&refresh=true`;
            const res = await fetch(url);
            const json = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(json.error || `查詢失敗 (${res.status})`);
            const fresh = json.order || {};
            const patch = {
                logistics_status: fresh.logistics_status,
                logistics_status_at: fresh.logistics_status_at,
                logistics_message: fresh.logistics_message,
            };
            setOrders(prev => prev.map(o => o.id === order.id ? { ...o, ...patch } : o));
        } catch (err) {
            console.error('refresh logistics failed:', err);
            alert('刷新失敗：' + err.message);
        } finally {
            setIsRefreshingLogistics(false);
        }
    };

    return (
        <div className="space-y-6">
            <div className="flex justify-between items-center">
                <h1 className="text-2xl font-bold text-gray-800">訂單管理 (Orders)</h1>
                <Button onClick={fetchOrders} variant="outline">重整列表</Button>
            </div>

            {loadError && (
                <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">
                    <p className="font-bold">
                        無法讀取訂單{orders.length > 0 ? '，下方是先前讀到的內容，可能不是最新的。' : '，不代表目前沒有訂單。'}
                    </p>
                    <p className="mt-1">{loadError}</p>
                </div>
            )}

            {/* Tabs */}
            <div className="flex gap-4 border-b border-gray-200">
                <button 
                    onClick={() => { setViewMode('active'); setSelectedOrderIds([]); }}
                    className={`pb-2 px-4 font-bold border-b-2 transition-colors ${viewMode === 'active' ? 'border-blue-500 text-blue-600' : 'border-transparent text-gray-500 hover:text-gray-700'}`}
                >
                    一般訂單 ({orders.filter(o => !o.is_archived).length})
                </button>
                <button 
                    onClick={() => { setViewMode('archived'); setSelectedOrderIds([]); }}
                    className={`pb-2 px-4 font-bold border-b-2 transition-colors flex items-center gap-1 ${viewMode === 'archived' ? 'border-red-500 text-red-600' : 'border-transparent text-gray-500 hover:text-gray-700'}`}
                >
                    <Archive size={16} /> 垃圾桶 ({orders.filter(o => o.is_archived).length})
                </button>
            </div>

            {/* Batch Actions Bar */}
            {selectedOrderIds.length > 0 && (
                <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 flex justify-between items-center">
                    <span className="text-blue-800 font-bold ml-2">已選擇 {selectedOrderIds.length} 筆訂單</span>
                    <div className="flex gap-2">
                        {viewMode === 'active' ? (
                            <Button size="sm" onClick={() => handleBatchArchive(true)} className="bg-yellow-500 hover:bg-yellow-600 outline-none border-none text-white flex items-center gap-2">
                                <Archive size={16} /> 批次移至垃圾桶
                            </Button>
                        ) : (
                            <>
                                <Button size="sm" onClick={() => handleBatchArchive(false)} className="bg-green-600 hover:bg-green-700 text-white flex items-center gap-2">
                                    <RefreshCw size={16} /> 批次還原
                                </Button>
                                <Button size="sm" onClick={handleBatchDelete} className="bg-red-600 hover:bg-red-700 text-white flex items-center gap-2">
                                    <Trash2 size={16} /> 批次永久刪除
                                </Button>
                            </>
                        )}
                    </div>
                </div>
            )}

            {/* Orders Table */}
            <div className="bg-white rounded-lg shadow overflow-hidden border border-gray-200">
                <table className="w-full text-left">
                    <thead className="bg-gray-50 border-b border-gray-200 text-gray-600 text-sm font-medium">
                        <tr>
                            <th className="p-4 w-12 text-center">
                                <input 
                                    type="checkbox" 
                                    checked={filteredOrders.length > 0 && selectedOrderIds.length === filteredOrders.length}
                                    onChange={toggleSelectAll}
                                    className="w-4 h-4 cursor-pointer rounded border-gray-300"
                                />
                            </th>
                            <th className="p-4">訂單編號 (ID)</th>
                            <th className="p-4">訂購日期</th>
                            <th className="p-4">客戶姓名</th>
                            <th className="p-4">總金額</th>
                            <th className="p-4">狀態 (點擊修改)</th>
                            <th className="p-4 text-right">操作</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                        {filteredOrders.map(order => (
                            <tr key={order.id} className={`transition-colors ${selectedOrderIds.includes(order.id) ? 'bg-blue-50/50' : 'hover:bg-gray-50'}`}>
                                <td className="p-4 text-center">
                                    <input 
                                        type="checkbox" 
                                        checked={selectedOrderIds.includes(order.id)}
                                        onChange={() => toggleSelect(order.id)}
                                        className="w-4 h-4 cursor-pointer rounded border-gray-300"
                                    />
                                </td>
                                <td className="p-4">
                                    <div className="font-mono font-bold text-gray-800">{order.order_id}</div>
                                    {order.admin_notes && (
                                        <div className="text-xs text-yellow-700 bg-yellow-100 rounded px-1.5 py-0.5 mt-1 max-w-[150px] truncate" title={order.admin_notes}>
                                            📝 {order.admin_notes}
                                        </div>
                                    )}
                                    {(order.logistics_sub_type || order.logistics_id) && (
                                        <div className="mt-1 text-[11px] text-gray-600 space-y-0.5 max-w-[180px]">
                                            <div className="inline-flex items-center gap-1 bg-purple-50 text-purple-700 rounded px-1.5 py-0.5">
                                                <Truck size={11} />
                                                {logisticsBrandLabel(order.logistics_sub_type)}
                                            </div>
                                            {order.shipment_no && (
                                                <div className="font-mono truncate" title={order.shipment_no}>
                                                    #{order.shipment_no}
                                                </div>
                                            )}
                                            {order.logistics_message && (
                                                <div className="text-gray-500 truncate" title={order.logistics_message}>
                                                    {order.logistics_message}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </td>
                                <td className="p-4 text-sm text-gray-500">
                                    {new Date(order.created_at).toLocaleDateString()}
                                    <div className="text-xs text-gray-400">
                                        {new Date(order.created_at).toLocaleTimeString()}
                                    </div>
                                </td>
                                <td className="p-4 font-medium">{describeCustomer(order).name || '—'}</td>
                                <td className="p-4 font-bold text-gray-800">
                                    {moneyText(order.total_amount)}
                                    <PaymentBadge order={order} />
                                </td>
                                <td className="p-4">
                                    <select
                                        value={order.status}
                                        onChange={(e) => updateOrderStatus(order, e.target.value)}
                                        className={`px-2 py-1 rounded-full text-xs font-bold border cursor-pointer outline-none focus:ring-2 focus:ring-offset-1 focus:ring-blue-300 ${styles[order.status] || styles.pending}`}
                                    >
                                        {Object.entries(ORDER_STATUS_LABELS).map(([value, label]) => (
                                            <option key={value} value={value}>{label}</option>
                                        ))}
                                    </select>
                                    {/* Show timestamp if available */}
                                    {order[`${order.status}_at`] && (
                                        <div className="text-[10px] text-gray-400 mt-1">
                                            {new Date(order[`${order.status}_at`]).toLocaleString()}
                                        </div>
                                    )}
                                </td>
                                <td className="p-4 text-right">
                                    <Button size="sm" variant="outline" onClick={() => setDetailId(order.id)} className="flex items-center gap-1 ml-auto">
                                        <Eye size={16} /> 詳情
                                    </Button>
                                </td>
                            </tr>
                        ))}
                        {orders.length === 0 && !loadError && (
                            <tr>
                                <td colSpan="7" className="p-8 text-center text-gray-400">目前沒有訂單資料</td>
                            </tr>
                        )}
                    </tbody>
                </table>
            </div>

            {/* Order Detail Modal */}
            {selectedOrder && (
                <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto">
                        {/* Header */}
                        <div className="sticky top-0 bg-white border-b border-gray-100 p-4 flex justify-between items-center">
                            <div>
                                <h3 className="text-lg font-bold">訂單詳情 #{selectedOrder.order_id}</h3>
                                <p className="text-xs text-gray-500">
                                    {new Date(selectedOrder.created_at).toLocaleString()}
                                </p>
                            </div>
                            <button onClick={() => setDetailId(null)} aria-label="關閉" className="p-2 hover:bg-gray-100 rounded-full">
                                <X size={20} />
                            </button>
                        </div>

                        {/* Body */}
                        <div className="p-6 space-y-6">

                            <OrderNotesEditor
                                key={`notes-${selectedOrder.id}`}
                                order={selectedOrder}
                                onUpdated={latest => applyOrder(selectedOrder.id, latest)}
                            />

                            <OrderPaymentPanel
                                key={`payment-${selectedOrder.id}`}
                                order={selectedOrder}
                                onReload={() => reloadOrder(selectedOrder.id)}
                            />

                            <CustomerInfoPanel order={selectedOrder} />

                            {/* Logistics Info */}
                            {(selectedOrder.logistics_sub_type || selectedOrder.logistics_id || selectedOrder.cvs_store_name) && (
                                <div className="p-4 bg-purple-50 rounded-lg border border-purple-100">
                                    <div className="flex justify-between items-center mb-2">
                                        <h4 className="font-bold text-purple-800 flex items-center gap-2">
                                            <Truck size={16} /> 綠界物流
                                        </h4>
                                        <div className="flex gap-2">
                                            <Button
                                                size="sm"
                                                variant="outline"
                                                onClick={() => handleRefreshLogistics(selectedOrder)}
                                                disabled={isRefreshingLogistics || !selectedOrder.logistics_id}
                                                className="h-8 flex items-center gap-1"
                                            >
                                                <RefreshCw size={14} className={isRefreshingLogistics ? 'animate-spin' : ''} />
                                                {isRefreshingLogistics ? '查詢中…' : '強制刷新'}
                                            </Button>
                                            <Button
                                                size="sm"
                                                onClick={() => handlePrintLabel(selectedOrder)}
                                                disabled={isPrintingLabel || !selectedOrder.logistics_id}
                                                className="h-8 bg-purple-600 hover:bg-purple-700 text-white border-none flex items-center gap-1"
                                            >
                                                <Printer size={14} />
                                                {isPrintingLabel ? '產生中…' : '列印託運單'}
                                            </Button>
                                        </div>
                                    </div>
                                    <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                                        <p>
                                            <span className="text-gray-500">物流方式:</span>{' '}
                                            {logisticsBrandLabel(selectedOrder.logistics_sub_type)}
                                        </p>
                                        <p>
                                            <span className="text-gray-500">託運編號:</span>{' '}
                                            <span className="font-mono">{selectedOrder.shipment_no || selectedOrder.logistics_id || '—'}</span>
                                        </p>
                                        {selectedOrder.payment_no && (
                                            <p>
                                                <span className="text-gray-500">寄貨編號:</span>{' '}
                                                <span className="font-mono">{selectedOrder.payment_no}</span>
                                            </p>
                                        )}
                                        {selectedOrder.logistics_status && (
                                            <p>
                                                <span className="text-gray-500">狀態碼:</span>{' '}
                                                <span className="font-mono">{selectedOrder.logistics_status}</span>
                                            </p>
                                        )}
                                        {selectedOrder.cvs_store_name && (
                                            <p className="col-span-2">
                                                <span className="text-gray-500">取件門市:</span> {selectedOrder.cvs_store_name}
                                                {selectedOrder.cvs_store_address ? `（${selectedOrder.cvs_store_address}）` : ''}
                                            </p>
                                        )}
                                        {selectedOrder.logistics_message && (
                                            <p className="col-span-2">
                                                <span className="text-gray-500">最新訊息:</span> {selectedOrder.logistics_message}
                                                {selectedOrder.logistics_status_at && (
                                                    <span className="ml-2 text-xs text-gray-400">
                                                        {new Date(selectedOrder.logistics_status_at).toLocaleString()}
                                                    </span>
                                                )}
                                            </p>
                                        )}
                                        {!selectedOrder.logistics_id && (
                                            <p className="col-span-2 text-xs text-yellow-800 bg-yellow-50 border border-yellow-200 rounded px-2 py-1">
                                                尚未建立綠界物流單。將狀態設為「已付款」會自動建立；或先確認訂單已付款後再操作。
                                            </p>
                                        )}
                                    </div>
                                </div>
                            )}

                            <OrderItems order={selectedOrder} productNames={productNames} />
                            <OrderTotals order={selectedOrder} />
                        </div>

                        {/* Footer Actions */}
                        <div className="sticky bottom-0 bg-gray-50 p-4 border-t border-gray-200 flex justify-between items-center gap-2">
                            <div>
                                {selectedOrder.payment_method === 'line_pay' && selectedOrder.payment_status === 'paid' && (
                                    <Button
                                        onClick={() => handleRefund(selectedOrder)}
                                        disabled={isRefunding}
                                        className="bg-red-600 hover:bg-red-700 text-white flex items-center gap-2"
                                    >
                                        <Undo2 size={16} />
                                        {isRefunding ? '退款中...' : 'LINE Pay 退款'}
                                    </Button>
                                )}
                            </div>
                            <Button onClick={() => setDetailId(null)}>關閉</Button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};
