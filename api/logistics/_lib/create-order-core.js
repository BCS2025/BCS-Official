import { postLogistics } from './ecpay-client.js';
import { isProductionDeploy } from '../../_lib/site.js';
import { isLogisticsConsistent } from '../../../src/lib/orderTotals.js';
import { isTestPaymentRef } from '../../../src/lib/paymentRef.js';

const C2C_SUBTYPES = new Set(['UNIMARTC2C', 'FAMIC2C', 'HILIFEC2C', 'OKMARTC2C']);
const HOME_SUBTYPES = new Set(['TCAT', 'POST']);

function getSenderInfo() {
    return {
        name: process.env.ECPAY_LOGISTICS_SENDER_NAME || '比創空間',
        cellPhone: process.env.ECPAY_LOGISTICS_SENDER_CELLPHONE || '',
        phone: process.env.ECPAY_LOGISTICS_SENDER_PHONE || '',
        zip: process.env.ECPAY_LOGISTICS_SENDER_ZIP || '710',
        address: process.env.ECPAY_LOGISTICS_SENDER_ADDRESS || '臺南市永康區六合里新興街34巷2之2號',
    };
}

function tradeDateNow() {
    const d = new Date(Date.now() + 8 * 3600 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

// 綠界 RtnCode=10500038：GoodsName 禁用 ^ ' ` ! @ # % & * + \ " < > ｜ | _ [ ]
const GOODS_NAME_FORBIDDEN = /[\^'`!@#%&*+\\"<>|｜_\[\]\u0000-\u001f]/g;

function sanitizeGoodsName(text) {
    return String(text).replace(GOODS_NAME_FORBIDDEN, ' ').replace(/\s+/g, ' ').trim();
}

// 綠界的商品名稱上限是 50 個「半形字」：英數算 1、中文與全形符號算 2（也就是 25 個中文字），超過會拒絕建單
const GOODS_NAME_MAX_WIDTH = 50;

function textWidth(text) {
    let width = 0;
    for (const char of text) width += char.codePointAt(0) < 128 ? 1 : char.length * 2;
    return width;
}

function clipByWidth(text, maxWidth) {
    let out = '';
    let width = 0;
    for (const char of text) {
        width += textWidth(char);
        if (width > maxWidth) break;
        out += char;
    }
    return out.trim();
}

function buildGoodsName(items) {
    if (!Array.isArray(items) || !items.length) return '比創空間商品';
    const first = sanitizeGoodsName(items[0]?.productName || items[0]?.productId || '') || '比創空間商品';
    const extra = items.length > 1 ? `等${items.length}件` : '';
    return clipByWidth(first, GOODS_NAME_MAX_WIDTH - textWidth(extra)) + extra;
}

function shortMerchantTradeNo(orderId) {
    const stripped = String(orderId).replace(/[^A-Za-z0-9]/g, '').slice(-13);
    const prefix = `LG${Date.now().toString().slice(-5)}`;
    return (prefix + stripped).slice(0, 20);
}

function pickSubType(order) {
    return order.logistics_sub_type || order.cvs_store_brand || '';
}

function validateOrder(order) {
    const subType = pickSubType(order);
    if (!subType) throw new Error('訂單未選擇物流方式（缺少 logistics_sub_type）');

    const userInfo = order.user_info || {};
    // 運費依「配送方式」收取：與實際要叫的物流不一致時（例如選自取卻要求宅配），不可自動建單
    if (userInfo.shippingMethod && !isLogisticsConsistent(userInfo.shippingMethod, subType)) {
        throw new Error(`配送方式（${String(userInfo.shippingMethod).slice(0, 20)}）與物流子類型（${String(subType).slice(0, 20)}）不一致，請人工確認這張訂單`);
    }
    const receiverName = userInfo.name || userInfo.customerName;
    const receiverCell = userInfo.cellPhone || userInfo.phone;
    if (!receiverName) throw new Error('訂單缺少收件人姓名');
    if (!receiverCell || !/^09\d{8}$/.test(String(receiverCell))) {
        throw new Error('收件人手機需為 09 開頭 10 碼');
    }

    if (C2C_SUBTYPES.has(subType)) {
        if (!order.cvs_store_id) throw new Error('訂單未選擇取貨門市（缺少 cvs_store_id）');
    } else if (HOME_SUBTYPES.has(subType)) {
        if (!userInfo.zipCode) throw new Error('宅配訂單缺少收件人郵遞區號');
        if (!userInfo.address) throw new Error('宅配訂單缺少收件人地址');
    } else {
        throw new Error(`不支援的物流子類型：${subType}`);
    }

    return { subType, receiverName, receiverCell };
}

function buildC2CPayload(order, subType, receiverName, receiverCell, sender, serverReplyUrl) {
    const goodsAmount = Math.max(1, Math.min(20000, Number(order.total_amount) || 0));
    const payload = {
        MerchantTradeNo: shortMerchantTradeNo(order.order_id),
        MerchantTradeDate: tradeDateNow(),
        LogisticsType: 'CVS',
        LogisticsSubType: subType,
        GoodsAmount: goodsAmount,
        GoodsName: buildGoodsName(order.items),
        SenderName: sender.name,
        SenderCellPhone: sender.cellPhone,
        ReceiverName: receiverName,
        ReceiverCellPhone: receiverCell,
        ReceiverStoreID: order.cvs_store_id,
        ServerReplyURL: serverReplyUrl,
        IsCollection: 'N',
    };
    if (subType === 'UNIMARTC2C') {
        payload.CollectionAmount = goodsAmount;
    }
    return payload;
}

function buildHomePayload(order, subType, receiverName, receiverCell, sender, serverReplyUrl) {
    const userInfo = order.user_info || {};
    const goodsAmount = Math.max(1, Number(order.total_amount) || 0);
    const payload = {
        MerchantTradeNo: shortMerchantTradeNo(order.order_id),
        MerchantTradeDate: tradeDateNow(),
        LogisticsType: 'HOME',
        LogisticsSubType: subType,
        GoodsAmount: goodsAmount,
        GoodsName: buildGoodsName(order.items),
        SenderName: sender.name,
        SenderCellPhone: sender.cellPhone,
        SenderZipCode: sender.zip,
        SenderAddress: sender.address,
        ReceiverName: receiverName,
        ReceiverCellPhone: receiverCell,
        ReceiverZipCode: String(userInfo.zipCode || '').slice(0, 5),
        ReceiverAddress: String(userInfo.address || '').slice(0, 60),
        ServerReplyURL: serverReplyUrl,
        Temperature: '0001',
        Distance: '00',
        Specification: '0001',
        ScheduledPickupTime: '4',
    };
    if (subType === 'POST') {
        payload.GoodsWeight = Number(process.env.ECPAY_LOGISTICS_DEFAULT_WEIGHT_KG || 1);
        delete payload.Temperature;
        delete payload.Distance;
        delete payload.Specification;
        delete payload.ScheduledPickupTime;
    } else {
        payload.ScheduledDeliveryTime = '4';
    }
    return payload;
}

export async function createLogisticsOrder(supabase, orderId, serverReplyUrl) {
    if (!serverReplyUrl) {
        throw new Error('createLogisticsOrder 缺少 serverReplyUrl 參數');
    }
    const { data: order, error } = await supabase
        .from('orders')
        .select('id, order_id, user_info, items, total_amount, logistics_id, logistics_sub_type, cvs_store_id, cvs_store_brand, payment_ref')
        .eq('order_id', orderId)
        .maybeSingle();
    if (error) throw error;
    if (!order) throw new Error(`訂單 ${orderId} 不存在`);
    if (order.logistics_id) {
        return { ok: true, alreadyCreated: true, logisticsId: order.logistics_id };
    }
    // 測試環境的付款沒有真的收到錢，正式站不可為它叫件出貨
    if (isProductionDeploy() && isTestPaymentRef(order.payment_ref)) {
        throw new Error('這張訂單的付款是測試環境的交易，沒有實際收款，不可建立物流單');
    }

    const { subType, receiverName, receiverCell } = validateOrder(order);
    const sender = getSenderInfo();

    const params = C2C_SUBTYPES.has(subType)
        ? buildC2CPayload(order, subType, receiverName, receiverCell, sender, serverReplyUrl)
        : buildHomePayload(order, subType, receiverName, receiverCell, sender, serverReplyUrl);

    const result = await postLogistics('/Express/Create', params);
    const { rtnCode: resultFlag, rtnMsg, fields = {} } = result.parsed;
    const value = (name) => String(fields[name] ?? '').trim();

    // 建單成功的回應是「1|欄位…」，失敗是「錯誤代碼|訊息」。
    // 欄位裡的 RtnCode 是「目前的物流狀態」（例如 300、2001），不是成功與否，不可拿來判斷成敗：
    // 誤判成失敗，店主會再建一張，變成重複的託運單。
    // 規格：https://developers.ecpay.com.tw/8809.md、https://developers.ecpay.com.tw/7414.md
    if (resultFlag !== '1') {
        const msg = rtnMsg || value('RtnMsg') || '建立物流單失敗';
        const err = new Error(`綠界回應 ${resultFlag || '格式不明'}：${msg}`);
        err.ecpay = { rtnCode: resultFlag, rtnMsg: msg, raw: String(result.raw).slice(0, 500) };
        throw err;
    }

    const logisticsId = value('AllPayLogisticsID');
    if (!logisticsId) {
        throw new Error('綠界回覆建單成功，但沒有提供物流編號。請先到綠界廠商後台的物流管理確認，避免重複建單');
    }
    const paymentNo = value('CVSPaymentNo');
    const update = {
        logistics_id: logisticsId,
        logistics_sub_type: subType,
        logistics_status: value('RtnCode') || null,
        logistics_status_at: new Date().toISOString(),
        logistics_message: value('RtnMsg') || '建單成功',
        // 宅配是託運單號；超商是寄貨編號。7-11 的交貨便代碼＝寄貨編號＋驗證碼，
        // 兩段合起來才查得到貨態，列印託運單也需要驗證碼（見 print-document.js）
        shipment_no: value('BookingNote') || (paymentNo + value('CVSValidationNo')) || null,
        payment_no: paymentNo || null,
    };

    const { error: updateErr } = await supabase
        .from('orders')
        .update(update)
        .eq('id', order.id);
    if (updateErr) {
        // 物流單已經在綠界建立了，只是編號沒寫進訂單：訊息要講清楚，避免店主再建一張
        throw new Error(`綠界物流單已建立（編號 ${update.logistics_id || '未提供'}），但寫入訂單失敗：${updateErr.message}。請勿重複建單`);
    }

    return {
        ok: true,
        alreadyCreated: false,
        logisticsId: update.logistics_id,
        paymentNo: update.payment_no,
        shipmentNo: update.shipment_no,
        ecpay: { rtnCode: update.logistics_status, rtnMsg: update.logistics_message, fields },
    };
}

/**
 * 包裝 createLogisticsOrder：付款成功後立即叫單，失敗不丟例外，
 * 改寫入 notification_failures，由後台 AdminOrders 補建。
 *
 * 跳過情境：
 *  - 自取（無 logistics_sub_type 也無 cvs_store_brand）
 *  - 已建單（createLogisticsOrder 內 alreadyCreated 直接回 true）
 */
export async function tryAutoCreateLogistics(supabase, orderId, serverReplyUrl) {
    try {
        const { data: order, error } = await supabase
            .from('orders')
            .select('order_id, logistics_id, logistics_sub_type, cvs_store_brand')
            .eq('order_id', orderId)
            .maybeSingle();
        if (error) throw error;
        if (!order) return { ok: false, reason: 'order_not_found' };
        if (order.logistics_id) return { ok: true, alreadyCreated: true, logisticsId: order.logistics_id };

        const subType = order.logistics_sub_type || order.cvs_store_brand;
        if (!subType) return { ok: true, skipped: 'self_pickup_or_no_logistics' };

        const result = await createLogisticsOrder(supabase, orderId, serverReplyUrl);
        return result;
    } catch (err) {
        console.error('[logistics/auto-create] 失敗：', err.message, err.ecpay || '');
        try {
            await supabase.from('notification_failures').insert([{
                context: 'logistics_create_failed',
                payload: {
                    orderId,
                    error: err.message,
                    ecpay: err.ecpay || null,
                    at: new Date().toISOString(),
                },
                failed_at: new Date().toISOString(),
            }]);
        } catch (dbErr) {
            console.error('[logistics/auto-create] notification_failures 寫入也失敗：', dbErr.message);
        }
        return { ok: false, error: err.message, ecpay: err.ecpay || null };
    }
}
