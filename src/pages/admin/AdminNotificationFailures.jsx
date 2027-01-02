import { useState, useEffect } from 'react';
import { AlertTriangle, RefreshCw, Trash2, CheckCircle, Loader2 } from 'lucide-react';
import { fetchFailureRecords } from '../../lib/adminOrderActions';
import { adminActionErrorMessage, clearFailuresConfirmText, deleteFailureConfirmText, sortFailures } from '../../lib/adminOrderView';
import { supabase } from '../../lib/supabaseClient';

const KINDS = {
    payment: { label: '金流異常', badge: 'bg-red-600 text-white', card: 'border-red-300' },
    logistics: { label: '物流異常', badge: 'bg-purple-100 text-purple-800', card: 'border-purple-200' },
    notification: { label: '通知未送出', badge: 'bg-yellow-100 text-yellow-800', card: 'border-gray-200' },
};

function formatDate(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    return d.toLocaleString('zh-TW', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** 刪除指定的紀錄；資料庫沒有刪掉任何一筆時視為失敗（沒有權限時資料庫不會回報錯誤，只是不刪） */
async function deleteRecords(ids) {
    const { data, error } = await supabase.from('notification_failures').delete().in('id', ids).select('id');
    if (error) throw error;
    if (!data?.length) throw new Error('資料庫沒有刪除任何紀錄（可能已被刪除，或目前的帳號沒有權限）。');
}

function FailureCard({ record, isDeleting, onDelete }) {
    const { failedAt, info } = record;
    const [isExpanded, setIsExpanded] = useState(false);
    const kind = KINDS[info.kind];

    return (
        <div className={`bg-white border rounded-xl overflow-hidden ${kind.card}`}>
            <div className="p-4 space-y-3">
                <div className="flex items-start justify-between gap-4">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
                        <span className={`text-xs font-bold px-2.5 py-1 rounded-full flex-shrink-0 ${kind.badge}`}>{kind.label}</span>
                        <h2 className="font-bold text-gray-900">{info.label}</h2>
                        <span className="text-sm text-gray-500">{formatDate(failedAt)}</span>
                    </div>
                    <button
                        onClick={() => onDelete(record)}
                        disabled={isDeleting}
                        className="flex flex-shrink-0 items-center gap-1 rounded-lg border border-gray-300 px-2.5 py-1.5 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                    >
                        {isDeleting ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle size={14} />}
                        已處理，刪除
                    </button>
                </div>

                <dl className="grid grid-cols-[4.5rem_1fr] gap-y-1 text-sm">
                    <dt className="text-gray-500">發生什麼</dt>
                    <dd className="text-gray-800">{info.meaning}</dd>
                    <dt className="text-gray-500">該怎麼做</dt>
                    <dd className="font-medium text-gray-900">{info.advice}</dd>
                </dl>

                {info.facts.length > 0 && (
                    <dl className="flex flex-wrap gap-x-6 gap-y-1 rounded-lg bg-gray-50 p-3 text-sm">
                        {info.facts.map(fact => (
                            <div key={fact.label} className="flex min-w-0 gap-2">
                                <dt className="flex-shrink-0 text-gray-500">{fact.label}</dt>
                                <dd className="break-all font-medium text-gray-800">{fact.value}</dd>
                            </div>
                        ))}
                    </dl>
                )}

                {info.untrustedNote && <p className="text-xs text-gray-500">{info.untrustedNote}</p>}

                <button
                    onClick={() => setIsExpanded(prev => !prev)}
                    aria-expanded={isExpanded}
                    className="text-xs text-blue-600 hover:text-blue-800"
                >
                    {isExpanded ? '收起完整資料' : '展開完整資料'}
                </button>
            </div>

            {isExpanded && (
                <div className="border-t border-gray-100 bg-gray-50 p-4">
                    <p className="text-xs text-gray-500 mb-2 font-mono font-bold">{info.contextText}</p>
                    <pre className="text-xs font-mono text-gray-700 whitespace-pre-wrap break-all bg-white border border-gray-200 rounded-lg p-3">
                        {info.payloadText}
                    </pre>
                </div>
            )}
        </div>
    );
}

export const AdminNotificationFailures = () => {
    const [items, setItems] = useState([]);
    const [isTruncated, setIsTruncated] = useState(false);
    const [isLoading, setIsLoading] = useState(true);
    const [loadError, setLoadError] = useState(null);
    const [deletingId, setDeletingId] = useState(null);

    useEffect(() => { load(); }, []);

    async function load() {
        setIsLoading(true);
        setLoadError(null);
        try {
            const { records, truncated } = await fetchFailureRecords();
            setItems(sortFailures(records));
            setIsTruncated(truncated);
        } catch (e) {
            console.error('Failed to load failure records:', e);
            setItems([]);
            setLoadError(adminActionErrorMessage(e, '讀取失敗，請稍後再試。'));
        } finally {
            setIsLoading(false);
        }
    }

    async function handleDelete(record) {
        if (!confirm(deleteFailureConfirmText(record))) return;
        const { id } = record;
        setDeletingId(id);
        try {
            await deleteRecords([id]);
            setItems(prev => prev.filter(i => i.id !== id));
        } catch (e) {
            console.error('Failed to delete a failure record:', e);
            alert(`刪除失敗：${adminActionErrorMessage(e)}`);
        } finally {
            setDeletingId(null);
        }
    }

    async function handleDeleteAll() {
        if (!confirm(clearFailuresConfirmText(items))) return;
        try {
            await deleteRecords(items.map(i => i.id));
        } catch (e) {
            console.error('Failed to clear failure records:', e);
            alert(`清除失敗：${adminActionErrorMessage(e)}`);
        }
        await load();
    }

    const paymentCount = items.filter(item => item.info.kind === 'payment').length;

    return (
        <div>
            {/* Header */}
            <div className="flex items-start justify-between gap-4 mb-8">
                <div>
                    <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
                        <AlertTriangle size={22} className="text-red-500" />
                        通知失敗與異常記錄
                    </h1>
                    <p className="text-sm text-gray-500 mt-1">
                        這裡列出需要您處理的事：金流與物流的異常，以及沒有成功送出的通知。處理完成後，請刪除該筆紀錄。
                    </p>
                </div>
                <div className="flex flex-shrink-0 items-center gap-2">
                    <button
                        onClick={load}
                        disabled={isLoading}
                        className="flex items-center gap-1.5 px-3 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 text-sm disabled:opacity-50"
                    >
                        <RefreshCw size={15} /> 重新整理
                    </button>
                    {items.length > 0 && (
                        <button
                            onClick={handleDeleteAll}
                            className="flex items-center gap-1.5 px-3 py-2 bg-red-50 border border-red-200 text-red-600 rounded-lg hover:bg-red-100 text-sm font-medium"
                        >
                            <Trash2 size={15} /> 全部清除
                        </button>
                    )}
                </div>
            </div>

            {isLoading && (
                <div className="flex justify-center py-20">
                    <Loader2 size={28} className="animate-spin text-gray-400" />
                </div>
            )}

            {!isLoading && loadError && (
                <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
                    <p className="font-bold">無法讀取紀錄，不代表沒有異常。</p>
                    <p className="mt-1">{loadError}</p>
                </div>
            )}

            {!isLoading && !loadError && items.length === 0 && (
                <div className="flex items-center gap-3 rounded-xl border border-green-200 bg-green-50 p-4">
                    <CheckCircle size={20} className="text-green-600 flex-shrink-0" />
                    <p className="text-sm text-green-800 font-medium">目前沒有需要處理的紀錄。</p>
                </div>
            )}

            {!isLoading && items.length > 0 && (
                <>
                    <p className="mb-4 text-sm text-gray-700">
                        共 <span className="font-black">{items.length}</span> 筆
                        {isTruncated && '（較早的紀錄沒有列出，處理完這些之後請重新整理）'}
                        {paymentCount > 0 && <span className="font-bold text-red-700">，其中 {paymentCount} 筆是金流異常，請優先處理</span>}。
                    </p>
                    <div className="space-y-3">
                        {items.map(item => (
                            <FailureCard key={item.id} record={item} isDeleting={deletingId === item.id} onDelete={handleDelete} />
                        ))}
                    </div>
                </>
            )}
        </div>
    );
};
