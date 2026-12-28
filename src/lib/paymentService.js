/**
 * paymentService.js — 比創空間金流唯一入口
 *
 * 支援：
 *   - bank_transfer：匯款資訊靜態顯示在感謝頁
 *   - line_pay：走 /api/linepay/* Serverless Functions
 *   - credit_card：走 /api/ecpay/*，付款頁由綠界代管，本站不經手卡號
 */

export const PAYMENT_METHODS = {
    BANK_TRANSFER: 'bank_transfer',
    LINE_PAY: 'line_pay',
    CREDIT_CARD: 'credit_card',
};

export async function getBankTransferInfo(orderId, receipt, signal) {
    const res = await fetch('/api/payment/bank-transfer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId, receipt }), cache: 'no-store', signal,
    });
    if (!res.ok) throw new Error('匯款資訊暫時無法讀取');
    const info = await res.json();
    if (!info.bank || !info.account) throw new Error('匯款資料不完整');
    return { bank: info.bank, account: info.account, accountName: info.accountName || null };
}

/**
 * 發起付款
 *
 * @param {object} params
 * @param {string} params.orderId       - 訂單編號（human-readable）
 * @param {string} params.paymentMethod - 'bank_transfer' | 'line_pay' | 'credit_card'
 * @param {string} params.receipt       - 訂單憑證（信用卡必填）
 *
 * @returns {Promise<{ method: string, redirectUrl?: string, bankInfo?: object }>}
 */
export async function initiatePayment({ orderId, paymentMethod, receipt }) {
    if (paymentMethod === PAYMENT_METHODS.LINE_PAY) {
        const res = await fetch('/api/linepay/request', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ orderId }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            throw new Error(data.error || `LINE Pay 付款建立失敗（${res.status}）`);
        }
        return {
            method: PAYMENT_METHODS.LINE_PAY,
            redirectUrl: data.paymentUrl,
            transactionId: data.transactionId,
        };
    }

    if (paymentMethod === PAYMENT_METHODS.CREDIT_CARD) {
        const { action, fields } = await postEcpay('checkout', { orderId, receipt });
        // 從綠界按「返回商店」時網址不帶憑證，先存在這個分頁供結果頁使用
        try { sessionStorage.setItem(CARD_ORDER_KEY, JSON.stringify({ orderId, receipt })); } catch { /* noop */ }
        submitForm(action, fields);
        return { method: PAYMENT_METHODS.CREDIT_CARD };
    }

    return {
        method: PAYMENT_METHODS.BANK_TRANSFER,
    };
}

const CARD_ORDER_KEY = 'bcs_card_order';

async function postEcpay(action, body) {
    const res = await fetch(`/api/ecpay/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `信用卡付款連線失敗（${res.status}）`);
    return data;
}

// 綠界規定以瀏覽器表單 POST 前往付款頁
function submitForm(action, fields) {
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = action;
    for (const [name, value] of Object.entries(fields)) {
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = name;
        input.value = value;
        form.appendChild(input);
    }
    document.body.appendChild(form);
    form.submit();
}

/** 是否開放刷卡。查詢失敗一律視為未開放，不影響其他付款方式。 */
export async function getCardPaymentConfig(signal) {
    try {
        const res = await fetch('/api/ecpay/config', { cache: 'no-store', signal });
        if (!res.ok) return { enabled: false, test: false };
        const data = await res.json();
        return { enabled: data.enabled === true, test: data.test === true };
    } catch {
        return { enabled: false, test: false };
    }
}

export function getCardPaymentStatus({ orderId, receipt }) {
    return postEcpay('status', { orderId, receipt });
}

/** 付款結果頁取得訂單憑證：網址 # 之後優先，其次是同一分頁暫存 */
export function readCardOrder(orderId, hash) {
    const receipt = new URLSearchParams((hash || '').replace(/^#/, '')).get('receipt');
    if (orderId && receipt) return { orderId, receipt };
    try {
        const saved = JSON.parse(sessionStorage.getItem(CARD_ORDER_KEY) || 'null');
        if (saved?.receipt && (!orderId || saved.orderId === orderId)) return saved;
    } catch { /* noop */ }
    return null;
}

/**
 * 確認 LINE Pay 付款（/store/payment/confirm 頁面呼叫）
 */
export async function confirmLinePayPayment({ orderId, transactionId }) {
    const res = await fetch('/api/linepay/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId, transactionId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.error || `LINE Pay 付款確認失敗（${res.status}）`);
    }
    return data;
}

/**
 * LINE Pay 退款（Admin 後台使用，需帶 Supabase access token）
 */
export async function refundLinePay({ orderId, refundAmount, accessToken }) {
    const res = await fetch('/api/linepay/refund', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ orderId, refundAmount }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.error || `LINE Pay 退款失敗（${res.status}）`);
    }
    return data;
}

export function getPaymentStatusLabel(paymentStatus) {
    const labels = {
        pending: '待付款',
        paid: '已付款',
        failed: '付款失敗',
        refunded: '已退款',
        partial_refunded: '部分退款',
    };
    return labels[paymentStatus] ?? '未知';
}

export function getPaymentMethodLabel(method) {
    const labels = {
        bank_transfer: '銀行轉帳',
        line_pay: 'LINE Pay',
        credit_card: '信用卡（綠界）',
    };
    return labels[method] ?? method;
}
