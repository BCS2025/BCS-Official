import { useEffect, useRef, useState, useCallback } from 'react';
import { Truck, Package, Store, MapPin, Loader2, AlertCircle, ExternalLink } from 'lucide-react';
import { logisticsFamily, logisticsMilestone } from '../lib/logisticsStatus';

const POLL_INTERVAL_MS = 30_000;

// 三種物流的時間軸定義（簡化為 4 個關鍵節點）；key 對應 logisticsMilestone() 的回傳值
const TIMELINES = {
    cvs: [
        { key: 'created',  label: '訂單建立',     icon: Package },
        { key: 'shipped',  label: '已寄件',       icon: Truck },
        { key: 'arrived',  label: '已到取件門市', icon: Store },
        { key: 'delivered', label: '已取貨',      icon: MapPin },
    ],
    tcat: [
        { key: 'created',  label: '訂單建立', icon: Package },
        { key: 'shipped',  label: '已取件',   icon: Truck },
        { key: 'inTransit',label: '配送中',   icon: Truck },
        { key: 'delivered', label: '已送達',  icon: MapPin },
    ],
    post: [
        { key: 'created',  label: '訂單建立', icon: Package },
        { key: 'shipped',  label: '已交寄',   icon: Truck },
        { key: 'inTransit',label: '投遞中',   icon: Truck },
        { key: 'delivered', label: '已投遞',  icon: MapPin },
    ],
};

/** 目前走到時間軸的第幾個節點；-1 = 退件、異常等不在正常流程的狀態（不顯示時間軸，只顯示物流商的訊息） */
function currentStepIndex(steps, subType, code) {
    if (!code) return 0;
    const milestone = logisticsMilestone(subType, code);
    return steps.findIndex((step) => step.key === milestone);
}

// 託運編號要等貨件交給物流商之後，伺服器才會提供（見 api/logistics/query-status.js）
const SHIPMENT_NO_NOTES = {
    before_shipping: '寄出後顯示',
    withheld: '請參考出貨通知信，或透過官方 LINE 詢問',
};

function trackingUrl(brand, shipmentNo) {
    if (brand === 'UNIMARTC2C') return 'https://eservice.7-11.com.tw/E-Tracking/search.aspx';
    if (brand === 'FAMIC2C')    return 'https://family.map.com.tw/famiport/';
    if (brand === 'HILIFEC2C')  return 'https://www.hilife.com.tw/serviceInfo_search.aspx';
    if (brand === 'OKMARTC2C')  return 'https://www.okmart.com.tw/convenient_shopping/Coupon';
    if (brand === 'TCAT')       return 'https://www.t-cat.com.tw/Inquire/Trace.aspx';
    if (brand === 'POST')       return 'https://trackings.post.gov.tw/?id=' + encodeURIComponent(shipmentNo || '');
    return null;
}

function brandLabel(subType) {
    return ({
        UNIMARTC2C: '7-11 賣貨便',
        FAMIC2C: '全家店到店',
        HILIFEC2C: '萊爾富店到店',
        OKMARTC2C: 'OK 超商店到店',
        TCAT: '黑貓宅急便',
        POST: '中華郵政',
    })[subType] || subType || '';
}

/** @param {boolean} [props.paid] 頁面已經確認這張訂單收到款項：還沒有物流單時，不再說「完成付款後」才建立 */
export default function LogisticsTracking({ orderId, paid = false }) {
    const [state, setState] = useState({ loading: true, order: null, hasOrder: false, error: null });
    const timerRef = useRef(null);

    const fetchStatus = useCallback(async (refresh) => {
        try {
            const url = `/api/logistics/query-status?orderId=${encodeURIComponent(orderId)}${refresh ? '&refresh=true' : ''}`;
            const res = await fetch(url);
            const json = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(json.error || `查詢失敗 (${res.status})`);
            setState({ loading: false, order: json.order || null, hasOrder: !!json.hasLogisticsOrder, error: null });
        } catch (err) {
            setState((s) => ({ ...s, loading: false, error: err.message }));
        }
    }, [orderId]);

    useEffect(() => {
        if (!orderId) return;
        fetchStatus(false);
        timerRef.current = setInterval(() => fetchStatus(true), POLL_INTERVAL_MS);
        return () => {
            if (timerRef.current) clearInterval(timerRef.current);
        };
    }, [orderId, fetchStatus]);

    if (state.loading) {
        return (
            <div className="flex items-center gap-2 text-sm text-bcs-muted py-3">
                <Loader2 size={16} className="animate-spin" />
                查詢物流狀態…
            </div>
        );
    }

    if (state.error) {
        return (
            <div className="flex items-start gap-2 text-sm text-yellow-800 bg-yellow-50 border border-yellow-300 rounded-md p-3">
                <AlertCircle size={16} className="shrink-0 mt-0.5" />
                <div>
                    無法查詢物流狀態：{state.error}
                    <button
                        type="button"
                        onClick={() => fetchStatus(true)}
                        className="ml-2 underline hover:text-yellow-900"
                    >
                        重試
                    </button>
                </div>
            </div>
        );
    }

    const order = state.order || {};
    const subType = order.logistics_sub_type;
    const family = logisticsFamily(subType);

    if (!state.hasOrder) {
        return (
            <div className="text-sm text-bcs-muted bg-store-50 border border-bcs-border rounded-md p-3">
                <Package size={16} className="inline mr-1.5 -mt-0.5" />
                {paid
                    ? '物流單尚未建立。宅配與超商取貨的訂單，建立後會在這裡顯示配送進度；自取訂單不需要物流單。'
                    : '物流單尚未建立——完成付款後將自動建立綠界託運單。'}
            </div>
        );
    }

    if (!family) {
        // 自取或無對應 subType，僅顯示基本資訊
        return (
            <div className="text-sm text-bcs-muted bg-store-50 border border-bcs-border rounded-md p-3">
                此訂單無需綠界物流追蹤（自取或其他配送方式）。
            </div>
        );
    }

    const steps = TIMELINES[family];
    const currentStep = currentStepIndex(steps, subType, order.logistics_status);
    // 沒有託運編號就無法在物流商官網查詢，連結等編號出現再顯示
    const link = order.shipment_no ? trackingUrl(subType, order.shipment_no) : null;

    return (
        <div className="space-y-4">
            <div className="text-sm text-bcs-black bg-store-50 border border-bcs-border rounded-md p-3 space-y-1">
                <div className="font-bold">{brandLabel(subType)}</div>
                <div className="text-xs text-bcs-muted">
                    託運編號：{order.shipment_no
                        ? <span className="font-mono">{order.shipment_no}</span>
                        : (SHIPMENT_NO_NOTES[order.shipment_no_state] || '—')}
                </div>
                {family === 'cvs' && order.cvs_store_name && (
                    <div className="text-xs text-bcs-muted">
                        取件門市：{order.cvs_store_name}
                        {order.cvs_store_address ? `（${order.cvs_store_address}）` : ''}
                    </div>
                )}
                {order.logistics_message && (
                    <div className="text-xs text-bcs-muted">
                        最新狀態：{order.logistics_message}
                        {order.logistics_status_at && (
                            <span className="ml-2 opacity-70">
                                {new Date(order.logistics_status_at).toLocaleString('zh-TW')}
                            </span>
                        )}
                    </div>
                )}
            </div>

            {/* Timeline */}
            {currentStep >= 0 && <ol className="grid grid-cols-4 gap-2">
                {steps.map((step, i) => {
                    const Icon = step.icon;
                    const reached = i <= currentStep;
                    return (
                        <li key={step.key} className="flex flex-col items-center text-center">
                            <div className={`
                                w-9 h-9 flex items-center justify-center rounded-full border-2
                                ${reached
                                    ? 'bg-store-500 text-white border-store-500'
                                    : 'bg-white text-bcs-muted border-bcs-border'}
                            `}>
                                <Icon size={16} />
                            </div>
                            <div className={`text-xs mt-1.5 ${reached ? 'text-bcs-black font-medium' : 'text-bcs-muted'}`}>
                                {step.label}
                            </div>
                        </li>
                    );
                })}
            </ol>}

            {link && (
                <a
                    href={link}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-store-500 hover:text-store-700 underline"
                >
                    <ExternalLink size={12} />
                    前往 {brandLabel(subType)} 官方查詢
                </a>
            )}

            <div className="text-[11px] text-bcs-muted">
                狀態每 30 秒自動更新。
            </div>
        </div>
    );
}
