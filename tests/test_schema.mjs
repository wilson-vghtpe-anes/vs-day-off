// 用 PGlite（Node 內嵌 Postgres）模擬 Supabase 環境，測 schema.sql 的權限與請假登記邏輯。
// 執行：cd tests && npm install && node test_schema.mjs
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readFileSync } from 'node:fs';

const schema = readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8');
const authStub = readFileSync(new URL('./auth_stub.sql', import.meta.url), 'utf8');
const db = new PGlite({ extensions: { pgcrypto } });

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✔', msg); }
  else { fail++; console.log('  ✘', msg); }
}
async function expectError(fn, pattern, msg) {
  try { await fn(); ok(false, `${msg}（應該失敗卻成功）`); }
  catch (e) { ok(pattern.test(e.message), `${msg} → ${e.message.split('\n')[0]}`); }
}

// ── 模擬 Supabase 的 auth schema 與角色 ──
await db.exec(authStub);
await db.exec(schema);
console.log('schema.sql 載入成功');

// 以某帳號身分執行（模擬 PostgREST：set role authenticated + JWT sub）
async function as(authId, sql, params = []) {
  await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${authId ?? ''}', false); set role ${authId ? 'authenticated' : 'anon'};`);
  try { return (await db.query(sql, params)).rows; }
  finally { await db.exec('reset role;'); }
}
// 模擬登入：用燈號＋密碼找帳號（Supabase Auth 用 bcrypt 比對 encrypted_password）
async function login(code, pw) {
  const r = await db.query(`select id from auth.users where email = public.login_email($1) and encrypted_password = extensions.crypt($2, encrypted_password)`, [code, pw]);
  return r.rows[0]?.id ?? null;
}
const authIdOf = async (code) => (await db.query(`select auth_user_id from public.doctors where login_code=$1`, [code])).rows[0]?.auth_user_id;

console.log('\n[1] 燈號帳號');
// SQL Editor（superuser）匯入：管理員 + 3 位醫師，預設密碼 = 麻專字號
await db.exec(`
  select public.seed_doctor('管理員', '9001', '000922', true);
  select public.seed_doctor('甲醫師', 'A001', '000635');
  select public.seed_doctor('乙醫師', '1002', '000847');
  select public.seed_doctor('丙醫師', '1003', '000903');`);
const adminId = await login('9001', '000922');
ok(!!adminId && adminId === await authIdOf('9001'), '管理員用燈號＋預設密碼登入');
ok(await login('a001', '000635') && await login('A001', '000635'), '燈號存小寫，大小寫都能登入');
ok(!(await login('9001', '000000')), '密碼錯誤登入失敗');
const em = (await db.query(`select email, email_confirmed_at from auth.users where id=$1`, [adminId])).rows[0];
ok(em.email === '9001@anes-leave.local' && em.email_confirmed_at, '帳號內部 Email = 燈號@anes-leave.local，免驗證');
ok((await db.query(`select count(*)::int n from auth.identities`)).rows[0].n === 4, 'auth.identities 一併建立');
ok((await db.query(`select bool_and(must_change_password) b from public.doctors`)).rows[0].b, '預設密碼 → 必須改密碼');
await db.exec(`select public.seed_doctor('管理員', '9001', '999999', true)`);
ok(await login('9001', '000922'), '重跑 seed_doctor 不會重設既有密碼');
await expectError(() => db.query(`insert into auth.users(id, email) values (gen_random_uuid(), 'x@y.z')`), /SIGNUP_DISABLED/, '不能自行註冊（直接新增 auth.users 被擋）');
// 純管理帳號 vghuser / vghuser
await db.exec(`select public.seed_admin('vghuser', 'vghuser')`);
const vgh = await login('VGHUSER', 'vghuser');
const vghRow = (await db.query(`select is_admin, is_doctor, must_change_password from public.doctors where login_code='vghuser'`)).rows[0];
ok(vgh && vghRow.is_admin && !vghRow.is_doctor && vghRow.must_change_password, '管理帳號 vghuser 可登入（大小寫皆可）、是管理員、不是醫師、第一次登入要改密碼');
ok((await as(vgh, `select public.is_admin() a`))[0].a === true, 'vghuser 有管理員權限');
await db.exec(`select public.seed_admin('vghuser', 'other123')`);
ok(await login('vghuser', 'vghuser'), '重跑 seed_admin 不會重設密碼');
await expectError(() => as(adminId, `select public.seed_admin('x9999', 'x9999')`), /permission denied/, '網頁上不能呼叫 seed_admin');
await expectError(() => db.exec(`select public.seed_doctor('壞', '12345', '000001')`), /4 碼/, '燈號不是 4 碼被拒');
await db.exec(`select public.seed_doctor('補零', '77', '000077')`);
ok((await db.query(`select 1 from public.doctors where login_code='0077'`)).rows.length === 1, 'Excel 吃掉的 0 會補回（77 → 0077）');
await db.exec(`delete from public.doctors where login_code='0077'`);
ok((await db.query(`select count(*)::int n from auth.users where email='0077@anes-leave.local'`)).rows[0].n === 0, '刪除醫師 → 登入帳號一併刪除');

const A = await authIdOf('a001'), B = await authIdOf('1002'), C = await authIdOf('1003');
await expectError(() => as(A, `select public.seed_doctor('偷', '5555', '000001', true)`), /permission denied/, '醫師不能呼叫 seed_doctor');
await expectError(() => as(null, `select public.seed_doctor('偷', '5555', '000001', true)`), /permission denied/, '未登入不能呼叫 seed_doctor');
await expectError(() => as(A, `select public._set_password($1, '123456', false)`, [aDocId()]), /permission denied/, '醫師不能直接呼叫 _set_password');
function aDocId() { return '00000000-0000-0000-0000-000000000000'; }

console.log('\n[1b] 改密碼');
await expectError(() => as(A, `select public.change_my_password('wrong', 'newpass1')`), /不正確/, '目前密碼錯誤不能改');
await expectError(() => as(A, `select public.change_my_password('000635', '123')`), /至少 6 碼/, '新密碼太短');
await expectError(() => as(A, `select public.change_my_password('000635', '000635')`), /相同/, '新舊密碼相同被拒');
await as(A, `select public.change_my_password('000635', 'newpass1')`);
ok(await login('a001', 'newpass1') && !(await login('a001', '000635')), '改密碼後新密碼可登入、舊密碼不行');
ok((await db.query(`select must_change_password m from public.doctors where login_code='a001'`)).rows[0].m === false, '改完密碼解除「必須改密碼」');

console.log('\n[2] 管理員新增醫師、建立月份');
await expectError(() => as(A, `select public.admin_add_doctor('戊', '1005', '000001')`), /只有管理員/, '一般醫師不能新增醫師');
await expectError(() => as(A, `insert into public.doctors(login_code, name) values ('1005','戊')`), /permission denied|row-level/, '一般醫師不能直接寫名單');
const dId = (await as(adminId, `select public.admin_add_doctor('丁醫師', '1004', '001062') id`))[0].id;
ok(dId && await login('1004', '001062'), '管理員新增丁醫師，可用預設密碼登入');
await expectError(() => as(adminId, `select public.admin_add_doctor('重複', '1004', '000001')`), /已經有人使用/, '燈號重複被拒');
await expectError(() => as(A, `select public.admin_set_password($1, '111111')`, [dId]), /只有管理員/, '一般醫師不能重設別人密碼');
await as(adminId, `select public.admin_set_password((select id from public.doctors where login_code='a001'), '654321')`);
ok(await login('a001', '654321'), '管理員重設甲的密碼');
ok((await db.query(`select must_change_password m from public.doctors where login_code='a001'`)).rows[0].m === true, '重設後甲又必須改密碼');

console.log('\n[2b] 還原預設密碼');
const aDocRow = (await db.query(`select id from public.doctors where login_code='a001'`)).rows[0].id;
await as(A, `select public.change_my_password('654321', 'mine9999')`);       // 甲（測試時）改了密碼
ok(await login('a001', 'mine9999'), '甲改成自己的密碼');
await expectError(() => as(A, `select public.admin_restore_default($1)`, [aDocRow]), /只有管理員/, '一般醫師不能還原密碼');
await expectError(() => as(A, `select * from public.account_defaults`), /permission denied/, '醫師讀不到預設密碼雜湊');
await expectError(() => as(adminId, `select * from public.account_defaults`), /permission denied/, '連管理員也讀不到預設密碼雜湊');
await as(adminId, `select public.admin_restore_default($1)`, [aDocRow]);
ok(await login('a001', '654321') && !(await login('a001', 'mine9999')), '一鍵還原：回到管理員最近設定的預設密碼（654321）');
ok((await db.query(`select must_change_password m from public.doctors where login_code='a001'`)).rows[0].m === true, '還原後下次登入又要改密碼');
const bDocRow = (await db.query(`select id from public.doctors where login_code='1002'`)).rows[0].id;
await as(B, `select public.change_my_password('000847', 'bpass123')`);
await as(adminId, `select public.admin_restore_default($1)`, [bDocRow]);
ok(await login('1002', '000847'), '乙還原成匯入時的預設密碼（麻專字號）');
await db.exec(`delete from public.account_defaults where doctor_id = '${bDocRow}'`);
await expectError(() => as(adminId, `select public.admin_restore_default($1)`, [bDocRow]), /沒有 .* 的預設密碼紀錄/, '沒有預設密碼紀錄時提示改用重設密碼');
await as(adminId, `select public.admin_set_password($1, '000847')`, [bDocRow]);   // 補回
ok((await as(adminId, `select count(*)::int n from public.audit_log where action='RESTORE_PASSWORD'`))[0].n === 2, '還原密碼有編輯紀錄');

await as(adminId, `update public.doctors set login_code='A009' where login_code='a001'`);
ok(await login('a009', '654321') && !(await login('a001', '654321')), '管理員改燈號 → 用新燈號登入');
await as(adminId, `update public.doctors set login_code='A001' where login_code='a009'`);
await expectError(() => as(A, `select public.create_period(2026, 4, 2)`), /只有管理員/, '一般醫師不能建立月份');


const pid = (await as(adminId, `select public.create_period(2026, 4, 2) as id`))[0].id;
// 2026 年 4 月平日數
let wd = 0; for (let d = 1; d <= 30; d++) { const w = new Date(Date.UTC(2026, 3, d)).getUTCDay(); if (w >= 1 && w <= 5) wd++; }
const nSlots = (await as(adminId, `select count(*)::int n from public.slots where period_id=$1`, [pid]))[0].n;
ok(nSlots === wd * 2, `產生 ${nSlots} 個時段（平日 ${wd} 天 × 2）`);
ok((await as(A, `select * from public.periods`)).length === 0, '草稿狀態醫師看不到月份');
ok((await as(A, `select * from public.slots`)).length === 0, '草稿狀態醫師看不到時段');

console.log('\n[3] 管理員設定時段');
const slots = await as(adminId, `select id, work_date::text d, half from public.slots where period_id=$1 order by work_date, half`, [pid]);
const sid = (d, h) => slots.find(s => s.d === d && s.half === h).id;
// 4/3(五) 設為假日；4/7 PM 不開放；4/1 AM 上限 1
await as(adminId, `update public.slots set status='holiday' where period_id=$1 and work_date='2026-04-03'`, [pid]);
await as(adminId, `update public.slots set status='closed' where id=$1`, [sid('2026-04-07', 'PM')]);
await as(adminId, `update public.slots set capacity=1 where id=$1`, [sid('2026-04-01', 'AM')]);
await as(A, `update public.slots set capacity=9`);
ok((await as(adminId, `select max(capacity) m from public.slots where period_id=$1`, [pid]))[0].m === 2, '醫師無法修改時段上限');

const aDoc = (await as(A, `select public.my_doctor_id() id`))[0].id;
const bDoc = (await as(B, `select public.my_doctor_id() id`))[0].id;
const cDoc = (await as(C, `select public.my_doctor_id() id`))[0].id;
const dDoc = (await as(adminId, `select id from public.doctors where login_code='1004'`))[0].id;
const vghDoc = (await db.query(`select id from public.doctors where login_code='vghuser'`)).rows[0].id;
const s1 = sid('2026-04-01', 'AM'), s2 = sid('2026-04-01', 'PM'), s3 = sid('2026-04-02', 'AM'), s4 = sid('2026-04-02', 'PM');
const sClosed = sid('2026-04-07', 'PM'), sHoliday = sid('2026-04-03', 'AM');
const reg = (who, slots, note = '', p = pid) => as(who, `select public.register_my_leaves($1, $2, $3)`, [p, slots, note]);
const cancel = (who, slots, p = pid) => as(who, `select public.cancel_my_leaves($1, $2)`, [p, slots]);
const keyIn = (doc, slots, on, note = '', p = pid, who = adminId) => as(who, `select public.admin_set_leaves($1, $2, $3, $4, $5)`, [p, doc, slots, on, note]);
const leavesSeenBy = (who, p = pid) => as(who, `select * from public.period_leaves($1)`, [p]);
const leaveOf = async (doc, slot) => (await db.query(`select * from public.leaves where doctor_id=$1 and slot_id=$2`, [doc, slot])).rows[0];

console.log('\n[4] 醫師線上登記（先登記先得）');
await expectError(() => reg(A, [s1]), /不開放登記/, '草稿狀態不能登記');
await as(adminId, `update public.periods set status='open' where id=$1`, [pid]);
ok((await as(A, `select * from public.periods`)).length === 1, '開放後醫師看得到月份');

await reg(A, [s1, s2], '小孩畢業典禮');
ok((await leaveOf(aDoc, s1))?.note === '小孩畢業典禮' && !(await leaveOf(aDoc, s1)).by_admin, '甲登記 4/1 上午、下午，含備註');
await expectError(() => reg(B, [s1, s3]), /已額滿：4\/1上午/, '4/1 上午上限 1 已被甲登記 → 乙登記被拒（含 4/1上午）');
ok(!(await leaveOf(bDoc, s3)), '整批被拒：乙的 4/2 上午也沒有登記進去');
await reg(B, [s2, s3]);
await expectError(() => reg(C, [s2]), /已額滿/, '4/1 下午上限 2：甲、乙已登記 → 丙被拒');
await expectError(() => reg(A, [s2]), /已經登記過/, '重複登記被拒');
await expectError(() => reg(A, [sClosed]), /不開放登記/, '「不開放」時段不能自行登記');
await expectError(() => reg(A, [sHoliday]), /不開放登記/, '假日不能登記');
await expectError(() => reg(A, []), /沒有選到/, '沒有選時段被拒');
await expectError(() => reg(A, [s4], 'x'.repeat(201)), /最多 200 字/, '備註超過 200 字被拒');
await expectError(() => reg(vgh, [s4]), /管理帳號/, '管理帳號 vghuser 不能登記請假');
await expectError(() => as(A, `insert into public.leaves(period_id, doctor_id, slot_id) values ($1, $2, $3)`, [pid, aDoc, s4]), /permission denied|row-level/, '不能直接寫 leaves 表');
await expectError(() => as(A, `delete from public.leaves`), /permission denied|row-level/, '不能直接刪 leaves 表');
await expectError(() => as(A, `update public.leaves set note='x'`), /permission denied|row-level/, '不能直接改 leaves 表');

console.log('\n[5] 備註（請假原因）只有本人與管理員看得到');
const seenC = await leavesSeenBy(C);
ok(seenC.length === 4, `丙看得到所有人的請假（誰、哪個時段）：${seenC.length} 筆`);
ok(seenC.every(l => l.note === null), '丙看不到任何人的備註（全部是 null）');
const seenA = await leavesSeenBy(A);
ok(seenA.filter(l => l.doctor_id === aDoc).every(l => l.note === '小孩畢業典禮'), '甲看得到自己的備註');
ok(seenA.filter(l => l.doctor_id !== aDoc).every(l => l.note === null), '甲看不到乙的備註');
ok((await leavesSeenBy(adminId)).filter(l => l.doctor_id === aDoc).every(l => l.note === '小孩畢業典禮'), '管理員看得到甲的備註');
ok((await leavesSeenBy(vgh)).length === 4, '管理帳號 vghuser 看得到全部');
ok((await as(C, `select * from public.leaves`)).length === 0, '丙直接讀 leaves 表：看不到別人的（RLS）');
ok((await as(B, `select * from public.leaves`)).every(l => l.doctor_id === bDoc), '乙直接讀 leaves 表：只有自己的');
ok((await as(adminId, `select * from public.leaves`)).length === 4, '管理員直接讀 leaves 表：全部');
await as(A, `select public.set_leave_note($1, $2, $3)`, [aDoc, s2, '家庭因素']);
ok((await leaveOf(aDoc, s2)).note === '家庭因素', '甲修改自己的備註');
await expectError(() => as(C, `select public.set_leave_note($1, $2, 'x')`, [aDoc, s2]), /只能修改自己/, '丙不能改甲的備註');
const auditC = await as(C, `select * from public.audit_log`);
ok(!JSON.stringify(auditC).includes('家庭因素') && !JSON.stringify(auditC).includes('畢業典禮'), '丙在編輯紀錄裡也看不到甲的備註');

console.log('\n[6] 醫師自行取消');
await cancel(A, [s1]);
ok(!(await leaveOf(aDoc, s1)), '甲取消 4/1 上午');
await reg(B, [s1]);
ok(!!(await leaveOf(bDoc, s1)), '名額空出來 → 乙登記 4/1 上午成功');
await expectError(() => cancel(C, [s1]), /找不到你的/, '丙不能取消乙的（找不到自己的登記）');
ok(!!(await leaveOf(bDoc, s1)), '乙的登記還在');

console.log('\n[7] 管理員代為登記（既有請假）');
await expectError(() => keyIn(aDoc, [s4], true, '', pid, A), /只有管理員/, '醫師不能代為登記');
await keyIn(dDoc, [s1], true, '公假');
const dl = await leaveOf(dDoc, s1);
ok(dl?.by_admin && dl.note === '公假', '丁醫師（未登入過）4/1 上午由管理員代為登記：公假');
ok((await db.query(`select count(*)::int n from public.leaves where slot_id=$1`, [s1])).rows[0].n === 2, '代為登記不受上限限制（4/1 上午上限 1，現在 2 人）');
await keyIn(aDoc, [sClosed], true, '出國開會');
ok((await leaveOf(aDoc, sClosed))?.by_admin, '代為登記可以放在「不開放」時段');
await expectError(() => keyIn(aDoc, [sHoliday], true), /假日/, '代為登記不能放在假日');
await expectError(() => keyIn(vghDoc, [s4], true), /找不到這位醫師/, '不能幫管理帳號登記');
await expectError(() => keyIn(aDoc, [s4], true, 'x'.repeat(201)), /最多 200 字/, '代為登記備註超過 200 字被拒');
await expectError(() => cancel(A, [sClosed]), /不能自行取消/, '甲不能取消管理員代為登記的請假');
await expectError(() => as(A, `select public.set_leave_note($1, $2, 'x')`, [aDoc, sClosed]), /請洽管理員/, '甲不能改管理員登記的備註');
ok((await leavesSeenBy(A)).find(l => l.slot_id === sClosed && l.doctor_id === aDoc)?.note === '出國開會', '甲看得到管理員幫他登記的備註');
ok((await leavesSeenBy(C)).find(l => l.slot_id === s1 && l.doctor_id === dDoc)?.note === null, '丙看不到丁的「公假」備註');
await as(adminId, `select public.set_leave_note($1, $2, $3)`, [dDoc, s1, '公假（衛福部會議）']);
ok((await leaveOf(dDoc, s1)).note === '公假（衛福部會議）', '管理員可改任何人的備註');
// 乙自己登記的 4/2 上午 → 管理員轉成代為登記（備註空白：保留原備註）
await as(B, `select public.set_leave_note($1, $2, '看診')`, [bDoc, s3]);
await keyIn(bDoc, [s3], true, '');
ok((await leaveOf(bDoc, s3)).by_admin && (await leaveOf(bDoc, s3)).note === '看診', '乙自己登記的時段轉成管理員登記，原備註保留');
await keyIn(bDoc, [s3], true, '預排休假');
ok((await leaveOf(bDoc, s3)).note === '預排休假', '再次代為登記時填了備註 → 覆蓋');
await keyIn(bDoc, [s3], false);
ok(!(await leaveOf(bDoc, s3)), '管理員取消乙的請假');
await keyIn(bDoc, [s2], false);
ok(!(await leaveOf(bDoc, s2)), '管理員也可以取消醫師自己登記的請假');

console.log('\n[8] 截止');
await as(adminId, `update public.periods set status='closed' where id=$1`, [pid]);
ok((await as(C, `select * from public.periods`)).length === 1 && (await leavesSeenBy(C)).length > 0, '截止後醫師仍看得到月份與請假');
await expectError(() => reg(C, [s4]), /不開放登記/, '截止後不能登記');
await expectError(() => cancel(A, [s2]), /已截止/, '截止後不能自行取消');
await expectError(() => as(A, `select public.set_leave_note($1, $2, 'x')`, [aDoc, s2]), /已截止/, '截止後不能自行改備註');
await keyIn(cDoc, [s4], true, '補登：病假');
ok((await leaveOf(cDoc, s4))?.by_admin, '截止後管理員仍可代為登記');

console.log('\n[9] 批次上限與稽核紀錄');
await as(adminId, `select public.set_all_capacity($1, 3)`, [pid]);
ok((await as(adminId, `select min(capacity) a from public.slots where period_id=$1`, [pid]))[0].a === 3, '全部時段上限改成 3');
const log = await as(adminId, `select action, table_name, actor_name from public.audit_log order by id`);
const cnt = (a) => log.filter(l => l.action === a).length;
console.log('   稽核動作統計：', Object.fromEntries([...new Set(log.map(l => l.action))].map(a => [a, cnt(a)])));
ok(cnt('CREATE_PERIOD') === 1 && cnt('SET_ALL_CAPACITY') === 1, '批次操作各記一筆摘要');
ok(cnt('REGISTER_LEAVE') === 3 && cnt('CANCEL_LEAVE') === 1, '登記 3 次、取消 1 次都有紀錄（被拒的不記）');
ok(cnt('ADMIN_LEAVE') === 7 && cnt('LEAVE_NOTE') === 3, `代為登記 ${cnt('ADMIN_LEAVE')} 次、改備註 ${cnt('LEAVE_NOTE')} 次都有紀錄`);
ok(log.filter(l => l.table_name === 'slots' && l.action === 'UPDATE').length === 4, '逐筆時段修改有紀錄（假日 2 + 不開放 1 + 上限 1）');
const logA = await as(A, `select action, actor_auth_id from public.audit_log`);
const totalLog = (await as(adminId, `select count(*)::int n from public.audit_log`))[0].n;
ok(logA.length > 0 && logA.length < totalLog && logA.every(l => l.actor_auth_id === A), `醫師只看得到自己做的紀錄（${logA.length} / 全部 ${totalLog} 筆）`);
await expectError(() => as(adminId, `delete from public.audit_log`), /permission denied/, '連管理員都不能刪除稽核紀錄');
await expectError(() => as(A, `select public.write_audit('X','x','x',null,null,null)`), /permission denied/, '不能直接呼叫 write_audit 偽造紀錄');
await expectError(() => as(A, `select public.slots_json(array[]::uuid[])`), /permission denied/, '內部函式不能直接呼叫');

console.log('\n[10] 停用、匿名、草稿與時段防護');
await as(adminId, `update public.doctors set active=false where login_code='1002'`);
await as(adminId, `update public.periods set status='open' where id=$1`, [pid]);
await expectError(() => reg(B, [s4]), /尚未連結|停用/, '停用醫師不能登記');
ok((await leavesSeenBy(B)).length === 0, '停用醫師看不到任何人的請假');
await as(adminId, `update public.doctors set active=true where login_code='1002'`);
await expectError(() => as(null, `select * from public.doctors`), /permission denied/, '未登入（anon）讀不到名單');
await expectError(() => as(null, `select * from public.period_leaves($1)`, [pid]), /permission denied/, '未登入（anon）不能讀請假');
await expectError(() => as(adminId, `update public.slots set status='holiday' where id=$1`, [s1]), /已有人登記請假/, '已有人請假的時段不能直接改成假日');
const p2 = (await as(adminId, `select public.create_period(2026, 5, 1) as id`))[0].id;
await expectError(() => as(adminId, `update public.periods set month=6 where id=$1`, [p2]), /不能修改年月/, '不能改年月');
await expectError(() => as(adminId, `update public.periods set status='published' where id=$1`, [p2]), /check constraint|periods_status_check/, '已沒有「已公布」狀態');
const p2slot = (await as(adminId, `select id from public.slots where period_id=$1 and status='open' order by work_date, half limit 1`, [p2]))[0].id;
await keyIn(aDoc, [p2slot], true, '預排休假', p2);
ok((await leaveOf(aDoc, p2slot))?.by_admin, '草稿月份管理員就可以先代為登記既有請假');
ok((await leavesSeenBy(C, p2)).length === 0 && (await leavesSeenBy(A, p2)).length === 0, '草稿月份醫師看不到請假（連自己的也要等開放）');
await as(adminId, `update public.periods set status='open' where id=$1`, [p2]);
ok((await leavesSeenBy(A, p2)).length === 1, '開放後看得到');
await as(adminId, `delete from public.periods where id=$1`, [p2]);
ok((await as(adminId, `select count(*)::int n from public.slots where period_id=$1`, [p2]))[0].n === 0
  && !(await leaveOf(aDoc, p2slot)), '刪除月份連帶刪除時段與請假');

console.log(`\n結果：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);
