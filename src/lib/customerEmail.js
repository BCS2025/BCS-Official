/**
 * 訂單的收件信箱：只接受單一地址。
 *
 * 規則與通知腳本（google_script_v2.js 的 CUSTOMER_EMAIL_FORMAT）一致：結帳頁若接受腳本不接受的寫法
 * （例如自動填入時多出來的逗號、「姓名 <信箱>」），訂單會成立，客人卻收不到任何通知信。
 * 兩邊的結果是否相同，由 src/__tests__/customerEmail.test.js 檢查。
 */
const CUSTOMER_EMAIL_FORMAT = /^[^\s@,;:<>()[\]\\"]+@[^\s@,;:<>()[\]\\"']+\.[^\s@,;:<>()[\]\\"']+$/;
const CUSTOMER_EMAIL_MAX = 254;

export function isCustomerEmail(value) {
    return typeof value === 'string' && value.length <= CUSTOMER_EMAIL_MAX && CUSTOMER_EMAIL_FORMAT.test(value);
}
