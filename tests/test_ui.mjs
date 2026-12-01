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
const clickSlot = (i) => page.evaluate(i => document.querySelectorAll('button.slot.open')[i].click(), i).then(settle);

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
ok((await text()).includes('管理員') && !(await text()).includes('我的放籤'), '管理帳號 vghuser 登入：有管理分頁、沒有「我的放籤」');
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

console.log('[管理員建立月份]');
await login('admin@test.org');
ok((await text()).includes('管理員'), '管理員登入，看到管理分頁');
await tab('月份設定');
await page.evaluate(() => { const i = [...document.querySelectorAll('input[type=number]')]; i[i.length - 1].value = '1'; });
await click('button', '建立', { exact: true });
ok((await lastToast()).includes('已建立月份'), '建立月份：' + await lastToast());
await shot('02-admin-period');
await tab('時段設定');
const t0 = (await text()).match(/每人籤數：(\d+)/)?.[1];
await click('button.mini', '設為假日');
const t1 = (await text()).match(/每人籤數：(\d+)/)?.[1];
ok(+t1 === +t0 - 2, `第一天設為假日，籤數 ${t0} → ${t1}`);
// 第二天上午改成不開放
await page.evaluate(() => { const s = document.querySelectorAll('.slot.admin.open select')[0]; s.value = 'closed'; s.dispatchEvent(new Event('change')); });
await settle();
await shot('03-admin-slots');
await tab('月份設定');
await click('.st-btn', '開放放籤');
ok(await page.evaluate(() => document.querySelector('.st-btn.active')?.textContent === '開放放籤'), '狀態改為開放放籤');
await logout();

console.log('[醫師放籤]');
await login('a@test.org');
await shot('04-doctor-empty');
for (const i of [0, 1, 2]) await clickSlot(i);
ok(await page.evaluate(() => document.querySelectorAll('.ticket-list li').length) === 3, '甲點了 3 個時段');
ok((await text()).includes('尚未儲存'), '顯示尚未儲存');
// 第 3 個移到最前
await page.evaluate(() => document.querySelectorAll('.ticket-list li')[2].querySelector('button[title^=移到最前]').click()); await settle();
const order = await page.evaluate(() => [...document.querySelectorAll('.ticket-list li .label')].map(x => x.textContent));
await click('button.primary', '儲存籤序');
ok((await lastToast()).includes('已儲存'), '甲儲存籤序：' + order.join(' / '));
await shot('05-doctor-saved');
await page.reload({ waitUntil: 'networkidle0' }); // 記憶體資料庫會重來，故只檢查重新整理前的狀態
await page.waitForSelector('.auth-card', { timeout: 60000 });
console.log('  （重新整理後資料庫重置，重新跑一次設定）');

// 重新整理會清空記憶體資料庫 → 以下改為不重新整理、連續操作
await login('admin@test.org');
await tab('月份設定');
await page.evaluate(() => { const i = [...document.querySelectorAll('input[type=number]')]; i[i.length - 1].value = '1'; });
await click('button', '建立', { exact: true });
await click('.st-btn', '開放放籤');

console.log('[預排請假]');
await tab('預排請假');
// 表單：甲 1/6 上午 出國開會
await page.evaluate(() => {
  const card = document.querySelector('main section.card');
  const [docSel, halfSel] = card.querySelectorAll('select');
  docSel.value = [...docSel.options].find(o => o.textContent === '陳甲').value;
  halfSel.value = 'AM';
  card.querySelector('input[type=date]').value = '2027-01-06';
  card.querySelector('input[placeholder^=備註]').value = '出國開會';
});
await click('button', '新增預排');
ok((await lastToast()).includes('已預排 陳甲 1 個時段'), await lastToast());
// 貼上多筆：丁 1/4 上午 公假
await fill('textarea', '張丁, 1/4, 上午, 公假');
await click('button', '全部新增');
const fx = await text();
ok(fx.includes('目前預排（2 位醫師、2 個時段）'), '預排清單：2 位醫師、2 個時段');
ok(fx.includes('名額已被預排占滿') && fx.includes('1/4（一） 上午'), '提示 1/4 上午名額已被預排占滿');
await shot('04b-admin-fixed');
await logout();

async function bid(email, idxs) {
  await login(email);
  for (const i of idxs) await clickSlot(i);
  await click('button.primary', '儲存籤序');
  const t = await lastToast();
  await logout();
  return t;
}
const cellText = (i) => page.evaluate(i => document.querySelectorAll('button.slot.open')[i].innerText, i);

console.log('[醫師看到自己的預排]');
await login('a@test.org');
ok((await text()).includes('你有 1 個預排請假'), '甲看到「你有 1 個預排請假」');
ok(await page.evaluate(() => document.querySelector('.ticket-list li.fixed')?.innerText.includes('#1')), '籤序第一列是鎖定的 #1 預排');
for (const i of [0, 1, 2]) await clickSlot(i);
ok(await page.evaluate(() => document.querySelector('.ticket-list .no-input').value) === '2', '甲自己點的第一個時段從 #2 開始');
ok((await cellText(2)).includes('名額已被預排占滿') && (await cellText(2)).includes('目前候補'), '1/4 上午（丁預排）：甲顯示候補');
ok(await page.evaluate(() => [...document.querySelectorAll('button.slot.open')].some(b => b.disabled && b.innerText.includes('預排請假'))), '甲的預排時段鎖定不能點');
await shot('04c-doctor-fixed');
await click('button.primary', '儲存籤序');
ok((await lastToast()).includes('已儲存'), '甲：預排#1、時段0#2、時段1#3、時段2#4');
await logout();
ok((await bid('b@test.org', [0, 2])).includes('已儲存'), '乙：時段0#1 時段2#2');

console.log('[公開籤況]');
await login('c@test.org');
// 時段0 上限1：乙#1、甲#2 → 門檻 #1；時段1 上限1：甲#3 → 門檻 #3
ok((await cellText(0)).includes('門檻 #1') && (await cellText(0)).includes('2 人'), '丙看得到時段0：2 人、門檻 #1');
ok((await cellText(1)).includes('門檻 #3'), '時段1（上限1，甲#3）顯示門檻 #3');
ok((await cellText(3)).includes('有空位'), '沒人放籤的時段顯示還有空位');
await clickSlot(1); await clickSlot(0);                       // 丙：時段1#1、時段0#2
ok((await cellText(1)).includes('目前排得進'), '丙 時段1 #1 → 目前排得進');
ok((await cellText(0)).includes('目前候補'), '丙 時段0 #2 → 目前候補（甲乙都是 #1）');
// 直接在籤序輸入號碼：把時段0 改成 1 號
await page.evaluate(() => { const i = document.querySelectorAll('.ticket-list .no-input')[1]; i.value = '1'; i.dispatchEvent(new Event('change')); });
await settle();
ok((await cellText(0)).includes('同號要抽籤'), '把時段0 改成 #1 → 同號要抽籤');
ok((await cellText(1)).includes('#2'), '時段1 自動變成 #2');
await shot('05b-public-calendar');
await click('.seg button', '列表');
const listText = await text();
ok(['陳甲', '林乙', '門檻 #1'].every(w => listText.includes(w)), '列表模式看得到所有人的姓名與籤號');
await shot('05c-public-list');
await click('button.primary', '儲存籤序');
ok((await lastToast()).includes('已儲存'), '丙儲存：時段0#1 時段1#2');
await click('.seg button', '月曆');
await logout();

console.log('[管理員抽籤]');
await login('admin@test.org');
await tab('放籤總覽');
ok((await text()).includes('3 / 5 人已自己放籤'), '放籤總覽：3 / 5 人已自己放籤（丁只有預排；管理帳號不算）');
ok((await text()).includes('尚未放籤：') && (await text()).includes('張丁'), '丁列在尚未放籤');
await shot('06-admin-bids');
await tab('抽籤');
ok(await page.evaluate(() => [...document.querySelectorAll('button')].find(b => b.textContent === '執行抽籤').disabled), '開放中「執行抽籤」不能按');
await tab('月份設定');
await click('.st-btn', '已截止');
await tab('抽籤');
await click('button', '執行抽籤');
ok((await lastToast()).includes('抽籤完成'), await lastToast());
await shot('07-admin-draw');
await tab('抽籤結果');
await shot('08-admin-results');
const resText = await text();
ok(resText.includes('結果尚未公布'), '未公布時管理員看到提醒');
await tab('抽籤');
await click('button', '公布結果');
ok((await text()).includes('已公布結果'), '已公布');
await tab('編輯紀錄');
await sleep(500); await settle();
await shot('09-admin-audit');
const audit = await text();
ok(['建立月份', '放籤', '抽籤', '修改'].every(w => audit.includes(w)), '編輯紀錄有建立月份／放籤／抽籤／修改');
await tab('醫師名單');
await shot('10-admin-doctors');
await logout();

console.log('[醫師看結果]');
await login('c@test.org');
await shot('11-doctor-published-mine');
await tab('抽籤結果');
await shot('12-doctor-results');
const cText = await text();
ok(cText.includes('我的結果') && /獲准/.test(cText), '丙看得到自己的結果');
ok(!(await page.evaluate(() => document.querySelector('button.slot.open:not(:disabled)'))), '公布後不能再點時段');
await logout();

console.log('[手機版面]');
await page.setViewport({ width: 390, height: 844, isMobile: true });
await page.goto(BASE, { waitUntil: 'networkidle0' }); await page.waitForSelector('.auth-card', { timeout: 60000 });
await login('admin@test.org'); await tab('月份設定'); await click('button', '建立', { exact: true }); await click('.st-btn', '開放放籤'); await logout();
await login('a@test.org');
for (const i of [3, 0, 5]) await clickSlot(i);
await shot('13-mobile');

// 預期內：測試頁沒有 favicon；故意打錯密碼、兩次新密碼不同（app 會 console.error 原始錯誤）
const unexpected = errors.filter(e => !/favicon\.ico|Invalid login credentials|新密碼不一致/.test(e));
console.log('\n非預期的頁面錯誤：', unexpected.length ? unexpected : '無');
console.log(`結果：${pass} 通過，${fail} 失敗`);
await browser.close();
process.exit(fail || unexpected.length ? 1 : 0);
