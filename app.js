// 主治醫師排休抽籤 — 前端（純靜態網頁，資料與權限都在 Supabase）
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY, LOGIN_EMAIL_DOMAIN } from './config.js';

// ═══════════════════════════════════════════════════════════════════════════
// 共用工具
// ═══════════════════════════════════════════════════════════════════════════

const HALF = { AM: '上午', PM: '下午' };
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const PERIOD_STATUS = { draft: '草稿', open: '開放放籤', closed: '已截止', published: '已公布結果' };
const SLOT_STATUS = { open: '開放', closed: '不開放', holiday: '假日' };

/** 建立 DOM 元素：el('div', {class:'x', onclick}, '文字', child, [陣列]) */
function el(tag, props, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e && typeof v !== 'string') e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
}

function parseDate(d) {
  const [y, m, dd] = d.split('-').map(Number);
  return { y, m, d: dd, dow: new Date(Date.UTC(y, m - 1, dd)).getUTCDay() };
}
const fmtDate = (d) => { const p = parseDate(d); return `${p.m}/${p.d}（${WEEK[p.dow]}）`; };
const slotLabel = (s) => (s ? `${fmtDate(s.work_date)} ${HALF[s.half]}` : '（已刪除的時段）');
const fmtTime = (t) => (t ? new Date(t).toLocaleString('zh-TW', { hour12: false }) : '');
const periodLabel = (p) => `${p.year} 年 ${p.month} 月`;

function toast(msg, kind = 'ok') {
  document.querySelectorAll('.toast').forEach(x => x.remove());
  const t = el('div', { class: `toast ${kind}` }, msg);
  document.body.append(t);
  setTimeout(() => t.classList.add('show'), 10);
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, kind === 'err' ? 6000 : 3000);
}

/** 執行非同步動作：顯示忙碌、錯誤時跳提示。回傳 true 表示成功 */
async function act(fn) {
  document.body.classList.add('busy');
  try { await fn(); return true; }
  catch (e) { console.error(e); toast(friendlyError(e), 'err'); return false; }
  finally { document.body.classList.remove('busy'); }
}

function friendlyError(e) {
  const m = e?.message || String(e);
  if (/Invalid login credentials/i.test(m)) return '燈號或密碼錯誤。（忘記密碼請找管理員重設）';
  if (/rate limit|too many/i.test(m)) return '嘗試次數過多，請稍後再試。';
  if (/Failed to fetch|NetworkError/i.test(m)) return '無法連線到伺服器，請檢查網路。';
  if (/duplicate key.*login_code/i.test(m)) return '這個燈號已經有人使用。';
  return m;
}

/** Supabase 查詢：失敗就丟錯 */
async function q(promise) {
  const { data, error } = await promise;
  if (error) throw error;
  return data;
}

/** 分頁抓全部資料（PostgREST 預設一次最多 1000 筆） */
async function fetchAll(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const rows = await q(build().range(from, from + 999));
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

function downloadCsv(filename, rows) {
  const csv = '﻿' + rows.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = el('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })), download: filename });
  document.body.append(a); a.click(); a.remove();
}

// ═══════════════════════════════════════════════════════════════════════════
// 狀態
// ═══════════════════════════════════════════════════════════════════════════

const configured = !/YOUR-/.test(SUPABASE_URL + SUPABASE_ANON_KEY);
const sb = configured ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;

const S = {
  session: null, bootedFor: null,
  me: null, doctors: [], docById: new Map(),
  periods: [], pid: null,
  slots: [], slotById: new Map(),
  myBids: [],          // 資料庫裡我的籤 [{slot_id, ticket_no}]
  myList: [],          // 編輯中的籤序（slot_id 陣列，第 k 個 = k 號籤）
  stale: [],           // 已被關閉、儲存時會移除的時段
  myFixed: [],         // 管理員幫我預排的請假（占用 1..k 號）
  allBids: [],         // 所有人已儲存的籤（公開）
  othersBySlot: new Map(), // slot_id → 其他醫師的籤（依籤號排序）
  bidsAt: null,        // 放籤資料最後更新時間
  mineView: 'cal',     // 我的放籤：'cal' 月曆 / 'list' 列表
  listFilter: 'active',
  results: [], audit: [], auditScope: 'period',
  tab: 'mine', dragIdx: null,
};

const period = () => S.periods.find(p => p.id === S.pid) || null;
const ticketCount = () => S.slots.filter(s => s.status !== 'holiday').length;
const isAdmin = () => !!S.me?.is_admin;
const docName = (id) => S.docById.get(id)?.name ?? '（已刪除）';
// 我自己放的籤（不含預排），且時段仍開放
const savedOpenList = () => S.myBids.filter(b => !b.fixed).map(b => b.slot_id).filter(id => S.slotById.get(id)?.status === 'open');
const isDirty = () => S.stale.length > 0 || JSON.stringify(S.myList) !== JSON.stringify(savedOpenList());
const editable = () => period()?.status === 'open';

window.addEventListener('beforeunload', (e) => {
  if (S.me && editable() && isDirty()) { e.preventDefault(); e.returnValue = ''; }
});

// ═══════════════════════════════════════════════════════════════════════════
// 登入／註冊／重設密碼
// ═══════════════════════════════════════════════════════════════════════════

function renderSetupNeeded() {
  document.getElementById('app').replaceChildren(el('div', { class: 'auth-card' },
    el('h1', {}, '主治醫師排休抽籤'),
    el('p', { class: 'warn' }, '尚未設定 Supabase 連線。請編輯 config.js，填入 SUPABASE_URL 與 SUPABASE_ANON_KEY（見 README.md）。')));
}

/**
 * 帳號正規化（同 schema.sql normalize_code）：5562B → 5562、123 → 0123、VGHUSER → vghuser
 * 全數字的燈號必須剛好 4 碼；含英文字母的管理帳號可 4–20 碼。不合格回傳 null
 */
function normCode(c) {
  let v = String(c ?? '').trim().toLowerCase();
  if (/^\d{4}[a-z]$/.test(v)) v = v.slice(0, 4);
  else if (/^\d{1,3}$/.test(v)) v = v.padStart(4, '0');
  if (!/^[a-z0-9]{4,20}$/.test(v) || (/^\d+$/.test(v) && v.length !== 4)) return null;
  return v;
}

/** 醫師燈號：一定是 4 碼（管理帳號 vghuser 只能從 SQL Editor 建立） */
const normDoctorCode = (c) => { const v = normCode(c); return v && v.length === 4 ? v : null; };

/** 燈號 → Supabase Auth 內部帳號（與 schema.sql 的 login_email() 相同） */
const loginEmail = (code) => `${String(code).trim().toLowerCase()}@${LOGIN_EMAIL_DOMAIN}`;

function renderAuth() {
  const code = el('input', { placeholder: '燈號（4 碼）', autocomplete: 'username', maxlength: '20', required: true, class: 'code-input' });
  const pw = el('input', { type: 'password', placeholder: '密碼', autocomplete: 'current-password', required: true });
  const form = el('form', {
    class: 'auth-form',
    onsubmit: async (ev) => {
      ev.preventDefault();
      const c = normCode(code.value);   // 打成班表上的 5562B 也可以；管理帳號例如 vghuser
      if (!c) return toast('燈號是 4 碼', 'err');
      await act(async () => { await q(sb.auth.signInWithPassword({ email: loginEmail(c), password: pw.value })); });
    },
  }, code, pw, el('button', { type: 'submit', class: 'primary' }, '登入'),
    el('p', { class: 'muted small' }, '第一次登入：密碼是管理員給的預設密碼（麻專字號 6 碼），登入後需先修改密碼。', el('br'), '忘記密碼請找管理員重設。'));

  document.getElementById('app').replaceChildren(el('div', { class: 'auth-card' },
    el('h1', {}, '🗓️ 主治醫師排休抽籤'), form));
  code.focus();
}

/** 修改密碼；forced = 第一次登入（用預設密碼）必須先改才能使用 */
function renderChangePassword(forced) {
  const old = el('input', { type: 'password', placeholder: forced ? '目前密碼（預設密碼）' : '目前密碼', autocomplete: 'current-password' });
  const pw = el('input', { type: 'password', placeholder: '新密碼（至少 6 碼）', autocomplete: 'new-password' });
  const pw2 = el('input', { type: 'password', placeholder: '再輸入一次新密碼', autocomplete: 'new-password' });
  const card = el('div', { class: 'auth-card' },
    el('h1', {}, forced ? '請先設定新密碼' : '修改密碼'),
    forced && el('p', { class: 'muted small' }, `${S.me.name} 您好：您目前使用的是預設密碼，請先改成自己的密碼才能開始使用。`),
    el('form', {
      class: 'auth-form',
      onsubmit: async (ev) => {
        ev.preventDefault();
        const ok = await act(async () => {
          if (pw.value.length < 6) throw new Error('新密碼至少 6 碼');
          if (pw.value !== pw2.value) throw new Error('兩次輸入的新密碼不一致');
          await q(sb.rpc('change_my_password', { p_old: old.value, p_new: pw.value }));
          S.me.must_change_password = false;
        });
        if (!ok) return;
        toast('密碼已更新');
        if (forced) { await act(loadAll); }
        renderApp();
      },
    }, old, pw, pw2,
      el('button', { type: 'submit', class: 'primary' }, '儲存新密碼'),
      forced
        ? el('button', { type: 'button', onclick: () => sb.auth.signOut() }, '登出')
        : el('button', { type: 'button', onclick: () => renderApp() }, '取消')));
  document.getElementById('app').replaceChildren(card);
  old.focus();
}

// ═══════════════════════════════════════════════════════════════════════════
// 載入資料
// ═══════════════════════════════════════════════════════════════════════════

async function boot() {
  if (!S.session) return renderAuth();
  if (S.bootedFor === S.session.user.id && S.me) return;
  S.bootedFor = S.session.user.id;
  const ok = await act(async () => {
    S.me = await q(sb.from('doctors').select('*').eq('auth_user_id', S.session.user.id).maybeSingle());
  });
  if (!ok) return;
  if (!S.me || !S.me.active) {
    document.getElementById('app').replaceChildren(el('div', { class: 'auth-card' },
      el('h1', {}, '無法使用'),
      el('p', {}, S.me ? '您的帳號已被停用，請聯絡管理員。' : '您的帳號沒有連結到主治醫師名單，請聯絡管理員。'),
      el('button', { onclick: () => sb.auth.signOut() }, '登出')));
    return;
  }
  S.tab = S.me.is_doctor ? 'mine' : 'a-period';   // 純管理帳號沒有「我的放籤」
  if (S.me.must_change_password) return renderChangePassword(true);
  await act(loadAll);
  renderApp();
}

async function loadAll() {
  const [doctors, periods] = await Promise.all([
    q(sb.from('doctors').select('*').order('name')),
    q(sb.from('periods').select('*').order('year', { ascending: false }).order('month', { ascending: false })),
  ]);
  S.doctors = doctors;
  S.docById = new Map(doctors.map(d => [d.id, d]));
  S.me = S.docById.get(S.me.id) || S.me;
  S.periods = periods;
  const remembered = localStorage.getItem('leave.pid');
  if (!periods.some(p => p.id === S.pid)) {
    S.pid = periods.some(p => p.id === remembered) ? remembered
      : (periods.find(p => p.status === 'open') || periods[0])?.id ?? null;
  }
  await loadPeriod();
}

async function loadPeriod() {
  const p = period();
  S.slots = []; S.slotById = new Map(); S.myBids = []; S.myList = []; S.stale = [];
  S.results = []; setAllBids([]);
  if (!p) return;
  const [slots, bids] = await Promise.all([
    q(sb.from('slots').select('*').eq('period_id', p.id).order('work_date').order('half')),
    fetchBids(p.id),
  ]);
  S.slots = slots;
  S.slotById = new Map(slots.map(s => [s.id, s]));
  setAllBids(bids);
  S.myList = savedOpenList();
  S.stale = p.status === 'open' ? S.myBids.filter(b => !b.fixed).map(b => b.slot_id).filter(id => S.slotById.get(id)?.status !== 'open') : [];
  if (isAdmin() || p.status === 'published') {
    S.results = await fetchAll(() => sb.from('results').select('*').eq('period_id', p.id).order('slot_id').order('rank'));
  }
}

const fetchBids = (pid) =>
  fetchAll(() => sb.from('bids').select('slot_id, doctor_id, ticket_no, fixed, note').eq('period_id', pid).order('slot_id').order('doctor_id'));

function setAllBids(bids) {
  S.allBids = bids;
  S.myBids = bids.filter(b => b.doctor_id === S.me.id).sort((a, b) => a.ticket_no - b.ticket_no);
  S.myFixed = S.myBids.filter(b => b.fixed);
  S.othersBySlot = new Map();
  for (const b of bids) {
    if (b.doctor_id === S.me.id) continue;
    if (!S.othersBySlot.has(b.slot_id)) S.othersBySlot.set(b.slot_id, []);
    S.othersBySlot.get(b.slot_id).push(b);
  }
  for (const arr of S.othersBySlot.values()) arr.sort((a, b) => a.ticket_no - b.ticket_no);
  S.bidsAt = new Date();
}

/** 只更新別人的籤（不動自己還沒儲存的籤序） */
async function refreshBids() {
  const p = period();
  if (!p) return;
  setAllBids(await fetchBids(p.id));
}

// 開放放籤期間，每 20 秒自動更新別人的籤
setInterval(async () => {
  if (!S.me || S.tab !== 'mine' || !editable() || document.hidden || S.dragIdx != null) return;
  if (document.body.classList.contains('busy')) return;
  const f = document.activeElement;
  if (f && f.tagName === 'INPUT' && document.getElementById('view')?.contains(f)) return;
  try { await refreshBids(); rerenderView(); } catch (e) { console.warn('自動更新失敗', e); }
}, 20000);

async function reload() {
  if (await act(loadAll)) renderApp();
}

// ═══════════════════════════════════════════════════════════════════════════
// 版面
// ═══════════════════════════════════════════════════════════════════════════

const TABS = [
  ['mine', '我的放籤', () => !!S.me?.is_doctor],
  ['results', '抽籤結果', () => isAdmin() || period()?.status === 'published'],
  ['a-period', '月份設定', isAdmin],
  ['a-slots', '時段設定', isAdmin],
  ['a-fixed', '預排請假', isAdmin],
  ['a-bids', '放籤總覽', isAdmin],
  ['a-draw', '抽籤', isAdmin],
  ['a-doctors', '醫師名單', isAdmin],
  ['a-audit', '編輯紀錄', isAdmin],
];

function renderApp() {
  if (!TABS.some(([k, , show]) => k === S.tab && show())) S.tab = TABS.find(([, , show]) => show())[0];

  const periodSelect = el('select', {
    onchange: async (e) => {
      if (editable() && isDirty() && !confirm('籤序尚未儲存，確定要切換月份？')) { e.target.value = S.pid; return; }
      S.pid = e.target.value;
      localStorage.setItem('leave.pid', S.pid);
      if (await act(loadPeriod)) renderApp();
    },
  }, S.periods.length
    ? S.periods.map(p => el('option', { value: p.id, selected: p.id === S.pid }, `${periodLabel(p)}・${PERIOD_STATUS[p.status]}`))
    : el('option', {}, '（尚無月份）'));

  const header = el('header', { class: 'top' },
    el('div', { class: 'brand' }, '🗓️ 主治醫師排休抽籤'),
    el('div', { class: 'top-right' },
      periodSelect,
      el('button', { class: 'ghost', title: '重新整理', onclick: reload }, '↻'),
      el('span', { class: 'me' }, S.me.name, isAdmin() && el('span', { class: 'badge admin' }, '管理員')),
      el('button', { class: 'ghost', onclick: () => {
        if (editable() && isDirty() && !confirm('籤序尚未儲存，確定要離開去改密碼？')) return;
        renderChangePassword(false);
      } }, '修改密碼'),
      el('button', { class: 'ghost', onclick: async () => {
        if (editable() && isDirty() && !confirm('籤序尚未儲存，確定要登出？')) return;
        await sb.auth.signOut();
      } }, '登出')));

  const nav = el('nav', { class: 'tabs' },
    TABS.filter(([, , show]) => show()).map(([k, label]) =>
      el('button', { class: (S.tab === k ? 'active ' : '') + (k.startsWith('a-') ? 'admin-tab' : ''), onclick: () => { S.tab = k; renderApp(); } }, label)));

  document.getElementById('app').replaceChildren(header, nav, el('main', { id: 'view' }, renderView()));
}

function renderView() {
  try {
    switch (S.tab) {
      case 'mine': return viewMine();
      case 'results': return viewResults();
      case 'a-period': return viewAdminPeriod();
      case 'a-slots': return viewAdminSlots();
      case 'a-fixed': return viewAdminFixed();
      case 'a-bids': return viewAdminBids();
      case 'a-draw': return viewAdminDraw();
      case 'a-doctors': return viewAdminDoctors();
      case 'a-audit': return viewAdminAudit();
    }
  } catch (e) {
    console.error(e);
    return el('p', { class: 'warn' }, '畫面錯誤：' + e.message);
  }
}

function rerenderView() {
  const v = document.getElementById('view');
  if (v) v.replaceChildren(renderView());
}

const emptyState = (text) => el('div', { class: 'empty' }, text);

function statusBanner(p) {
  const text = {
    draft: '此月份還在草稿階段，醫師看不到。',
    open: '開放放籤中：請選擇想請假的時段並排好順序，記得按「儲存」。',
    closed: '放籤已截止，等待抽籤與公布結果。',
    published: '結果已公布。',
  }[p.status];
  return el('div', { class: `banner st-${p.status}` },
    el('strong', {}, `${periodLabel(p)}・${PERIOD_STATUS[p.status]}`), '　', text,
    p.note && el('div', { class: 'note' }, '📢 ', p.note));
}

/** 月曆：每週一列（週一～週五），每天上午／下午兩格 */
function calendar(cellFn, dayExtraFn) {
  const days = new Map();
  for (const s of S.slots) {
    if (!days.has(s.work_date)) days.set(s.work_date, {});
    days.get(s.work_date)[s.half] = s;
  }
  const p = period();
  const firstDow = (new Date(Date.UTC(p.year, p.month - 1, 1)).getUTCDay() + 6) % 7; // 週一=0
  const grid = el('div', { class: 'cal' },
    ['一', '二', '三', '四', '五'].map((w, i) => el('div', { class: 'cal-head', style: `grid-column:${i + 1};grid-row:1` }, `週${w}`)));
  for (const [date, halves] of [...days.entries()].sort()) {
    const d = parseDate(date);
    const row = Math.floor((d.d - 1 + firstDow) / 7) + 2;
    const allHoliday = ['AM', 'PM'].every(h => halves[h]?.status === 'holiday');
    grid.append(el('div', { class: 'day' + (allHoliday ? ' is-holiday' : ''), style: `grid-column:${d.dow};grid-row:${row}` },
      el('div', { class: 'day-head' }, el('span', { class: 'day-num' }, `${d.m}/${d.d}`), dayExtraFn?.(date, halves, allHoliday)),
      cellFn(halves.AM, 'AM'), cellFn(halves.PM, 'PM')));
  }
  return el('div', { class: 'cal-wrap' }, grid);
}

// ═══════════════════════════════════════════════════════════════════════════
// 醫師：我的放籤
// ═══════════════════════════════════════════════════════════════════════════

const myResultFor = (slotId) => S.results.find(r => r.slot_id === slotId && r.doctor_id === S.me.id);

const myFixedFor = (slotId) => S.myFixed.find(b => b.slot_id === slotId);

/** 我在某時段的籤號：預排用固定號碼；自己放的 = 預排張數 + 清單位置 */
function myTicketFor(slotId) {
  const f = myFixedFor(slotId);
  if (f) return f.ticket_no;
  if (editable()) { const i = S.myList.indexOf(slotId); return i >= 0 ? S.myFixed.length + i + 1 : null; }
  return S.myBids.find(b => b.slot_id === slotId)?.ticket_no ?? null;
}

function togglePick(slotId) {
  if (myFixedFor(slotId)) return toast('這是管理員幫你預排的請假，已自動占用籤號，不能取消（請洽管理員）', 'err');
  const i = S.myList.indexOf(slotId);
  if (i >= 0) S.myList.splice(i, 1);
  else {
    if (S.myFixed.length + S.myList.length >= ticketCount()) return toast(`籤已用完（每人 ${ticketCount()} 張）`, 'err');
    S.myList.push(slotId);
  }
  rerenderView();
}

function moveItem(from, to) {
  if (to < 0 || to >= S.myList.length || from === to) return;
  const [x] = S.myList.splice(from, 1);
  S.myList.splice(to, 0, x);
  rerenderView();
}

async function saveMine() {
  const ok = await act(async () => {
    await q(sb.rpc('set_my_bids', { p_period: S.pid, p_slots: S.myList }));
    await loadPeriod();
  });
  if (ok) { toast('已儲存籤序'); rerenderView(); }
}

/**
 * 某時段的競爭狀況：用我「目前編輯中」的籤號，對照別人「已儲存」的籤。
 * 門檻 = 別人之中第 N 小的籤號（N = 上限）。我的號碼 < 門檻 → 目前排得進去；= 門檻 → 同號抽籤；> 門檻 → 候補。
 */
function slotInfo(s) {
  const others = S.othersBySlot.get(s.id) || [];
  const cap = s.capacity;
  const mine = myTicketFor(s.id);
  const mineFixed = !!myFixedFor(s.id);
  // 預排請假先占名額，剩下的名額才比籤號
  const fixedCount = others.filter(b => b.fixed).length + (mineFixed ? 1 : 0);
  const normal = others.filter(b => !b.fixed);
  const capLeft = cap - fixedCount;
  const cutoff = capLeft > 0 && normal.length >= capLeft ? normal[capLeft - 1].ticket_no : null;
  const status = mineFixed ? 'fixed'
    : mine ? (capLeft <= 0 ? 'out' : standing(mine, normal.map(b => b.ticket_no), capLeft)) : null;
  return { slotId: s.id, others, normal, cap, capLeft, fixedCount, mine, mineFixed, cutoff, status };
}

/** 籤號 no 在其他號碼 rest 之中的處境：safe 排得進去 / tie 同號要抽 / out 候補 */
function standing(no, rest, cap) {
  const better = rest.filter(x => x < no).length;
  const tied = rest.filter(x => x === no).length;
  if (better + tied + 1 <= cap) return 'safe';
  if (better >= cap) return 'out';
  return 'tie';
}
const STANDING = { safe: '目前排得進', tie: '同號要抽籤', out: '目前候補', fixed: '🔒 預排請假' };

function cutoffText(info) {
  const pre = info.fixedCount ? `預排 ${info.fixedCount}・` : '';
  if (info.cap === 0) return '上限 0 人';
  if (info.capLeft <= 0) return `${pre}名額已被預排占滿`;
  // 別人還沒把名額填滿 → 對我來說有空位
  if (info.cutoff == null) return `${pre}有空位（別人 ${info.normal.length + info.fixedCount - (info.mineFixed ? 1 : 0)}/${info.cap}）`;
  return `${pre}門檻 #${info.cutoff}`;
}

/** 放籤者名單（含我目前的籤號）：預排在前，其餘依籤號排序並標示誰排得進去 */
function bidChips(info) {
  const all = info.others.map(b => ({ name: docName(b.doctor_id), no: b.ticket_no, fixed: b.fixed, note: b.note, me: false }));
  if (info.mine) all.push({ name: S.me.name, no: info.mine, fixed: info.mineFixed, note: myFixedFor(info.slotId)?.note, me: true });
  all.sort((a, b) => (b.fixed - a.fixed) || a.no - b.no || (a.me - b.me));
  const capLeft = info.cap - all.filter(x => x.fixed).length;
  const normalNos = all.filter(x => !x.fixed).map(x => x.no);
  return all.map(x => {
    let st = 'fixed';
    if (!x.fixed) {
      const rest = [...normalNos]; rest.splice(rest.indexOf(x.no), 1);
      st = capLeft <= 0 ? 'out' : standing(x.no, rest, capLeft);
    }
    return el('span', { class: `name-tag st-${st}` + (x.me ? ' me' : ''), title: x.fixed ? `管理員預排請假${x.note ? '：' + x.note : ''}` : STANDING[st] },
      x.fixed && '🔒', x.name, el('small', {}, x.fixed ? '預排' : `#${x.no}`));
  });
}

function doctorCell(s) {
  if (!s) return el('div', { class: 'slot none' });
  const ticket = myTicketFor(s.id);
  const res = myResultFor(s.id);
  if (s.status === 'holiday') return el('div', { class: 'slot holiday' }, el('span', { class: 'half' }, HALF[s.half]), el('small', {}, '放假'));
  const mineFixed = myFixedFor(s.id);
  if (s.status === 'closed') {
    return el('div', { class: 'slot closed' + (ticket ? ' picked' : '') + (mineFixed ? ' st-fixed' : '') },
      el('span', { class: 'half' }, HALF[s.half]), el('small', {}, '不開放'),
      ticket && el('span', { class: 'ticket' }, `#${ticket}`),
      mineFixed && el('span', { class: 'standing st-fixed' }, STANDING.fixed));
  }
  const info = slotInfo(s);
  const names = [...info.others.map(b => `${docName(b.doctor_id)} ${b.fixed ? '（預排）' : '#' + b.ticket_no}`), ticket && `我 #${ticket}${mineFixed ? '（預排）' : ''}`].filter(Boolean);
  return el('button', {
    class: 'slot open' + (ticket ? ' picked' : '') + (res ? (res.won ? ' won' : ' lost') : (info.status ? ` st-${info.status}` : '')),
    disabled: !editable() || !!mineFixed,
    title: (names.length ? '已放籤：' + names.join('、') : '還沒有人放籤')
      + (mineFixed ? `\n管理員預排請假${mineFixed.note ? '：' + mineFixed.note : ''}` : editable() ? (ticket ? '\n（點一下取消）' : '\n（點一下放籤）') : ''),
    onclick: () => togglePick(s.id),
  },
    el('span', { class: 'half' }, HALF[s.half]),
    ticket && el('span', { class: 'ticket' }, `#${ticket}`),
    el('small', {}, `上限 ${s.capacity}・${info.others.length + (ticket ? 1 : 0)} 人`),
    el('small', { class: 'cut' }, cutoffText(info)),
    res ? el('span', { class: 'res' }, res.won ? '✅ 獲准' : '✖ 未獲准')
      : info.status && el('span', { class: `standing st-${info.status}` }, STANDING[info.status]));
}

/** 列表模式：每個時段一列，看得到所有人的籤 */
function slotTable(canEdit) {
  const rows = S.slots.filter(s => s.status === 'open')
    .filter(s => S.listFilter === 'all' || S.othersBySlot.has(s.id) || myTicketFor(s.id));
  if (!rows.length) return el('p', { class: 'muted card' }, '還沒有人放籤。切換到「全部時段」可以從這裡放籤。');
  return el('div', { class: 'card table-card' }, el('table', { class: 'tbl bids-tbl' },
    el('thead', {}, el('tr', {}, ['時段', '上限', '門檻', '已放籤（籤號小→大）', '我', ''].map(h => el('th', {}, h)))),
    el('tbody', {}, rows.map(s => {
      const info = slotInfo(s);
      const res = myResultFor(s.id);
      return el('tr', { class: info.mine ? 'mine' : '' },
        el('td', { class: 'nowrap' }, slotLabel(s)),
        el('td', {}, s.capacity),
        el('td', { class: 'nowrap' }, cutoffText(info)),
        el('td', {}, bidChips(info)),
        el('td', { class: 'nowrap' }, info.mine ? [`#${info.mine} `,
          res ? el('span', {}, res.won ? '✅ 獲准' : '✖ 未獲准') : el('span', { class: `standing st-${info.status}` }, STANDING[info.status])] : ''),
        el('td', {}, info.mineFixed ? el('span', { class: 'muted small' }, '🔒') :
          canEdit && el('button', { class: 'mini' + (info.mine ? ' danger' : ''), onclick: () => togglePick(s.id) }, info.mine ? '取消' : '放籤')));
    }))));
}

function viewMine() {
  const p = period();
  if (!p) return emptyState(isAdmin() ? '還沒有月份，請到「月份設定」建立。' : '目前沒有開放的月份。');
  const T = ticketCount();
  const canEdit = editable();

  const rules = el('div', { class: 'rules' },
    `本月共有 ${T} 個上班時段（平日上午／下午），每人 ${T} 張籤，編號 1～${T}。`,
    el('br'),
    '點選想請假的時段即可放籤；右側清單的順序就是籤號（第 1 個用 1 號籤）。每個時段由號碼小的人優先，同號時抽籤決定。',
    el('br'),
    el('strong', {}, '所有人已儲存的籤都公開。'),
    '「門檻 #k」＝別人之中排在第 N 名（N＝上限）的籤號：你的號碼比 k 小就排得進去，等於 k 要和同號的人抽籤，比 k 大就是候補。',
    canEdit && '別人在截止前隨時可能調整，請留意更新。',
    el('br'),
    '🔒 預排請假：管理員登記的已知請假，一定請到並先占用該時段名額；會依日期先後用掉該醫師最小的號碼。',
    S.myFixed.length > 0 && el('strong', {}, ` 你有 ${S.myFixed.length} 個預排請假，已用掉 ${S.myFixed.length === 1 ? '#1' : `#1～#${S.myFixed.length}`}，你自己放的籤從 #${S.myFixed.length + 1} 開始。`));

  const viewBar = el('div', { class: 'view-bar' },
    el('div', { class: 'seg' },
      el('button', { class: S.mineView === 'cal' ? 'active' : '', onclick: () => { S.mineView = 'cal'; rerenderView(); } }, '月曆'),
      el('button', { class: S.mineView === 'list' ? 'active' : '', onclick: () => { S.mineView = 'list'; rerenderView(); } }, '列表（看所有人的籤）')),
    S.mineView === 'list' && el('select', { onchange: (e) => { S.listFilter = e.target.value; rerenderView(); } },
      el('option', { value: 'active', selected: S.listFilter === 'active' }, '只看有人放籤的時段'),
      el('option', { value: 'all', selected: S.listFilter === 'all' }, '全部時段')),
    el('span', { class: 'muted small' }, `籤況更新於 ${S.bidsAt ? S.bidsAt.toLocaleTimeString('zh-TW', { hour12: false }) : '-'}`,
      canEdit && '（每 20 秒自動更新）'),
    el('button', { class: 'mini', onclick: async () => { if (await act(refreshBids)) rerenderView(); } }, '↻ 更新籤況'),
    el('span', { class: 'legend small' },
      el('span', { class: 'standing st-safe' }, STANDING.safe), el('span', { class: 'standing st-tie' }, STANDING.tie), el('span', { class: 'standing st-out' }, STANDING.out)));

  // 右側籤序清單：預排（鎖定）在最前，接著自己放的
  const K = S.myFixed.length;
  const fixedItems = S.myFixed.map(b => {
    const s = S.slotById.get(b.slot_id);
    const res = myResultFor(b.slot_id);
    return el('li', { class: 'fixed' + (res ? (res.won ? ' won' : ' lost') : '') },
      el('span', { class: 'ticket' }, `#${b.ticket_no}`),
      el('div', { class: 'label-wrap' },
        el('div', { class: 'label' }, slotLabel(s)),
        el('div', { class: 'sub' }, el('span', { class: 'standing st-fixed' }, STANDING.fixed), b.note && el('small', { class: 'muted' }, b.note))),
      el('span', { class: 'muted small', title: '管理員預排，無法自行修改' }, '🔒'));
  });
  const ids = canEdit ? S.myList : S.myBids.filter(b => !b.fixed).map(b => b.slot_id);
  const mineNormal = S.myBids.filter(b => !b.fixed);
  const list = el('ol', { class: 'ticket-list' }, fixedItems, ids.map((id, i) => {
    const s = S.slotById.get(id);
    const res = myResultFor(id);
    const info = s && s.status === 'open' ? slotInfo(s) : null;
    const ticketNo = canEdit ? K + i + 1 : mineNormal[i].ticket_no;
    return el('li', {
      draggable: canEdit,
      ondragstart: () => { S.dragIdx = i; },
      ondragend: () => { S.dragIdx = null; },
      ondragover: (e) => { if (canEdit) { e.preventDefault(); e.currentTarget.classList.add('drag-over'); } },
      ondragleave: (e) => e.currentTarget.classList.remove('drag-over'),
      ondrop: (e) => { e.preventDefault(); const from = S.dragIdx; S.dragIdx = null; moveItem(from, i); },
      class: res ? (res.won ? 'won' : 'lost') : '',
    },
      canEdit
        ? el('input', {
          type: 'number', class: 'no-input', min: String(K + 1), max: String(K + ids.length), value: String(ticketNo), title: '輸入號碼可直接改成幾號籤',
          onchange: (e) => {
            const n = Math.min(Math.max(parseInt(e.target.value, 10) || ticketNo, K + 1), K + ids.length);
            if (n === ticketNo) e.target.value = ticketNo; else moveItem(i, n - K - 1);
          },
        })
        : el('span', { class: 'ticket' }, `#${ticketNo}`),
      el('div', { class: 'label-wrap' },
        el('div', { class: 'label' }, slotLabel(s)),
        el('div', { class: 'sub' },
          info && el('small', { class: 'muted' }, cutoffText(info)),
          res ? el('span', { class: 'res' }, res.won ? '獲准' : '未獲准', res.by_lottery && ' 🎲')
            : info?.status && el('span', { class: `standing st-${info.status}` }, STANDING[info.status]))),
      canEdit && el('span', { class: 'ops' },
        el('button', { title: `移到最前（${K + 1} 號）`, disabled: i === 0, onclick: () => moveItem(i, 0) }, '⤒'),
        el('button', { title: '往前', disabled: i === 0, onclick: () => moveItem(i, i - 1) }, '↑'),
        el('button', { title: '往後', disabled: i === ids.length - 1, onclick: () => moveItem(i, i + 1) }, '↓'),
        el('button', { title: '移除', class: 'del', onclick: () => togglePick(id) }, '✕')));
  }));

  const dirty = canEdit && isDirty();
  const panel = el('aside', { class: 'panel' },
    el('h3', {}, '我的籤序', el('span', { class: 'muted' }, `　已用 ${K + ids.length} / ${T} 張`)),
    S.stale.length > 0 && el('p', { class: 'warn small' },
      `有 ${S.stale.length} 個你放過籤的時段已被管理員關閉（${S.stale.map(id => slotLabel(S.slotById.get(id))).join('、')}），儲存後會移除並重新編號。`),
    K + ids.length ? list : el('p', { class: 'muted' }, canEdit ? '還沒有放籤。點左邊的時段開始。' : '這個月沒有放籤。'),
    canEdit && el('div', { class: 'panel-actions' },
      el('button', { class: 'primary', disabled: !dirty, onclick: saveMine }, dirty ? '儲存籤序' : '已儲存'),
      el('button', { disabled: !dirty, onclick: () => { S.myList = savedOpenList(); S.stale = []; rerenderView(); } }, '還原'),
      dirty && el('span', { class: 'unsaved' }, '● 尚未儲存（別人看到的是你上次儲存的籤）')),
    canEdit && el('p', { class: 'muted small' }, '改號碼：直接在左邊的數字輸入幾號，或拖曳、用 ⤒ ↑ ↓ 調整；其他籤會自動前後移。'));

  const main = S.mineView === 'list' ? slotTable(canEdit) : calendar(doctorCell);
  return el('div', {}, statusBanner(p), rules, viewBar, el('div', { class: 'two-col' }, main, panel));
}

// ═══════════════════════════════════════════════════════════════════════════
// 抽籤結果
// ═══════════════════════════════════════════════════════════════════════════

function resultsBySlot() {
  const m = new Map();
  for (const r of S.results) {
    if (!m.has(r.slot_id)) m.set(r.slot_id, []);
    m.get(r.slot_id).push(r);
  }
  for (const arr of m.values()) arr.sort((a, b) => a.rank - b.rank);
  return [...m.entries()]
    .map(([sid, rows]) => ({ slot: S.slotById.get(sid), rows }))
    .filter(x => x.slot)
    .sort((a, b) => (a.slot.work_date + a.slot.half).localeCompare(b.slot.work_date + b.slot.half));
}

function exportResults() {
  const p = period();
  const rows = [['日期', '時段', '上限', '順位', '醫師', '籤號', '結果', '預排請假', '同號抽籤決定']];
  for (const { slot, rows: rs } of resultsBySlot()) {
    for (const r of rs) rows.push([slot.work_date, HALF[slot.half], slot.capacity, r.rank, docName(r.doctor_id), r.ticket_no, r.won ? '獲准' : '未獲准', r.fixed ? '是' : '', r.by_lottery ? '是' : '']);
  }
  downloadCsv(`排休結果_${p.year}-${String(p.month).padStart(2, '0')}.csv`, rows);
}

function exportByDoctor() {
  const p = period();
  const rows = [['醫師', '獲准時段數', '獲准時段']];
  for (const d of S.doctors.filter(d => d.is_doctor)) {
    const won = S.results.filter(r => r.doctor_id === d.id && r.won).map(r => S.slotById.get(r.slot_id)).filter(Boolean)
      .sort((a, b) => (a.work_date + a.half).localeCompare(b.work_date + b.half));
    if (!d.active && !won.length) continue;
    rows.push([d.name, won.length, won.map(slotLabel).join('、')]);
  }
  downloadCsv(`排休名單_${p.year}-${String(p.month).padStart(2, '0')}.csv`, rows);
}

function viewResults() {
  const p = period();
  if (!p) return emptyState('還沒有月份。');
  if (!p.drawn_at) return el('div', {}, statusBanner(p), emptyState('這個月份還沒抽籤。'));

  const nameTag = (r) => el('span', { class: 'name-tag' + (r.doctor_id === S.me.id ? ' me' : '') + (r.fixed ? ' st-fixed' : '') },
    r.fixed && '🔒', docName(r.doctor_id), el('small', {}, r.fixed ? '預排' : `#${r.ticket_no}`),
    r.by_lottery && el('span', { title: '同號抽籤決定' }, '🎲'));

  const mine = S.results.filter(r => r.doctor_id === S.me.id).sort((a, b) => a.ticket_no - b.ticket_no);
  const mySection = el('section', { class: 'card' },
    el('h3', {}, '我的結果'),
    mine.length
      ? el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {}, ['籤號', '時段', '結果', '順位／上限'].map(h => el('th', {}, h)))),
        el('tbody', {}, mine.map(r => {
          const s = S.slotById.get(r.slot_id);
          return el('tr', { class: r.won ? 'won' : 'lost' },
            el('td', {}, `#${r.ticket_no}`), el('td', {}, slotLabel(s)),
            el('td', {}, r.won ? '✅ 獲准' : '✖ 未獲准', r.by_lottery && ' 🎲', r.fixed && '（🔒 預排）'),
            el('td', {}, `${r.rank} / ${s?.capacity ?? '-'}`));
        })))
      : el('p', { class: 'muted' }, '你這個月沒有放籤。'),
    el('p', { class: 'muted small' }, '🎲 表示與他人同號，由抽籤決定。🔒 表示管理員預排的已知請假。'));

  const all = el('section', { class: 'card' },
    el('h3', {}, '全體結果',
      isAdmin() && el('span', { class: 'right' },
        el('button', { onclick: exportResults }, '匯出明細 CSV'),
        el('button', { onclick: exportByDoctor }, '匯出每人名單 CSV'))),
    el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {}, ['時段', '上限', '獲准', '未獲准（依順位）'].map(h => el('th', {}, h)))),
      el('tbody', {}, resultsBySlot().map(({ slot, rows }) => el('tr', {},
        el('td', { class: 'nowrap' }, slotLabel(slot)),
        el('td', {}, slot.capacity),
        el('td', {}, rows.filter(r => r.won).map(nameTag)),
        el('td', {}, rows.filter(r => !r.won).map(nameTag)))))));

  const seedInfo = el('details', { class: 'card small' },
    el('summary', {}, `抽籤時間 ${fmtTime(p.drawn_at)}・如何驗證抽籤公正？`),
    el('p', {}, '同一時段同號的人，依 md5(「種子:時段ID:醫師ID」) 由小到大排序。種子在抽籤時由資料庫隨機產生，並記錄在編輯紀錄中，任何人都可用相同算式驗算。'),
    el('p', {}, '種子：', el('code', {}, p.draw_seed)));

  return el('div', {}, statusBanner(p),
    !isAdmin() || p.status === 'published' ? null : el('p', { class: 'warn' }, '⚠ 結果尚未公布，只有管理員看得到。'),
    S.me.is_doctor && mySection, all, seedInfo);
}

// ═══════════════════════════════════════════════════════════════════════════
// 管理員：月份設定
// ═══════════════════════════════════════════════════════════════════════════

async function updatePeriod(patch, okMsg) {
  const ok = await act(async () => {
    const rows = await q(sb.from('periods').update(patch).eq('id', S.pid).select());
    if (!rows.length) throw new Error('更新失敗（沒有權限？）');
    await loadAll();
  });
  if (ok) { if (okMsg) toast(okMsg); renderApp(); }
}

function viewAdminPeriod() {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const y = el('input', { type: 'number', value: String(next.getFullYear()), min: '2000', max: '2100', style: 'width:6em' });
  const m = el('select', {}, Array.from({ length: 12 }, (_, i) => el('option', { value: String(i + 1), selected: i === next.getMonth() }, `${i + 1} 月`)));
  const cap = el('input', { type: 'number', value: '2', min: '0', style: 'width:5em' });

  const create = el('section', { class: 'card' },
    el('h3', {}, '建立新月份'),
    el('div', { class: 'row' }, y, '年', m, '每時段上限', cap, '人',
      el('button', {
        class: 'primary', onclick: async () => {
          let newId;
          const ok = await act(async () => {
            newId = await q(sb.rpc('create_period', { p_year: +y.value, p_month: +m.value, p_capacity: +cap.value }));
            S.pid = newId; localStorage.setItem('leave.pid', newId);
            await loadAll();
          });
          if (ok) { toast('已建立月份（草稿），請到「時段設定」標記國定假日'); renderApp(); }
        },
      }, '建立')),
    el('p', { class: 'muted small' }, '會自動產生該月每個週一～週五的上午／下午時段。建立後為「草稿」，醫師看不到；設定好假日再開放。'));

  const p = period();
  if (!p) return el('div', {}, create);

  const T = ticketCount();
  const flow = ['draft', 'open', 'closed', 'published'];
  const statusBtns = el('div', { class: 'status-flow' }, flow.map((st, i) => [
    i > 0 && el('span', { class: 'arrow' }, '→'),
    el('button', {
      class: 'st-btn st-' + st + (p.status === st ? ' active' : ''),
      disabled: p.status === st,
      onclick: () => {
        const warn = {
          open: p.drawn_at ? '重新開放放籤會作廢目前的抽籤結果，確定？' : '開放後醫師即可放籤，確定？',
          draft: p.drawn_at ? '退回草稿會作廢目前的抽籤結果，且醫師看不到此月份，確定？' : '退回草稿後醫師看不到此月份，確定？',
          closed: p.status === 'published' ? '取消公布？醫師將看不到結果。' : '截止後醫師不能再修改籤序，確定？',
          published: '公布後所有醫師都看得到結果，確定？',
        }[st];
        if (st === 'published' && !p.drawn_at) return toast('尚未抽籤，不能公布', 'err');
        if (confirm(warn)) updatePeriod({ status: st }, `狀態已改為「${PERIOD_STATUS[st]}」`);
      },
    }, PERIOD_STATUS[st])]));

  const defCap = el('input', { type: 'number', min: '0', value: String(p.default_capacity), style: 'width:5em' });
  const note = el('textarea', { rows: 2, placeholder: '例如：放籤截止時間 4/20 23:59' }, p.note);

  const settings = el('section', { class: 'card' },
    el('h3', {}, `${periodLabel(p)} 設定`),
    el('div', { class: 'field' }, el('label', {}, '狀態'), statusBtns),
    el('div', { class: 'field' }, el('label', {}, '籤數'), `每人 ${T} 張（非假日時段數 = 平日上班天數 × 2，依「時段設定」自動計算）`),
    el('div', { class: 'field' }, el('label', {}, '每時段上限'),
      el('div', { class: 'row' }, defCap, '人',
        el('button', {
          onclick: async () => {
            if (!confirm(`把本月所有時段的上限都設成 ${defCap.value} 人？（個別時段的設定會被覆蓋）`)) return;
            const ok = await act(async () => {
              await q(sb.rpc('set_all_capacity', { p_period: p.id, p_capacity: +defCap.value }));
              await loadAll();
            });
            if (ok) { toast('已套用到所有時段'); renderApp(); }
          },
        }, '套用到所有時段'),
        el('span', { class: 'muted small' }, '個別時段可在「時段設定」調整'))),
    el('div', { class: 'field' }, el('label', {}, '公告'),
      el('div', { class: 'grow' }, note, el('button', { onclick: () => updatePeriod({ note: note.value.trim() }, '公告已儲存') }, '儲存公告'))),
    el('div', { class: 'field danger-zone' }, el('label', {}, '刪除'),
      el('button', {
        class: 'danger', onclick: async () => {
          if (!confirm(`確定刪除 ${periodLabel(p)}？所有時段、放籤與抽籤結果都會一併刪除（編輯紀錄會保留）。`)) return;
          if (prompt(`請輸入「${p.year}-${p.month}」確認刪除`) !== `${p.year}-${p.month}`) return toast('未刪除');
          const ok = await act(async () => {
            await q(sb.from('periods').delete().eq('id', p.id));
            S.pid = null;
            await loadAll();
          });
          if (ok) { toast('已刪除'); renderApp(); }
        },
      }, '刪除此月份')));

  return el('div', {}, settings, create);
}

// ═══════════════════════════════════════════════════════════════════════════
// 管理員：時段設定
// ═══════════════════════════════════════════════════════════════════════════

async function updateSlots(ids, patch) {
  const ok = await act(async () => {
    const rows = await q(sb.from('slots').update(patch).in('id', ids).select());
    if (rows.length !== ids.length) throw new Error('更新失敗（沒有權限？）');
    for (const r of rows) {
      const i = S.slots.findIndex(s => s.id === r.id);
      S.slots[i] = r;
      S.slotById.set(r.id, r);
    }
  });
  if (ok) rerenderView();
}

function adminCell(s) {
  if (!s) return el('div', { class: 'slot none' });
  return el('div', { class: `slot admin ${s.status}` },
    el('span', { class: 'half' }, HALF[s.half]),
    el('select', { onchange: (e) => updateSlots([s.id], { status: e.target.value }) },
      Object.entries(SLOT_STATUS).map(([k, v]) => el('option', { value: k, selected: s.status === k }, v))),
    s.status === 'open' && el('label', { class: 'cap' }, '上限',
      el('input', {
        type: 'number', min: '0', value: String(s.capacity),
        onchange: (e) => {
          const n = parseInt(e.target.value, 10);
          if (!(n >= 0)) { e.target.value = s.capacity; return toast('上限須為 0 以上的整數', 'err'); }
          updateSlots([s.id], { capacity: n });
        },
      })));
}

function viewAdminSlots() {
  const p = period();
  if (!p) return emptyState('請先在「月份設定」建立月份。');
  const T = ticketCount();
  const dayToggle = (date, halves, allHoliday) => el('button', {
    class: 'mini', title: allHoliday ? '恢復為上班日' : '整天設為假日（不計入籤數）',
    onclick: () => updateSlots(['AM', 'PM'].map(h => halves[h]?.id).filter(Boolean), { status: allHoliday ? 'open' : 'holiday' }),
  }, allHoliday ? '取消假日' : '設為假日');

  return el('div', {}, statusBanner(p),
    el('div', { class: 'rules' },
      `每人籤數：${T} 張（目前非假日時段 ${T} 個）。`, el('br'),
      '「假日」＝國定假日等不用上班的日子，不計入籤數；「不開放」＝要上班但不開放請假，仍計入籤數。修改會立即儲存。',
      p.status !== 'draft' && el('span', { class: 'warn' }, el('br'), '⚠ 此月份已開放／截止，修改時段會影響醫師已放的籤（關閉的時段不參加抽籤）。')),
    calendar(adminCell, dayToggle));
}

// ═══════════════════════════════════════════════════════════════════════════
// 管理員：預排請假（已知請假的醫師）
// ═══════════════════════════════════════════════════════════════════════════

const HALF_INPUT = { '全天': 'ALL', '整天': 'ALL', '上午': 'AM', '下午': 'PM', AM: 'AM', PM: 'PM', ALL: 'ALL' };

function slotsInRange(from, to, half) {
  const t = to || from;
  return S.slots.filter(s => s.work_date >= from && s.work_date <= t && s.status !== 'holiday' && (half === 'ALL' || s.half === half));
}

/** 解析日期：2027-01-05、2027/1/5、1/5（用目前月份的年） */
function parseDay(str, p) {
  const t = str.trim().replace(/\//g, '-');
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = t.match(/^(\d{1,2})-(\d{1,2})$/);
  if (m) return `${p.year}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return null;
}

async function setFixed(doctorId, slotIds, on, note = '') {
  return act(async () => {
    await q(sb.rpc('set_fixed_leaves', { p_period: S.pid, p_doctor: doctorId, p_slots: slotIds, p_on: on, p_note: note }));
    await refreshBids();
    S.myList = S.myList.filter(id => !myFixedFor(id));
  });
}

function viewAdminFixed() {
  const p = period();
  if (!p) return emptyState('請先在「月份設定」建立月份。');
  const locked = !!p.drawn_at;
  const pad = (n) => String(n).padStart(2, '0');
  const first = `${p.year}-${pad(p.month)}-01`;
  const last = `${p.year}-${pad(p.month)}-${pad(new Date(Date.UTC(p.year, p.month, 0)).getUTCDate())}`;

  const docSel = el('select', {}, el('option', { value: '' }, '選擇醫師'),
    S.doctors.filter(d => d.active && d.is_doctor).map(d => el('option', { value: d.id }, d.name)));
  const from = el('input', { type: 'date', min: first, max: last, value: first });
  const to = el('input', { type: 'date', min: first, max: last, title: '迄日（只有一天可空白）' });
  const half = el('select', {}, el('option', { value: 'ALL' }, '全天'), el('option', { value: 'AM' }, '上午'), el('option', { value: 'PM' }, '下午'));
  const note = el('input', { placeholder: '備註（例如：出國開會）', style: 'width:14em' });
  const bulk = el('textarea', { rows: 4, placeholder: `一行一筆：姓名, 日期或起訖, 全天/上午/下午, 備註\n王大明, ${p.month}/5, 全天, 出國開會\n李小華, ${p.month}/12~${p.month}/14, 上午, 公假` });

  const add = el('section', { class: 'card' },
    el('h3', {}, '新增預排請假'),
    el('p', { class: 'muted small' },
      '已知要請假的醫師（例如出國開會、公假）：該時段一定請到並先占用名額，並依日期先後用掉該醫師最小的號碼（第 1 個預排用 1 號、第 2 個用 2 號…），醫師自己放的籤自動往後順延。醫師原本自己放在該時段的籤會轉成預排。'),
    locked && el('p', { class: 'warn' }, '此月份已抽籤。要修改預排請先到「月份設定」改回「開放放籤」（會作廢抽籤結果）。'),
    el('div', { class: 'row' }, docSel, from, '～', to, half, note,
      el('button', {
        class: 'primary', disabled: locked, onclick: async () => {
          if (!docSel.value) return toast('請選擇醫師', 'err');
          if (to.value && to.value < from.value) return toast('迄日不可早於起日', 'err');
          const ids = slotsInRange(from.value, to.value, half.value).map(s => s.id);
          if (!ids.length) return toast('這段期間沒有上班時段（都是假日？）', 'err');
          if (await setFixed(docSel.value, ids, true, note.value.trim())) { toast(`已預排 ${docName(docSel.value)} ${ids.length} 個時段`); rerenderView(); }
        },
      }, '新增預排')),
    el('details', {}, el('summary', {}, '一次貼上多筆'), bulk,
      el('button', {
        disabled: locked, onclick: async () => {
          const jobs = [], bad = [];
          for (const line of bulk.value.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
            const [nm, dates, h = '全天', ...rest] = line.split(/[,，\t]/).map(x => x.trim());
            const doc = S.doctors.find(d => d.name === nm);
            const [d1, d2] = (dates || '').split(/[~～到]/).map(x => parseDay(x, p));
            const hv = HALF_INPUT[h] || (h ? null : 'ALL');
            const ids = doc && d1 && hv ? slotsInRange(d1, d2, hv).map(s => s.id) : [];
            if (!doc) bad.push(`${line}（找不到醫師「${nm}」）`);
            else if (!d1 || (dates.match(/[~～到]/) && !d2)) bad.push(`${line}（日期看不懂）`);
            else if (!hv) bad.push(`${line}（時段請填 全天／上午／下午）`);
            else if (!ids.length) bad.push(`${line}（沒有上班時段）`);
            else jobs.push({ doc, ids, note: rest.join(', ') });
          }
          if (bad.length) return toast('無法辨識：' + bad.join(' / '), 'err');
          let n = 0;
          for (const j of jobs) { if (await setFixed(j.doc.id, j.ids, true, j.note)) n += j.ids.length; else break; }
          if (n) { toast(`已預排 ${n} 個時段`); rerenderView(); }
        },
      }, '全部新增')));

  // 目前的預排，依醫師分組
  const byDoc = new Map();
  for (const b of S.allBids.filter(b => b.fixed)) {
    if (!byDoc.has(b.doctor_id)) byDoc.set(b.doctor_id, []);
    byDoc.get(b.doctor_id).push(b);
  }
  const list = el('section', { class: 'card' },
    el('h3', {}, `目前預排（${byDoc.size} 位醫師、${[...byDoc.values()].reduce((a, x) => a + x.length, 0)} 個時段）`),
    byDoc.size === 0 ? el('p', { class: 'muted' }, '還沒有預排請假。') :
      el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {}, ['醫師', '預排時段（用掉的籤號）', ''].map(h => el('th', {}, h)))),
        el('tbody', {}, [...byDoc.entries()].sort((a, b) => docName(a[0]).localeCompare(docName(b[0]), 'zh-Hant')).map(([docId, bs]) => {
          bs.sort((a, b) => a.ticket_no - b.ticket_no);
          return el('tr', {},
            el('td', { class: 'nowrap' }, docName(docId), el('div', { class: 'muted small' }, `自選籤從 #${bs.length + 1} 開始`)),
            el('td', {}, bs.map(b => el('span', { class: 'name-tag st-fixed', title: b.note || '' },
              `#${b.ticket_no} ${slotLabel(S.slotById.get(b.slot_id))}`, b.note && el('small', {}, b.note),
              !locked && el('button', {
                class: 'chip-x', title: '取消這個預排', onclick: async () => {
                  if (await setFixed(docId, [b.slot_id], false)) { toast('已取消預排'); rerenderView(); }
                },
              }, '✕')))),
            el('td', {}, !locked && el('button', {
              class: 'mini danger', onclick: async () => {
                if (!confirm(`取消 ${docName(docId)} 這個月所有預排（${bs.length} 個時段）？`)) return;
                if (await setFixed(docId, bs.map(b => b.slot_id), false)) { toast('已取消'); rerenderView(); }
              },
            }, '全部取消')));
        }))));

  // 預排人數達到／超過上限的時段
  const full = S.slots.map(s => ({ s, n: S.allBids.filter(b => b.slot_id === s.id && b.fixed).length }))
    .filter(x => x.n > 0 && x.n >= x.s.capacity);
  const warn = full.length > 0 && el('section', { class: 'card' },
    el('h3', {}, '⚠ 名額已被預排占滿的時段'),
    el('ul', { class: 'small' }, full.map(({ s, n }) => el('li', { class: n > s.capacity ? 'warn' : '' },
      `${slotLabel(s)}：預排 ${n} 人／上限 ${s.capacity}`, n > s.capacity ? '（超過上限，預排仍全部獲准）' : '（其他人放籤只能候補）'))));

  return el('div', {}, statusBanner(p), add, warn, list);
}

// ═══════════════════════════════════════════════════════════════════════════
// 管理員：放籤總覽
// ═══════════════════════════════════════════════════════════════════════════

function viewAdminBids() {
  const p = period();
  if (!p) return emptyState('請先在「月份設定」建立月份。');
  const bySlot = new Map(), byDoc = new Map();
  for (const b of S.allBids) {
    (bySlot.get(b.slot_id) || bySlot.set(b.slot_id, []).get(b.slot_id)).push(b);
    (byDoc.get(b.doctor_id) || byDoc.set(b.doctor_id, []).get(b.doctor_id)).push(b);
  }
  const docs = S.doctors.filter(d => d.is_doctor && (d.active || byDoc.has(d.id)));
  const hasOwn = (id) => (byDoc.get(id) || []).some(b => !b.fixed);   // 預排不算自己放籤
  const notYet = docs.filter(d => d.active && !hasOwn(d.id));

  const docTable = el('section', { class: 'card' },
    el('h3', {}, `各醫師放籤狀況（${docs.filter(d => hasOwn(d.id)).length} / ${docs.length} 人已自己放籤）`),
    notYet.length > 0 && el('p', { class: 'warn small' }, '尚未放籤：', notYet.map(d => d.name).join('、')),
    el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {}, ['醫師', '帳號', '籤數', '前 5 志願'].map(h => el('th', {}, h)))),
      el('tbody', {}, docs.map(d => {
        const bs = (byDoc.get(d.id) || []).sort((a, b) => a.ticket_no - b.ticket_no);
        return el('tr', { class: bs.length ? '' : 'dim' },
          el('td', {}, d.name), el('td', {}, d.auth_user_id ? '已註冊' : el('span', { class: 'muted' }, '未註冊')),
          el('td', {}, bs.length),
          el('td', { class: 'small' }, bs.slice(0, 5).map(b => `#${b.ticket_no}${b.fixed ? '🔒' : ''} ${slotLabel(S.slotById.get(b.slot_id))}`).join('、')));
      }))));

  const slotRows = S.slots.filter(s => (s.status === 'open' || s.status === 'closed') && bySlot.has(s.id));
  const slotTable = el('section', { class: 'card' },
    el('h3', {}, '各時段放籤（依籤號）'),
    slotRows.length === 0 ? el('p', { class: 'muted' }, '還沒有人放籤。') :
      el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {}, ['時段', '上限', '人數', '放籤者（籤號小→大）'].map(h => el('th', {}, h)))),
        el('tbody', {}, slotRows.map(s => {
          const bs = bySlot.get(s.id).sort((a, b) => (b.fixed - a.fixed) || a.ticket_no - b.ticket_no);
          return el('tr', { class: bs.length > s.capacity ? 'over' : '' },
            el('td', { class: 'nowrap' }, slotLabel(s), s.status === 'closed' && el('small', { class: 'muted' }, '（不開放）')),
            el('td', {}, s.capacity), el('td', {}, bs.length),
            el('td', {}, bs.map(b => el('span', { class: 'name-tag' + (b.fixed ? ' st-fixed' : '') },
              b.fixed && '🔒', docName(b.doctor_id), el('small', {}, b.fixed ? '預排' : `#${b.ticket_no}`)))));
        }))),
    el('p', { class: 'muted small' }, '底色標示的時段：放籤人數超過上限，需要比籤號／抽籤。'));

  return el('div', {}, statusBanner(p), docTable, slotTable);
}

// ═══════════════════════════════════════════════════════════════════════════
// 管理員：抽籤
// ═══════════════════════════════════════════════════════════════════════════

function viewAdminDraw() {
  const p = period();
  if (!p) return emptyState('請先在「月份設定」建立月份。');
  const won = S.results.filter(r => r.won).length;
  const lottery = S.results.filter(r => r.by_lottery).length;

  const steps = el('ol', { class: 'steps' },
    el('li', { class: p.status === 'open' ? 'now' : '' }, '在「月份設定」把狀態改為「已截止」，醫師就不能再改籤序。'),
    el('li', { class: p.status === 'closed' ? 'now' : '' }, '按下方「執行抽籤」。每個時段依籤號排序，同號者由亂數種子決定先後，前 N 位獲准。'),
    el('li', {}, '到「抽籤結果」檢查，可匯出 CSV。'),
    el('li', { class: p.status === 'closed' && p.drawn_at ? 'now' : '' }, '在「月份設定」把狀態改為「已公布結果」，醫師就看得到。'));

  const canDraw = p.status === 'closed';
  const drawBtn = el('button', {
    class: 'primary big', disabled: !canDraw,
    onclick: async () => {
      if (p.drawn_at && !confirm('已經抽過籤。重新抽籤會產生新的亂數種子，同號者的結果可能改變（舊結果的種子會保留在編輯紀錄）。確定重抽？')) return;
      let summary;
      const ok = await act(async () => {
        summary = await q(sb.rpc('run_draw', { p_period: p.id }));
        await loadAll();
      });
      if (ok) { toast(`抽籤完成：${summary.won} 人次獲准、${summary.lost} 人次未獲准`); renderApp(); }
    },
  }, p.drawn_at ? '重新抽籤' : '執行抽籤');

  return el('div', {}, statusBanner(p),
    el('section', { class: 'card' }, el('h3', {}, '抽籤流程'), steps,
      el('div', { class: 'row' }, drawBtn,
        !canDraw && el('span', { class: 'muted' }, p.status === 'published' ? '已公布：要重抽請先把狀態改回「已截止」。' : '狀態須為「已截止」才能抽籤。'))),
    p.drawn_at && el('section', { class: 'card' },
      el('h3', {}, '本次抽籤'),
      el('p', {}, `時間：${fmtTime(p.drawn_at)}　執行者：${docName(p.drawn_by)}`),
      el('p', {}, `共 ${S.results.length} 張籤參加：${won} 獲准、${S.results.length - won} 未獲准；其中 ${lottery} 張與他人同號、由抽籤決定。`),
      el('p', { class: 'small' }, '種子：', el('code', {}, p.draw_seed)),
      el('div', { class: 'row' },
        el('button', { onclick: () => { S.tab = 'results'; renderApp(); } }, '查看結果'),
        el('button', { onclick: exportResults }, '匯出明細 CSV'),
        el('button', { onclick: exportByDoctor }, '匯出每人名單 CSV'),
        p.status === 'closed' && el('button', { class: 'primary', onclick: () => { if (confirm('公布後所有醫師都看得到結果，確定？')) updatePeriod({ status: 'published' }, '已公布結果'); } }, '公布結果'))));
}

// ═══════════════════════════════════════════════════════════════════════════
// 管理員：醫師名單
// ═══════════════════════════════════════════════════════════════════════════

async function updateDoctor(id, patch) {
  const ok = await act(async () => {
    const rows = await q(sb.from('doctors').update(patch).eq('id', id).select());
    if (!rows.length) throw new Error('更新失敗（沒有權限？）');
    await loadAll();
  });
  if (ok) { toast('已更新'); renderApp(); } else rerenderView();
}

/** 預設密碼（麻專字號）：Excel 吃掉開頭 0 的補回 6 碼 */
const normPw = (p) => { const v = String(p ?? '').trim(); return /^\d{1,5}$/.test(v) ? v.padStart(6, '0') : v; };

async function addDoctors(list) {
  let n = 0;
  const ok = await act(async () => {
    for (const d of list) {
      await q(sb.rpc('admin_add_doctor', { p_name: d.name, p_code: d.code, p_password: d.pw }));
      n++;
    }
  });
  await act(loadAll);
  if (n) toast(`已新增 ${n} 位${ok ? '' : `（第 ${n + 1} 位失敗，之後的未新增）`}`, ok ? 'ok' : 'err');
  renderApp();
  return ok;
}

async function resetPassword(d) {
  const pw = prompt(`重設 ${d.name}（${d.login_code}）的密碼為（至少 6 碼，例如麻專字號）：`);
  if (pw == null) return;
  if (normPw(pw).length < 6) return toast('密碼至少 6 碼', 'err');
  const ok = await act(async () => {
    await q(sb.rpc('admin_set_password', { p_doctor: d.id, p_password: normPw(pw) }));
    await loadAll();
  });
  if (ok) { toast(`已重設 ${d.name} 的密碼，下次登入需先修改`); renderApp(); }
}

/** 一鍵還原成預設密碼（最近一次由管理員設定的密碼，例如匯入時的麻專字號） */
async function restoreDefault(d) {
  if (!confirm(`把 ${d.name}（${d.login_code}）的密碼還原成預設密碼？\n（預設密碼＝匯入時的麻專字號，或最近一次「重設密碼」設定的密碼；下次登入需再修改）`)) return;
  const ok = await act(async () => {
    await q(sb.rpc('admin_restore_default', { p_doctor: d.id }));
    await loadAll();
  });
  if (ok) { toast(`已還原 ${d.name} 的預設密碼`); renderApp(); }
}

function viewAdminDoctors() {
  const name = el('input', { placeholder: '姓名' });
  const code = el('input', { placeholder: '燈號（4 碼）', maxlength: '5', style: 'width:8em' });
  const pw = el('input', { placeholder: '預設密碼（麻專字號）', style: 'width:12em' });
  const bulk = el('textarea', { rows: 4, placeholder: '一行一位：姓名, 燈號, 預設密碼（麻專字號）\n王大明, 5562, 000635\n李小華, 5603C, 000847' });

  const add = el('section', { class: 'card' },
    el('h3', {}, '新增醫師'),
    el('div', { class: 'row' }, name, code, pw, el('button', {
      class: 'primary', onclick: () => {
        const c = normDoctorCode(code.value), p = normPw(pw.value);
        if (!name.value.trim() || !c) return toast('請輸入姓名與 4 碼燈號', 'err');
        if (p.length < 6) return toast('預設密碼至少 6 碼', 'err');
        addDoctors([{ name: name.value.trim(), code: c, pw: p }]);
      },
    }, '新增')),
    el('details', {}, el('summary', {}, '一次貼上多位'),
      bulk,
      el('button', {
        onclick: () => {
          const list = [], bad = [];
          for (const line of bulk.value.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
            const [nm, c, p] = line.split(/[,，\t]/).map(x => x.trim());
            const cc = normDoctorCode(c), pp = normPw(p);
            if (nm && cc && pp.length >= 6) list.push({ name: nm, code: cc, pw: pp }); else bad.push(line);
          }
          if (bad.length) return toast('無法辨識（需要 姓名, 燈號, 預設密碼）：' + bad.join(' / '), 'err');
          if (list.length) addDoctors(list);
        },
      }, '全部新增')),
    el('p', { class: 'muted small' }, '新增後醫師即可用「燈號＋預設密碼」登入，第一次登入會要求先改密碼。燈號打成班表上的 5562B 也可以（只取前 4 碼）。'));

  const table = el('section', { class: 'card' },
    el('h3', {}, `醫師名單（${S.doctors.filter(d => d.active && d.is_doctor).length} 位醫師啟用中）`),
    el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {}, ['姓名', '燈號', '帳號狀態', '管理員', '啟用', '', ''].map(h => el('th', {}, h)))),
      el('tbody', {}, S.doctors.map(d => {
        const self = d.id === S.me.id;
        return el('tr', { class: d.active ? '' : 'dim' },
          el('td', { class: 'nowrap' }, el('input', { value: d.name, class: 'inline', onchange: (e) => e.target.value.trim() ? updateDoctor(d.id, { name: e.target.value.trim() }) : (e.target.value = d.name) }),
            !d.is_doctor && el('span', { class: 'badge admin', title: '純管理帳號，不參加放籤' }, '管理帳號')),
          el('td', {}, el('input', {
            value: d.login_code, class: 'inline', style: 'width:5em', maxlength: '5', onchange: (e) => {
              const v = normDoctorCode(e.target.value);
              if (!v) { e.target.value = d.login_code; return toast('燈號必須是 4 碼', 'err'); }
              if (v === d.login_code) { e.target.value = v; return; }
              if (!confirm(`把 ${d.name} 的燈號改成 ${v}？之後要用新燈號登入（密碼不變）。`)) { e.target.value = d.login_code; return; }
              updateDoctor(d.id, { login_code: v });
            },
          })),
          el('td', {}, !d.auth_user_id ? el('span', { class: 'warn' }, '沒有帳號')
            : d.must_change_password ? el('span', { class: 'muted' }, '尚未改預設密碼') : '✔ 已改密碼'),
          el('td', {}, el('input', { type: 'checkbox', checked: d.is_admin, disabled: self, title: self ? '不能取消自己的管理員' : '', onchange: (e) => updateDoctor(d.id, { is_admin: e.target.checked }) })),
          el('td', {}, el('input', { type: 'checkbox', checked: d.active, disabled: self, title: self ? '不能停用自己' : '', onchange: (e) => updateDoctor(d.id, { active: e.target.checked }) })),
          el('td', { class: 'nowrap' },
            d.auth_user_id && !self && el('button', { class: 'mini', title: '還原成預設密碼（不用輸入）', onclick: () => restoreDefault(d) }, '還原預設密碼'), ' ',
            el('button', { class: 'mini', title: '自己輸入一組新的預設密碼', onclick: () => resetPassword(d) }, d.auth_user_id ? '重設密碼' : '建立帳號')),
          el('td', {}, !self && el('button', {
            class: 'mini danger', onclick: async () => {
              if (!confirm(`確定刪除 ${d.name}？登入帳號、所有月份的放籤與抽籤結果都會刪除。\n（只是暫時不參加，請改用「啟用」取消勾選）`)) return;
              const ok = await act(async () => { await q(sb.from('doctors').delete().eq('id', d.id)); await loadAll(); });
              if (ok) { toast('已刪除'); renderApp(); }
            },
          }, '刪除')));
      }))),
    el('p', { class: 'muted small' }, '停用的醫師不能登入使用，但保留過去的紀錄。',
      el('br'), '「還原預設密碼」：一鍵改回預設密碼（匯入時的麻專字號，或最近一次「重設密碼」設定的密碼），適合測試完或醫師忘記密碼時使用；「重設密碼」：自己輸入一組新的。兩種都會要求醫師下次登入再改。'));

  return el('div', {}, add, table);
}

// ═══════════════════════════════════════════════════════════════════════════
// 管理員：編輯紀錄
// ═══════════════════════════════════════════════════════════════════════════

const FIELD_LABEL = {
  status: '狀態', capacity: '上限', name: '姓名', login_code: '燈號', is_admin: '管理員', active: '啟用',
  must_change_password: '需改密碼', auth_user_id: '帳號連結', default_capacity: '預設上限', note: '公告',
  draw_seed: '抽籤種子', drawn_at: '抽籤時間', drawn_by: '抽籤者',
};
const ACTION_LABEL = {
  INSERT: '新增', UPDATE: '修改', DELETE: '刪除', SET_BIDS: '放籤', CREATE_PERIOD: '建立月份',
  SET_ALL_CAPACITY: '批次上限', DRAW: '抽籤', FIXED_LEAVE: '預排請假',
  RESET_PASSWORD: '重設密碼', CHANGE_PASSWORD: '修改密碼', RESTORE_PASSWORD: '還原預設密碼',
};
const fmtTickets = (arr) => (arr || []).map(b => `#${b.ticket}${b.fixed ? '🔒' : ''} ${fmtDate(b.date)}${HALF[b.half]}`).join('、') || '（無）';

function fmtVal(table, key, v) {
  if (v == null || v === '') return '（空）';
  if (key === 'status') return (table === 'slots' ? SLOT_STATUS : PERIOD_STATUS)[v] || v;
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (key === 'auth_user_id') return '已連結';
  if (key === 'drawn_by') return docName(v);
  if (key === 'drawn_at') return fmtTime(v);
  return String(v);
}

function describeAudit(a) {
  const n = a.new_data, o = a.old_data, row = n || o || {};
  switch (a.action) {
    case 'SET_BIDS':
      return el('span', {}, `籤序 ${o?.length ?? 0} → ${n?.length ?? 0} 張`,
        el('details', {}, el('summary', {}, '明細'), el('div', { class: 'small' }, '原：', fmtTickets(o)), el('div', { class: 'small' }, '新：', fmtTickets(n))));
    case 'FIXED_LEAVE':
      return el('span', {}, `${n.on ? '新增' : '取消'} ${n.doctor} 的預排：`,
        (n.slots || []).map(s => `${fmtDate(s.date)}${HALF[s.half]}`).join('、'), n.note && `（${n.note}）`,
        el('details', {}, el('summary', {}, '籤號變化'), el('div', { class: 'small' }, '原：', fmtTickets(o)), el('div', { class: 'small' }, '新：', fmtTickets(n.tickets))));
    case 'RESET_PASSWORD': return `重設 ${row.doctor ?? ''} 的密碼（下次登入需自行修改）`;
    case 'RESTORE_PASSWORD': return `還原 ${row.doctor ?? ''} 的預設密碼（下次登入需自行修改）`;
    case 'CHANGE_PASSWORD': return '修改自己的密碼';
    case 'CREATE_PERIOD': return `${row.year} 年 ${row.month} 月，${row.slots} 個時段，每時段上限 ${row.default_capacity}`;
    case 'SET_ALL_CAPACITY': return `所有時段上限設為 ${row.capacity}`;
    case 'DRAW': return el('span', {}, `${row.bids} 張籤：${row.won} 獲准（含預排 ${row.fixed ?? 0}）、${row.lost} 未獲准，${row.decided_by_lottery} 張由同號抽籤決定`,
      el('div', { class: 'small muted' }, '種子 ', el('code', {}, row.seed)));
  }
  let target = '';
  if (a.table_name === 'slots') target = `時段 ${fmtDate(row.work_date)}${HALF[row.half]}`;
  else if (a.table_name === 'doctors') target = `醫師 ${row.name}`;
  else if (a.table_name === 'periods') target = `月份 ${row.year}-${row.month}`;
  if (a.action !== 'UPDATE') return target;
  const diffs = Object.keys(FIELD_LABEL)
    .filter(k => k in (n || {}) && JSON.stringify(n[k]) !== JSON.stringify(o?.[k]))
    .map(k => `${FIELD_LABEL[k]}：${fmtVal(a.table_name, k, o?.[k])} → ${fmtVal(a.table_name, k, n[k])}`);
  return `${target}　${diffs.join('；')}`;
}

async function loadAudit() {
  let qb = sb.from('audit_log').select('*').order('id', { ascending: false }).limit(500);
  if (S.auditScope === 'period' && S.pid) qb = qb.eq('period_id', S.pid);
  S.audit = await q(qb);
}

function viewAdminAudit() {
  const wrap = el('div', {}, el('p', { class: 'muted' }, '載入中…'));
  const scope = el('select', { onchange: async (e) => { S.auditScope = e.target.value; rerenderView(); } },
    el('option', { value: 'period', selected: S.auditScope === 'period' }, '目前月份'),
    el('option', { value: 'all', selected: S.auditScope === 'all' }, '全部（含醫師名單）'));

  act(async () => {
    await loadAudit();
    wrap.replaceChildren(S.audit.length === 0 ? el('p', { class: 'muted' }, '沒有紀錄。') :
      el('table', { class: 'tbl audit' },
        el('thead', {}, el('tr', {}, ['時間', '操作者', '動作', '內容'].map(h => el('th', {}, h)))),
        el('tbody', {}, S.audit.map(a => el('tr', {},
          el('td', { class: 'nowrap small' }, fmtTime(a.at)),
          el('td', { class: 'nowrap' }, a.actor_name || el('span', { class: 'muted' }, '系統')),
          el('td', { class: 'nowrap' }, ACTION_LABEL[a.action] || a.action),
          el('td', {}, describeAudit(a)))))));
  });

  return el('section', { class: 'card' },
    el('h3', {}, '編輯紀錄', el('span', { class: 'right' }, scope)),
    el('p', { class: 'muted small' }, '所有設定修改、放籤、抽籤都會自動記錄，無法刪改。顯示最近 500 筆。'),
    wrap);
}

// ═══════════════════════════════════════════════════════════════════════════
// 啟動
// ═══════════════════════════════════════════════════════════════════════════

if (!configured) {
  renderSetupNeeded();
} else {
  sb.auth.onAuthStateChange((event, session) => {
    // 依 supabase-js 建議：callback 內不要直接 await 其他 supabase 呼叫
    setTimeout(() => {
      if (event === 'SIGNED_OUT' || !session) {
        Object.assign(S, { session: null, bootedFor: null, me: null });
        renderAuth();
        return;
      }
      if (event === 'INITIAL_SESSION' || event === 'SIGNED_IN') {
        S.session = session;
        boot();
      }
    }, 0);
  });
}
