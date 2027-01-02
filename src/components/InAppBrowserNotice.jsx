import { AlertTriangle } from 'lucide-react';
import { isInAppBrowser } from '../lib/paymentService';

/**
 * LINE／Instagram／Facebook 等 App 內建瀏覽器的提醒。
 *
 * 這類瀏覽器常常無法把付款資料送到綠界（客人會卡在空白或錯誤的付款頁），
 * 所以在選了信用卡、或準備重新刷卡的地方顯示。一般瀏覽器不會顯示任何東西。
 */
export default function InAppBrowserNotice({ className = '' }) {
    if (!isInAppBrowser()) return null;
    return (
        <div
            role="note"
            className={`flex gap-3 rounded-lg border border-yellow-300 bg-yellow-50 p-4 text-left text-sm text-yellow-900 ${className}`}
        >
            <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div>
                <p className="font-bold">建議改用 Safari 或 Chrome 開啟本站再刷卡</p>
                <p className="mt-1 leading-relaxed">
                    您目前使用的是 App 內建瀏覽器（例如 LINE、Instagram、Facebook），信用卡付款頁可能無法正常開啟。
                    請點選畫面角落的選單，選擇「以預設瀏覽器開啟」。
                    如果付款頁打不開，也可以從訂單確認信裡的「前往付款」連結完成付款。
                </p>
            </div>
        </div>
    );
}
