// 後端呼叫：正式模式走 Supabase RPC；沒有設定或網址帶 ?demo=1 時用「示範模式」（存在這台瀏覽器，兩個分頁可互通）
import { EVENT_ID } from './catalog.js';

const params = new URLSearchParams(location.search);
const cfg = window.MARKET_CONFIG || {};
export const DEMO = params.has('demo') || !cfg.url || !cfg.key;

export class ApiError extends Error {
  constructor(message, { auth = false, network = false } = {}) {
    super(message);
    this.auth = auth;
    this.network = network;
  }
}

async function rpc(fn, body, { timeout = 12000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res;
  try {
    res = await fetch(`${cfg.url.replace(/\/$/, '')}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: cfg.key,
        Authorization: `Bearer ${cfg.key}`,
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
      cache: 'no-store',
    });
  } catch (e) {
    throw new ApiError('網路連不上', { network: true });
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* noop */ }
  if (!res.ok) {
    const msg = (data && (data.message || data.error)) || `伺服器錯誤 ${res.status}`;
    throw new ApiError(msg, { auth: /PIN/.test(msg) || data?.code === '28000', network: res.status >= 500 || res.status === 0 });
  }
  return data;
}

// ---------------- 示範模式 ----------------
const DEMO_KEY = 'market_demo_orders';
const DEMO_PINS = { booth: '1234', studio: '5678' };
const bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('market_demo') : null;
const demoLoad = () => { try { return JSON.parse(localStorage.getItem(DEMO_KEY) || '[]'); } catch { return []; } };
const demoSave = rows => { localStorage.setItem(DEMO_KEY, JSON.stringify(rows)); bc?.postMessage('changed'); };
const demoPinOk = (role, pin) => pin === DEMO_PINS[role] || (role === 'booth' && pin === DEMO_PINS.studio);
const delay = ms => new Promise(r => setTimeout(r, ms));
export function onDemoChange(cb) { bc?.addEventListener('message', cb); window.addEventListener('storage', e => { if (e.key === DEMO_KEY) cb(); }); }
export const DEMO_HINT = '示範模式：平板 PIN 1234、工作室 PIN 5678，資料只存在這台裝置';

const demo = {
  async checkPin(role, pin) { await delay(150); return demoPinOk(role, pin); },
  async submit(pin, order) {
    await delay(300);
    if (!demoPinOk('booth', pin)) throw new ApiError('PIN 錯誤', { auth: true });
    if (navigator.onLine === false) throw new ApiError('網路連不上', { network: true });
    const rows = demoLoad();
    let row = rows.find(r => r.id === order.id);
    if (!row) {
      const now = new Date().toISOString();
      row = { id: order.id, event: order.event, ticket: order.ticket, device: order.device, customer_label: order.customerLabel || null,
        items: order.items, total: order.total, pay_method: order.payMethod, status: 'new', note: order.note || null,
        client_created_at: order.createdAt, created_at: now, updated_at: now };
      rows.push(row);
      demoSave(rows);
    }
    return { id: row.id, ticket: row.ticket, status: row.status, created_at: row.created_at };
  },
  async boothStatus(pin, ids) {
    await delay(100);
    if (!demoPinOk('booth', pin)) throw new ApiError('PIN 錯誤', { auth: true });
    return demoLoad().filter(r => ids.includes(r.id)).map(r => ({ id: r.id, status: r.status, updated_at: r.updated_at }));
  },
  async list(pin, since) {
    await delay(100);
    if (!demoPinOk('studio', pin)) throw new ApiError('PIN 錯誤', { auth: true });
    return demoLoad().filter(r => r.event === EVENT_ID && (!since || r.updated_at > since));
  },
  async setStatus(pin, id, status) {
    await delay(150);
    if (!demoPinOk('studio', pin)) throw new ApiError('PIN 錯誤', { auth: true });
    const rows = demoLoad();
    const r = rows.find(x => x.id === id);
    if (r) { r.status = status; r.updated_at = new Date().toISOString(); demoSave(rows); }
    return r;
  },
};

const live = {
  checkPin: (role, pin) => rpc('market_check_pin', { p_role: role, p_pin: pin }),
  submit: (pin, order) => rpc('market_submit_order', { p_pin: pin, p_order: order }),
  boothStatus: (pin, ids) => rpc('market_booth_status', { p_pin: pin, p_ids: ids }),
  list: (pin, since) => rpc('market_list_orders', { p_pin: pin, p_event: EVENT_ID, p_since: since || null }),
  setStatus: (pin, id, status) => rpc('market_set_status', { p_pin: pin, p_id: id, p_status: status }),
};

export const api = DEMO ? demo : live;

export function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
