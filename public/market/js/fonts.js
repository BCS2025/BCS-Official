// 字型下載與快取：第一次（在工作室有好網路時）下載後存在瀏覽器 Cache，現場沒網路也能用
import { FONTS, fontById } from './catalog.js';

const CACHE = 'market-fonts-v1';
const loaded = new Map(); // id -> Promise<Font>

async function getBuffer(url, onProgress) {
  let cache = null;
  try { cache = await caches.open(CACHE); } catch { /* 非 https 時沒有 Cache API */ }
  if (cache) {
    const hit = await cache.match(url);
    if (hit) return hit.arrayBuffer();
  }
  const res = await fetch(url, { mode: 'cors' });
  if (!res.ok) throw new Error(`字型下載失敗 ${res.status}`);
  let buf;
  const total = +res.headers.get('content-length') || 0;
  if (onProgress && res.body && total) {
    const reader = res.body.getReader();
    const chunks = []; let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      onProgress(got / total);
    }
    const out = new Uint8Array(got); let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    buf = out.buffer;
  } else {
    buf = await res.arrayBuffer();
  }
  if (cache) {
    try { await cache.put(url, new Response(buf.slice(0), { headers: { 'Content-Type': 'font/ttf' } })); } catch { /* 空間不足就算了 */ }
  }
  return buf;
}

export function loadFont(id, onProgress) {
  const f = fontById(id);
  if (!loaded.has(f.id)) {
    const p = getBuffer(f.url, onProgress)
      .then(buf => window.opentype.parse(buf, { lowMemory: true }))
      .catch(err => { loaded.delete(f.id); throw err; });
    loaded.set(f.id, p);
  }
  return loaded.get(f.id);
}

export function fontIfReady(id) {
  return readyFonts.get(fontById(id).id) || null;
}
const readyFonts = new Map();
export async function ensureFont(id, onProgress) {
  const f = fontById(id);
  const font = await loadFont(f.id, onProgress);
  readyFonts.set(f.id, font);
  return font;
}

export async function cachedFontIds() {
  try {
    const cache = await caches.open(CACHE);
    const out = [];
    for (const f of FONTS) if (await cache.match(f.url)) out.push(f.id);
    return out;
  } catch { return []; }
}

/** 依序下載所有字型（進度 0~1） */
export async function preloadAll(onProgress) {
  const total = FONTS.reduce((s, f) => s + f.mb, 0);
  let done = 0;
  for (const f of FONTS) {
    await ensureFont(f.id, p => onProgress?.((done + p * f.mb) / total, f));
    done += f.mb;
    onProgress?.(done / total, f);
  }
}
