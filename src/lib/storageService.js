import { preparePublicImage } from './publicImagePrivacy.mjs';
import { supabase } from './supabaseClient';

/**
 * Uploads a file to the 'order-uploads' bucket.
 * Returns the public URL (or path) to be stored in the order.
 */
const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

export async function uploadFile(file) {
    if (!file) return null;

    if (file.size > MAX_FILE_SIZE_BYTES) {
        throw new Error(`檔案大小不能超過 10MB（目前 ${(file.size / 1024 / 1024).toFixed(1)}MB）`);
    }

    // Generate a unique file path: timestamp_random_filename
    const fileExt = file.name.split('.').pop();
    const fileName = `${Date.now()}_${Math.random().toString(36).substring(2, 15)}.${fileExt}`;
    const filePath = `uploads/${fileName}`;

    const { data, error } = await supabase.storage
        .from('order-uploads')
        .upload(filePath, file);

    if (error) {
        console.error('Upload Error:', error);
        throw error;
    }

    // Get Public URL
    const { data: publicUrlData } = supabase.storage
        .from('order-uploads')
        .getPublicUrl(filePath);

    return publicUrlData.publicUrl;
}

// Canvas 重新編碼必定丟棄所有 metadata（EXIF/GPS/XMP），作為
// preparePublicImage 解析失敗（特殊 JPEG trailing bytes 等）時的替代路徑；
// 代價是重新壓縮，只在罕見的 fallback 情況使用。
async function reencodeImage(file) {
    const bitmap = await createImageBitmap(file);
    try {
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        const type = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
        const blob = await new Promise((resolve, reject) =>
            canvas.toBlob(b => (b ? resolve(b) : reject(new Error('canvas toBlob failed'))), type, 0.92));
        return new File([blob], file.name, { type });
    } finally {
        bitmap.close();
    }
}

export async function uploadPublicImage(file) {
    let prepared;
    try {
        prepared = await preparePublicImage(file);
    } catch {
        try {
            prepared = await reencodeImage(file);
        } catch (error) {
            // 公開圖片絕不上傳未去識別化的原始位元組（fail closed）
            console.error('Public image sanitization failed:', error);
            throw new Error('圖片處理失敗，請將圖片重新匯出（另存新檔）後再上傳');
        }
    }
    return uploadFile(prepared);
}
