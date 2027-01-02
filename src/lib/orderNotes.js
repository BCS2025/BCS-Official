/**
 * 訂單內部備註（orders.admin_notes）的共用寫法：退款等後台操作會在備註留下一行紀錄。
 * 後端 API 與後台頁面共用，不可引用任何伺服器或瀏覽器專屬的東西。
 */

// 比對條件會放進網址：備註太長時網址會超過資料庫服務的上限，整個更新反而會失敗
const MAX_COMPARABLE_LENGTH = 4000;
// 太長的備註只比對開頭與結尾各這麼多個字：系統的紀錄一律加在最後，一定比對得到
const EXCERPT_LENGTH = 150;

/** 備註用的台灣時間 */
export function taipeiNow() {
    return new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' });
}

/** 在備註最後加一行 */
export function appendNote(notes, line) {
    return notes ? `${notes}\n${line}` : line;
}

/**
 * 讓更新只在「備註還是剛才讀到的內容」時生效：
 * 連點兩次、或兩個人同時操作時只有第一個會成功，也不會把別人剛寫的備註蓋掉。
 */
export function whereNotesUnchanged(query, notes) {
    if (notes == null) return query.is('admin_notes', null);
    if (encodeURIComponent(notes).length <= MAX_COMPARABLE_LENGTH) return query.eq('admin_notes', notes);
    const characters = Array.from(notes); // 以「字」為單位切，表情符號才不會被切成兩半
    const literal = part => part.join('').replace(/[\\%_]/g, '\\$&'); // 這三個符號在 LIKE 裡有特殊意義
    return query.like('admin_notes', `${literal(characters.slice(0, EXCERPT_LENGTH))}%${literal(characters.slice(-EXCERPT_LENGTH))}`);
}

/**
 * 記錄信用卡退款時寫進備註的那一行（sumRecordedCardRefunds 靠這個格式加總，兩者要一起改）。
 * 分次退完的最後一次（wasPartial＋isFull）不寫「全額」：這次的金額並不等於訂單金額。
 */
export function cardRefundNote({ operator, amount, isFull, wasPartial = false }) {
    const kind = isFull ? (wasPartial ? '' : '全額') : '部分';
    const settled = isFull && wasPartial ? '；連同先前的退款已全數退還' : '';
    return `🔁 ${taipeiNow()} 由 ${operator} 記錄信用卡${kind}退款 $${amount}（於綠界廠商後台退刷${settled}）`;
}

/** 執行 LINE Pay 退款時寫進備註的那一行（listRecordedRefunds 靠這個格式讀出金額，兩者要一起改） */
export function linePayRefundNote({ operator, amount, isFull }) {
    return `🔁 ${taipeiNow()} 由 ${operator} 執行 LINE Pay ${isFull ? '全額' : '部分'}退款 $${amount}`;
}

/**
 * 備註裡記錄過的每一次退款金額（信用卡與 LINE Pay）。
 * 通知腳本的網址是公開的：收到退款通知時用這份清單核對金額，偽造的數字就不會寄給客人。
 */
export function listRecordedRefunds(notes) {
    const lines = String(notes ?? '').matchAll(/(?:記錄信用卡|執行 LINE Pay )(?:全額|部分)?退款 \$(\d{1,9})(?!\d)/g);
    return Array.from(lines, ([, amount]) => Number(amount));
}

/**
 * 備註裡先前記錄過的信用卡部分退款合計。
 * 備註可以由店主編輯，所以這個數字只用來防呆（避免記錄超過訂單金額），不是帳務依據。
 */
export function sumRecordedCardRefunds(notes) {
    let sum = 0;
    for (const [, amount] of String(notes ?? '').matchAll(/記錄信用卡部分退款 \$(\d{1,9})(?!\d)/g)) sum += Number(amount);
    return sum;
}

/** 加上這次會超過訂單金額時的說明（後台送出前與伺服器共用） */
export function refundOverTotalText(recorded, total) {
    return `內部備註裡已有部分退款共 $${recorded}，加上這次會超過訂單金額 $${total}。請核對金額；若先前的紀錄有誤，請先修改內部備註並儲存。`;
}
