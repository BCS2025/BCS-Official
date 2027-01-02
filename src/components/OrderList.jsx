import { Trash2, Edit2, FileImage } from 'lucide-react';
import { Button } from './ui/Button';
import { formatCurrency } from '../lib/pricing';
import { getLabel } from '../utils/productLabels';

export default function OrderList({ items, products = [], onEdit, onDelete }) {
    if (items.length === 0) {
        return (
            <div className="text-center py-10 bg-store-50 rounded-lg border border-dashed border-bcs-border text-bcs-muted">
                尚未加入任何商品
            </div>
        );
    }

    const totalPrice = items.reduce((sum, item) => sum + item.price, 0);

    const getFieldLabel = (product, fieldName, value) => {
        if (!product) return value;
        const field = product.fields.find(f => f.name === fieldName);
        if (!field) return value;

        // If it's a select/multiselect field, find the option
        if (field.options) {
            const option = field.options.find(o => o.value === value);
            if (option) return option.label;
        }

        // Fallback: try static dictionary, then raw value
        const staticLabel = getLabel(value);
        return staticLabel !== value ? staticLabel : value;
    }

    const renderItemDetails = (item) => {
        const product = products.find(p => p.id === item.productId);
        if (!product) return null;

        return (
            <div className="text-xs text-bcs-muted space-y-1 mt-1">
                {product.fields.map(field => {
                    const value = item[field.name];
                    if (!value) return null;

                    // Condition Check
                    if (field.condition && !field.condition(item)) return null;

                    if (field.type === 'file') {
                        // 重新整理頁面後，存在瀏覽器裡的檔案只剩空殼，要請客人重新選擇
                        let displayName = '需要重新選擇檔案';
                        if (value instanceof File) displayName = value.name;
                        else if (typeof value === 'string') displayName = '已上傳圖檔';

                        return (
                            <div key={field.name} className="flex items-center gap-1 text-blue-600">
                                <FileImage size={12} />
                                <span>{field.label}: {displayName}</span>
                            </div>
                        );
                    }

                    const displayValue = getFieldLabel(product, field.name, value);
                    return (
                        <div key={field.name}>
                            <span className="text-bcs-muted mr-1">{field.label}:</span>
                            <span className="font-medium">{displayValue}</span>
                        </div>
                    );
                })}
            </div>
        );
    };

    return (
        <div className="space-y-4">
            <div className="overflow-hidden rounded-lg border border-bcs-border bg-white">
                <div className="overflow-x-auto">
                    <table className="w-full text-sm text-left">
                        <thead className="bg-store-50 text-bcs-black font-medium">
                            <tr>
                                <th className="px-4 py-3">商品內容</th>
                                <th className="px-4 py-3 text-center">數量</th>
                                <th className="px-4 py-3 text-right">金額</th>
                                <th className="px-4 py-3 text-center">操作</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-bcs-border">
                            {items.map((item) => {
                                const product = products.find(p => p.id === item.productId);
                                const isProofItem = product?.needsProof === true;
                                return (
                                <tr key={item._id} className="hover:bg-store-50">
                                    <td className="px-4 py-3">
                                        <div className="font-medium text-bcs-black text-base flex items-center gap-2 flex-wrap">
                                            <span>{item.productName}</span>
                                            {isProofItem && (
                                                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-orange-100 text-orange-700 border border-orange-200">
                                                    需對稿
                                                </span>
                                            )}
                                        </div>
                                        {renderItemDetails(item)}
                                        {isProofItem && (
                                            <div className="mt-1.5 text-xs">
                                                {item.proofFileLater ? (
                                                    <span className="inline-block bg-gray-100 text-gray-600 px-2 py-0.5 rounded border border-gray-200">
                                                        對稿檔：稍後上傳
                                                    </span>
                                                ) : item.proofFile?.name ? (
                                                    <span className="inline-flex items-center gap-1 text-blue-700">
                                                        <FileImage size={12} />
                                                        對稿檔：{item.proofFile.name}
                                                    </span>
                                                ) : (
                                                    <span className="inline-block bg-red-50 text-red-600 px-2 py-0.5 rounded border border-red-200">
                                                        對稿檔：尚未提供
                                                    </span>
                                                )}
                                            </div>
                                        )}
                                    </td>
                                    <td className="px-4 py-3 text-center font-medium">{item.quantity}</td>
                                    <td className="px-4 py-3 text-right font-medium text-bcs-black">{formatCurrency(item.price)}</td>
                                    <td className="px-4 py-3 text-center">
                                        <div className="flex justify-center gap-2">
                                            <Button size="sm" variant="ghost" onClick={() => onEdit(item)} className="h-8 w-8 p-0" title="編輯">
                                                <Edit2 size={16} />
                                            </Button>
                                            <Button size="sm" variant="ghost" onClick={() => onDelete(item._id)} className="h-8 w-8 p-0 text-red-500 hover:bg-red-50 hover:text-red-600" title="刪除">
                                                <Trash2 size={16} />
                                            </Button>
                                        </div>
                                    </td>
                                </tr>
                                );
                            })}
                        </tbody>
                        <tfoot className="bg-store-50 font-bold text-bcs-black border-t border-bcs-border">
                            <tr>
                                <td colSpan={2} className="px-4 py-3 text-right">總計</td>
                                <td className="px-4 py-3 text-right text-lg">{formatCurrency(totalPrice)}</td>
                                <td></td>
                            </tr>
                        </tfoot>
                    </table>
                </div>
            </div>
        </div>
    );
}
