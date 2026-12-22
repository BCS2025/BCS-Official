// 工作室電腦：即時收單、下載雷雕 SVG、改狀態
import { STATUS, EVENT_NAME, productById, woodById, fontById, iconById } from './catalog.js';
import { previewSVG, engraveSVG, sheetSVG, cleanLines, escapeXml as esc } from './render.js';
import { ensureFont, fontIfReady } from './fonts.js';
import { api, DEMO, DEMO_HINT, onDemoChange } from './api.js';

const $app = document.getElementById('app');
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* noop */ } },
};
const S = {
  pin: LS.get('market_studio_pin_v1', ''),
  orders: new Map(),
  since: null,
  lastOk: null,
  online: true,
  sound: LS.get('market_studio_sound_v1', true),
  sheet: LS.get('market_studio_sheet_v1', { cols: 5, pitchX: 35, pitchY: 65, margin: 5, outline: true }),
  showDelivered: false,
  fresh: new Set(),
  busy: new Set(),
};
const money = n => `$${(n || 0).toLocaleString('zh-TW')}`;

function toast(msg, ms = 2600) {
  const el = document.createElement('div'); el.className = 'toast'; el.textContent = msg;
  document.body.appendChild(el); setTimeout(() => el.remove(), ms);
}

// ---------------------------------------------------------------- 提示音
let actx = null;
function beep() {
  if (!S.sound) return;
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    const t = actx.currentTime;
    [0, 0.18, 0.36].forEach((dt, i) => {
      const o = actx.createOscillator(), g = actx.createGain();
      o.frequency.value = [880, 1175, 1568][i];
      g.gain.setValueAtTime(0.0001, t + dt); g.gain.exponentialRampToValueAtTime(0.4, t + dt + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + dt + 0.16);
      o.connect(g).connect(actx.destination); o.start(t + dt); o.stop(t + dt + 0.17);
    });
  } catch { /* noop */ }
}

// ---------------------------------------------------------------- 登入
function renderLogin(err = '') {
  $app.innerHTML = `
  ${DEMO ? `<div class="demo-banner">${DEMO_HINT}</div>` : ''}
  <div class="center-card panel">
    <h2>工作室收單</h2>
    <p style="color:var(--muted);margin-top:-6px">${esc(EVENT_NAME)}</p>
    <div class="field"><label for="pin">工作室 PIN</label>
      <input id="pin" class="pin-input" type="password" inputmode="numeric" autocomplete="off" />
      <div class="err">${esc(err)}</div></div>
    <button class="btn primary big" style="width:100%" id="go">進入</button>
  </div>`;
  const go = async () => {
    const pin = $app.querySelector('#pin').value.trim();
    try {
      if (!(await api.checkPin('studio', pin))) return renderLogin('PIN 不對');
    } catch (e) { return renderLogin(e.message); }
    S.pin = pin; LS.set('market_studio_pin_v1', pin);
    beep(); // 先在使用者點擊時啟用音效
    start();
  };
  $app.querySelector('#go').onclick = go;
  $app.querySelector('#pin').onkeydown = e => { if (e.key === 'Enter') go(); };
  $app.querySelector('#pin').focus();
}

// ---------------------------------------------------------------- 收單
let pollTimer = null;
async function poll(full = false) {
  try {
    const since = full || !S.since ? null : new Date(new Date(S.since).getTime() - 60000).toISOString();
    const rows = await api.list(S.pin, since);
    let newOnes = 0, changed = !S.lastOk;
    for (const r of rows || []) {
      const old = S.orders.get(r.id);
      if (!old && S.lastOk) { newOnes++; S.fresh.add(r.id); }
      if (!old || old.updated_at !== r.updated_at || old.status !== r.status) { S.orders.set(r.id, r); changed = true; }
      if (!S.since || r.updated_at > S.since) S.since = r.updated_at;
    }
    S.lastOk = new Date(); S.online = true;
    if (newOnes) { beep(); toast(`收到 ${newOnes} 張新訂單`); }
    // 預先載入會用到的字型
    for (const r of rows || []) for (const it of r.items || []) if (!fontIfReady(it.fontId)) ensureFont(it.fontId).then(renderBoard).catch(() => {});
    if (changed) renderBoard(); else renderHeader();
  } catch (e) {
    S.online = false;
    if (e.auth) { clearInterval(pollTimer); LS.set('market_studio_pin_v1', ''); return renderLogin('PIN 已失效，請重新輸入'); }
    renderHeader();
  }
}

function start() {
  $app.innerHTML = `${DEMO ? `<div class="demo-banner">${DEMO_HINT}</div>` : ''}
    <div class="topbar" id="hdr"></div>
    <div class="settings" id="settings"></div>
    <div class="board" id="board"></div>`;
  renderSettings();
  poll(true);
  clearInterval(pollTimer);
  pollTimer = setInterval(() => poll(false), 3000);
  setInterval(() => poll(true), 60000);
  if (DEMO) onDemoChange(() => poll(false));
}

function counts() {
  const c = { new: 0, making: 0, done: 0, delivered: 0, cancelled: 0 };
  for (const o of S.orders.values()) c[o.status] = (c[o.status] || 0) + 1;
  return c;
}

function renderHeader() {
  const h = document.getElementById('hdr');
  if (!h) return;
  const c = counts();
  const ago = S.lastOk ? Math.round((Date.now() - S.lastOk) / 1000) : null;
  const conn = S.online && ago != null && ago < 20 ? `<span class="pill ok">● 即時連線（${ago} 秒前更新）</span>` : `<span class="pill bad">● 連線中斷${ago != null ? `（${ago} 秒前）` : ''}</span>`;
  h.innerHTML = `<h1>工作室收單</h1>${conn}
    <span class="pill">新 ${c.new}・製作中 ${c.making}・待送 ${c.done}・已送達 ${c.delivered}</span>
    <div class="sp"></div>
    <button class="btn sm" id="snd">${S.sound ? '🔔 提示音開' : '🔕 提示音關'}</button>
    <button class="btn sm" id="dl-making">下載「製作中」全部排版</button>`;
  h.querySelector('#snd').onclick = () => { S.sound = !S.sound; LS.set('market_studio_sound_v1', S.sound); if (S.sound) beep(); renderHeader(); };
  h.querySelector('#dl-making').onclick = () => downloadSheet([...S.orders.values()].filter(o => o.status === 'making'), '製作中全部');
  const n = c.new;
  document.title = n ? `(${n}) 新訂單｜工作室收單` : '比創空間｜工作室收單';
}
setInterval(renderHeader, 5000);

function renderSettings() {
  const s = S.sheet;
  const el = document.getElementById('settings');
  el.innerHTML = `<b>排版設定</b>
    <label>每列 <input type="number" min="1" max="20" data-k="cols" value="${s.cols}"> 個</label>
    <label>左右間距 <input type="number" min="5" max="300" step="0.5" data-k="pitchX" value="${s.pitchX}"> mm</label>
    <label>上下間距 <input type="number" min="5" max="300" step="0.5" data-k="pitchY" value="${s.pitchY}"> mm</label>
    <label>邊界 <input type="number" min="0" max="50" step="0.5" data-k="margin" value="${s.margin}"> mm</label>
    <label><input type="checkbox" data-k="outline" ${s.outline ? 'checked' : ''}> 附外框（藍線，定位用，雕刻前請隱藏）</label>
    <span class="sp"></span>
    <label><input type="checkbox" id="showdel" ${S.showDelivered ? 'checked' : ''}> 顯示已送達/取消</label>`;
  el.querySelectorAll('[data-k]').forEach(inp => inp.onchange = () => {
    const k = inp.dataset.k;
    S.sheet[k] = inp.type === 'checkbox' ? inp.checked : Math.max(0, +inp.value || 0);
    LS.set('market_studio_sheet_v1', S.sheet);
  });
  el.querySelector('#showdel').onchange = e => { S.showDelivered = e.target.checked; renderBoard(); };
}

const NEXT = { new: ['making', '開始製作', 'warn'], making: ['done', '做好了', 'blue'], done: ['delivered', '已送到攤位', 'ok'] };
const PREV = { making: 'new', done: 'making', delivered: 'done', cancelled: 'new' };

function itemDesc(it) {
  return [productById(it.productId).short, woodById(it.woodId).name.replace(/（.*）/, ''), fontById(it.fontId).name,
    it.orientation === 'v' ? '直' : '橫', it.iconId ? `${iconById(it.iconId)?.name}${it.iconPos === 'end' ? '(後)' : '(前)'}` : ''].filter(Boolean).join('・');
}

function orderCard(o) {
  const t = new Date(o.created_at);
  const mins = Math.round((Date.now() - t) / 60000);
  const nx = NEXT[o.status];
  const busy = S.busy.has(o.id);
  return `<div class="ocard ${S.fresh.has(o.id) ? 'fresh' : ''}" data-id="${o.id}">
    <div class="head"><span class="no">${esc(o.ticket)}</span>${o.customer_label ? `<span class="who">${esc(o.customer_label)}</span>` : ''}
      <span class="status-tag" style="background:${(STATUS[o.status] || STATUS.new).color}">${(STATUS[o.status] || STATUS.new).label}</span></div>
    <div class="meta">${t.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' })}（${mins} 分鐘前）・${money(o.total)}・${esc(o.pay_method || '')}・平板 ${esc(o.device || '')}</div>
    <div class="items">${(o.items || []).map((it, i) => `<div class="oitem">
      ${previewSVG(it, fontIfReady(it.fontId))}
      <div><div class="t">${esc(cleanLines(it).join(' / ') || '（只有圖案）')} ${it.qty > 1 ? `<span style="color:var(--bad)">×${it.qty}</span>` : ''}</div><div class="s">${esc(itemDesc(it))}</div></div>
      <button class="btn sm" data-dl="${i}">SVG</button></div>`).join('')}</div>
    ${o.note ? `<div class="warnbox">${esc(o.note)}</div>` : ''}
    <div class="acts">
      <button class="btn sm" data-sheet>下載整張排版</button>
      ${nx ? `<button class="btn ${nx[2]}" data-to="${nx[0]}" ${busy ? 'disabled' : ''}>${nx[1]}</button>` : ''}
      ${PREV[o.status] ? `<button class="btn sm ghost" data-to="${PREV[o.status]}" ${busy ? 'disabled' : ''}>↩ 退回</button>` : ''}
      ${o.status !== 'cancelled' && o.status !== 'delivered' ? `<button class="btn sm ghost" data-to="cancelled" ${busy ? 'disabled' : ''}>取消</button>` : ''}
    </div>
  </div>`;
}

function renderBoard() {
  renderHeader();
  const b = document.getElementById('board');
  if (!b) return;
  const all = [...S.orders.values()].sort((a, c) => a.created_at.localeCompare(c.created_at));
  const cols = [
    ['new', '新訂單'], ['making', '製作中'], ['done', '完成待送'],
  ];
  let html = cols.map(([st, name]) => {
    const list = all.filter(o => o.status === st);
    return `<div class="col"><h3>${name} <span class="n">${list.length}</span></h3>${list.map(orderCard).join('') || '<p style="color:var(--muted);margin:8px">—</p>'}</div>`;
  }).join('');
  if (S.showDelivered) {
    const list = all.filter(o => o.status === 'delivered' || o.status === 'cancelled').reverse();
    html += `<div class="col" style="grid-column:1/-1"><h3>已送達 / 取消 <span class="n">${list.length}</span></h3>
      <div class="board" style="padding:0">${list.map(orderCard).join('')}</div></div>`;
  }
  b.innerHTML = html;
  b.querySelectorAll('.ocard').forEach(card => {
    const o = S.orders.get(card.dataset.id);
    card.onclick = () => { if (S.fresh.delete(o.id)) card.classList.remove('fresh'); };
    card.querySelectorAll('[data-dl]').forEach(btn => btn.onclick = () => downloadItem(o, +btn.dataset.dl));
    card.querySelector('[data-sheet]').onclick = () => downloadSheet([o], o.ticket);
    card.querySelectorAll('[data-to]').forEach(btn => btn.onclick = () => setStatus(o, btn.dataset.to));
  });
}

async function setStatus(o, status) {
  if (status === 'cancelled' && !confirm(`確定取消 ${o.ticket}？`)) return;
  S.busy.add(o.id); renderBoard();
  try {
    const r = await api.setStatus(S.pin, o.id, status);
    if (r) { S.orders.set(r.id, r); if (r.updated_at > S.since) S.since = r.updated_at; }
  } catch (e) { toast(`更新失敗：${e.message}`); }
  S.busy.delete(o.id); S.fresh.delete(o.id); renderBoard();
}

// ---------------------------------------------------------------- 下載
function save(name, text) {
  const blob = new Blob([text], { type: 'image/svg+xml' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name.replace(/[\\/:*?"<>|]/g, '_');
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

async function fontsFor(items) {
  const out = {};
  for (const it of items) out[it.fontId] = out[it.fontId] || await ensureFont(it.fontId);
  return out;
}

async function downloadItem(o, i) {
  const it = o.items[i];
  try {
    const font = await ensureFont(it.fontId);
    const label = `${o.ticket}-${i + 1} ${cleanLines(it).join('') || '圖案'}`;
    save(`${o.ticket}_${i + 1}_${productById(it.productId).short}_${cleanLines(it).join('') || '圖案'}.svg`,
      engraveSVG(it, font, { outline: S.sheet.outline, title: label }));
  } catch (e) { toast(`字型載入失敗：${e.message}`); }
}

async function downloadSheet(orders, name) {
  const entries = [];
  for (const o of orders) (o.items || []).forEach((it, i) => { for (let k = 0; k < (it.qty || 1); k++) entries.push({ it, label: `${o.ticket}-${i + 1}${it.qty > 1 ? `(${k + 1}/${it.qty})` : ''} ${cleanLines(it).join('')}` }); });
  if (!entries.length) return toast('沒有要排版的品項');
  try {
    const fonts = await fontsFor(entries.map(e => e.it));
    // 不同款式分開排（尺寸不同、治具不同）
    const byProduct = {};
    for (const e of entries) (byProduct[e.it.productId] = byProduct[e.it.productId] || []).push(e);
    for (const [pid, list] of Object.entries(byProduct)) {
      const svg = sheetSVG(list.map(e => ({ item: e.it, font: fonts[e.it.fontId], label: e.label })), S.sheet);
      save(`${name}_${productById(pid).short}_${list.length}個.svg`, svg);
    }
    const order = entries.map((e, i) => `${i + 1}. ${e.label}`).join('\n');
    console.info('排版順序（左到右、上到下）\n' + order);
    toast(`已下載，排列順序：左→右、上→下（共 ${entries.length} 個）`, 4000);
  } catch (e) { toast(`字型載入失敗：${e.message}`); }
}

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('./sw.js').catch(() => {});

if (S.pin) {
  api.checkPin('studio', S.pin).then(ok => (ok ? start() : renderLogin())).catch(() => start());
} else renderLogin();
