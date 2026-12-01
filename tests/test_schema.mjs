// 用 PGlite（Node 內嵌 Postgres）模擬 Supabase 環境，測 schema.sql 的權限與抽籤邏輯。
// 執行：cd tests && npm install && node test_schema.mjs
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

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
const t0 = (await as(adminId, `select public.period_ticket_count($1) n`, [pid]))[0].n;
ok(t0 === wd * 2, `每人籤數 = ${t0}`);
ok((await as(A, `select * from public.periods`)).length === 0, '草稿狀態醫師看不到月份');
ok((await as(A, `select * from public.slots`)).length === 0, '草稿狀態醫師看不到時段');

console.log('\n[3] 管理員設定時段');
const slots = await as(adminId, `select id, work_date::text d, half from public.slots where period_id=$1 order by work_date, half`, [pid]);
const sid = (d, h) => slots.find(s => s.d === d && s.half === h).id;
// 4/3(五) 設為假日 → 籤數 -2；4/7 PM 不開放；4/1 AM 上限 1
await as(adminId, `update public.slots set status='holiday' where period_id=$1 and work_date='2026-04-03'`, [pid]);
await as(adminId, `update public.slots set status='closed' where id=$1`, [sid('2026-04-07', 'PM')]);
await as(adminId, `update public.slots set capacity=1 where id=$1`, [sid('2026-04-01', 'AM')]);
const t1 = (await as(adminId, `select public.period_ticket_count($1) n`, [pid]))[0].n;
ok(t1 === t0 - 2, `設一天假日後籤數 ${t0} → ${t1}`);
await expectError(() => as(A, `update public.slots set capacity=9`).then(r => { throw new Error('noerr'); }), /noerr/, '（醫師 update slots 不報錯但不影響資料）');
ok((await as(adminId, `select max(capacity) m from public.slots where period_id=$1`, [pid]))[0].m === 2, '醫師無法修改時段上限');

console.log('\n[4] 放籤');
await expectError(() => as(A, `select public.set_my_bids($1, $2)`, [pid, [sid('2026-04-01', 'AM')]]), /不開放放籤/, '草稿狀態不能放籤');
await as(adminId, `update public.periods set status='open' where id=$1`, [pid]);
ok((await as(A, `select * from public.periods`)).length === 1, '開放後醫師看得到月份');

const s1 = sid('2026-04-01', 'AM'), s2 = sid('2026-04-01', 'PM'), s3 = sid('2026-04-02', 'AM');
await as(A, `select public.set_my_bids($1, $2)`, [pid, [s1, s2, s3]]);   // A: s1#1 s2#2 s3#3
await as(B, `select public.set_my_bids($1, $2)`, [pid, [s1, s3]]);       // B: s1#1 s3#2
await as(C, `select public.set_my_bids($1, $2)`, [pid, [s2, s1]]);       // C: s2#1 s1#2
const aDoc = (await as(A, `select public.my_doctor_id() id`))[0].id;
const myA = await as(A, `select slot_id, ticket_no from public.bids where doctor_id=$1 order by ticket_no`, [aDoc]);
ok(myA.length === 3 && myA.map(r => r.ticket_no).join() === '1,2,3', '甲的 3 張籤編號 1,2,3');
ok((await as(A, `select * from public.bids`)).length === 7, '放籤公開：甲看得到所有人的 7 張籤');
ok((await as(C, `select * from public.bids where slot_id=$1`, [s1])).length === 3, '丙看得到 s1 上 3 人的籤號');
// 重新排序：A 改成 s3, s1
await as(A, `select public.set_my_bids($1, $2)`, [pid, [s3, s1]]);
const myA2 = await as(A, `select slot_id, ticket_no from public.bids where doctor_id=$1 order by ticket_no`, [aDoc]);
ok(myA2.length === 2 && myA2[0].slot_id === s3 && myA2[1].slot_id === s1, '調整順序後 s3=#1, s1=#2');
await as(A, `select public.set_my_bids($1, $2)`, [pid, [s1, s2, s3]]);  // 改回

await expectError(() => as(A, `select public.set_my_bids($1, $2)`, [pid, [s1, s1]]), /兩張籤/, '同時段兩張籤被拒');
await expectError(() => as(A, `select public.set_my_bids($1, $2)`, [pid, [sid('2026-04-07', 'PM')]]), /不開放放籤的時段/, '不開放時段被拒');
await expectError(() => as(A, `select public.set_my_bids($1, $2)`, [pid, [sid('2026-04-03', 'AM')]]), /不開放放籤的時段/, '假日時段被拒');
const all = slots.filter(s => s.d !== '2026-04-03').map(s => s.id);
await expectError(() => as(A, `select public.set_my_bids($1, $2)`, [pid, [...all, all[0]]]), /兩張籤|超過上限/, '清單重複／超量被拒');
await expectError(() => as(A, `insert into public.bids(period_id, doctor_id, slot_id, ticket_no) select $1, id, $2, 99 from public.doctors limit 1`, [pid, s3]), /permission denied|row-level/, '不能直接寫 bids 表');
await expectError(() => as(A, `delete from public.bids`), /permission denied|row-level/, '不能直接刪 bids 表');
await expectError(() => as(vgh, `select public.set_my_bids($1, $2)`, [pid, [s1]]), /不參加放籤/, '管理帳號 vghuser 不能放籤');
const vghDoc = (await db.query(`select id from public.doctors where login_code='vghuser'`)).rows[0].id;
await expectError(() => as(adminId, `select public.set_fixed_leaves($1,$2,$3,true,'')`, [pid, vghDoc, [s1]]), /找不到這位醫師/, '不能幫管理帳號預排');
const dIdUnlinked = await as(adminId, `select id from public.doctors where login_code='1004'`);
ok(dIdUnlinked.length === 1, '丁醫師在名單中');

await expectError(() => as(A, `update public.bids set ticket_no=1 where doctor_id<>$1`, [aDoc]), /permission denied/, '看得到別人的籤但不能改');

console.log('\n[5] 抽籤');
await expectError(() => as(A, `select public.run_draw($1)`, [pid]), /只有管理員/, '醫師不能抽籤');
await expectError(() => as(adminId, `select public.run_draw($1)`, [pid]), /已截止/, '開放中不能抽籤');
await as(adminId, `update public.periods set status='closed' where id=$1`, [pid]);
await expectError(() => as(B, `select public.set_my_bids($1, $2)`, [pid, [s2]]), /不開放放籤/, '截止後不能改籤');
const summary = (await as(adminId, `select public.run_draw($1) s`, [pid]))[0].s;
ok(summary.bids === 7, `抽籤摘要：${JSON.stringify({ ...summary, seed: summary.seed.slice(0, 8) + '…' })}`);

const res = await as(adminId, `select r.*, d.name from public.results r join public.doctors d on d.id=r.doctor_id order by slot_id, rank`);
const at = (slot) => res.filter(r => r.slot_id === slot);
// s1 上限 1：A#1、B#1 同號 → 抽籤；C#2 落選
const r1 = at(s1);
ok(r1.length === 3 && r1.filter(r => r.won).length === 1, 's1（上限1）只有 1 人獲准');
ok(r1[0].ticket_no === 1 && ['甲醫師', '乙醫師'].includes(r1[0].name) && r1[0].by_lottery && r1[1].by_lottery, 's1：甲乙同為 1 號，由抽籤決定，兩人都標記 by_lottery');
ok(r1[2].name === '丙醫師' && !r1[2].won && !r1[2].by_lottery, 's1：丙 2 號落選，非抽籤');
// s2 上限 2：A#2、C#1 → 都獲准
ok(at(s2).every(r => r.won && !r.by_lottery) && at(s2)[0].name === '丙醫師', 's2：丙 1 號排第一、兩人都獲准');
// s3 上限 2：A#3、B#2 → 都獲准，B 在前
ok(at(s3)[0].name === '乙醫師' && at(s3).every(r => r.won), 's3：乙 2 號優先於甲 3 號，兩人都獲准');
// 種子可驗算
const seed = (await as(adminId, `select draw_seed from public.periods where id=$1`, [pid]))[0].draw_seed;
const r0 = r1[0];
ok(createHash('md5').update(`${seed}:${r0.slot_id}:${r0.doctor_id}`).digest('hex') === r0.tie_break, '抽籤值可用種子在外部驗算（md5）');
ok(r1[0].tie_break < r1[1].tie_break, '同號者 tie_break 小者在前');

ok((await as(A, `select * from public.results`)).length === 0, '公布前醫師看不到結果');
await as(adminId, `update public.periods set status='published' where id=$1`, [pid]);
ok((await as(A, `select * from public.results`)).length === 7, '公布後醫師看得到全部結果');
await expectError(() => as(adminId, `select public.run_draw($1)`, [pid]), /已截止/, '已公布不能直接重抽');
await expectError(() => as(A, `update public.results set won=true`).then(() => { throw new Error('noerr'); }), /permission denied|noerr/, '醫師不能改結果');

console.log('\n[6] 批次上限與稽核紀錄');
await as(adminId, `select public.set_all_capacity($1, 3)`, [pid]);
ok((await as(adminId, `select min(capacity) a, max(capacity) b from public.slots where period_id=$1`, [pid]))[0].a === 3, '全部時段上限改成 3');
const log = await as(adminId, `select action, table_name, actor_name from public.audit_log order by id`);
const cnt = (a) => log.filter(l => l.action === a).length;
console.log('   稽核動作統計：', Object.fromEntries([...new Set(log.map(l => l.action))].map(a => [a, cnt(a)])));
ok(cnt('CREATE_PERIOD') === 1 && cnt('DRAW') === 1 && cnt('SET_ALL_CAPACITY') === 1, '批次操作各記一筆摘要');
ok(cnt('SET_BIDS') === 5, `放籤每次有變動記一筆（${cnt('SET_BIDS')}）`);
ok(log.filter(l => l.table_name === 'slots' && l.action === 'UPDATE').length === 4, '逐筆時段修改有紀錄（假日 2 + 不開放 1 + 上限 1）');
const logA = await as(A, `select action, actor_auth_id from public.audit_log`);
const totalLog = (await as(adminId, `select count(*)::int n from public.audit_log`))[0].n;
ok(logA.length > 0 && logA.length < totalLog && logA.every(l => l.actor_auth_id === A), `醫師只看得到自己做的紀錄（${logA.length} / 全部 ${totalLog} 筆：${[...new Set(logA.map(l => l.action))].join('、')}）`);
await expectError(() => as(adminId, `delete from public.audit_log`), /permission denied/, '連管理員都不能刪除稽核紀錄');
await expectError(() => as(A, `select public.write_audit('X','x','x',null,null,null)`), /permission denied/, '不能直接呼叫 write_audit 偽造紀錄');

console.log('\n[7] 停用與匿名');
await as(adminId, `update public.doctors set active=false where login_code='1002'`);
await expectError(() => as(B, `select public.set_my_bids($1, $2)`, [pid, []]), /尚未連結|停用/, '停用醫師不能放籤');
ok((await as(B, `select * from public.bids`)).length === 0, '停用醫師看不到任何人的籤');
await expectError(() => as(null, `select * from public.doctors`), /permission denied/, '未登入（anon）讀不到名單');

console.log('\n[8] 月份狀態防護');
const p2 = (await as(adminId, `select public.create_period(2026, 5, 1) as id`))[0].id;
await expectError(() => as(adminId, `update public.periods set status='published' where id=$1`, [p2]), /尚未抽籤/, '未抽籤不能公布');
await expectError(() => as(adminId, `update public.periods set drawn_at=now() where id=$1`, [p2]), /只能由抽籤功能/, '不能手動偽造抽籤時間');
await expectError(() => as(adminId, `update public.periods set month=6 where id=$1`, [p2]), /不能修改年月/, '不能改年月');
await as(adminId, `update public.periods set status='closed' where id=$1`, [pid]);
await as(adminId, `select public.run_draw($1)`, [pid]);  // 已截止可重抽
ok((await as(adminId, `select count(*)::int n from public.results where period_id=$1`, [pid]))[0].n === 7, '改回已截止後可重抽');
await as(adminId, `update public.periods set status='open' where id=$1`, [pid]);
const pAfter = (await as(adminId, `select draw_seed, drawn_at from public.periods where id=$1`, [pid]))[0];
const nRes = (await as(adminId, `select count(*)::int n from public.results where period_id=$1`, [pid]))[0].n;
ok(nRes === 0 && pAfter.draw_seed === null, '重新開放放籤 → 舊結果作廢');
ok((await as(adminId, `select count(*)::int n from public.audit_log where action='DRAW'`))[0].n === 2, '兩次抽籤的種子都留在稽核紀錄');
await as(adminId, `update public.periods set status='open' where id=$1`, [p2]);
const p2slot = (await as(adminId, `select id from public.slots where period_id=$1 and status='open' limit 1`, [p2]))[0].id;
await as(C, `select public.set_my_bids($1, $2)`, [p2, [p2slot]]);
ok((await as(A, `select * from public.bids where period_id=$1`, [p2])).length === 1, '開放中的月份：甲看得到丙的籤');
await as(adminId, `update public.periods set status='draft' where id=$1`, [p2]);
ok((await as(A, `select * from public.bids where period_id=$1`, [p2])).length === 0, '退回草稿：醫師看不到該月的籤');
await as(adminId, `delete from public.periods where id=$1`, [p2]);
ok((await as(adminId, `select count(*)::int n from public.slots where period_id=$1`, [p2]))[0].n === 0, '刪除月份連帶刪除時段');

console.log('\n[9] 預排請假');
await as(adminId, `update public.doctors set active=true where login_code='1002'`);
const p3 = (await as(adminId, `select public.create_period(2026, 6, 1) as id`))[0].id;
await as(adminId, `update public.periods set status='open' where id=$1`, [p3]);
const sl3 = await as(adminId, `select id, work_date::text d, half from public.slots where period_id=$1 order by work_date, half`, [p3]);
const [u1, u2, u3, u4, u5] = sl3.map(s => s.id);  // 6/1 AM, 6/1 PM, 6/2 AM, 6/2 PM, 6/3 AM
const bDoc = (await as(B, `select public.my_doctor_id() id`))[0].id;
const dDoc = (await as(adminId, `select id from public.doctors where login_code='1004'`))[0].id;
const ticketsOf = (doc) => as(adminId, `select slot_id, ticket_no, fixed from public.bids where period_id=$1 and doctor_id=$2 order by ticket_no`, [p3, doc]);

await as(A, `select public.set_my_bids($1, $2)`, [p3, [u1, u2, u3]]);         // 甲：u1#1 u2#2 u3#3
await expectError(() => as(A, `select public.set_fixed_leaves($1,$2,$3,true,'')`, [p3, aDoc, [u4]]), /只有管理員/, '醫師不能設預排');
// 管理員預排：甲 u4、u3（u3 原本是甲自己放的 #3）
await as(adminId, `select public.set_fixed_leaves($1,$2,$3,true,'出國開會')`, [p3, aDoc, [u4, u3]]);
let ta = await ticketsOf(aDoc);
ok(ta.length === 4 && ta[0].slot_id === u3 && ta[0].fixed && ta[1].slot_id === u4 && ta[1].fixed,
  '預排 2 個時段依日期用掉 #1(6/2上午) #2(6/2下午)');
ok(ta[2].slot_id === u1 && ta[2].ticket_no === 3 && ta[3].slot_id === u2 && ta[3].ticket_no === 4, '甲自己的籤順延成 #3 #4，原順序不變');
await expectError(() => as(A, `select public.set_my_bids($1, $2)`, [p3, [u3]]), /預排/, '醫師不能把預排時段放進自己的清單');
await as(A, `select public.set_my_bids($1, $2)`, [p3, [u2, u1, u5]]);
ta = await ticketsOf(aDoc);
ok(ta.map(t => t.ticket_no).join() === '1,2,3,4,5' && ta[2].slot_id === u2 && ta[4].slot_id === u5, '甲重排自己的籤：預排 #1 #2 不動，u2#3 u1#4 u5#5');
// 未註冊的丁也能預排
await as(adminId, `select public.set_fixed_leaves($1,$2,$3,true,'公假')`, [p3, dDoc, [u1]]);
ok((await ticketsOf(dDoc))[0]?.fixed === true, '丁醫師（未登入過）也可以預排');
// 乙在 u1 放 1 號（上限 1，但丁已預排佔滿）
await as(B, `select public.set_my_bids($1, $2)`, [p3, [u1, u4]]);
const seenByC = await as(C, `select doctor_id, ticket_no, fixed, note from public.bids where period_id=$1 and slot_id=$2`, [p3, u1]);
ok(seenByC.some(b => b.fixed && b.note === '公假'), '其他醫師看得到預排與備註');
// 取消甲的 u4 預排 → 甲的號碼重排
await as(adminId, `select public.set_fixed_leaves($1,$2,$3,false,'')`, [p3, aDoc, [u4]]);
ta = await ticketsOf(aDoc);
ok(ta.length === 4 && ta[0].slot_id === u3 && ta[0].fixed && ta.map(t => t.ticket_no).join() === '1,2,3,4', '取消一個預排後重新編號 1..4');

await as(adminId, `update public.periods set status='closed' where id=$1`, [p3]);
const sum3 = (await as(adminId, `select public.run_draw($1) s`, [p3]))[0].s;
const r3 = await as(adminId, `select slot_id, doctor_id, rank, won, fixed, by_lottery from public.results where period_id=$1`, [p3]);
const at3 = (slot, doc) => r3.find(r => r.slot_id === slot && r.doctor_id === doc);
ok(at3(u1, dDoc).won && at3(u1, dDoc).fixed && at3(u1, dDoc).rank === 1, 'u1：丁預排一定獲准、排第 1');
ok(!at3(u1, bDoc).won && !at3(u1, aDoc).won, 'u1（上限1）：乙#1、甲都落選，因為名額被預排占走');
ok(at3(u3, aDoc).won && at3(u3, aDoc).fixed, 'u3：甲預排獲准');
ok(sum3.fixed === 2, `抽籤摘要含預排數 ${sum3.fixed}`);
await expectError(() => as(adminId, `select public.set_fixed_leaves($1,$2,$3,true,'')`, [p3, aDoc, [u5]]), /已抽籤/, '抽籤後不能改預排');
const fl = await as(adminId, `select count(*)::int n from public.audit_log where action='FIXED_LEAVE' and period_id=$1`, [p3]);
ok(fl[0].n === 3, '預排的新增／取消都有編輯紀錄');
await expectError(() => as(adminId, `select public.renumber_bids($1,$2)`, [p3, aDoc]), /permission denied/, '內部函式不能直接呼叫');

console.log(`\n結果：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);
