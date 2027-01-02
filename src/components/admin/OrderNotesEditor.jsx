import { useState } from 'react';
import { Edit } from 'lucide-react';
import { Button } from '../ui/Button';
import { saveOrderNotes } from '../../lib/adminOrderActions';
import { adminActionErrorMessage } from '../../lib/adminOrderView';

/**
 * 訂單的內部備註。退款等操作會由系統在備註加上紀錄，所以儲存前會確認備註沒有在編輯期間被更新，
 * 避免把那些紀錄蓋掉（累計退款金額也是從備註計算的）。
 *
 * 使用時請以 key={order.id} 掛載，換一張訂單時輸入內容才會重置。
 *
 * @param {object} props
 * @param {object} props.order
 * @param {(order: object|null) => void} props.onUpdated  資料庫裡的最新訂單（已被刪除時為 null）
 */
export function OrderNotesEditor({ order, onUpdated }) {
    const current = order.admin_notes ?? '';
    const [base, setBase] = useState(current); // 開始編輯時的內容
    const [draft, setDraft] = useState(current);
    const [conflict, setConflict] = useState(false);
    const [isSaving, setIsSaving] = useState(false);

    // 備註被系統更新了，而店主沒有正在編輯的內容 → 直接換成最新的
    if (current !== base && draft === base) {
        setBase(current);
        setDraft(current);
    }

    const handleSave = async () => {
        setIsSaving(true);
        try {
            const result = await saveOrderNotes({ id: order.id, base, draft });
            onUpdated(result.order);
            if (!result.order) {
                alert('這張訂單已經被刪除，備註沒有儲存。');
                return;
            }
            const latest = result.order.admin_notes ?? '';
            setBase(latest);
            setConflict(!result.saved);
            alert(result.saved
                ? '備註更新成功！'
                : '備註在您編輯期間已經被更新（例如系統寫入了退款紀錄），所以沒有儲存，以免蓋掉新的內容。\n\n'
                    + '您輸入的文字還在；最新的備註列在輸入框下方，請合併後再儲存一次。');
        } catch (err) {
            console.error('Failed to save notes:', err);
            alert(`備註沒有儲存：${adminActionErrorMessage(err)}`);
        } finally {
            setIsSaving(false);
        }
    };

    return (
        <div className="p-4 bg-yellow-50 rounded-lg border border-yellow-200 shadow-sm">
            <div className="flex justify-between items-center mb-2">
                <h4 className="font-bold text-yellow-800 flex items-center gap-2"><Edit size={16} />內部備註 (僅管理員可見)</h4>
                <Button size="sm" onClick={handleSave} disabled={isSaving} className="bg-yellow-600 hover:bg-yellow-700 text-white h-8 border-none outline-none">
                    {isSaving ? '儲存中...' : '儲存備註'}
                </Button>
            </div>
            <textarea
                value={draft}
                onChange={e => setDraft(e.target.value)}
                aria-label="內部備註"
                placeholder="標記測試單、異常原因、或任何備註事項... (可作為未來搜尋依據)"
                className="w-full p-2 border border-yellow-300 rounded focus:border-yellow-500 outline-none text-sm bg-yellow-50/50 min-h-[60px]"
            />
            {conflict && (
                <div className="mt-2 text-xs text-yellow-900">
                    <p className="font-bold">目前資料庫裡的備註：</p>
                    <p className="mt-1 whitespace-pre-wrap break-words rounded border border-yellow-300 bg-white p-2">{base || '（空白）'}</p>
                </div>
            )}
        </div>
    );
}
