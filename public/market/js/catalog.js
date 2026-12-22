// 市集點單：商品、字型、圖案設定（所有尺寸單位 mm）
// 要改商品／價格／尺寸，只要改這個檔案。

export const EVENT_ID = '2026-12-25-jenyo';
export const EVENT_NAME = '珍優聖誕公益二手市集';

// engrave：雕刻區（相對於木牌左上角），maxEm：單字最大高度上限
export const PRODUCTS = [
  {
    id: 'rect',
    name: '長方形木牌鑰匙圈',
    short: '長方形',
    price: 99,
    shape: { type: 'rect', w: 25, h: 55, r: 3 },
    strap: { x: 12.5, w: 10, rivetY: 5.5 },
    engrave: { x: 3, y: 13, w: 19, h: 39 },
    maxEm: 14,
    maxChars: 6,
    defaultOrientation: 'v',
    allowOrientation: true,
  },
  {
    id: 'round',
    name: '圓形木牌鑰匙圈',
    short: '圓形',
    price: 99,
    shape: { type: 'circle', d: 38 },
    strap: { x: 19, w: 10, rivetY: 5.5 },
    engrave: { x: 8, y: 13.5, w: 22, h: 19 },
    maxEm: 16,
    maxChars: 4,
    defaultOrientation: 'h',
    allowOrientation: true,
  },
];

export const WOODS = [
  { id: 'walnut', name: '胡桃木（深色）', base: '#7a5236', dark: '#5a3a24', light: '#94684a', ink: '#24150c' },
  { id: 'beech', name: '櫸木（淺色）', base: '#dcb98a', dark: '#c49a66', light: '#ecd2aa', ink: '#4a2a14' },
];

// 字型：Google Fonts 的完整 TTF（CORS 開放），平板預覽與工作室轉外框共用同一份 → 預覽＝雕刻檔
export const FONTS = [
  { id: 'sans', name: '黑體', sample: '永', url: 'https://fonts.gstatic.com/s/notosanstc/v40/-nFuOG829Oofr2wohFbTp9ifNAn722rq0MXz70e1_Co.ttf', mb: 7 },
  { id: 'serif', name: '明體', sample: '永', url: 'https://fonts.gstatic.com/s/notoseriftc/v37/XLYzIZb5bJNDGYxLBibeHZ0BnHwmuanx8cUaGX-9N-pD.ttf', mb: 10 },
  { id: 'kai', name: '楷體', sample: '永', url: 'https://fonts.gstatic.com/s/lxgwwenkaitc/v11/w8gAH20td8wNsI3f40DmtXZb4_M2Avkp.ttf', mb: 13 },
  { id: 'round', name: '圓體', sample: '永', url: 'https://fonts.gstatic.com/s/huninn/v9/OpNNnoINg9bQ4xkpjg.ttf', mb: 5 },
];

function circle(cx, cy, r, ccw = false) {
  const s = ccw ? 0 : 1;
  return `M${cx - r} ${cy}A${r} ${r} 0 1 ${s} ${cx + r} ${cy}A${r} ${r} 0 1 ${s} ${cx - r} ${cy}Z`;
}
function ellipse(cx, cy, rx, ry) {
  return `M${cx - rx} ${cy}A${rx} ${ry} 0 1 1 ${cx + rx} ${cy}A${rx} ${ry} 0 1 1 ${cx - rx} ${cy}Z`;
}
function starPath(n, R, r, cx = 50, cy = 52) {
  let d = '';
  for (let i = 0; i < n * 2; i++) {
    const rad = i % 2 ? r : R;
    const a = -Math.PI / 2 + (i * Math.PI) / n;
    d += `${i ? 'L' : 'M'}${(cx + rad * Math.cos(a)).toFixed(2)} ${(cy + rad * Math.sin(a)).toFixed(2)}`;
  }
  return d + 'Z';
}
function bar(angleDeg, len = 92, w = 9) {
  const a = (angleDeg * Math.PI) / 180;
  const c = Math.cos(a), s = Math.sin(a);
  const pts = [[-len / 2, -w / 2], [len / 2, -w / 2], [len / 2, w / 2], [-len / 2, w / 2]]
    .map(([x, y]) => [50 + x * c - y * s, 50 + x * s + y * c]);
  return 'M' + pts.map(p => p.map(v => v.toFixed(2)).join(' ')).join('L') + 'Z';
}

// 圖案：100x100 方框內的實心路徑
export const ICONS = [
  { id: 'heart', name: '愛心', d: 'M50 90C20 68 5 51 5 32C5 17 16 7 30 7C39 7 46 12 50 19C54 12 61 7 70 7C84 7 95 17 95 32C95 51 80 68 50 90Z' },
  { id: 'star', name: '星星', d: starPath(5, 48, 20) },
  { id: 'tree', name: '聖誕樹', d: 'M50 3L72 33L61 33L82 59L68 59L91 85L56 85L56 98L44 98L44 85L9 85L32 59L18 59L39 33L28 33Z' },
  { id: 'paw', name: '腳掌', d: [ellipse(50, 68, 24, 20), ellipse(22, 40, 9, 12), ellipse(40, 24, 9, 12), ellipse(60, 24, 9, 12), ellipse(78, 40, 9, 12)].join('') },
  {
    id: 'cat', name: '貓咪', rule: 'evenodd',
    d: 'M20 34L22 8L42 24Q50 21 58 24L78 8L80 34Q93 47 89 64Q83 92 50 93Q17 92 11 64Q7 47 20 34Z' + ellipse(36, 55, 5.5, 7) + ellipse(64, 55, 5.5, 7) + 'M45 69L55 69L50 75Z',
  },
  { id: 'snow', name: '雪花', d: [bar(90), bar(30), bar(150), ...[90, 30, 150].flatMap(a => [a, a + 180]).map(a => {
      const r = (a * Math.PI) / 180; const x = 50 + 30 * Math.cos(r), y = 50 + 30 * Math.sin(r);
      return circle(+x.toFixed(2), +y.toFixed(2), 6);
    })].join('') },
  {
    id: 'smile', name: '笑臉', rule: 'evenodd',
    d: circle(50, 50, 46) + ellipse(35, 38, 6, 8) + ellipse(65, 38, 6, 8) + 'M25 56Q50 86 75 56Q50 70 25 56Z',
  },
];

export const PAY_METHODS = ['現金', '轉帳', 'LINE Pay', '其他'];

export const STATUS = {
  new: { label: '新訂單', color: '#dc2626' },
  making: { label: '製作中', color: '#d97706' },
  done: { label: '完成待送', color: '#2563eb' },
  delivered: { label: '已送達', color: '#16a34a' },
  cancelled: { label: '已取消', color: '#6b7280' },
};

export const productById = id => PRODUCTS.find(p => p.id === id) || PRODUCTS[0];
export const woodById = id => WOODS.find(w => w.id === id) || WOODS[0];
export const fontById = id => FONTS.find(f => f.id === id) || FONTS[0];
export const iconById = id => ICONS.find(i => i.id === id) || null;
