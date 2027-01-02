import { CreditCard, Landmark, Smartphone } from 'lucide-react';
import { PAYMENT_METHODS } from '../lib/paymentService';
import InAppBrowserNotice from './InAppBrowserNotice';

// 銀行轉帳、信用卡用販創所的主色；LINE Pay 沿用它自己的綠色
const STORE_STYLE = {
    selected: 'border-store-500 bg-store-50',
    idle: 'border-bcs-border hover:border-store-300',
    radio: 'accent-store-500',
    icon: 'text-store-500',
};
const METHOD_STYLES = {
    [PAYMENT_METHODS.BANK_TRANSFER]: { ...STORE_STYLE, Icon: Landmark },
    [PAYMENT_METHODS.CREDIT_CARD]: { ...STORE_STYLE, Icon: CreditCard },
    [PAYMENT_METHODS.LINE_PAY]: {
        selected: 'border-green-500 bg-green-50',
        idle: 'border-bcs-border hover:border-green-300',
        radio: 'accent-green-500',
        icon: 'text-green-600',
        Icon: Smartphone,
    },
};

// Tailwind 只保留原始碼裡看得到的 class，所以依選項數量逐一寫出
const COLUMNS = { 2: 'sm:grid-cols-2', 3: 'sm:grid-cols-2 lg:grid-cols-3' };

/**
 * 結帳頁的付款方式。可以選哪些由 checkoutFlow.listPaymentOptions() 決定，這裡只負責畫出來。
 *
 * @param {object} props
 * @param {Array<{ method: string, title: string, hint: string, test: boolean }>} props.options
 * @param {string|null} props.note        線上付款沒有列出來的原因
 * @param {string} props.selected
 * @param {(method: string) => void} props.onSelect
 */
export default function PaymentMethodSelector({ options, note, selected, onSelect }) {
    return (
        <div className="bg-white p-6 rounded-lg shadow-sm border border-bcs-border">
            <h3 id="payment-method-title" className="text-lg font-serif font-bold text-bcs-black mb-4">
                付款方式
            </h3>
            <div role="radiogroup" aria-labelledby="payment-method-title" className={`grid grid-cols-1 gap-3 ${COLUMNS[options.length] || ''}`}>
                {options.map(({ method, title, hint, test }) => {
                    const { Icon, ...style } = METHOD_STYLES[method];
                    const isSelected = selected === method;
                    return (
                        <label
                            key={method}
                            className={`flex items-start gap-3 p-4 rounded-lg border-2 cursor-pointer transition-all ${isSelected ? style.selected : style.idle}`}
                        >
                            <input
                                type="radio"
                                name="paymentMethod"
                                value={method}
                                checked={isSelected}
                                onChange={() => onSelect(method)}
                                className={`mt-1 ${style.radio}`}
                            />
                            <div className="flex-1 min-w-0">
                                <div className="flex flex-wrap items-center gap-2 font-bold text-bcs-black">
                                    <Icon size={18} className={style.icon} aria-hidden="true" />
                                    {title}
                                    {test && (
                                        <span className="rounded bg-yellow-100 px-2 py-0.5 text-xs font-bold text-yellow-800">測試環境</span>
                                    )}
                                </div>
                                <div className="text-xs leading-relaxed text-bcs-muted mt-1">{hint}</div>
                            </div>
                        </label>
                    );
                })}
            </div>
            {note && <p className="mt-3 text-sm text-bcs-muted">{note}</p>}
            {selected === PAYMENT_METHODS.CREDIT_CARD && <InAppBrowserNotice className="mt-4" />}
        </div>
    );
}
