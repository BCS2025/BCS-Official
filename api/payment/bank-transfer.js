import { getSupabaseAdmin } from '../_lib/linepay.js';

const receiptFormat = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const MAX_EMAIL_LENGTH = 254;

export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return res.status(405).json({ error: 'Method not allowed' });
    }
    const { orderId, receipt, email } = req.body || {};
    if (typeof orderId !== 'string' || !/^ORD-\d{6}$/.test(orderId) || typeof receipt !== 'string' || !receiptFormat.test(receipt)) {
        return res.status(400).json({ error: '請從訂單完成頁查詢。' });
    }
    // email 為選填，只有寄送訂單確認信的 GAS 會帶：
    // 帶了就必須與訂單紀錄的信箱完全相符才回傳匯款資訊，並一併回傳資料庫中的訂單金額，
    // 讓「附有真實帳號的信」只會寄給這筆訂單的客人、顯示這筆訂單的金額。
    const verifyRecipient = email !== undefined;
    const recipient = typeof email === 'string' ? email.trim() : '';
    if (verifyRecipient && (!recipient || recipient.length > MAX_EMAIL_LENGTH)) {
        return res.status(400).json({ error: '請從訂單完成頁查詢。' });
    }
    try {
        const { data, error } = await getSupabaseAdmin().from('orders')
            .select(verifyRecipient ? 'id, user_info, total_amount' : 'id')
            .eq('id', receipt).eq('order_id', orderId).eq('payment_method', 'bank_transfer')
            .eq('payment_status', 'pending').maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ error: '查無待轉帳訂單。' });
        if (verifyRecipient) {
            const storedEmail = typeof data.user_info?.email === 'string' ? data.user_info.email.trim() : '';
            if (!storedEmail || storedEmail !== recipient) {
                return res.status(403).json({ error: '收件信箱與訂單不符。' });
            }
        }
        const bank = process.env.PAYMENT_BANK_NAME || process.env.VITE_PAYMENT_BANK_NAME;
        const account = process.env.PAYMENT_ACCOUNT || process.env.VITE_PAYMENT_ACCOUNT;
        if (!bank?.trim() || !account?.trim()) throw new Error('Missing transfer configuration');
        const accountName = (process.env.PAYMENT_ACCOUNT_NAME || process.env.VITE_PAYMENT_ACCOUNT_NAME || '').trim();
        return res.status(200).json({
            bank: bank.trim(),
            account: account.trim(),
            ...(accountName ? { accountName } : {}),
            ...(verifyRecipient ? { recipientVerified: true, totalAmount: data.total_amount } : {}),
        });
    } catch {
        return res.status(503).json({ error: '請稍後再試，或透過官方 LINE 取得匯款資訊。' });
    }
}

