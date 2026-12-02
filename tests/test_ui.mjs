// 端對端 UI 測試：用本機 Chrome（無頭）操作測試頁，跑完整個流程並截圖到 tests/screenshots/
// 先執行 node serve.mjs，再執行 node test_ui.mjs
import puppeteer from 'puppeteer-core';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const BASE = 'http://localhost:8765/tests/ui-test.html';
const SHOTS = new URL('./screenshots/', import.meta.url);
mkdirSync(SHOTS, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: true, args: ['--no-sandbox'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1366, height: 900 });
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', async m => { if (m.type() === 'error') { let d = m.text(); try { d += ' ' + JSON.stringify(await m.args()[0]?.jsonValue()); } catch {} errors.push('console: ' + d + ' @' + (m.location()?.url || '')); } });
await page.evaluateOnNewDocument(() => { window.confirm = () => true; window.prompt = () => null; });

let pass = 0, fail = 0;
const ok = (c, msg) => { c ? pass++ : fail++; console.log(c ? '  ✔' : '  ✘', msg); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const settle = async () => { await sleep(150); await page.waitForFunction(() => !document.body.classList.contains('busy'), { timeout: 20000 }); await sleep(200); };
const shot = (name) => page.screenshot({ path: fileURLToPath(new URL(name + '.png', SHOTS)), fullPage: true });
const text = () => page.evaluate(() => document.body.innerText);
// 畫面文字（去掉規則說明：說明裡本來就有「公假」等舉例）
const dataText = () => page.evaluate(() => { const c = document.body.cloneNode(true); c.querySelectorAll('.rules').forEach(r => r.remove()); return c.innerText; });
const lastToast = () => page.evaluate(() => [...document.querySelectorAll('.toast')].map(t => t.textContent).pop() || '');

async function click(sel, txt, { exact = false } = {}) {
  const done = await page.evaluate((sel, txt, exact) => {
    const e = [...document.querySelectorAll(sel)].find(x => !x.disabled && (txt == null || (exact ? x.textContent.trim() === txt : x.textContent.includes(txt))));
    if (e) { e.click(); return true; } return false;
  }, sel, txt, exact);
  if (!done) throw new Error(`找不到可點的 ${sel} 「${txt}」`);
  await settle();
}
async function fill(sel, value, idx = 0) {
  await page.evaluate((sel, value, idx) => {
    const e = document.querySelectorAll(sel)[idx];
    e.value = value; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true }));
  }, sel, value, idx);
  await settle();
}
// 測試帳號（見 mock-supabase.js）
const ACCOUNTS = {
  'admin@test.org': ['vghuser', 'vghuser'], 'a@test.org': ['1001', '123456'], 'b@test.org': ['1002', '123456'],
  'c@test.org': ['1003', '123456'], 'd@test.org': ['1004', '123456'],
};
async function typeLogin(code, pw) {
  await fill('input.code-input', code);
  await fill('input[type=password]', pw);
  await click('button[type=submit]', '登入');
}
async function login(who) {
  const [code, pw] = ACCOUNTS[who];
  await typeLogin(code, pw);
  await page.waitForSelector('header.top', { timeout: 20000 });
  await settle();
}
async function logout() {
  await click('header button', '登出');
  await page.waitForSelector('.auth-card', { timeout: 10000 });
}
const tab = (name) => click('nav.tabs button', name, { exact: true });
const clickSlot = (i) => page.evaluate(i => document.querySelectorAll('button.dslot.open')[i].click(), i).then(settle);

await page.goto(BASE, { waitUntil: 'networkidle0' });
await page.waitForSelector('.auth-card', { timeout: 60000 });
await shot('01-login');

console.log('[燈號登入與改密碼]');
ok(!(await text()).includes('Email'), '登入畫面沒有 Email（用燈號）');
await typeLogin('1001', 'wrong1');
ok((await lastToast()).includes('燈號或密碼錯誤'), '密碼錯誤：' + await lastToast());
await typeLogin('1005', '000005');                     // 李戊：預設密碼
await page.waitForFunction(() => document.body.innerText.includes('請先設定新密碼'), { timeout: 20000 });
ok(true, '用預設密碼登入 → 強制先改密碼');
await shot('01b-force-change');
const pwInputs = 'form input[type=password]';
await fill(pwInputs, '000005', 0); await fill(pwInputs, 'lee12345', 1); await fill(pwInputs, 'lee99999', 2);
await click('button[type=submit]', '儲存新密碼');
ok((await lastToast()).includes('不一致'), '兩次新密碼不同被擋');
await fill(pwInputs, 'lee12345', 2);
await click('button[type=submit]', '儲存新密碼');
await page.waitForSelector('header.top', { timeout: 20000 }); await settle();
ok((await text()).includes('李戊') && (await text()).includes('目前沒有開放的月份'), '改完密碼進入系統');
await logout();
await typeLogin('1005', '000005');
ok((await lastToast()).includes('燈號或密碼錯誤'), '舊的預設密碼不能再用');
await typeLogin('1005', 'lee12345');
await page.waitForSelector('header.top', { timeout: 20000 }); await settle();
ok(true, '新密碼可以登入');
await logout();

console.log('[管理員：醫師帳號]');
await typeLogin('VGHUSER', 'vghuser');                 // 管理帳號，大寫也可以
await page.waitForSelector('header.top', { timeout: 20000 }); await settle();
ok((await text()).includes('管理員') && !(await text()).includes('我的請假'), '管理帳號 vghuser 登入：有管理分頁、沒有「我的請假」');
await tab('醫師名單');
await fill('input[placeholder=姓名]', '吳新');
await fill('input[placeholder^=燈號]', '2001B');
await fill('input[placeholder^=預設密碼]', '1234');      // Excel 吃掉 0 → 自動補成 001234
await click('button.primary', '新增');
ok((await lastToast()).includes('已新增 1 位'), '新增醫師：' + await lastToast());
ok(await page.evaluate(() => [...document.querySelectorAll('tbody tr')].some(tr =>
  tr.querySelector('input')?.value === '吳新' && tr.querySelectorAll('input')[1]?.value === '2001' && tr.innerText.includes('尚未改預設密碼'))),
  '名單出現吳新：燈號 2001、尚未改預設密碼');
await fill('textarea', '周一, 2002, 000777\n錯誤行, ABCDE, 000888');
await click('button', '全部新增');
ok((await lastToast()).includes('無法辨識'), '貼上多位：格式錯誤的整批不新增');
await fill('textarea', '周一, 2002, 000777');
await click('button', '全部新增');
ok((await lastToast()).includes('已新增 1 位'), '貼上多位：新增周一');
await page.evaluate(() => { window.prompt = () => '654321'; });
const clickRowBtn = (name, label) => page.evaluate((name, label) => [...[...document.querySelectorAll('tbody tr')].find(tr => tr.querySelector('input')?.value === name).querySelectorAll('button')].find(b => b.textContent === label).click(), name, label).then(settle);
await clickRowBtn('張丁', '重設密碼');
ok((await lastToast()).includes('已重設 張丁 的密碼'), '重設張丁密碼');
await clickRowBtn('李戊', '還原預設密碼');                 // 李戊剛才改成 lee12345 → 一鍵還原成 000005
ok((await lastToast()).includes('已還原 李戊 的預設密碼'), '一鍵還原李戊的預設密碼');
ok(await page.evaluate(() => [...document.querySelectorAll('tbody tr')].find(tr => tr.querySelector('input')?.value === '李戊').innerText.includes('尚未改預設密碼')), '李戊狀態變回「尚未改預設密碼」');
await page.evaluate(() => { window.prompt = () => null; });
await shot('01c-admin-doctors');
await logout();
await typeLogin('2001', '001234');
await page.waitForFunction(() => document.body.innerText.includes('請先設定新密碼'), { timeout: 20000 });
ok(true, '新增的吳新用預設密碼登入 → 要先改密碼');
await click('button', '登出');
await page.waitForSelector('input.code-input', { timeout: 10000 });
await typeLogin('1004', '654321');
await page.waitForFunction(() => document.body.innerText.includes('請先設定新密碼'), { timeout: 20000 });
ok(true, '被重設密碼的張丁用新密碼登入 → 要先改密碼');
await click('button', '登出');
await page.waitForSelector('input.code-input', { timeout: 10000 });
await typeLogin('1005', 'lee12345');
ok((await lastToast()).includes('燈號或密碼錯誤'), '還原後，李戊測試時改的密碼失效');
await typeLogin('1005', '000005');
await page.waitForFunction(() => document.body.innerText.includes('請先設定新密碼'), { timeout: 20000 });
ok(true, '李戊用預設密碼（麻專字號）登入 → 要先改密碼');
await click('button', '登出');
await page.waitForSelector('input.code-input', { timeout: 10000 });

console.log('[管理員建立月份（草稿）]');
await login('admin@test.org');
ok((await text()).includes('管理員'), '管理員登入，看到管理分頁');
ok(!(await text()).includes('抽籤'), '畫面上已沒有「抽籤」');
await tab('月份設定');
await page.evaluate(() => { const i = [...document.querySelectorAll('input[type=number]')]; i[i.length - 1].value = '1'; });
await click('button', '建立', { exact: true });
ok((await lastToast()).includes('已建立月份'), '建立月份（每時段上限 1）：' + await lastToast());
ok(await page.evaluate(() => [...document.querySelectorAll('.st-btn')].map(b => b.textContent).join()) === '草稿,開放登記,已截止', '月份狀態只有 草稿 → 開放登記 → 已截止');
await shot('02-admin-period');
await tab('時段設定');
await click('button.mini', '設為假日');                                     // 1/1（五）
await page.evaluate(() => { const s = document.querySelectorAll('.slot.admin.open select')[0]; s.value = 'closed'; s.dispatchEvent(new Event('change')); });  // 1/4 上午不開放
await settle();
await shot('03-admin-slots');
ok(await page.evaluate(() => {
  const am = document.querySelector('.slot.admin.h-am.open'), pm = document.querySelector('.slot.admin.h-pm.open');
  return am && pm && getComputedStyle(am).backgroundColor !== getComputedStyle(pm).backgroundColor;
}), '時段設定：上午、下午底色不同');

console.log('[管理員代為登記既有請假（草稿階段）]');
await tab('代為登記');
await page.evaluate(() => {
  const card = document.querySelector('main section.card');
  const [docSel, halfSel] = card.querySelectorAll('select');
  docSel.value = [...docSel.options].find(o => o.textContent === '陳甲').value;
  halfSel.value = 'AM';
  card.querySelector('input[type=date]').value = '2027-01-06';
  card.querySelector('input[placeholder^=備註]').value = '出國開會';
});
await click('button', '登記', { exact: true });
ok((await lastToast()).includes('已幫 陳甲 登記 1 個時段'), await lastToast());
await fill('textarea', '張丁, 1/5, 上午, 公假');
await click('button', '全部登記');
ok((await lastToast()).includes('已登記 1 個時段'), '貼上多筆：' + await lastToast());
let t = await text();
ok(t.includes('本月請假（2 位醫師、2 個時段）') && t.includes('出國開會') && t.includes('公假'), '代為登記清單：2 位醫師、2 個時段，管理員看得到備註');
await shot('04-admin-keyin');
await tab('月份設定');
await click('.st-btn', '開放登記');
ok(await page.evaluate(() => document.querySelector('.st-btn.active')?.textContent === '開放登記'), '狀態改為開放登記');
await logout();

const openCells = () => page.evaluate(() => [...document.querySelectorAll('button.dslot.open')].map(b => ({ t: b.innerText, dis: b.disabled, cls: b.className })));
const clickFree = (i) => page.evaluate(i => document.querySelectorAll('button.dslot.open:not(:disabled)')[i].click(), i).then(settle);

console.log('[醫師登記請假]');
await login('a@test.org');
t = await text();
ok(t.includes('我的請假') && t.includes('先登記先得'), '陳甲看到「我的請假」與規則說明');
let cells = await openCells();
ok(cells.some(c => c.dis && c.cls.includes('admin-leave') && c.t.includes('已登記')), '管理員登記的 1/6 上午：🔒 已登記、不能點');
ok(cells.some(c => c.dis && c.cls.includes('full') && c.t.includes('張丁')), '1/5 上午（張丁公假，上限 1）：額滿');
ok(await page.evaluate(() => document.querySelector('.leave-list li.admin-leave')?.innerText.includes('出國開會')), '我的請假：看得到管理員幫我登記的備註「出國開會」');
await clickFree(0); await clickFree(1);                     // 1/4 下午、1/5 下午
ok((await text()).includes('登記請假（2 個時段）'), '選取 2 個時段');
ok(await page.evaluate(() => document.querySelectorAll('.cal.split .ov-box.picked').length === 2), '選取中的時段：格子裡顯示「我（選取中・未送出）」');
await page.evaluate(() => { const n = document.querySelector('textarea.note-box'); n.value = '家庭因素'; n.dispatchEvent(new Event('input')); });
await shot('05-doctor-selected');
await click('button.primary', '登記請假');
ok((await lastToast()).includes('已登記 2 個時段'), '陳甲送出登記：' + await lastToast());
ok(await page.evaluate(() => document.querySelectorAll('.leave-list li').length) === 3, '我的請假共 3 個時段（含管理員登記）');
ok(await page.evaluate(() => [...document.querySelectorAll('.leave-list .note-input')].every(i => i.value === '家庭因素')), '自己登記的備註顯示在清單中');
await fill('.leave-list .note-input', '家庭因素（小孩生病）', 0);
ok((await lastToast()).includes('備註已儲存'), '修改備註');
await page.evaluate(() => [...document.querySelectorAll('.leave-list li')][1].querySelector('button.danger').click()); await settle();
ok((await lastToast()).includes('已取消登記') && await page.evaluate(() => document.querySelectorAll('.leave-list li').length) === 2, '取消 1/5 下午 → 剩 2 個時段');
ok(!(await page.evaluate(() => [...document.querySelectorAll('.leave-list li.admin-leave button')].length)), '管理員登記的那筆沒有「取消」按鈕');
await shot('06-doctor-registered');
await logout();

console.log('[其他醫師：看得到誰請假，看不到原因]');
await login('b@test.org');
t = await text();
ok(t.includes('陳甲') && t.includes('張丁'), '林乙看得到陳甲、張丁請假');
t = await dataText();
ok(!['家庭因素', '小孩生病', '出國開會', '公假'].some(w => t.includes(w)), '林乙看不到任何人的備註（月曆）');
cells = await openCells();
ok(cells.some(c => c.dis && c.cls.includes('full') && c.t.includes('陳甲')), '1/4 下午被陳甲登記走 → 林乙看到額滿');
ok(await page.evaluate(() => !!document.querySelector('.cal.split .day .ov-slot.h-am + .ov-slot.h-pm')), '醫師月曆也是上午、下午左右並排');
ok(await page.evaluate(() =>
  [...document.querySelectorAll('button.dslot.open')].every(b => b.querySelectorAll('.ov-box').length >= +b.querySelector('.ov-cnt').textContent.split('/')[1])), '每個時段畫出上限數量的格子');
await click('.seg button', '列表');
t = await dataText();
ok(t.includes('陳甲') && !['家庭因素', '出國開會', '公假'].some(w => t.includes(w)), '列表模式也看不到備註');
await shot('07-other-doctor-list');
await click('.seg button', '月曆');
// 用「選一段期間」：1/7～1/8 全天 → 4 個時段
await page.evaluate(() => {
  const [a, b] = document.querySelectorAll('.reg-box input[type=date]');
  a.value = '2027-01-07'; b.value = '2027-01-08';
});
await click('.reg-box button', '加入選取');
ok((await lastToast()).includes('加入選取 4 個時段'), await lastToast());
await page.evaluate(() => {
  const [a, b] = document.querySelectorAll('.reg-box input[type=date]');
  a.value = '2027-01-04'; b.value = '';
});
await click('.reg-box button', '加入選取');
ok((await lastToast()).includes('略過'), '額滿／不開放的時段自動略過：' + await lastToast());
await click('button.primary', '登記請假');
ok((await lastToast()).includes('已登記 4 個時段'), '林乙不填備註登記 4 個時段');
await logout();

console.log('[管理員：總覽、超過上限、改備註、截止]');
await login('admin@test.org');
await tab('請假總覽');
t = await text();
ok(['家庭因素（小孩生病）', '出國開會', '公假'].every(w => t.includes(w)), '請假總覽：管理員看得到所有備註');
ok(t.includes('共 7 人次：本人登記 5、管理員登記 2'), '總覽統計：7 人次（本人 5、管理員 2）');
ok(t.includes('本月沒有請假的醫師') && t.includes('黃丙'), '列出沒有請假的醫師');
const ovSlot = (date, half) => page.evaluate((date, half) => {
  const day = [...document.querySelectorAll('.cal.split .day')].find(d => d.querySelector('.day-num').textContent === date);
  const s = day?.querySelector(`.ov-slot.h-${half}`);
  return s && { boxes: s.querySelectorAll('.ov-box').length, empty: s.querySelectorAll('.ov-box.empty').length, over: s.querySelectorAll('.ov-box.over').length, text: s.innerText };
}, date, half);
ok(await page.evaluate(() => !!document.querySelector('.cal.split .day .ov-slot.h-am + .ov-slot.h-pm')), '總覽是月曆，每天上午、下午左右並排');
let ov = await ovSlot('1/4', 'pm');
ok(ov.boxes === 1 && ov.empty === 0 && ov.text.includes('陳甲') && ov.text.includes('家庭因素（小孩生病）'), '1/4 下午（上限 1）：1 格，填入陳甲＋小字備註');
ov = await ovSlot('1/11', 'am');
ok(ov.boxes === 1 && ov.empty === 1, '沒人請假的時段：上限 1 → 1 個空格');
ov = await ovSlot('1/6', 'am');
ok(ov.text.includes('陳甲') && ov.text.includes('出國開會'), '1/6 上午：管理員登記的陳甲＋出國開會');
await click('.card .seg button', '列表');
ok(await page.evaluate(() => !!document.querySelector('main table.tbl')), '可切換成列表');
await click('.card .seg button', '月曆');
await shot('08-admin-overview');
await tab('代為登記');
await page.evaluate(() => {
  const card = document.querySelector('main section.card');
  const [docSel, halfSel] = card.querySelectorAll('select');
  docSel.value = [...docSel.options].find(o => o.textContent === '黃丙').value;
  halfSel.value = 'PM';
  card.querySelector('input[type=date]').value = '2027-01-04';
  card.querySelector('input[placeholder^=備註]').value = '預排休假';
});
await click('button', '登記', { exact: true });
ok((await lastToast()).includes('超過上限'), '代為登記到已額滿的時段：' + await lastToast());
ok((await text()).includes('人數超過上限的時段'), '顯示超過上限的時段清單');
await page.evaluate(() => { window.prompt = () => '預排休假（已核准）'; });
await page.evaluate(() => [...document.querySelectorAll('.name-tag')].find(x => x.innerText.includes('預排休假')).querySelector('button[title=修改備註]').click()); await settle();
ok((await lastToast()).includes('備註已儲存') && (await text()).includes('預排休假（已核准）'), '管理員修改備註');
await page.evaluate(() => { window.prompt = () => null; });
await shot('09-admin-keyin-over');
await tab('請假總覽');
ov = await ovSlot('1/4', 'pm');
ok(ov.boxes === 2 && ov.over === 1 && ov.text.includes('黃丙') && ov.text.includes('預排休假（已核准）'), '超過上限：1/4 下午多 1 格標紅（黃丙＋備註）');
await shot('09b-admin-overview-over');
await tab('月份設定');
await click('.st-btn', '已截止');
await tab('編輯紀錄');
await sleep(500); await settle();
const audit = await text();
ok(['建立月份', '代為登記', '登記請假', '取消請假', '修改備註'].every(w => audit.includes(w)), '編輯紀錄有建立月份／代為登記／登記請假／取消請假／修改備註');
await shot('10-admin-audit');
await logout();

console.log('[截止後醫師只能看]');
await login('a@test.org');
ok(!(await page.evaluate(() => document.querySelector('button.dslot:not(:disabled)'))), '截止後月曆不能點');
ok(!(await page.evaluate(() => document.querySelector('.reg-box, .leave-list button, .note-input'))), '截止後沒有登記表單、取消按鈕、備註輸入框');
ok((await text()).includes('家庭因素（小孩生病）'), '截止後仍看得到自己的備註');
await shot('11-doctor-closed');
await logout();

console.log('[手機版面]');
await page.setViewport({ width: 390, height: 844, isMobile: true });
await page.goto(BASE, { waitUntil: 'networkidle0' }); await page.waitForSelector('.auth-card', { timeout: 60000 });
await login('admin@test.org'); await tab('月份設定'); await click('button', '建立', { exact: true }); await click('.st-btn', '開放登記'); await logout();
await login('a@test.org');
for (const i of [3, 0, 5]) await clickFree(i);
await shot('12-mobile');

// 預期內：測試頁沒有 favicon；故意打錯密碼、兩次新密碼不同（app 會 console.error 原始錯誤）
const unexpected = errors.filter(e => !/favicon\.ico|Invalid login credentials|新密碼不一致/.test(e));
console.log('\n非預期的頁面錯誤：', unexpected.length ? unexpected : '無');
console.log(`結果：${pass} 通過，${fail} 失敗`);
await browser.close();
process.exit(fail || unexpected.length ? 1 : 0);
