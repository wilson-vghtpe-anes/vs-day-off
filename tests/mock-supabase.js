// 測試用：在瀏覽器裡用 PGlite 模擬 Supabase（只實作 app.js 用到的 API）。
// 資料庫結構直接載入 ../supabase/schema.sql，所以 RLS、RPC、trigger 都是真的在跑。
import { PGlite } from './node_modules/@electric-sql/pglite/dist/index.js';
import { pgcrypto } from './node_modules/@electric-sql/pglite/dist/contrib/pgcrypto.js';

// 日期／時間欄位維持字串（與 Supabase REST API 回傳格式相同）
const asText = (v) => v;
const db = new PGlite({ parsers: { 1082: asText, 1114: asText, 1184: asText }, extensions: { pgcrypto } });
const ready = (async () => {
  await db.exec(await (await fetch('/tests/auth_stub.sql')).text());
  await db.exec(await (await fetch('/supabase/schema.sql')).text());
  // 測試帳號（燈號／密碼）：管理帳號 vghuser/vghuser（測試中已視為改過密碼）、陳甲 1001、林乙 1002、黃丙 1003、張丁 1004 密碼都是 123456（已改過密碼）；
  // 李戊 1005 / 000005 還是預設密碼 → 第一次登入要先改
  await db.exec(`
    select public.seed_admin('vghuser', 'vghuser');
    select public.seed_doctor('陳甲', '1001', '123456');
    select public.seed_doctor('林乙', '1002', '123456');
    select public.seed_doctor('黃丙', '1003', '123456');
    select public.seed_doctor('張丁', '1004', '123456');
    select public.seed_doctor('李戊', '1005', '000005');
    update public.doctors set must_change_password = false where login_code <> '1005';
  `);
})();

let session = null; // 資料庫在記憶體，重新整理就重來，所以登入狀態也不保留
const listeners = [];
const emit = (ev) => listeners.forEach(cb => cb(ev, session));
const setSession = (s) => { session = s; };

async function run(sql, params) {
  await ready;
  try {
    const rows = await db.transaction(async (tx) => {
      await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [session?.user.id ?? '']);
      await tx.exec(`set local role ${session ? 'authenticated' : 'anon'}`);
      return (await tx.query(sql, params)).rows;
    });
    return { data: rows, error: null };
  } catch (e) {
    return { data: null, error: { message: e.message } };
  }
}

const ident = (s) => s.split(',').map(c => c.trim()).map(c => c === '*' ? '*' : `"${c}"`).join(', ');

class Query {
  constructor(table) { Object.assign(this, { table, op: 'select', cols: '*', filters: [], orders: [], lim: null, off: null, single: false, body: null, returning: false }); }
  select(cols = '*') { if (this.op === 'select') this.cols = cols; else this.returning = true; return this; }
  eq(c, v) { this.filters.push([c, '=', v]); return this; }
  in(c, arr) { this.filters.push([c, 'in', arr]); return this; }
  order(c, { ascending = true } = {}) { this.orders.push(`"${c}" ${ascending ? 'asc' : 'desc'}`); return this; }
  limit(n) { this.lim = n; return this; }
  range(a, b) { this.off = a; this.lim = b - a + 1; return this; }
  maybeSingle() { this.single = true; return this; }
  update(b) { this.op = 'update'; this.body = b; return this; }
  insert(b) { this.op = 'insert'; this.body = Array.isArray(b) ? b : [b]; return this; }
  delete() { this.op = 'delete'; return this; }
  then(res, rej) { return this.exec().then(res, rej); }

  where(params) {
    if (!this.filters.length) return '';
    return ' where ' + this.filters.map(([c, op, v]) => {
      if (op === 'in') { params.push(v); return `"${c}"::text = any($${params.length}::text[])`; }
      params.push(v); return `"${c}" = $${params.length}`;
    }).join(' and ');
  }

  async exec() {
    const t = `public."${this.table}"`;
    const params = [];
    let sql;
    if (this.op === 'select') {
      sql = `select ${ident(this.cols)} from ${t}${this.where(params)}`;
      if (this.orders.length) sql += ' order by ' + this.orders.join(', ');
      if (this.lim != null) sql += ` limit ${this.lim}`;
      if (this.off != null) sql += ` offset ${this.off}`;
    } else if (this.op === 'update') {
      const sets = Object.entries(this.body).map(([k, v]) => { params.push(v); return `"${k}" = $${params.length}`; });
      sql = `update ${t} set ${sets.join(', ')}${this.where(params)}`;
      if (this.returning) sql += ' returning *';
    } else if (this.op === 'insert') {
      const cols = Object.keys(this.body[0]);
      const vals = this.body.map(r => '(' + cols.map(c => { params.push(r[c]); return `$${params.length}`; }).join(', ') + ')');
      sql = `insert into ${t}(${cols.map(c => `"${c}"`).join(', ')}) values ${vals.join(', ')}`;
      if (this.returning) sql += ' returning *';
    } else {
      sql = `delete from ${t}${this.where(params)}`;
    }
    const r = await run(sql, params);
    if (r.error) return r;
    if (this.single) return { data: r.data[0] ?? null, error: null };
    return { data: this.op === 'select' || this.returning ? r.data : null, error: null };
  }
}

export function createClient() {
  return {
    from: (t) => new Query(t),
    async rpc(name, args) {
      const keys = Object.keys(args || {});
      const r = await run(`select * from public."${name}"(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')})`, keys.map(k => args[k]));
      if (r.error) return r;
      const rows = r.data;
      if (rows.length === 1 && Object.keys(rows[0]).length === 1 && name in rows[0]) return { data: rows[0][name], error: null };
      return { data: rows, error: null };
    },
    auth: {
      onAuthStateChange(cb) { listeners.push(cb); ready.then(() => cb('INITIAL_SESSION', session)); return { data: { subscription: { unsubscribe() {} } } }; },
      async getSession() { return { data: { session }, error: null }; },
      async signInWithPassword({ email, password }) {
        await ready;
        // 和 Supabase Auth 一樣：用 bcrypt 比對 auth.users.encrypted_password
        const r = await db.query(`select id from auth.users where email = $1 and encrypted_password = extensions.crypt($2, encrypted_password)`, [email, password]);
        const id = r.rows[0]?.id;
        if (!id) return { data: null, error: { message: 'Invalid login credentials' } };
        setSession({ user: { id, email } }); emit('SIGNED_IN');
        return { data: { session }, error: null };
      },
      async signOut() { setSession(null); emit('SIGNED_OUT'); return { error: null }; },
    },
  };
}
