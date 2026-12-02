// 主治醫師排休登記 — 前端（純靜態網頁，資料與權限都在 Supabase）
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY, LOGIN_EMAIL_DOMAIN } from './config.js';

// ═══════════════════════════════════════════════════════════════════════════
// 共用工具
// ═══════════════════════════════════════════════════════════════════════════

const HALF = { AM: '上午', PM: '下午' };
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const PERIOD_STATUS = { draft: '草稿', open: '開放登記', closed: '已截止' };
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
  leaves: [],          // 本月所有人的請假（period_leaves；備註只有本人和管理員拿得到，其他人是 null）
  bySlot: new Map(),   // slot_id → 該時段的請假（依登記先後）
  myLeaves: [],        // 我的請假（依日期）
  sel: [],             // 月曆上選取、還沒送出登記的時段
  draftNote: '',       // 登記時要附的備註
  leavesAt: null,      // 請假資料最後更新時間
  mineView: 'cal',     // 我的請假：'cal' 月曆 / 'list' 列表
  listFilter: 'active',
  ovFilter: 'active',
  ovView: 'cal',       // 請假總覽：'cal' 月曆 / 'list' 列表
  audit: [], auditScope: 'period',
  tab: 'mine',
};

const period = () => S.periods.find(p => p.id === S.pid) || null;
const isAdmin = () => !!S.me?.is_admin;
const docName = (id) => S.docById.get(id)?.name ?? '（已刪除）';
const editable = () => period()?.status === 'open';
const leavesAt = (slotId) => S.bySlot.get(slotId) || [];
const myLeaveAt = (slotId) => S.myLeaves.find(l => l.slot_id === slotId);
const slotFull = (s) => leavesAt(s.id).length >= s.capacity;
const slotKey = (id) => { const s = S.slotById.get(id); return s ? s.work_date + s.half : ''; };
const bySlotDate = (a, b) => slotKey(a).localeCompare(slotKey(b));
/** 醫師現在可以自己登記這個時段嗎 */
const canPick = (s) => !!s && s.status === 'open' && !myLeaveAt(s.id) && !slotFull(s);
const hasUnsent = () => editable() && S.sel.length > 0;

window.addEventListener('beforeunload', (e) => {
  if (S.me && hasUnsent()) { e.preventDefault(); e.returnValue = ''; }
});

// ═══════════════════════════════════════════════════════════════════════════
// 登入／註冊／重設密碼
// ═══════════════════════════════════════════════════════════════════════════

function renderSetupNeeded() {
  document.getElementById('app').replaceChildren(el('div', { class: 'auth-card' },
    el('h1', {}, '主治醫師排休登記'),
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
    el('h1', {}, '🗓️ 主治醫師排休登記'), form));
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
  S.tab = S.me.is_doctor ? 'mine' : 'a-period';   // 純管理帳號沒有「我的請假」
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
  S.slots = []; S.slotById = new Map(); S.sel = []; S.draftNote = '';
  setLeaves([]);
  if (!p) return;
  const [slots, leaves] = await Promise.all([
    q(sb.from('slots').select('*').eq('period_id', p.id).order('work_date').order('half')),
    fetchLeaves(p.id),
  ]);
  S.slots = slots;
  S.slotById = new Map(slots.map(s => [s.id, s]));
  setLeaves(leaves);
}

const fetchLeaves = async (pid) => (await q(sb.rpc('period_leaves', { p_period: pid }))) || [];

/** 放入請假資料；回傳因為已額滿／已登記而從「選取」中移除的時段數 */
function setLeaves(rows) {
  S.leaves = rows;
  S.bySlot = new Map();
  for (const l of rows) {
    if (!S.bySlot.has(l.slot_id)) S.bySlot.set(l.slot_id, []);
    S.bySlot.get(l.slot_id).push(l);
  }
  S.myLeaves = rows.filter(l => l.doctor_id === S.me?.id).sort((a, b) => bySlotDate(a.slot_id, b.slot_id));
  S.leavesAt = new Date();
  const before = S.sel.length;
  S.sel = S.sel.filter(id => canPick(S.slotById.get(id)));
  return before - S.sel.length;
}

/** 只更新請假名單（不動選取中的時段與備註） */
async function refreshLeaves() {
  const p = period();
  if (!p) return 0;
  return setLeaves(await fetchLeaves(p.id));
}

// 開放登記期間，每 20 秒自動更新名額
setInterval(async () => {
  if (!S.me || S.tab !== 'mine' || !editable() || document.hidden) return;
  if (document.body.classList.contains('busy')) return;
  const f = document.activeElement;
  if (f && /^(INPUT|TEXTAREA|SELECT)$/.test(f.tagName) && document.getElementById('view')?.contains(f)) return;
  try {
    const dropped = await refreshLeaves();
    rerenderView();
    if (dropped) toast(`有 ${dropped} 個你選取的時段剛剛額滿，已從選取中移除`, 'err');
  } catch (e) { console.warn('自動更新失敗', e); }
}, 20000);

async function reload() {
  if (await act(loadAll)) renderApp();
}

// ═══════════════════════════════════════════════════════════════════════════
// 版面
// ═══════════════════════════════════════════════════════════════════════════

const TABS = [
  ['mine', '我的請假', () => !!S.me?.is_doctor],
  ['a-period', '月份設定', isAdmin],
  ['a-slots', '時段設定', isAdmin],
  ['a-keyin', '代為登記', isAdmin],
  ['a-overview', '請假總覽', isAdmin],
  ['a-doctors', '醫師名單', isAdmin],
  ['a-audit', '編輯紀錄', isAdmin],
];

const leaveUnsent = (what) => !hasUnsent() || confirm(`選取的 ${S.sel.length} 個時段還沒按「登記請假」送出，確定要${what}？`);

function renderApp() {
  if (!TABS.some(([k, , show]) => k === S.tab && show())) S.tab = TABS.find(([, , show]) => show())[0];

  const periodSelect = el('select', {
    onchange: async (e) => {
      if (!leaveUnsent('切換月份')) { e.target.value = S.pid; return; }
      S.pid = e.target.value;
      localStorage.setItem('leave.pid', S.pid);
      if (await act(loadPeriod)) renderApp();
    },
  }, S.periods.length
    ? S.periods.map(p => el('option', { value: p.id, selected: p.id === S.pid }, `${periodLabel(p)}・${PERIOD_STATUS[p.status] ?? p.status}`))
    : el('option', {}, '（尚無月份）'));

  const header = el('header', { class: 'top' },
    el('div', { class: 'brand' }, '🗓️ 主治醫師排休登記'),
    el('div', { class: 'top-right' },
      periodSelect,
      el('button', { class: 'ghost', title: '重新整理', onclick: reload }, '↻'),
      el('span', { class: 'me' }, S.me.name, isAdmin() && el('span', { class: 'badge admin' }, '管理員')),
      el('button', { class: 'ghost', onclick: () => { if (leaveUnsent('離開去改密碼')) renderChangePassword(false); } }, '修改密碼'),
      el('button', { class: 'ghost', onclick: async () => { if (leaveUnsent('登出')) await sb.auth.signOut(); } }, '登出')));

  const nav = el('nav', { class: 'tabs' },
    TABS.filter(([, , show]) => show()).map(([k, label]) =>
      el('button', { class: (S.tab === k ? 'active ' : '') + (k.startsWith('a-') ? 'admin-tab' : ''), onclick: () => { S.tab = k; renderApp(); } }, label)));

  document.getElementById('app').replaceChildren(header, nav, el('main', { id: 'view' }, renderView()));
}

function renderView() {
  try {
    switch (S.tab) {
      case 'mine': return viewMine();
      case 'a-period': return viewAdminPeriod();
      case 'a-slots': return viewAdminSlots();
      case 'a-keyin': return viewAdminKeyin();
      case 'a-overview': return viewAdminOverview();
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
    draft: '此月份還在草稿階段，醫師看不到。（管理員可以先代為登記既有的請假）',
    open: '開放登記中：點選想請假的時段，按「登記請假」送出。先登記先得，額滿為止。',
    closed: '登記已截止，不能再自行登記或取消；需要更改請洽管理員。',
  }[p.status] ?? '';
  return el('div', { class: `banner st-${p.status}` },
    el('strong', {}, `${periodLabel(p)}・${PERIOD_STATUS[p.status] ?? p.status}`), '　', text,
    p.note && el('div', { class: 'note' }, '📢 ', p.note));
}

/** 月曆：每週一列（週一～週五），每天上午／下午兩格；split = 上午、下午左右並排 */
function calendar(cellFn, dayExtraFn, { split = false } = {}) {
  const days = new Map();
  for (const s of S.slots) {
    if (!days.has(s.work_date)) days.set(s.work_date, {});
    days.get(s.work_date)[s.half] = s;
  }
  const p = period();
  const firstDow = (new Date(Date.UTC(p.year, p.month - 1, 1)).getUTCDay() + 6) % 7; // 週一=0
  const grid = el('div', { class: 'cal' + (split ? ' split' : '') },
    ['一', '二', '三', '四', '五'].map((w, i) => el('div', { class: 'cal-head', style: `grid-column:${i + 1};grid-row:1` }, `週${w}`)));
  for (const [date, halves] of [...days.entries()].sort()) {
    const d = parseDate(date);
    const row = Math.floor((d.d - 1 + firstDow) / 7) + 2;
    const allHoliday = ['AM', 'PM'].every(h => halves[h]?.status === 'holiday');
    grid.append(el('div', { class: 'day' + (allHoliday ? ' is-holiday' : ''), style: `grid-column:${d.dow};grid-row:${row}` },
      el('div', { class: 'day-head' }, el('span', {}, el('span', { class: 'day-num' }, `${d.m}/${d.d}`), el('span', { class: 'day-dow' }, `（${WEEK[d.dow]}）`)), dayExtraFn?.(date, halves, allHoliday)),
      cellFn(halves.AM, 'AM'), cellFn(halves.PM, 'PM')));
  }
  return el('div', { class: 'cal-wrap' }, grid);
}

/** 時段範圍（不含假日）；half = ALL / AM / PM */
function slotsInRange(from, to, half) {
  const t = to || from;
  return S.slots.filter(s => s.work_date >= from && s.work_date <= t && s.status !== 'holiday' && (half === 'ALL' || s.half === half));
}

/** 本月第一天、最後一天（日期輸入框的範圍） */
function monthBounds(p) {
  const pad = (n) => String(n).padStart(2, '0');
  return {
    first: `${p.year}-${pad(p.month)}-01`,
    last: `${p.year}-${pad(p.month)}-${pad(new Date(Date.UTC(p.year, p.month, 0)).getUTCDate())}`,
  };
}

const halfSelect = () => el('select', {}, el('option', { value: 'ALL' }, '全天'), el('option', { value: 'AM' }, '上午'), el('option', { value: 'PM' }, '下午'));

/** 請假者名牌：🔒 = 管理員登記；備註只有本人／管理員拿得到（其他人 note 是 null） */
function leaveTag(l, { showNote = false, extra = null } = {}) {
  const me = l.doctor_id === S.me.id;
  return el('span', {
    class: 'name-tag' + (me ? ' me' : '') + (l.by_admin ? ' st-admin' : ''),
    title: (l.by_admin ? '管理員代為登記' : '本人登記') + `・${fmtTime(l.created_at)}` + (l.note ? `\n備註：${l.note}` : ''),
  }, l.by_admin && '🔒', docName(l.doctor_id), showNote && l.note && el('small', { class: 'note-txt' }, l.note), extra);
}

// ═══════════════════════════════════════════════════════════════════════════
// 醫師：我的請假
// ═══════════════════════════════════════════════════════════════════════════

function toggleSel(slotId) {
  const i = S.sel.indexOf(slotId);
  if (i >= 0) S.sel.splice(i, 1);
  else if (canPick(S.slotById.get(slotId))) S.sel.push(slotId);
  rerenderView();
}

async function submitSel() {
  const ids = [...S.sel].sort(bySlotDate);
  if (!ids.length) return;
  const ok = await act(async () => {
    await q(sb.rpc('register_my_leaves', { p_period: S.pid, p_slots: ids, p_note: S.draftNote.trim() }));
    S.sel = []; S.draftNote = '';
    await refreshLeaves();
  });
  if (ok) toast(`已登記 ${ids.length} 個時段`);
  else try { await refreshLeaves(); } catch { /* 錯誤訊息已顯示 */ }   // 讓畫面顯示最新名額
  rerenderView();
}

async function cancelMine(slotIds) {
  const labels = slotIds.map(id => slotLabel(S.slotById.get(id))).join('、');
  if (!confirm(`取消 ${labels} 的請假登記？\n（取消後名額會釋出，別人可能馬上登記走）`)) return;
  const ok = await act(async () => {
    await q(sb.rpc('cancel_my_leaves', { p_period: S.pid, p_slots: slotIds }));
    await refreshLeaves();
  });
  if (ok) toast('已取消登記');
  rerenderView();
}

async function saveNote(doctorId, slotId, note) {
  const ok = await act(async () => {
    await q(sb.rpc('set_leave_note', { p_doctor: doctorId, p_slot: slotId, p_note: note.trim() }));
    await refreshLeaves();
  });
  if (ok) toast('備註已儲存');
  rerenderView();
}

function doctorCell(s) {
  if (!s) return el('div', { class: 'ov-slot none' });
  if (s.status === 'holiday') return el('div', { class: `ov-slot h-${s.half.toLowerCase()} holiday` }, el('div', { class: 'ov-head' }, HALF[s.half]), el('div', { class: 'ov-off' }, '假日'));
  const ls = leavesAt(s.id);
  const mine = myLeaveAt(s.id);
  const picked = S.sel.includes(s.id);
  const full = ls.length >= s.capacity;
  const canEdit = editable();

  let state = '', tag = null, action = null, hint = '';
  if (mine) {
    state = mine.by_admin ? 'mine admin-leave' : 'mine';
    tag = mine.by_admin ? '🔒 已登記' : '✔ 已登記';
    if (canEdit && !mine.by_admin) { action = () => cancelMine([s.id]); hint = '（點一下取消登記）'; }
    if (mine.by_admin) hint = '（管理員登記，不能自行取消）';
  } else if (picked) {
    state = 'picked'; tag = '已選取'; action = () => toggleSel(s.id); hint = '（點一下取消選取）';
  } else if (s.status === 'open' && full) {
    state = 'full'; tag = '額滿';
  } else if (s.status === 'open' && canEdit) {
    action = () => toggleSel(s.id); hint = '（點一下選取）';
  }
  const names = ls.map(l => docName(l.doctor_id) + (l.by_admin ? '🔒' : ''));
  // 和請假總覽一樣：上限幾人就畫幾格，依登記先後填入；選取中（未送出）的我放在下一格
  const boxes = ls.map((l, i) => {
    const me = l.doctor_id === S.me.id;
    return el('div', { class: 'ov-box' + (l.by_admin ? ' admin' : '') + (me ? ' me' : '') + (i >= s.capacity ? ' over' : '') },
      el('span', { class: 'ov-name' }, l.by_admin && '🔒', docName(l.doctor_id)),
      me && l.note && el('small', { class: 'ov-note' }, l.note));   // 備註只有自己的看得到
  });
  if (picked) boxes.push(el('div', { class: 'ov-box picked' }, el('span', { class: 'ov-name' }, S.me.name), el('small', { class: 'ov-note' }, '選取中・未送出')));
  while (boxes.length < s.capacity) boxes.push(el('div', { class: 'ov-box empty' }));
  return el('button', {
    class: `ov-slot dslot h-${s.half.toLowerCase()} ${s.status} ${state}`.trim(),
    disabled: !action,
    title: (names.length ? '已登記：' + names.join('、') : '還沒有人登記') + (mine?.note ? `\n我的備註：${mine.note}` : '') + (hint ? '\n' + hint : ''),
    onclick: action,
  },
    el('div', { class: 'ov-head' }, el('span', {}, HALF[s.half]),
      el('span', { class: 'ov-cnt' + (ls.length > s.capacity ? ' over' : '') }, s.status === 'closed' ? `不開放・${ls.length}/${s.capacity}` : `${ls.length}/${s.capacity}`)),
    tag && el('span', { class: 'dtag' }, tag),
    boxes);
}

/** 列表模式：每個時段一列，看得到所有人 */
function doctorTable(canEdit) {
  const rows = S.slots.filter(s => s.status !== 'holiday')
    .filter(s => S.listFilter === 'all' ? (s.status === 'open' || leavesAt(s.id).length) : (leavesAt(s.id).length || S.sel.includes(s.id)));
  if (!rows.length) return el('p', { class: 'muted card' }, '還沒有人登記。切換到「全部時段」可以從這裡選取。');
  return el('div', { class: 'card table-card' }, el('table', { class: 'tbl' },
    el('thead', {}, el('tr', {}, ['時段', '已登記／上限', '請假的人（依登記先後）', ''].map(h => el('th', {}, h)))),
    el('tbody', {}, rows.map(s => {
      const ls = leavesAt(s.id);
      const mine = myLeaveAt(s.id);
      const picked = S.sel.includes(s.id);
      let btn = null;
      if (mine) btn = canEdit && !mine.by_admin ? el('button', { class: 'mini danger', onclick: () => cancelMine([s.id]) }, '取消登記') : el('span', { class: 'muted small' }, mine.by_admin ? '🔒' : '');
      else if (picked) btn = el('button', { class: 'mini', onclick: () => toggleSel(s.id) }, '取消選取');
      else if (s.status === 'closed') btn = el('span', { class: 'muted small' }, '不開放');
      else if (slotFull(s)) btn = el('span', { class: 'muted small' }, '額滿');
      else if (canEdit) btn = el('button', { class: 'mini', onclick: () => toggleSel(s.id) }, '選取');
      return el('tr', { class: (mine ? 'mine' : '') + (picked ? ' picked' : '') },
        el('td', { class: 'nowrap' }, slotLabel(s)),
        el('td', { class: 'nowrap' }, `${ls.length} / ${s.capacity}`),
        el('td', {}, ls.map(l => leaveTag(l, { showNote: true }))),
        el('td', { class: 'nowrap' }, btn));
    }))));
}

function viewMine() {
  const p = period();
  if (!p) return emptyState(isAdmin() ? '還沒有月份，請到「月份設定」建立。' : '目前沒有開放的月份。');
  const canEdit = editable();

  const rules = el('div', { class: 'rules' },
    '點選想請假的時段（可多選），可以填備註（原因），再按右側「登記請假」送出。',
    el('br'),
    el('strong', {}, '先登記先得：'), '每個時段有人數上限，額滿就不能再登記。開放期間可以自行取消，取消後名額會釋出。',
    el('br'),
    '🔒 備註只有你自己和管理員看得到；其他醫師只看得到誰在哪個時段請假。',
    el('br'),
    '🔒 管理員登記：管理員幫你輸入的既有請假（預排休假、公假等），不受人數上限限制，不能自行取消（請洽管理員）。');

  const viewBar = el('div', { class: 'view-bar' },
    el('div', { class: 'seg' },
      el('button', { class: S.mineView === 'cal' ? 'active' : '', onclick: () => { S.mineView = 'cal'; rerenderView(); } }, '月曆'),
      el('button', { class: S.mineView === 'list' ? 'active' : '', onclick: () => { S.mineView = 'list'; rerenderView(); } }, '列表（看所有人）')),
    S.mineView === 'list' && el('select', { onchange: (e) => { S.listFilter = e.target.value; rerenderView(); } },
      el('option', { value: 'active', selected: S.listFilter === 'active' }, '只看有人請假的時段'),
      el('option', { value: 'all', selected: S.listFilter === 'all' }, '全部時段')),
    el('span', { class: 'muted small' }, `名額更新於 ${S.leavesAt ? S.leavesAt.toLocaleTimeString('zh-TW', { hour12: false }) : '-'}`,
      canEdit && '（每 20 秒自動更新）'),
    el('button', { class: 'mini', onclick: async () => { if (await act(refreshLeaves)) rerenderView(); } }, '↻ 更新名額'),
    el('span', { class: 'legend small' },
      el('span', { class: 'lg mine' }, '✔ 已登記'), el('span', { class: 'lg picked' }, '已選取'), el('span', { class: 'lg full' }, '額滿')));

  // 右側：登記表單 + 我的請假
  let regBox = null;
  if (canEdit) {
    const { first, last } = monthBounds(p);
    const from = el('input', { type: 'date', min: first, max: last, value: first });
    const to = el('input', { type: 'date', min: first, max: last, title: '迄日（只有一天可空白）' });
    const half = halfSelect();
    const selIds = [...S.sel].sort(bySlotDate);
    regBox = el('div', { class: 'reg-box' },
      el('h3', {}, '登記請假'),
      selIds.length
        ? el('div', { class: 'sel-list' }, selIds.map(id => el('span', { class: 'name-tag picked' }, slotLabel(S.slotById.get(id)),
          el('button', { class: 'chip-x', title: '取消選取', onclick: () => toggleSel(id) }, '✕'))))
        : el('p', { class: 'muted small' }, '在月曆上點選想請假的時段（可多選），或用下方「選一段期間」。'),
      el('textarea', {
        rows: 2, maxlength: '200', class: 'note-box', placeholder: '備註／原因（選填）',
        oninput: (e) => { S.draftNote = e.target.value; },
      }, S.draftNote),
      el('p', { class: 'muted small' }, '🔒 備註只有你自己和管理員看得到。'),
      el('div', { class: 'panel-actions' },
        el('button', { class: 'primary', disabled: !selIds.length, onclick: submitSel }, selIds.length ? `登記請假（${selIds.length} 個時段）` : '登記請假'),
        selIds.length > 0 && el('button', { onclick: () => { S.sel = []; rerenderView(); } }, '清除選取')),
      el('details', { class: 'range' }, el('summary', {}, '選一段期間'),
        el('div', { class: 'row' }, from, '～', to, half,
          el('button', {
            onclick: () => {
              if (to.value && to.value < from.value) return toast('迄日不可早於起日', 'err');
              const range = slotsInRange(from.value, to.value, half.value);
              const add = range.filter(s => canPick(s) && !S.sel.includes(s.id));
              const skipped = range.filter(s => !canPick(s) && !S.sel.includes(s.id)).length;
              S.sel.push(...add.map(s => s.id));
              rerenderView();
              toast(`加入選取 ${add.length} 個時段` + (skipped ? `（${skipped} 個額滿／不開放／已登記，略過）` : ''), add.length ? 'ok' : 'err');
            },
          }, '加入選取'))));
  }

  const myList = el('ul', { class: 'leave-list' }, S.myLeaves.map(l => {
    const s = S.slotById.get(l.slot_id);
    const own = !l.by_admin;
    return el('li', { class: l.by_admin ? 'admin-leave' : '' },
      el('div', { class: 'label-wrap' },
        el('div', { class: 'label' }, slotLabel(s),
          l.by_admin && el('span', { class: 'standing st-admin', title: '管理員代為登記（不能自行取消）' }, '🔒 管理員登記'),
          s?.status === 'closed' && el('span', { class: 'muted small' }, '（不開放時段）')),
        canEdit && own
          ? el('input', {
            class: 'note-input', value: l.note || '', maxlength: '200', placeholder: '備註（選填）',
            onchange: (e) => saveNote(S.me.id, l.slot_id, e.target.value),
          })
          : l.note && el('div', { class: 'sub muted' }, '備註：', l.note)),
      canEdit && own && el('button', { class: 'mini danger', onclick: () => cancelMine([l.slot_id]) }, '取消'));
  }));

  const panel = el('aside', { class: 'panel' },
    regBox,
    el('h3', {}, '我的請假', el('span', { class: 'muted' }, `　${S.myLeaves.length} 個時段`)),
    S.myLeaves.length ? myList : el('p', { class: 'muted' }, '這個月還沒有登記請假。'),
    canEdit && S.myLeaves.some(l => !l.by_admin) && el('p', { class: 'muted small' }, '備註直接修改，離開輸入框就會儲存。'));

  const main = S.mineView === 'list' ? doctorTable(canEdit) : calendar(doctorCell, null, { split: true });
  return el('div', {}, statusBanner(p), rules, viewBar, el('div', { class: 'two-col' }, main, panel));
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
          const ok = await act(async () => {
            const newId = await q(sb.rpc('create_period', { p_year: +y.value, p_month: +m.value, p_capacity: +cap.value }));
            S.pid = newId; localStorage.setItem('leave.pid', newId);
            await loadAll();
          });
          if (ok) { toast('已建立月份（草稿）：請到「時段設定」標記國定假日，到「代為登記」輸入既有請假'); renderApp(); }
        },
      }, '建立')),
    el('p', { class: 'muted small' }, '會自動產生該月每個週一～週五的上午／下午時段。建立後為「草稿」，醫師看不到；設定好假日、輸入既有請假後再開放登記。'));

  const p = period();
  if (!p) return el('div', {}, create);

  const flow = ['draft', 'open', 'closed'];
  const statusBtns = el('div', { class: 'status-flow' }, flow.map((st, i) => [
    i > 0 && el('span', { class: 'arrow' }, '→'),
    el('button', {
      class: 'st-btn st-' + st + (p.status === st ? ' active' : ''),
      disabled: p.status === st,
      onclick: () => {
        const warn = {
          draft: '退回草稿後醫師看不到此月份，確定？',
          open: '開放後醫師即可登記請假（先登記先得），確定？',
          closed: '截止後醫師不能再自行登記、取消或修改備註（管理員仍可代為登記／取消），確定？',
        }[st];
        if (confirm(warn)) updatePeriod({ status: st }, `狀態已改為「${PERIOD_STATUS[st]}」`);
      },
    }, PERIOD_STATUS[st])]));

  const defCap = el('input', { type: 'number', min: '0', value: String(p.default_capacity), style: 'width:5em' });
  const note = el('textarea', { rows: 2, placeholder: '例如：登記截止時間 4/20 23:59' }, p.note);
  const nWork = S.slots.filter(s => s.status !== 'holiday').length;

  const settings = el('section', { class: 'card' },
    el('h3', {}, `${periodLabel(p)} 設定`),
    el('div', { class: 'field' }, el('label', {}, '狀態'), statusBtns),
    el('div', { class: 'field' }, el('label', {}, '時段'), `本月 ${nWork} 個上班時段（平日上午／下午，不含假日），目前共 ${S.leaves.length} 人次請假`),
    el('div', { class: 'field' }, el('label', {}, '每時段上限'),
      el('div', { class: 'row' }, defCap, '人',
        el('button', {
          onclick: async () => {
            if (!confirm(`把本月所有時段的上限都設成 ${defCap.value} 人？（個別時段的設定會被覆蓋；已登記的請假不受影響）`)) return;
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
          if (!confirm(`確定刪除 ${periodLabel(p)}？所有時段與請假登記都會一併刪除（編輯紀錄會保留）。`)) return;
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
  rerenderView();   // 失敗時也重畫，把下拉選單恢復成原本的值
  return ok;
}

function adminCell(s) {
  if (!s) return el('div', { class: 'slot none' });
  const n = leavesAt(s.id).length;
  return el('div', { class: `slot admin ${s.status} h-${s.half.toLowerCase()}` + (n > s.capacity ? ' over' : '') },
    el('span', { class: 'half' }, HALF[s.half]),
    el('select', { onchange: (e) => updateSlots([s.id], { status: e.target.value }) },
      Object.entries(SLOT_STATUS).map(([k, v]) => el('option', { value: k, selected: s.status === k }, v))),
    s.status !== 'holiday' && el('label', { class: 'cap' }, '上限',
      el('input', {
        type: 'number', min: '0', value: String(s.capacity),
        onchange: (e) => {
          const v = parseInt(e.target.value, 10);
          if (!(v >= 0)) { e.target.value = s.capacity; return toast('上限須為 0 以上的整數', 'err'); }
          updateSlots([s.id], { capacity: v });
        },
      })),
    n > 0 && el('small', { class: 'cnt' }, `已登記 ${n} 人`));
}

function viewAdminSlots() {
  const p = period();
  if (!p) return emptyState('請先在「月份設定」建立月份。');
  const dayToggle = (date, halves, allHoliday) => el('button', {
    class: 'mini', title: allHoliday ? '恢復為上班日' : '整天設為假日',
    onclick: () => updateSlots(['AM', 'PM'].map(h => halves[h]?.id).filter(Boolean), { status: allHoliday ? 'open' : 'holiday' }),
  }, allHoliday ? '取消假日' : '設為假日');

  return el('div', {}, statusBanner(p),
    el('div', { class: 'rules' },
      '「假日」＝國定假日等不用上班的日子；「不開放」＝要上班但醫師不能自行登記（管理員仍可代為登記）。修改會立即儲存。',
      el('br'), '已有人請假的時段不能直接設為假日（請先到「代為登記」取消）。調低上限不會取消已登記的請假，只是之後不能再登記。'),
    calendar(adminCell, dayToggle));
}

// ═══════════════════════════════════════════════════════════════════════════
// 管理員：代為登記（既有請假：預排休假、公假等）
// ═══════════════════════════════════════════════════════════════════════════

const HALF_INPUT = { '全天': 'ALL', '整天': 'ALL', '上午': 'AM', '下午': 'PM', AM: 'AM', PM: 'PM', ALL: 'ALL' };

/** 解析日期：2027-01-05、2027/1/5、1/5（用目前月份的年） */
function parseDay(str, p) {
  const t = str.trim().replace(/\//g, '-');
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = t.match(/^(\d{1,2})-(\d{1,2})$/);
  if (m) return `${p.year}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return null;
}

async function adminSetLeaves(doctorId, slotIds, on, note = '') {
  return act(async () => {
    await q(sb.rpc('admin_set_leaves', { p_period: S.pid, p_doctor: doctorId, p_slots: slotIds, p_on: on, p_note: note }));
    await refreshLeaves();
  });
}

/** 超過上限的時段（代為登記不受上限限制，提醒管理員） */
const overSlots = (ids) => ids.map(id => S.slotById.get(id)).filter(s => s && leavesAt(s.id).length > s.capacity);

async function editNoteByAdmin(l) {
  const v = prompt(`${docName(l.doctor_id)} ${slotLabel(S.slotById.get(l.slot_id))} 的備註（最多 200 字，空白＝清除）：`, l.note || '');
  if (v == null) return;
  await saveNote(l.doctor_id, l.slot_id, v);
}

function viewAdminKeyin() {
  const p = period();
  if (!p) return emptyState('請先在「月份設定」建立月份。');
  const { first, last } = monthBounds(p);

  const docSel = el('select', {}, el('option', { value: '' }, '選擇醫師'),
    S.doctors.filter(d => d.active && d.is_doctor).map(d => el('option', { value: d.id }, d.name)));
  const from = el('input', { type: 'date', min: first, max: last, value: first });
  const to = el('input', { type: 'date', min: first, max: last, title: '迄日（只有一天可空白）' });
  const half = halfSelect();
  const note = el('input', { placeholder: '備註／原因（例如：預排休假、公假）', maxlength: '200', style: 'width:18em' });
  const bulk = el('textarea', { rows: 4, placeholder: `一行一筆：姓名, 日期或起訖, 全天/上午/下午, 備註\n王大明, ${p.month}/5, 全天, 預排休假\n李小華, ${p.month}/12~${p.month}/14, 上午, 公假` });

  const add = el('section', { class: 'card' },
    el('h3', {}, '代為登記既有請假'),
    el('p', { class: 'muted small' },
      '幫醫師輸入已經確定的請假（例如預排休假、公假、出國開會）。管理員登記的請假不受人數上限限制、可以放在「不開放」時段，醫師不能自行取消；',
      '草稿／開放／截止都可以登記。備註只有管理員和該醫師本人看得到。醫師原本自己登記的同一時段會轉成管理員登記。'),
    el('div', { class: 'row' }, docSel, from, '～', to, half, note,
      el('button', {
        class: 'primary', onclick: async () => {
          if (!docSel.value) return toast('請選擇醫師', 'err');
          if (to.value && to.value < from.value) return toast('迄日不可早於起日', 'err');
          const ids = slotsInRange(from.value, to.value, half.value).map(s => s.id);
          if (!ids.length) return toast('這段期間沒有上班時段（都是假日？）', 'err');
          if (await adminSetLeaves(docSel.value, ids, true, note.value.trim())) {
            const over = overSlots(ids);
            toast(`已幫 ${docName(docSel.value)} 登記 ${ids.length} 個時段` + (over.length ? `；其中 ${over.length} 個時段人數超過上限` : ''), over.length ? 'err' : 'ok');
            rerenderView();
          }
        },
      }, '登記')),
    el('details', {}, el('summary', {}, '一次貼上多筆'), bulk,
      el('button', {
        onclick: async () => {
          const jobs = [], bad = [];
          for (const line of bulk.value.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
            const [nm, dates, h = '全天', ...rest] = line.split(/[,，\t]/).map(x => x.trim());
            const doc = S.doctors.find(d => d.name === nm && d.is_doctor);
            const [d1, d2] = (dates || '').split(/[~～到]/).map(x => parseDay(x, p));
            const hv = HALF_INPUT[h] || (h ? null : 'ALL');
            const ids = doc && d1 && hv ? slotsInRange(d1, d2, hv).map(s => s.id) : [];
            if (!doc) bad.push(`${line}（找不到醫師「${nm}」）`);
            else if (!d1 || (/[~～到]/.test(dates) && !d2)) bad.push(`${line}（日期看不懂）`);
            else if (!hv) bad.push(`${line}（時段請填 全天／上午／下午）`);
            else if (!ids.length) bad.push(`${line}（沒有上班時段）`);
            else jobs.push({ doc, ids, note: rest.join(', ') });
          }
          if (bad.length) return toast('無法辨識：' + bad.join(' / '), 'err');
          let n = 0;
          const all = [];
          for (const j of jobs) { if (await adminSetLeaves(j.doc.id, j.ids, true, j.note)) { n += j.ids.length; all.push(...j.ids); } else break; }
          if (n) {
            const over = overSlots([...new Set(all)]);
            toast(`已登記 ${n} 個時段` + (over.length ? `；其中 ${over.length} 個時段人數超過上限` : ''), over.length ? 'err' : 'ok');
            bulk.value = '';
            rerenderView();
          }
        },
      }, '全部登記')));

  // 本月請假，依醫師分組
  const byDoc = new Map();
  for (const l of S.leaves) {
    if (!byDoc.has(l.doctor_id)) byDoc.set(l.doctor_id, []);
    byDoc.get(l.doctor_id).push(l);
  }
  const list = el('section', { class: 'card' },
    el('h3', {}, `本月請假（${byDoc.size} 位醫師、${S.leaves.length} 個時段）`),
    byDoc.size === 0 ? el('p', { class: 'muted' }, '還沒有人請假。') :
      el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {}, ['醫師', '請假時段（🔒 = 管理員登記；點 ✎ 改備註、✕ 取消）', ''].map(h => el('th', {}, h)))),
        el('tbody', {}, [...byDoc.entries()].sort((a, b) => docName(a[0]).localeCompare(docName(b[0]), 'zh-Hant')).map(([docId, ls]) => {
          ls.sort((a, b) => bySlotDate(a.slot_id, b.slot_id));
          return el('tr', {},
            el('td', { class: 'nowrap' }, docName(docId), el('div', { class: 'muted small' }, `${ls.length} 個時段`)),
            el('td', {}, ls.map(l => el('span', { class: 'name-tag' + (l.by_admin ? ' st-admin' : ''), title: (l.by_admin ? '管理員登記' : '本人登記') + `・${fmtTime(l.created_at)}` },
              l.by_admin && '🔒', slotLabel(S.slotById.get(l.slot_id)),
              l.note && el('small', { class: 'note-txt' }, l.note),
              el('button', { class: 'chip-x', title: '修改備註', onclick: () => editNoteByAdmin(l) }, '✎'),
              el('button', {
                class: 'chip-x', title: '取消這個時段的請假', onclick: async () => {
                  if (!confirm(`取消 ${docName(docId)} ${slotLabel(S.slotById.get(l.slot_id))} 的請假？`)) return;
                  if (await adminSetLeaves(docId, [l.slot_id], false)) { toast('已取消'); rerenderView(); }
                },
              }, '✕')))),
            el('td', {}, el('button', {
              class: 'mini danger', onclick: async () => {
                if (!confirm(`取消 ${docName(docId)} 這個月所有請假（${ls.length} 個時段，含本人登記的）？`)) return;
                if (await adminSetLeaves(docId, ls.map(l => l.slot_id), false)) { toast('已取消'); rerenderView(); }
              },
            }, '全部取消')));
        }))));

  const over = overSlots(S.slots.map(s => s.id));
  const warn = over.length > 0 && el('section', { class: 'card' },
    el('h3', {}, '⚠ 人數超過上限的時段'),
    el('ul', { class: 'small' }, over.map(s => el('li', { class: 'warn' }, `${slotLabel(s)}：${leavesAt(s.id).length} 人／上限 ${s.capacity}`))),
    el('p', { class: 'muted small' }, '管理員代為登記不受上限限制；這些時段醫師已無法再自行登記。'));

  return el('div', {}, statusBanner(p), add, warn, list);
}

// ═══════════════════════════════════════════════════════════════════════════
// 管理員：請假總覽
// ═══════════════════════════════════════════════════════════════════════════

function exportDetail() {
  const p = period();
  const rows = [['日期', '時段', '上限', '醫師', '登記方式', '備註', '登記時間']];
  for (const s of S.slots) {
    for (const l of leavesAt(s.id)) rows.push([s.work_date, HALF[s.half], s.capacity, docName(l.doctor_id), l.by_admin ? '管理員登記' : '本人登記', l.note ?? '', fmtTime(l.created_at)]);
  }
  downloadCsv(`請假明細_${p.year}-${String(p.month).padStart(2, '0')}.csv`, rows);
}

function exportByDoctor() {
  const p = period();
  const rows = [['醫師', '請假時段數', '請假時段（備註）']];
  for (const d of S.doctors.filter(d => d.is_doctor)) {
    const ls = S.leaves.filter(l => l.doctor_id === d.id).sort((a, b) => bySlotDate(a.slot_id, b.slot_id));
    if (!d.active && !ls.length) continue;
    rows.push([d.name, ls.length, ls.map(l => slotLabel(S.slotById.get(l.slot_id)) + (l.note ? `（${l.note}）` : '')).join('、')]);
  }
  downloadCsv(`請假名單_${p.year}-${String(p.month).padStart(2, '0')}.csv`, rows);
}

/** 總覽月曆的一個時段：上限幾人就畫幾個空格，依登記先後填入醫師（備註用小字）；超過上限的另外加格子標紅 */
function overviewCell(s) {
  if (!s) return el('div', { class: 'ov-slot none' });
  const cls = `ov-slot h-${s.half.toLowerCase()} ${s.status}`;
  if (s.status === 'holiday') return el('div', { class: cls }, el('div', { class: 'ov-head' }, HALF[s.half]), el('div', { class: 'ov-off' }, '假日'));
  const ls = leavesAt(s.id);
  const n = Math.max(s.capacity, ls.length);
  return el('div', { class: cls },
    el('div', { class: 'ov-head' }, el('span', {}, HALF[s.half]),
      el('span', { class: 'ov-cnt' + (ls.length > s.capacity ? ' over' : '') }, s.status === 'closed' ? `不開放・${ls.length}/${s.capacity}` : `${ls.length}/${s.capacity}`)),
    Array.from({ length: n }, (_, i) => {
      const l = ls[i];
      if (!l) return el('div', { class: 'ov-box empty' });
      return el('div', {
        class: 'ov-box' + (l.by_admin ? ' admin' : '') + (i >= s.capacity ? ' over' : ''),
        title: (l.by_admin ? '管理員代為登記' : '本人登記') + `・${fmtTime(l.created_at)}` + (i >= s.capacity ? '\n（超過上限）' : ''),
      },
        el('span', { class: 'ov-name' }, l.by_admin && '🔒', docName(l.doctor_id)),
        l.note && el('small', { class: 'ov-note' }, l.note));
    }));
}

function viewAdminOverview() {
  const p = period();
  if (!p) return emptyState('請先在「月份設定」建立月份。');
  const nAdmin = S.leaves.filter(l => l.by_admin).length;
  const rows = S.slots.filter(s => s.status !== 'holiday' && (S.ovFilter === 'all' || leavesAt(s.id).length));
  const docs = S.doctors.filter(d => d.is_doctor && d.active);
  const none = docs.filter(d => !S.leaves.some(l => l.doctor_id === d.id));
  const asCal = S.ovView !== 'list';

  const table = rows.length === 0 ? el('p', { class: 'muted' }, '還沒有人請假。') :
        el('table', { class: 'tbl' },
          el('thead', {}, el('tr', {}, ['時段', '已登記／上限', '請假的人（依登記先後；小字為備註）'].map(h => el('th', {}, h)))),
          el('tbody', {}, rows.map(s => {
            const ls = leavesAt(s.id);
            return el('tr', { class: ls.length > s.capacity ? 'over' : ls.length === s.capacity && ls.length ? 'full' : '' },
              el('td', { class: 'nowrap' }, slotLabel(s), s.status === 'closed' && el('small', { class: 'muted' }, '（不開放）')),
              el('td', { class: 'nowrap' }, `${ls.length} / ${s.capacity}`),
              el('td', {}, ls.map(l => leaveTag(l, { showNote: true }))));
          })));

  return el('div', {}, statusBanner(p),
    el('section', { class: 'card' },
      el('h3', {}, `各時段請假（共 ${S.leaves.length} 人次：本人登記 ${S.leaves.length - nAdmin}、管理員登記 ${nAdmin}）`,
        el('span', { class: 'right' },
          el('div', { class: 'seg' },
            el('button', { class: asCal ? 'active' : '', onclick: () => { S.ovView = 'cal'; rerenderView(); } }, '月曆'),
            el('button', { class: asCal ? '' : 'active', onclick: () => { S.ovView = 'list'; rerenderView(); } }, '列表')),
          !asCal && el('select', { onchange: (e) => { S.ovFilter = e.target.value; rerenderView(); } },
            el('option', { value: 'active', selected: S.ovFilter === 'active' }, '只看有人請假的時段'),
            el('option', { value: 'all', selected: S.ovFilter === 'all' }, '全部時段')),
          el('button', { onclick: exportDetail }, '匯出明細 CSV'),
          el('button', { onclick: exportByDoctor }, '匯出每人名單 CSV'))),
      asCal
        ? [calendar(overviewCell, null, { split: true }),
          el('p', { class: 'muted small' }, '每個時段的空格數＝上限；依登記先後填入。🔒＝管理員登記，小字為備註。紅框＝超過上限（管理員代為登記）。')]
        : [table, el('p', { class: 'muted small' }, '底色：黃＝超過上限（管理員代為登記）；灰＝已額滿。名牌上停一下可看登記時間。')]),
    el('section', { class: 'card' },
      el('h3', {}, `本月沒有請假的醫師（${none.length} / ${docs.length}）`),
      el('p', { class: 'small' }, none.length ? none.map(d => d.name).join('、') : '每位醫師都有請假。')));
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
            !d.is_doctor && el('span', { class: 'badge admin', title: '純管理帳號，不能登記請假' }, '管理帳號')),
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
              if (!confirm(`確定刪除 ${d.name}？登入帳號與所有月份的請假紀錄都會刪除。\n（只是暫時不參加，請改用「啟用」取消勾選）`)) return;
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
  INSERT: '新增', UPDATE: '修改', DELETE: '刪除', CREATE_PERIOD: '建立月份', SET_ALL_CAPACITY: '批次上限',
  REGISTER_LEAVE: '登記請假', CANCEL_LEAVE: '取消請假', ADMIN_LEAVE: '代為登記', LEAVE_NOTE: '修改備註',
  RESET_PASSWORD: '重設密碼', CHANGE_PASSWORD: '修改密碼', RESTORE_PASSWORD: '還原預設密碼', MIGRATE: '系統轉換',
  // 舊版抽籤的紀錄
  SET_BIDS: '放籤（舊）', DRAW: '抽籤（舊）', FIXED_LEAVE: '預排請假（舊）',
};
const OLD_PERIOD_STATUS = { ...PERIOD_STATUS, published: '已公布結果（舊）' };
const fmtTickets = (arr) => (arr || []).map(b => `#${b.ticket}${b.fixed ? '🔒' : ''} ${fmtDate(b.date)}${HALF[b.half]}`).join('、') || '（無）';
const fmtSlots = (arr) => (arr || []).map(s => `${fmtDate(s.date)}${HALF[s.half]}`).join('、');

function fmtVal(table, key, v) {
  if (v == null || v === '') return '（空）';
  if (key === 'status') return (table === 'slots' ? SLOT_STATUS : OLD_PERIOD_STATUS)[v] || v;
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (key === 'auth_user_id') return '已連結';
  if (key === 'drawn_by') return docName(v);
  if (key === 'drawn_at') return fmtTime(v);
  return String(v);
}

function describeAudit(a) {
  const n = a.new_data, o = a.old_data, row = n || o || {};
  const noteSpan = (t) => t && el('span', { class: 'muted' }, `（備註：${t}）`);
  switch (a.action) {
    case 'REGISTER_LEAVE': return el('span', {}, `${n.doctor}：${fmtSlots(n.slots)}`, noteSpan(n.note));
    case 'CANCEL_LEAVE': return `${n.doctor}：${fmtSlots(n.slots)}`;
    case 'ADMIN_LEAVE': return el('span', {}, n.on ? `幫 ${n.doctor} 登記：` : `取消 ${n.doctor} 的請假：`, fmtSlots(n.slots), noteSpan(n.note));
    case 'LEAVE_NOTE': return `${n.doctor} ${fmtSlots(n.slots)}：${o?.note || '（空）'} → ${n.note || '（空）'}`;
    case 'MIGRATE': return `由抽籤版轉換為線上登記（轉入 ${n?.leaves ?? 0} 筆請假）`;
    case 'SET_BIDS':
      return el('span', {}, `籤序 ${o?.length ?? 0} → ${n?.length ?? 0} 張`,
        el('details', {}, el('summary', {}, '明細'), el('div', { class: 'small' }, '原：', fmtTickets(o)), el('div', { class: 'small' }, '新：', fmtTickets(n))));
    case 'FIXED_LEAVE':
      return el('span', {}, `${n.on ? '新增' : '取消'} ${n.doctor} 的預排：`, fmtSlots(n.slots), n.note && `（${n.note}）`);
    case 'DRAW': return el('span', {}, `${row.bids} 張籤：${row.won} 獲准、${row.lost} 未獲准`,
      el('div', { class: 'small muted' }, '種子 ', el('code', {}, row.seed)));
    case 'RESET_PASSWORD': return `重設 ${row.doctor ?? ''} 的密碼（下次登入需自行修改）`;
    case 'RESTORE_PASSWORD': return `還原 ${row.doctor ?? ''} 的預設密碼（下次登入需自行修改）`;
    case 'CHANGE_PASSWORD': return '修改自己的密碼';
    case 'CREATE_PERIOD': return `${row.year} 年 ${row.month} 月，${row.slots} 個時段，每時段上限 ${row.default_capacity}`;
    case 'SET_ALL_CAPACITY': return `所有時段上限設為 ${row.capacity}`;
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
    el('p', { class: 'muted small' }, '所有設定修改、請假登記／取消、代為登記都會自動記錄，無法刪改。顯示最近 500 筆。'),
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
