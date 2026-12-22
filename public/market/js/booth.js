// 攤位平板：選商品 → 客製 → 擬真預覽 → 購物車 → 收款確認送單（離線也能先收，網路回來自動補送）
import { PRODUCTS, WOODS, FONTS, ICONS, PAY_METHODS, STATUS, EVENT_ID, EVENT_NAME, productById, woodById, fontById, iconById } from './catalog.js';
import { previewSVG, missingChars, cleanLines, escapeXml as esc } from './render.js';
import { ensureFont, fontIfReady, preloadAll, cachedFontIds } from './fonts.js';
import { api, DEMO, DEMO_HINT, uuid } from './api.js';

const $app = document.getElementById('app');
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* noop */ } },
};
const K = { setup: 'market_booth_setup_v1', cart: 'market_cart_v1', orders: `market_orders_v1_${EVENT_ID}`, counter: d => `market_counter_v1_${EVENT_ID}_${d}` };

function newDraft(productId = PRODUCTS[0].id) {
  const p = productById(productId);
  return { productId: p.id, woodId: WOODS[0].id, lines: ['', ''], orientation: p.defaultOrientation, fontId: FONTS[0].id, iconId: null, iconPos: 'start', qty: 1 };
}

const S = {
  setup: LS.get(K.setup, null), // { pin, device }
  draft: newDraft(),
  editing: null, // 正在修改的購物車索引
  cart: LS.get(K.cart, []),
  orders: LS.get(K.orders, []),
  overlay: null, // 'cart' | 'orders'
  ticket: null,
  pay: { method: PAY_METHODS[0], received: null, label: '' },
  online: navigator.onLine,
  syncing: false,
};
const saveCart = () => LS.set(K.cart, S.cart);
const saveOrders = () => LS.set(K.orders, S.orders);
const money = n => `$${n.toLocaleString('zh-TW')}`;
const cartTotal = () => S.cart.reduce((s, it) => s + it.unitPrice * it.qty, 0);
const pending = () => S.orders.filter(o => !o.synced).length;

function toast(msg, ms = 2600) {
  const el = document.createElement('div');
  el.className = 'toast'; el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

// ---------------------------------------------------------------- 設定 / 登入
async function renderSetup(err = '') {
  const cached = await cachedFontIds();
  const dev = S.setup?.device || 'A';
  $app.innerHTML = `
  ${DEMO ? `<div class="demo-banner">${DEMO_HINT}</div>` : ''}
  <div class="center-card panel">
    <h2>市集點單・平板設定</h2>
    <p style="color:var(--muted);margin-top:-6px">${esc(EVENT_NAME)}</p>
    <div class="field"><label>這台平板是</label>
      <div class="choices">${['A', 'B', 'C', 'D'].map(d => `<button class="choice ${d === dev ? 'on' : ''}" data-dev="${d}">平板 ${d}</button>`).join('')}</div>
      <div class="hint" style="margin:6px 0 0">取件號碼會用這個字母開頭，三台請選不同字母</div>
    </div>
    <div class="field"><label for="pin">攤位 PIN</label>
      <input id="pin" class="pin-input" type="password" inputmode="numeric" autocomplete="off" value="${esc(S.setup?.pin || '')}" />
      <div class="err" id="err">${esc(err)}</div>
    </div>
    <div class="field"><div class="lbl">字型（第一次要先下載，約 35MB，請在有 Wi-Fi 的地方做）</div>
      <div class="progress"><div id="bar" style="width:${(cached.length / FONTS.length) * 100}%"></div></div>
      <div class="hint" id="fontmsg" style="margin:6px 0 0">${cached.length === FONTS.length ? '字型都已存在這台平板 ✓' : `已存 ${cached.length}/${FONTS.length} 套`}</div>
    </div>
    <button class="btn primary big" style="width:100%" id="go">開始接單</button>
  </div>`;
  let device = dev;
  $app.querySelectorAll('[data-dev]').forEach(b => b.onclick = () => {
    device = b.dataset.dev;
    $app.querySelectorAll('[data-dev]').forEach(x => x.classList.toggle('on', x === b));
  });
  $app.querySelector('#go').onclick = async () => {
    const btn = $app.querySelector('#go');
    const pin = $app.querySelector('#pin').value.trim();
    const $err = $app.querySelector('#err');
    if (!pin) { $err.textContent = '請輸入 PIN'; return; }
    btn.disabled = true; btn.textContent = '確認中…';
    try {
      const ok = await api.checkPin('booth', pin);
      if (!ok) { $err.textContent = 'PIN 不對'; btn.disabled = false; btn.textContent = '開始接單'; return; }
    } catch (e) {
      // 沒網路時：若之前用過同一組 PIN 就讓它進去（送單時會再驗）
      if (!(e.network && S.setup?.pin === pin)) { $err.textContent = e.message; btn.disabled = false; btn.textContent = '開始接單'; return; }
    }
    S.setup = { pin, device };
    LS.set(K.setup, S.setup);
    btn.textContent = '下載字型中…';
    try {
      await preloadAll((p, f) => {
        $app.querySelector('#bar').style.width = `${Math.round(p * 100)}%`;
        $app.querySelector('#fontmsg').textContent = `下載中：${f.name} ${Math.round(p * 100)}%`;
      });
    } catch (e) {
      toast('有字型沒下載成功，用到時會再試');
    }
    renderShop();
  };
}

// ---------------------------------------------------------------- 主畫面
function topbar() {
  const n = pending();
  const sync = !S.online ? `<span class="pill bad">● 離線${n ? `，${n} 張待送` : ''}</span>`
    : n ? `<span class="pill warn">● ${n} 張待送出</span>` : `<span class="pill ok">● 已連線</span>`;
  const cnt = S.cart.reduce((s, i) => s + i.qty, 0);
  return `
  ${DEMO ? `<div class="demo-banner">${DEMO_HINT}</div>` : ''}
  <div class="topbar">
    <h1>比創空間・客製鑰匙圈</h1>
    <span class="pill">平板 ${esc(S.setup.device)}</span>
    ${sync}
    <div class="sp"></div>
    <button class="btn" data-act="orders">今日訂單</button>
    <button class="btn primary" data-act="cart">購物車 ${cnt ? `<span class="badge">${cnt}</span>` : ''}</button>
  </div>`;
}

function iconSVG(icon) {
  return `<svg viewBox="0 0 100 100"><path d="${icon.d}" fill="currentColor" fill-rule="${icon.rule || 'nonzero'}"/></svg>`;
}

function renderShop() {
  const d = S.draft;
  const P = productById(d.productId);
  const font = fontIfReady(d.fontId);
  const lineInputs = [0, 1].map(i => `
    <div class="text-row">
      <input class="text-input" data-line="${i}" value="${esc(d.lines[i] || '')}" placeholder="${i === 0 ? '第一行（必填或選圖案）' : '第二行（選填）'}" autocomplete="off" autocorrect="off" spellcheck="false" />
      <span class="count" data-count="${i}"></span>
    </div>`).join('');
  $app.innerHTML = `
  ${topbar()}
  <div class="shop">
    <div class="panel">
      <div class="field"><div class="lbl">1. 選款式</div>
        <div class="choices">${PRODUCTS.map(p => `
          <button class="choice prod-choice ${p.id === d.productId ? 'on' : ''}" data-prod="${p.id}">
            ${previewSVG({ productId: p.id, woodId: d.woodId, lines: ['比創'], orientation: p.defaultOrientation, fontId: d.fontId }, font)}
            <span>${esc(p.short)}</span><span class="price">${money(p.price)}</span>
          </button>`).join('')}</div>
      </div>
      <div class="field"><div class="lbl">2. 木頭顏色</div>
        <div class="choices">${WOODS.map(w => `<button class="choice ${w.id === d.woodId ? 'on' : ''}" data-wood="${w.id}"><span style="display:inline-block;width:18px;height:18px;border-radius:50%;background:${w.base};margin-right:6px;vertical-align:-3px"></span>${esc(w.name)}</button>`).join('')}</div>
      </div>
      <div class="field"><div class="lbl">3. 要刻的字 <span class="hint">每行最多 ${P.maxChars} 個字</span></div>
        ${lineInputs}
        <div id="warn"></div>
      </div>
      ${P.allowOrientation ? `<div class="field"><div class="lbl">排列方向</div>
        <div class="choices">
          <button class="choice ${d.orientation === 'v' ? 'on' : ''}" data-ori="v">直的 ↓</button>
          <button class="choice ${d.orientation === 'h' ? 'on' : ''}" data-ori="h">橫的 →</button>
        </div></div>` : ''}
      <div class="field"><div class="lbl">4. 字型</div>
        <div class="choices">${FONTS.map(f => `<button class="choice ${f.id === d.fontId ? 'on' : ''}" data-font="${f.id}">${esc(f.name)}</button>`).join('')}</div>
      </div>
      <div class="field"><div class="lbl">5. 小圖案 <span class="hint">選填</span></div>
        <div class="choices">
          <button class="choice icon-choice ${!d.iconId ? 'on' : ''}" data-icon="">不要</button>
          ${ICONS.map(ic => `<button class="choice icon-choice ${ic.id === d.iconId ? 'on' : ''}" data-icon="${ic.id}" title="${esc(ic.name)}">${iconSVG(ic)}</button>`).join('')}
        </div>
        ${d.iconId ? `<div class="choices" style="margin-top:10px">
          <button class="choice ${d.iconPos === 'start' ? 'on' : ''}" data-ipos="start">圖案在前</button>
          <button class="choice ${d.iconPos === 'end' ? 'on' : ''}" data-ipos="end">圖案在後</button></div>` : ''}
      </div>
      <div class="field"><div class="lbl">數量</div>
        <div class="qty"><button data-qty="-1">−</button><span>${d.qty}</span><button data-qty="1">＋</button></div>
      </div>
    </div>
    <div class="preview-pane">
      <div class="panel">
        <div class="preview-stage" id="stage"></div>
        <p class="preview-note">示意圖：實際木紋、顏色每塊都不一樣</p>
        <div class="addbar">
          <div class="sum">${esc(P.short)} × ${d.qty}　${money(P.price * d.qty)}</div>
          <div style="display:flex;gap:8px">
            ${S.editing != null ? '<button class="btn" data-act="cancel-edit">取消修改</button>' : '<button class="btn" data-act="reset">清除</button>'}
            <button class="btn primary big" id="add">${S.editing != null ? '更新' : '加入購物車'}</button>
          </div>
        </div>
      </div>
    </div>
  </div>
  ${S.overlay === 'cart' ? cartSheet() : ''}
  ${S.overlay === 'orders' ? ordersSheet() : ''}`;
  bindShop();
  updatePreview();
}

function validateDraft() {
  const d = S.draft;
  const P = productById(d.productId);
  const lines = cleanLines(d);
  const problems = [];
  d.lines.forEach((l, i) => { if ([...(l || '').trim()].length > P.maxChars) problems.push(`第${i + 1}行超過 ${P.maxChars} 個字`); });
  if (!lines.length && !d.iconId) problems.push('請輸入文字或選一個圖案');
  const font = fontIfReady(d.fontId);
  const miss = font ? missingChars(font, lines.join('')) : [];
  if (miss.length) problems.push(`「${fontById(d.fontId).name}」沒有這些字：${miss.join(' ')}，請換字型或改字`);
  return { problems, ready: !!font, empty: !lines.length && !d.iconId };
}

let previewToken = 0;
async function updatePreview() {
  const d = S.draft;
  const P = productById(d.productId);
  const stage = $app.querySelector('#stage');
  if (!stage) return;
  d.lines.forEach((l, i) => {
    const c = $app.querySelector(`[data-count="${i}"]`);
    if (c) { const n = [...(l || '').trim()].length; c.textContent = `${n}/${P.maxChars}`; c.style.color = n > P.maxChars ? 'var(--bad)' : ''; }
  });
  const token = ++previewToken;
  let font = fontIfReady(d.fontId);
  if (!font) {
    stage.innerHTML = previewSVG(d, null) + '<div class="loading">字型載入中…</div>';
    try { font = await ensureFont(d.fontId); } catch { stage.querySelector('.loading').textContent = '字型下載失敗，請確認網路後再點一次字型'; return; }
    if (token !== previewToken) return;
  }
  stage.innerHTML = previewSVG(d, font);
  const v = validateDraft();
  const warn = $app.querySelector('#warn');
  const showProblems = v.problems.filter(p => !(v.empty && p.startsWith('請輸入')));
  if (warn) warn.innerHTML = showProblems.length ? `<div class="warnbox">${showProblems.map(esc).join('<br>')}</div>` : '';
  const add = $app.querySelector('#add');
  if (add) add.disabled = !!v.problems.length;
  const sum = $app.querySelector('.addbar .sum');
  if (sum) sum.textContent = `${P.short} × ${d.qty}　${money(P.price * d.qty)}`;
}

function bindShop() {
  const d = S.draft;
  $app.querySelectorAll('[data-prod]').forEach(b => b.onclick = () => {
    const p = productById(b.dataset.prod);
    d.productId = p.id; d.orientation = p.defaultOrientation; renderShop();
  });
  $app.querySelectorAll('[data-wood]').forEach(b => b.onclick = () => { d.woodId = b.dataset.wood; renderShop(); });
  $app.querySelectorAll('[data-ori]').forEach(b => b.onclick = () => { d.orientation = b.dataset.ori; renderShop(); });
  $app.querySelectorAll('[data-font]').forEach(b => b.onclick = () => { d.fontId = b.dataset.font; renderShop(); });
  $app.querySelectorAll('[data-icon]').forEach(b => b.onclick = () => { d.iconId = b.dataset.icon || null; renderShop(); });
  $app.querySelectorAll('[data-ipos]').forEach(b => b.onclick = () => { d.iconPos = b.dataset.ipos; renderShop(); });
  $app.querySelectorAll('[data-qty]').forEach(b => b.onclick = () => { d.qty = Math.max(1, Math.min(20, d.qty + +b.dataset.qty)); renderShop(); });
  $app.querySelectorAll('[data-line]').forEach(inp => {
    let composing = false;
    inp.addEventListener('compositionstart', () => { composing = true; });
    inp.addEventListener('compositionend', () => { composing = false; d.lines[+inp.dataset.line] = inp.value; updatePreview(); });
    inp.addEventListener('input', () => { d.lines[+inp.dataset.line] = inp.value; if (!composing) updatePreview(); });
  });
  const add = $app.querySelector('#add');
  if (add) add.onclick = addToCart;
  bindCommon();
}

function bindCommon() {
  $app.querySelectorAll('[data-act]').forEach(b => b.onclick = e => act(b.dataset.act, b, e));
}

function addToCart() {
  const v = validateDraft();
  if (v.problems.length || !v.ready) return;
  const d = S.draft;
  const P = productById(d.productId);
  const item = { ...d, lines: d.lines.map(l => (l || '').trim()), unitPrice: P.price, productName: P.name };
  if (S.editing != null) { S.cart[S.editing] = item; S.editing = null; toast('已更新'); }
  else { S.cart.push(item); toast(`已加入購物車（共 ${S.cart.reduce((s, i) => s + i.qty, 0)} 個）`); }
  saveCart();
  S.draft = newDraft(d.productId);
  S.draft.woodId = d.woodId; S.draft.fontId = d.fontId;
  renderShop();
}

// ---------------------------------------------------------------- 購物車 / 收款
function itemLine(it, i, { actions = true } = {}) {
  const font = fontIfReady(it.fontId);
  const extra = [productById(it.productId).short, woodById(it.woodId).name.replace(/（.*）/, ''), fontById(it.fontId).name,
    it.orientation === 'v' ? '直' : '橫', it.iconId ? `圖案:${iconById(it.iconId)?.name}` : ''].filter(Boolean).join('・');
  return `<div class="line-item">
    ${previewSVG(it, font)}
    <div><div class="t">${esc(cleanLines(it).join(' / ') || '（只有圖案）')}</div><div class="s">${esc(extra)}</div>
      <div class="s">${money(it.unitPrice)} × ${it.qty} = <b>${money(it.unitPrice * it.qty)}</b></div></div>
    ${actions ? `<div class="acts"><button class="btn sm" data-act="edit" data-i="${i}">修改</button><button class="btn sm" data-act="del" data-i="${i}">刪除</button></div>` : '<div></div>'}
  </div>`;
}

function cartSheet() {
  const total = cartTotal();
  const rec = S.pay.received;
  const quick = [...new Set([total, 100, 200, 500, 1000].filter(v => v >= total))].slice(0, 4);
  return `<div class="overlay" data-act="close-bg"><div class="sheet">
    <div class="sheet-head"><h2>購物車</h2><button class="btn" data-act="close">繼續選購</button></div>
    <div class="sheet-body">
      ${S.cart.length ? S.cart.map((it, i) => itemLine(it, i)).join('') : '<p style="text-align:center;color:var(--muted);margin:40px 0">購物車是空的</p>'}
      ${S.cart.length ? `
      <div class="field" style="margin-top:16px"><label for="label">取件稱呼 <span class="hint">選填，例如「小明」或手機末三碼</span></label>
        <input id="label" class="text-input" style="font-size:22px" value="${esc(S.pay.label)}" maxlength="20" autocomplete="off" /></div>
      <div class="field"><div class="lbl">付款方式</div>
        <div class="choices">${PAY_METHODS.map(m => `<button class="choice ${m === S.pay.method ? 'on' : ''}" data-pay="${esc(m)}">${esc(m)}</button>`).join('')}</div></div>
      ${S.pay.method === '現金' ? `<div class="field"><div class="lbl">收現金 <span class="hint">選填，幫你算找零</span></div>
        <div class="cash-row">${quick.map(v => `<button class="choice ${rec === v ? 'on' : ''}" data-rec="${v}">${money(v)}</button>`).join('')}
        ${rec != null ? `<span class="change">找零 ${money(rec - total)}</span>` : ''}</div></div>` : ''}` : ''}
    </div>
    ${S.cart.length ? `<div class="sheet-foot">
      <div class="total-row"><span>合計 ${S.cart.reduce((s, i) => s + i.qty, 0)} 個</span><span class="n">${money(total)}</span></div>
      <button class="btn ok big" style="width:100%" data-act="checkout">✓ 已收款 ${money(total)}，送出訂單</button>
    </div>` : ''}
  </div></div>`;
}

function ordersSheet() {
  const list = [...S.orders].reverse();
  return `<div class="overlay" data-act="close-bg"><div class="sheet">
    <div class="sheet-head"><h2>今日訂單（平板 ${esc(S.setup.device)}）</h2>
      ${pending() ? '<button class="btn warn" data-act="resend">重送</button>' : ''}
      <button class="btn" data-act="close">關閉</button></div>
    <div class="sheet-body">
      ${list.length ? list.map(o => {
        const st = o.synced ? (STATUS[o.status] || STATUS.new) : { label: '待送到工作室', color: '#9ca3af' };
        return `<div class="order-row">
          <div class="top"><span class="no">${esc(o.ticket)}</span>${o.customerLabel ? `<b>${esc(o.customerLabel)}</b>` : ''}
            <span class="status-tag" style="background:${st.color}">${esc(st.label)}</span>
            <span style="flex:1"></span><span style="color:var(--muted);font-size:14px">${new Date(o.createdAt).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' })}・${money(o.total)}・${esc(o.payMethod)}</span></div>
          <div style="color:var(--muted);font-size:15px;margin-top:4px">${o.items.map(it => `${esc(cleanLines(it).join('/') || '圖案')} ×${it.qty}`).join('、')}</div>
          ${o.error ? `<div class="warnbox">${esc(o.error)}</div>` : ''}
        </div>`;
      }).join('') : '<p style="text-align:center;color:var(--muted);margin:40px 0">還沒有訂單</p>'}
      <div style="margin-top:24px;text-align:center"><button class="btn sm" data-act="logout">切換平板代號 / PIN</button></div>
    </div>
  </div></div>`;
}

function nextTicket() {
  const key = K.counter(S.setup.device);
  const n = (LS.get(key, 0) || 0) + 1;
  LS.set(key, n);
  return `${S.setup.device}-${String(n).padStart(3, '0')}`;
}

function checkout() {
  if (!S.cart.length) return;
  const label = ($app.querySelector('#label')?.value || '').trim();
  const order = {
    id: uuid(), event: EVENT_ID, ticket: nextTicket(), device: S.setup.device,
    customerLabel: label, payMethod: S.pay.method, total: cartTotal(), createdAt: new Date().toISOString(),
    items: S.cart.map(it => ({ productId: it.productId, productName: it.productName, woodId: it.woodId, lines: it.lines,
      orientation: it.orientation, fontId: it.fontId, iconId: it.iconId, iconPos: it.iconPos, qty: it.qty, unitPrice: it.unitPrice })),
    synced: false, status: 'new',
  };
  S.orders.push(order); saveOrders();
  S.cart = []; saveCart();
  S.pay = { method: PAY_METHODS[0], received: null, label: '' };
  S.overlay = null;
  S.ticket = order;
  renderTicket();
  flush();
}

function renderTicket() {
  const o = S.ticket;
  const el = document.createElement('div');
  el.className = 'ticket-screen';
  el.innerHTML = `
    <div class="msg">取件號碼</div>
    <div class="no">${esc(o.ticket)}</div>
    ${o.customerLabel ? `<div class="msg">${esc(o.customerLabel)}</div>` : ''}
    <div class="sub">${o.items.reduce((s, i) => s + i.qty, 0)} 個・${money(o.total)}・${esc(o.payMethod)}</div>
    <div class="sub" id="tstat">${o.synced ? '✓ 已送到工作室' : '傳送到工作室中…'}</div>
    <div class="msg">做好後會送到攤位，請記得號碼 😊</div>
    <button class="btn primary big" id="next">下一位客人</button>`;
  document.body.appendChild(el);
  el.querySelector('#next').onclick = () => { el.remove(); S.ticket = null; renderShop(); };
}

function act(a, el, ev) {
  if (a === 'cart') { S.overlay = 'cart'; renderShop(); }
  else if (a === 'orders') { S.overlay = 'orders'; renderShop(); pollStatus(); }
  else if (a === 'close' || (a === 'close-bg' && ev && ev.target === el)) {
    if (S.overlay === 'cart') S.pay.label = ($app.querySelector('#label')?.value || '').trim();
    S.overlay = null; renderShop();
  }
  else if (a === 'close-bg') return;
  else if (a === 'reset') { S.draft = newDraft(S.draft.productId); renderShop(); }
  else if (a === 'cancel-edit') { S.editing = null; S.draft = newDraft(S.draft.productId); renderShop(); }
  else if (a === 'edit') { const i = +el.dataset.i; S.draft = { ...S.cart[i], lines: [...S.cart[i].lines, '', ''].slice(0, 2) }; S.editing = i; S.overlay = null; renderShop(); }
  else if (a === 'del') { S.cart.splice(+el.dataset.i, 1); saveCart(); if (S.editing != null) S.editing = null; renderShop(); }
  else if (a === 'checkout') checkout();
  else if (a === 'resend') flush(true);
  else if (a === 'logout') { if (confirm('要重新設定平板代號和 PIN 嗎？（訂單紀錄會保留）')) { S.overlay = null; renderSetup(); } }
}

document.addEventListener('click', e => {
  const pay = e.target.closest('[data-pay]');
  if (pay) { S.pay.label = ($app.querySelector('#label')?.value || '').trim(); S.pay.method = pay.dataset.pay; S.pay.received = null; renderShop(); return; }
  const rec = e.target.closest('[data-rec]');
  if (rec) { S.pay.label = ($app.querySelector('#label')?.value || '').trim(); S.pay.received = +rec.dataset.rec; renderShop(); }
});

// ---------------------------------------------------------------- 同步
async function flush(manual = false) {
  if (S.syncing) return;
  const todo = S.orders.filter(o => !o.synced);
  if (!todo.length) { if (manual) toast('全部都送出了'); return; }
  S.syncing = true;
  let changed = false;
  for (const o of todo) {
    const { synced, status, error, ...payload } = o;
    try {
      const res = await api.submit(S.setup.pin, payload);
      o.synced = true; o.status = res?.status || 'new'; o.error = null; changed = true;
      S.online = true;
    } catch (e) {
      if (e.network) { S.online = false; o.error = null; break; }
      o.error = `送單失敗：${e.message}${e.auth ? '（請到「切換平板代號 / PIN」重新輸入）' : ''}`; changed = true;
    }
  }
  S.syncing = false;
  if (changed) saveOrders();
  refreshChrome();
  if (manual && pending()) toast('還有訂單沒送出，網路恢復後會自動再送');
}

async function pollStatus() {
  const ids = S.orders.filter(o => o.synced && !['delivered', 'cancelled'].includes(o.status)).slice(-100).map(o => o.id);
  if (!ids.length) return;
  try {
    const rows = await api.boothStatus(S.setup.pin, ids);
    let changed = false;
    for (const r of rows || []) {
      const o = S.orders.find(x => x.id === r.id);
      if (o && o.status !== r.status) {
        if (r.status === 'done') toast(`${o.ticket} 做好了，等送過來`);
        o.status = r.status; changed = true;
      }
    }
    S.online = true;
    if (changed) { saveOrders(); refreshChrome(); }
  } catch (e) { if (e.network) { S.online = false; refreshChrome(); } }
}

// 只更新上方狀態列與開著的訂單清單，不打斷正在輸入的欄位
function refreshChrome() {
  if (!S.setup || !$app.querySelector('.topbar')) return;
  const tmp = document.createElement('div');
  tmp.innerHTML = topbar();
  const nb = tmp.querySelector('.topbar');
  $app.querySelector('.topbar').replaceWith(nb);
  nb.querySelectorAll('[data-act]').forEach(b => b.onclick = e => act(b.dataset.act, b, e));
  if (S.overlay === 'orders') {
    const body = $app.querySelector('.overlay');
    tmp.innerHTML = ordersSheet();
    body.replaceWith(tmp.firstElementChild);
    bindCommon();
  }
  const t = document.getElementById('tstat');
  if (t && S.ticket) t.textContent = S.orders.find(o => o.id === S.ticket.id)?.synced ? '✓ 已送到工作室' : (S.online ? '傳送到工作室中…' : '目前離線，網路恢復後會自動送出');
}

window.addEventListener('online', () => { S.online = true; flush(); refreshChrome(); });
window.addEventListener('offline', () => { S.online = false; refreshChrome(); });
setInterval(() => { if (S.setup) flush(); }, 4000);
setInterval(() => { if (S.setup) pollStatus(); }, 10000);

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('./sw.js').catch(() => {});

if (S.setup?.pin) { renderShop(); ensureFont(S.draft.fontId).then(() => renderShop()).catch(() => {}); }
else renderSetup();
