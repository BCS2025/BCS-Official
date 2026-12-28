import { beforeEach, expect, it, vi } from 'vitest';
import handler from '../../api/payment/bank-transfer.js';
import { getSupabaseAdmin } from '../../api/_lib/linepay.js';
vi.mock('../../api/_lib/linepay.js', () => ({ getSupabaseAdmin: vi.fn() }));
const receipt='887f6b32-ec2c-405d-9a5c-89ac65cf15e9';
const valid={method:'POST',body:{orderId:'ORD-123456',receipt}};
function response(){return {status:vi.fn().mockReturnThis(),setHeader:vi.fn(),json:vi.fn()};}
function lookup(data){const query={select:vi.fn().mockReturnThis(),eq:vi.fn().mockReturnThis(),maybeSingle:vi.fn().mockResolvedValue({data,error:null})};getSupabaseAdmin.mockReturnValue({from:()=>query});return query;}
beforeEach(()=>{vi.clearAllMocks();vi.unstubAllEnvs();vi.stubEnv('PAYMENT_BANK_NAME','Test bank');vi.stubEnv('PAYMENT_ACCOUNT','test account');});
it('requires the private checkout receipt',async()=>{const res=response();await handler({method:'POST',body:{orderId:'ORD-123456'}},res);expect(res.status).toHaveBeenCalledWith(400);expect(getSupabaseAdmin).not.toHaveBeenCalled();});
it('withholds bank instructions from an unmatched receipt',async()=>{lookup(null);const res=response();await handler(valid,res);expect(res.status).toHaveBeenCalledWith(404);});
it('returns only bank and account for a matching pending transfer',async()=>{const q=lookup({id:receipt});const res=response();await handler(valid,res);expect(q.eq.mock.calls).toEqual([['id',receipt],['order_id','ORD-123456'],['payment_method','bank_transfer'],['payment_status','pending']]);expect(res.setHeader).toHaveBeenCalledWith('Cache-Control','private, no-store, max-age=0');expect(res.json).toHaveBeenCalledWith({bank:'Test bank',account:'test account'});});
it('includes the account name only when configured',async()=>{vi.stubEnv('PAYMENT_ACCOUNT_NAME','Test name');lookup({id:receipt});const res=response();await handler(valid,res);expect(res.json).toHaveBeenCalledWith({bank:'Test bank',account:'test account',accountName:'Test name'});});
it('rejects public GET requests',async()=>{const res=response();await handler({method:'GET'},res);expect(res.status).toHaveBeenCalledWith(405);expect(getSupabaseAdmin).not.toHaveBeenCalled();});

// 訂單確認信（GAS）會帶上收件信箱：必須與訂單紀錄相符才回傳匯款資訊
const withEmail = email => ({ method: 'POST', body: { orderId: 'ORD-123456', receipt, email } });
const storedOrder = { id: receipt, user_info: { email: 'customer@example.com' }, total_amount: 2478 };

it('confirms the recipient and returns the stored total when the email matches the order', async () => {
    const q = lookup(storedOrder);
    const res = response();
    await handler(withEmail(' customer@example.com '), res);
    expect(q.select).toHaveBeenCalledWith('id, user_info, total_amount');
    expect(res.json).toHaveBeenCalledWith({ bank: 'Test bank', account: 'test account', recipientVerified: true, totalAmount: 2478 });
});

it.each([
    ['a different address', 'stranger@example.com'],
    ['the same address in different case', 'Customer@Example.com'],
    ['the order address plus an extra recipient', 'customer@example.com, stranger@example.com'],
])('withholds bank instructions when the email is %s', async (_name, email) => {
    lookup(storedOrder);
    const res = response();
    await handler(withEmail(email), res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: '收件信箱與訂單不符。' });
});

it('withholds bank instructions when the order has no stored email', async () => {
    lookup({ id: receipt, user_info: {}, total_amount: 2478 });
    const res = response();
    await handler(withEmail('customer@example.com'), res);
    expect(res.status).toHaveBeenCalledWith(403);
});

it.each([[null], [''], ['   '], [123], [['customer@example.com']], ['a'.repeat(255)]])('rejects a malformed email (%j) before touching the database', async email => {
    const res = response();
    await handler(withEmail(email), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(getSupabaseAdmin).not.toHaveBeenCalled();
});

it('does not read customer data or claim verification when no email is sent (order-complete page)', async () => {
    const q = lookup({ id: receipt });
    const res = response();
    await handler(valid, res);
    expect(q.select).toHaveBeenCalledWith('id');
    expect(res.json).toHaveBeenCalledWith({ bank: 'Test bank', account: 'test account' });
});
