import { supabase } from './supabaseClient';
import { MESSAGES } from '../constants/messages';

// crypto.randomUUID 需要 Safari 15.4+ / Chrome 92+ 且 secure context；
// 舊瀏覽器用 getRandomValues 自組 v4 UUID，避免轉帳訂單整單失敗。
export function generateReceiptId() {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Submits an order to the Supabase 'orders' table.
 */
export async function submitOrder(orderData) {
    // 1. PRE-FLIGHT CHECK: Detailed Validation
    const { data: validationErrors, error: valError } = await supabase
        .rpc('validate_cart_stock', {
            p_cart_items: orderData.items
        });

    if (valError) {
        console.error('Validation RPC Error:', valError);
        // Fallback: Proceed to try insert anyway if RPC fails (network/code issue), let constraints handle it
    } else if (validationErrors && validationErrors.length > 0) {
        // Validation Failed - Construct detailed message
        const lines = validationErrors.map(e => `• ${e.product_name}: ${e.reason}`).join('\n');
        throw new Error(MESSAGES.ORDER.STOCK_DETAIL(lines));
    }

    // 2. SUBMIT ORDER
    const cvsStore = orderData.cvsStore || null;
    // 轉帳與信用卡需要訂單憑證，後端用它確認是本人在查詢或付款
    const needsReceipt = ['bank_transfer', 'credit_card'].includes(orderData.paymentMethod || 'bank_transfer');
    const receipt = needsReceipt ? generateReceiptId() : null;
    const insertRow = {
        ...(receipt ? { id: receipt } : {}),
        order_id: orderData.orderId,
        user_info: orderData.customer,
        items: orderData.items,
        total_amount: orderData.totalAmount,
        coupon_code: orderData.couponCode || null,
        discount_amount: orderData.discountAmount || 0,
        status: 'pending',
        payment_method: orderData.paymentMethod || 'bank_transfer',
        payment_status: 'pending',
        // 物流欄位（給綠界建單用）
        logistics_sub_type: orderData.logisticsSubType || null,
        cvs_store_id: cvsStore?.id || null,
        cvs_store_name: cvsStore?.name || null,
        cvs_store_address: cvsStore?.address || null,
        cvs_store_brand: cvsStore?.brand || null,
    };

    const { data, error } = await supabase
        .from('orders')
        .insert([insertRow]); // Removed .select() to avoid RLS read error

    if (error) {
        console.error('Order Submission Error:', error);
        // Translate DB Constraint Error to User Friendly Message
        if (error.message?.includes('check_positive_stock') || error.details?.includes('check_positive_stock')) {
            throw new Error(MESSAGES.ORDER.STOCK_INSUFFICIENT);
        }
        throw error;
    }

    return { id: 'submitted', ...orderData, receipt };
}
