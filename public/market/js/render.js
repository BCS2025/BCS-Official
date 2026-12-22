// 文字排版、擬真預覽 SVG、雷雕 SVG（單位 mm）
// 依賴 opentype.js 的 Font 物件：平板預覽與工作室輸出用同一段程式 → 看到的就是雕出來的。
import { productById, woodById, iconById } from './catalog.js';

const LINE_GAP = 0.22; // em
const CHAR_GAP = 0.06; // 直書字距 em
const ICON_GAP = 0.25; // 圖案與文字距離 em
const BASELINE = 0.88; // 中文字 em 框頂到基線

const r3 = v => Math.round(v * 1000) / 1000;

export function cleanLines(item) {
  return (item.lines || []).map(l => (l || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 2);
}

export function missingChars(font, text) {
  if (!font) return [];
  const out = new Set();
  for (const ch of text) {
    if (ch === ' ') continue;
    if (font.charToGlyphIndex(ch) === 0) out.add(ch);
  }
  return [...out];
}

function bakePath(path, s, ox, oy) {
  let d = '';
  for (const c of path.commands) {
    const X = v => r3(ox + v * s), Y = v => r3(oy + v * s);
    if (c.type === 'M') d += `M${X(c.x)} ${Y(c.y)}`;
    else if (c.type === 'L') d += `L${X(c.x)} ${Y(c.y)}`;
    else if (c.type === 'C') d += `C${X(c.x1)} ${Y(c.y1)} ${X(c.x2)} ${Y(c.y2)} ${X(c.x)} ${Y(c.y)}`;
    else if (c.type === 'Q') d += `Q${X(c.x1)} ${Y(c.y1)} ${X(c.x)} ${Y(c.y)}`;
    else if (c.type === 'Z') d += 'Z';
  }
  return d;
}

function inkBox(paths) {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const p of paths) {
    if (!p.commands.length) continue;
    const b = p.getBoundingBox();
    if (b.x1 === b.x2 && b.y1 === b.y2) continue;
    x1 = Math.min(x1, b.x1); y1 = Math.min(y1, b.y1); x2 = Math.max(x2, b.x2); y2 = Math.max(y2, b.y2);
  }
  return Number.isFinite(x1) ? { x1, y1, x2, y2 } : null;
}

/**
 * 排版：回傳以 mm 為單位、已放進雕刻區的文字路徑與圖案位置
 * item: { productId, lines:[..], orientation:'h'|'v', iconId, iconPos:'start'|'end' }
 */
export function layout(item, font) {
  const product = productById(item.productId);
  const lines = cleanLines(item);
  const icon = iconById(item.iconId);
  const vertical = item.orientation === 'v';
  const paths = [];
  let blockW = 0, blockH = 0;

  if (font && lines.length) {
    if (vertical) {
      const n = lines.length;
      blockW = n + (n - 1) * LINE_GAP;
      const maxLen = Math.max(...lines.map(l => [...l].length));
      blockH = maxLen + (maxLen - 1) * CHAR_GAP;
      lines.forEach((line, li) => {
        const colX = blockW - 1 - li * (1 + LINE_GAP); // 第一行在最右
        [...line].forEach((ch, i) => {
          if (ch === ' ') return;
          const adv = font.getAdvanceWidth(ch, 1);
          paths.push(font.getPath(ch, colX + (1 - adv) / 2, i * (1 + CHAR_GAP) + BASELINE, 1));
        });
      });
    } else {
      const widths = lines.map(l => font.getAdvanceWidth(l, 1, { kerning: true }));
      blockW = Math.max(...widths);
      blockH = lines.length + (lines.length - 1) * LINE_GAP;
      lines.forEach((line, li) => {
        const x = (blockW - widths[li]) / 2;
        paths.push(font.getPath(line, x, li * (1 + LINE_GAP) + BASELINE, 1, { kerning: true }));
      });
    }
  }

  // 圖案放在文字的前或後（直書：上/下；橫書單行：左/右；橫書兩行：上/下）
  let iconBox = null;
  const hasText = paths.length > 0;
  const iconSize = hasText ? 1 : 1;
  let totalW = blockW, totalH = blockH, textDx = 0, textDy = 0;
  if (icon) {
    const alongY = vertical || lines.length > 1 || !hasText;
    const gap = hasText ? ICON_GAP : 0;
    if (alongY) {
      totalW = Math.max(blockW, iconSize);
      totalH = blockH + gap + iconSize;
      const ix = (totalW - iconSize) / 2;
      textDx = (totalW - blockW) / 2;
      if (item.iconPos === 'end') { iconBox = { x: ix, y: blockH + gap }; }
      else { iconBox = { x: ix, y: 0 }; textDy = iconSize + gap; }
    } else {
      totalH = Math.max(blockH, iconSize);
      totalW = blockW + gap + iconSize;
      const iy = (totalH - iconSize) / 2;
      textDy = (totalH - blockH) / 2;
      if (item.iconPos === 'end') { iconBox = { x: blockW + gap, y: iy }; }
      else { iconBox = { x: 0, y: iy }; textDx = iconSize + gap; }
    }
  }
  if (!totalW || !totalH) return { product, textD: '', icon: null, empty: true };

  for (const p of paths) {
    for (const c of p.commands) {
      if ('x' in c) { c.x += textDx; c.y += textDy; }
      if ('x1' in c) { c.x1 += textDx; c.y1 += textDy; }
      if ('x2' in c) { c.x2 += textDx; c.y2 += textDy; }
    }
  }

  const E = product.engrave;
  const s = Math.min(E.w / totalW, E.h / totalH, product.maxEm); // mm / em

  // 用實際墨水範圍置中（標稱框決定大小）
  const ink = inkBox(paths);
  let bx1 = ink ? ink.x1 : Infinity, by1 = ink ? ink.y1 : Infinity;
  let bx2 = ink ? ink.x2 : -Infinity, by2 = ink ? ink.y2 : -Infinity;
  if (iconBox) {
    bx1 = Math.min(bx1, iconBox.x); by1 = Math.min(by1, iconBox.y);
    bx2 = Math.max(bx2, iconBox.x + iconSize); by2 = Math.max(by2, iconBox.y + iconSize);
  }
  const ox = E.x + E.w / 2 - ((bx1 + bx2) / 2) * s;
  const oy = E.y + E.h / 2 - ((by1 + by2) / 2) * s;

  const textD = paths.map(p => bakePath(p, s, ox, oy)).join('');
  const iconOut = iconBox ? {
    d: icon.d,
    rule: icon.rule || 'nonzero',
    transform: `translate(${r3(ox + iconBox.x * s)} ${r3(oy + iconBox.y * s)}) scale(${r3((iconSize * s) / 100)})`,
  } : null;
  return { product, textD, icon: iconOut, emMM: r3(s), empty: false };
}

function shapeEl(shape, attrs = '') {
  if (shape.type === 'circle') {
    const r = shape.d / 2;
    return `<circle cx="${r}" cy="${r}" r="${r}" ${attrs}/>`;
  }
  return `<rect x="0" y="0" width="${shape.w}" height="${shape.h}" rx="${shape.r || 0}" ${attrs}/>`;
}
export function shapeSize(shape) {
  return shape.type === 'circle' ? { w: shape.d, h: shape.d } : { w: shape.w, h: shape.h };
}

function engravingEls(L, fill, extra = '') {
  let out = '';
  if (L.textD) out += `<path d="${L.textD}" fill="${fill}" ${extra}/>`;
  if (L.icon) out += `<path d="${L.icon.d}" fill="${fill}" fill-rule="${L.icon.rule}" transform="${L.icon.transform}" ${extra}/>`;
  return out;
}

let uidSeq = 0;
/** 擬真預覽（木紋＋皮繩＋金屬環），回傳 <svg> 字串 */
export function previewSVG(item, font, { className = '' } = {}) {
  const L = layout(item, font);
  const P = L.product;
  const wood = woodById(item.woodId);
  const { w, h } = shapeSize(P.shape);
  const u = 'p' + (++uidSeq);
  const vx = -10, vy = -40, vw = w + 20, vh = h + 46;
  const sx = P.strap.x, sw = P.strap.w, ry = P.strap.rivetY;
  const vertGrain = h >= w;
  const freq = vertGrain ? '0.9 0.035' : '0.035 0.9';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vx} ${vy} ${vw} ${vh}" class="${className}" role="img" aria-label="${P.name} 預覽">
<defs>
  <clipPath id="${u}c">${shapeEl(P.shape)}</clipPath>
  <linearGradient id="${u}w" x1="0" y1="0" x2="${vertGrain ? 1 : 0}" y2="${vertGrain ? 0 : 1}">
    <stop offset="0" stop-color="${wood.dark}"/><stop offset=".35" stop-color="${wood.light}"/>
    <stop offset=".7" stop-color="${wood.base}"/><stop offset="1" stop-color="${wood.dark}"/>
  </linearGradient>
  <filter id="${u}g" x="0" y="0" width="100%" height="100%">
    <feTurbulence type="fractalNoise" baseFrequency="${freq}" numOctaves="3" seed="${(item.lines || []).join('').length + 7}"/>
    <feColorMatrix type="matrix" values="0 0 0 0 ${parseInt(wood.dark.slice(1, 3), 16) / 400}  0 0 0 0 ${parseInt(wood.dark.slice(3, 5), 16) / 400}  0 0 0 0 ${parseInt(wood.dark.slice(5, 7), 16) / 400}  0 0 0 -1.6 1.25"/>
  </filter>
  <filter id="${u}b" x="-5%" y="-5%" width="110%" height="110%"><feGaussianBlur stdDeviation="0.07"/></filter>
  <linearGradient id="${u}m" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f4f4f4"/><stop offset=".45" stop-color="#9a9a9a"/><stop offset=".7" stop-color="#e6e6e6"/><stop offset="1" stop-color="#7a7a7a"/></linearGradient>
  <linearGradient id="${u}l" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#1e1611"/><stop offset=".5" stop-color="#3a2a1f"/><stop offset="1" stop-color="#1e1611"/></linearGradient>
  <filter id="${u}s" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0.6" dy="1.2" stdDeviation="1.1" flood-opacity=".28"/></filter>
</defs>
<circle cx="${sx}" cy="-25" r="11" fill="none" stroke="url(#${u}m)" stroke-width="1.7" filter="url(#${u}s)"/>
<g filter="url(#${u}s)">
  <g clip-path="url(#${u}c)">
    ${shapeEl(P.shape, `fill="url(#${u}w)"`)}
    <rect x="0" y="0" width="${w}" height="${h}" filter="url(#${u}g)" opacity=".55"/>
  </g>
  ${shapeEl(P.shape, `fill="none" stroke="${wood.dark}" stroke-width=".35" opacity=".8"`)}
  <g transform="translate(0.12 0.12)" opacity=".35">${engravingEls(L, '#fff')}</g>
  <g filter="url(#${u}b)" opacity=".92">${engravingEls(L, wood.ink)}</g>
  <path d="M${sx - sw / 2} ${ry + 4.5}V-12Q${sx - sw / 2} -15 ${sx - sw / 2 + 2} -15.5L${sx - 3} -15.5L${sx - 3} -13.5L${sx + 3} -13.5L${sx + 3} -15.5L${sx + sw / 2 - 2} -15.5Q${sx + sw / 2} -15 ${sx + sw / 2} -12V${ry + 4.5}Q${sx} ${ry + 6.5} ${sx - sw / 2} ${ry + 4.5}Z" fill="url(#${u}l)"/>
  <path d="M${sx - sw / 2 + 1.2} -11.5V${ry + 3}M${sx + sw / 2 - 1.2} -11.5V${ry + 3}" stroke="#8a6a50" stroke-width=".25" stroke-dasharray=".9 .6" fill="none"/>
  <circle cx="${sx}" cy="${ry}" r="2.3" fill="url(#${u}m)" stroke="#6b6b6b" stroke-width=".2"/>
  <circle cx="${sx}" cy="-9" r="1.6" fill="url(#${u}m)" stroke="#6b6b6b" stroke-width=".2"/>
</g>
</svg>`;
}

/** 雷雕用 SVG：實際尺寸 mm，文字已轉外框 */
export function engraveSVG(item, font, { outline = true, title = '' } = {}) {
  const L = layout(item, font);
  const { w, h } = shapeSize(L.product.shape);
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">
<title>${escapeXml(title)}</title>
${outline ? `<g id="outline"><title>外框-定位用勿雕</title>${shapeEl(L.product.shape, 'fill="none" stroke="#0000FF" stroke-width="0.1"')}</g>` : ''}
<g id="engrave"><title>雕刻</title>${engravingEls(L, '#000000')}</g>
</svg>`;
}

/**
 * 多件排版：entries = [{ item, font, label }]，依 cols/pitch 排成格狀
 * opts: { cols, pitchX, pitchY, margin, outline }
 */
export function sheetSVG(entries, { cols = 5, pitchX = 35, pitchY = 65, margin = 5, outline = true } = {}) {
  cols = Math.max(1, Math.min(cols, entries.length));
  const rows = Math.ceil(entries.length / cols);
  const W = r3(margin * 2 + (cols - 1) * pitchX + Math.max(...entries.map(e => shapeSize(productById(e.item.productId).shape).w)));
  const H = r3(margin * 2 + (rows - 1) * pitchY + Math.max(...entries.map(e => shapeSize(productById(e.item.productId).shape).h)));
  let outlines = '', engr = '';
  entries.forEach((e, i) => {
    const L = layout(e.item, e.font);
    const x = margin + (i % cols) * pitchX, y = margin + Math.floor(i / cols) * pitchY;
    const t = `transform="translate(${r3(x)} ${r3(y)})"`;
    outlines += `<g ${t}><title>${escapeXml(e.label || '')}</title>${shapeEl(L.product.shape, 'fill="none" stroke="#0000FF" stroke-width="0.1"')}</g>`;
    engr += `<g ${t}><title>${escapeXml(e.label || '')}</title>${engravingEls(L, '#000000')}</g>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}mm" height="${H}mm" viewBox="0 0 ${W} ${H}">
${outline ? `<g id="outline"><title>外框-定位用勿雕</title>${outlines}</g>` : ''}
<g id="engrave"><title>雕刻</title>${engr}</g>
</svg>`;
}

export function escapeXml(s) {
  return String(s).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
}

export function itemSummary(item) {
  const lines = cleanLines(item);
  return lines.join(' / ') || '（只有圖案）';
}
