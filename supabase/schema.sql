-- =============================================================================
-- 主治醫師排休登記系統 — Supabase 資料庫設定
--
-- 使用方式：Supabase 後台 → SQL Editor → 貼上整份 → Run（只需執行一次）。
-- 重跑會先刪掉舊的資料表（資料會清空），正式上線後請勿重跑。
-- （已上線的舊版「抽籤」資料庫請改執行 patch_03_改線上登記.sql）
--
-- 規則摘要：
--   * 每個月份（period）自動產生每個平日的上午(AM)/下午(PM)時段（slot），每個時段有人數上限。
--   * 醫師線上登記請假：先登記先得，額滿就不能再登記；開放期間可自行取消。
--   * 登記時可選填備註（請假原因）：只有管理員和本人看得到。
--   * 管理員可代為登記既有的請假（預排休假、公假等，含備註）：不受上限限制、醫師不能自行取消。
--   * 所有寫入只能透過 RLS 允許的管理員操作或下方 RPC 函式，並寫進 audit_log。
--
-- 帳號：用「4 碼燈號」登入（不用 Email、不寄信）。帳號只能由管理員建立，
--       預設密碼由管理員給（例如麻專字號），醫師第一次登入必須先改密碼。
--       內部會把燈號轉成 <燈號>@anes-leave.local 存在 Supabase Auth；
--       這個網域要和網頁 config.js 的 LOGIN_EMAIL_DOMAIN 一致。
-- =============================================================================

create extension if not exists pgcrypto with schema extensions;

-- ── 清除舊版（重建用）───────────────────────────────────────────────────────
drop trigger if exists on_auth_user_created_link_doctor on auth.users;
drop trigger if exists auth_users_guard on auth.users;
drop table if exists public.audit_log cascade;
drop table if exists public.leaves cascade;
drop table if exists public.results cascade;   -- 舊版抽籤
drop table if exists public.bids cascade;      -- 舊版抽籤
drop table if exists public.slots cascade;
drop table if exists public.periods cascade;
drop table if exists public.account_defaults cascade;
drop table if exists public.doctors cascade;

-- ── 資料表 ───────────────────────────────────────────────────────────────────

-- 主治醫師名單（登入帳號 = 燈號）
create table public.doctors (
  id                    uuid primary key default gen_random_uuid(),
  login_code            text not null unique check (login_code ~ '^[a-z0-9]{4,20}$'),  -- 4 碼燈號（管理帳號可較長，例如 vghuser；存小寫）
  name                  text not null check (length(trim(name)) > 0),
  is_admin              boolean not null default false,
  is_doctor             boolean not null default true,    -- false = 純管理帳號（不能登記請假、不列入醫師名單）
  active                boolean not null default true,
  must_change_password  boolean not null default true,   -- 用預設密碼 → 登入後必須先改
  auth_user_id          uuid unique references auth.users(id) on delete set null,
  created_at            timestamptz not null default now()
);

-- 預設密碼的 bcrypt 雜湊（「還原預設密碼」用）。不存原文；不開放給任何網頁角色讀取，只有內部函式使用
create table public.account_defaults (
  doctor_id     uuid primary key references public.doctors(id) on delete cascade,
  default_hash  text not null,
  updated_at    timestamptz not null default now()
);

-- 月份
create table public.periods (
  id                uuid primary key default gen_random_uuid(),
  year              int  not null check (year between 2000 and 2100),
  month             int  not null check (month between 1 and 12),
  default_capacity  int  not null default 2 check (default_capacity >= 0),
  -- draft=草稿(醫師看不到) open=開放登記 closed=已截止(醫師不能再登記或取消)
  status            text not null default 'draft'
                    constraint periods_status_check check (status in ('draft', 'open', 'closed')),
  note              text not null default '',         -- 給醫師看的公告（例如截止時間）
  created_at        timestamptz not null default now(),
  unique (year, month)
);

-- 時段：每個平日 AM / PM 各一筆
create table public.slots (
  id         uuid primary key default gen_random_uuid(),
  period_id  uuid not null references public.periods(id) on delete cascade,
  work_date  date not null,
  half       text not null check (half in ('AM', 'PM')),
  capacity   int  not null check (capacity >= 0),
  -- open=開放登記 closed=上班日但不開放醫師自行登記 holiday=假日
  status     text not null default 'open' check (status in ('open', 'closed', 'holiday')),
  unique (period_id, work_date, half)
);
create index slots_period_idx on public.slots(period_id);

-- 請假登記：一位醫師在一個時段最多一筆
-- by_admin = 管理員代為登記的既有請假（預排休假、公假等）：不受上限限制、醫師不能自行取消
-- note = 請假原因（選填）：只有管理員和本人看得到（其他人透過 period_leaves() 讀，備註會被遮掉）
create table public.leaves (
  period_id   uuid not null references public.periods(id) on delete cascade,
  slot_id     uuid not null references public.slots(id) on delete cascade,
  doctor_id   uuid not null references public.doctors(id) on delete cascade,
  by_admin    boolean not null default false,
  note        text not null default '' check (length(note) <= 200),
  created_at  timestamptz not null default now(),
  created_by  uuid references public.doctors(id) on delete set null,
  primary key (doctor_id, slot_id)
);
create index leaves_period_idx on public.leaves(period_id);
create index leaves_slot_idx on public.leaves(slot_id);

-- 編輯紀錄
create table public.audit_log (
  id             bigint generated always as identity primary key,
  at             timestamptz not null default now(),
  actor_auth_id  uuid,
  actor_name     text,
  action         text not null,   -- INSERT / UPDATE / DELETE / REGISTER_LEAVE / CANCEL_LEAVE / ADMIN_LEAVE / LEAVE_NOTE / CREATE_PERIOD …
  table_name     text,
  record_id      text,
  period_id      uuid,
  old_data       jsonb,
  new_data       jsonb
);
create index audit_log_at_idx on public.audit_log(at desc);
create index audit_log_period_idx on public.audit_log(period_id);

-- ── 共用函式 ─────────────────────────────────────────────────────────────────

-- 目前登入者對應的主治醫師 id（停用者視為 null）
create or replace function public.my_doctor_id() returns uuid
language sql stable security definer set search_path = public as $$
  select id from public.doctors where auth_user_id = auth.uid() and active
$$;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select is_admin from public.doctors where auth_user_id = auth.uid() and active),
    false)
$$;

create or replace function public.actor_name() returns text
language sql stable security definer set search_path = public as $$
  select name from public.doctors where auth_user_id = auth.uid()
$$;

create or replace function public.write_audit(
  p_action text, p_table text, p_record text, p_period uuid, p_old jsonb, p_new jsonb
) returns void
language sql security definer set search_path = public as $$
  insert into public.audit_log(actor_auth_id, actor_name, action, table_name, record_id, period_id, old_data, new_data)
  values (auth.uid(), public.actor_name(), p_action, p_table, p_record, p_period, p_old, p_new)
$$;

-- ── 自動稽核（doctors / periods / slots 的每一筆增修刪；請假由 RPC 自己記錄）────────────────────────
create or replace function public.audit_row() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_old jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end;
  v_new jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end;
  v_row jsonb := coalesce(v_new, v_old);
begin
  -- 批次操作（建立月份、全部套用上限）會自己寫一筆摘要，逐筆略過
  if current_setting('app.skip_row_audit', true) = 'on' then
    return coalesce(new, old);
  end if;
  if tg_op = 'UPDATE' and v_old = v_new then
    return new;
  end if;
  perform public.write_audit(
    tg_op, tg_table_name, v_row->>'id',
    case when tg_table_name = 'periods' then (v_row->>'id')::uuid
         else (v_row->>'period_id')::uuid end,
    v_old, v_new);
  return coalesce(new, old);
end $$;

create trigger audit_doctors after insert or update or delete on public.doctors
  for each row execute function public.audit_row();
create trigger audit_periods after insert or update or delete on public.periods
  for each row execute function public.audit_row();
create trigger audit_slots after insert or update or delete on public.slots
  for each row execute function public.audit_row();

-- ── 月份狀態防護 ─────────────────────────────────────────────────────────────
create or replace function public.periods_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.year <> old.year or new.month <> old.month then
    raise exception '月份建立後不能修改年月，請刪除後重建';
  end if;
  return new;
end $$;

create trigger periods_guard before update on public.periods
  for each row execute function public.periods_guard();

-- ── 帳號：燈號登入（不用 Email 驗證；帳號只能由管理員建立）────────────────────────

-- 燈號 → Supabase Auth 內部用的帳號 Email（要和 config.js 的 LOGIN_EMAIL_DOMAIN 一致）
create or replace function public.login_email(p_code text) returns text
language sql immutable as $$ select lower(trim(p_code)) || '@anes-leave.local' $$;

-- 燈號格式：4 碼英數字，存小寫；Excel 吃掉開頭 0 的（例如 123）補回 4 碼
create or replace function public.normalize_code(p text) returns text
language plpgsql immutable as $$
declare
  v text := lower(trim(coalesce(p, '')));
begin
  if v ~ '^[0-9]{4}[a-z]$' then          -- 班表上的「5562B」→ 帳號只用前 4 碼
    v := left(v, 4);
  elsif v ~ '^[0-9]{1,3}$' then
    v := lpad(v, 4, '0');
  end if;
  -- 全數字 = 燈號，必須剛好 4 碼；含英文字母的（管理帳號，例如 vghuser）可 4–20 碼
  if v !~ '^[a-z0-9]{4,20}$' or (v ~ '^[0-9]+$' and length(v) <> 4) then
    raise exception '燈號必須是 4 碼（管理帳號 4–20 碼英數字）（收到「%」）', p;
  end if;
  return v;
end $$;

-- 擋掉任何自行註冊：auth.users 只能由本系統的函式新增
create or replace function public.auth_users_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if current_setting('app.creating_account', true) is distinct from 'on' then
    raise exception 'SIGNUP_DISABLED: 帳號只能由管理員建立';
  end if;
  return new;
end $$;

create trigger auth_users_guard before insert on auth.users
  for each row execute function public.auth_users_guard();

create or replace function public.doctors_before_write() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.login_code := public.normalize_code(new.login_code);
  new.name := trim(new.name);
  return new;
end $$;

create trigger doctors_before_write before insert or update on public.doctors
  for each row execute function public.doctors_before_write();

-- 改燈號 → 同步登入帳號；刪除醫師 → 一併刪除登入帳號
create or replace function public.doctors_sync_auth() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' then
    if new.login_code <> old.login_code and new.auth_user_id is not null then
      update auth.users set email = public.login_email(new.login_code), updated_at = now()
       where id = new.auth_user_id;
      update auth.identities
         set identity_data = identity_data || jsonb_build_object('email', public.login_email(new.login_code)),
             updated_at = now()
       where user_id = new.auth_user_id and provider = 'email';
    end if;
    return new;
  end if;
  if old.auth_user_id is not null then
    delete from auth.users where id = old.auth_user_id;
  end if;
  return old;
end $$;

create trigger doctors_sync_auth after update or delete on public.doctors
  for each row execute function public.doctors_sync_auth();

-- 內部：建立登入帳號或重設密碼（已確認、不寄信）
-- p_must_change = true 表示這是管理員給的預設密碼：同時記下它的雜湊，供「還原預設密碼」使用
create or replace function public._set_password(p_doctor uuid, p_password text, p_must_change boolean)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_doc   public.doctors%rowtype;
  v_uid   uuid;
  v_email text;
  v_hash  text;
begin
  if p_password is null or length(p_password) < 6 then
    raise exception '密碼至少 6 碼';
  end if;
  select * into v_doc from public.doctors where id = p_doctor;
  if not found then
    raise exception '找不到這位醫師';
  end if;
  v_hash := extensions.crypt(p_password, extensions.gen_salt('bf'));
  v_email := public.login_email(v_doc.login_code);
  v_uid := v_doc.auth_user_id;
  if v_uid is null then
    select id into v_uid from auth.users where email = v_email;   -- 之前留下的帳號 → 接回來
  end if;

  if v_uid is null then
    v_uid := gen_random_uuid();
    perform set_config('app.creating_account', 'on', true);
    insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
                            raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
                            confirmation_token, email_change, email_change_token_new, recovery_token)
    values ('00000000-0000-0000-0000-000000000000', v_uid, 'authenticated', 'authenticated', v_email,
            v_hash, now(),
            '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb, now(), now(), '', '', '', '');
    insert into auth.identities (provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
    values (v_uid::text, v_uid,
            jsonb_build_object('sub', v_uid::text, 'email', v_email, 'email_verified', true),
            'email', now(), now(), now());
    perform set_config('app.creating_account', 'off', true);
  else
    update auth.users
       set encrypted_password = v_hash, email = v_email, updated_at = now()
     where id = v_uid;
  end if;
  update public.doctors set auth_user_id = v_uid, must_change_password = p_must_change where id = p_doctor;
  if p_must_change then
    insert into public.account_defaults(doctor_id, default_hash) values (p_doctor, v_hash)
    on conflict (doctor_id) do update set default_hash = excluded.default_hash, updated_at = now();
  end if;
end $$;

-- 管理員：把某個帳號還原成預設密碼（最近一次由管理員設定的密碼，例如麻專字號）；下次登入要再改
-- 只複製雜湊值，管理員看不到密碼原文
create or replace function public.admin_restore_default(p_doctor uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_hash text;
  v_uid  uuid;
  v_name text;
begin
  if not public.is_admin() then
    raise exception '只有管理員可以還原密碼';
  end if;
  select a.default_hash, d.auth_user_id, d.name into v_hash, v_uid, v_name
    from public.doctors d left join public.account_defaults a on a.doctor_id = d.id
   where d.id = p_doctor;
  if v_name is null then
    raise exception '找不到這位醫師';
  end if;
  if v_hash is null or v_uid is null then
    raise exception '沒有 % 的預設密碼紀錄，請改用「重設密碼」手動設定', v_name;
  end if;
  update auth.users set encrypted_password = v_hash, updated_at = now() where id = v_uid;
  update public.doctors set must_change_password = true where id = p_doctor;
  perform public.write_audit('RESTORE_PASSWORD', 'doctors', p_doctor::text, null, null,
    jsonb_build_object('doctor', v_name));
end $$;

-- 只能在 SQL Editor 執行：初次匯入醫師並建立帳號（已存在的燈號只更新姓名／管理員，不動密碼）
create or replace function public.seed_doctor(p_name text, p_code text, p_password text, p_is_admin boolean default false)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
begin
  select id into v_id from public.doctors where login_code = public.normalize_code(p_code);
  if v_id is not null then
    update public.doctors set name = p_name, is_admin = p_is_admin where id = v_id;
    return v_id;
  end if;
  insert into public.doctors(name, login_code, is_admin) values (p_name, p_code, p_is_admin) returning id into v_id;
  perform public._set_password(v_id, p_password, true);
  return v_id;
end $$;

-- 只能在 SQL Editor 執行：建立純管理帳號（不是醫師、不能登記請假）。已存在就只確保是管理員，不動密碼
create or replace function public.seed_admin(p_login text, p_password text, p_name text default '管理員')
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
begin
  select id into v_id from public.doctors where login_code = public.normalize_code(p_login);
  if v_id is not null then
    update public.doctors set is_admin = true, active = true where id = v_id;
    return v_id;
  end if;
  insert into public.doctors(name, login_code, is_admin, is_doctor)
  values (p_name, p_login, true, false) returning id into v_id;
  perform public._set_password(v_id, p_password, true);
  return v_id;
end $$;

-- 管理員：新增醫師並建立帳號（預設密碼，第一次登入要改）
create or replace function public.admin_add_doctor(p_name text, p_code text, p_password text)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
begin
  if not public.is_admin() then
    raise exception '只有管理員可以新增醫師';
  end if;
  if length(public.normalize_code(p_code)) <> 4 then
    raise exception '醫師的燈號必須是 4 碼';
  end if;
  if exists (select 1 from public.doctors where login_code = public.normalize_code(p_code)) then
    raise exception '燈號 % 已經有人使用', public.normalize_code(p_code);
  end if;
  insert into public.doctors(name, login_code) values (p_name, p_code) returning id into v_id;
  perform public._set_password(v_id, p_password, true);
  return v_id;
end $$;

-- 管理員：重設某位醫師的密碼（第一次登入要改）
create or replace function public.admin_set_password(p_doctor uuid, p_password text)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception '只有管理員可以重設密碼';
  end if;
  perform public._set_password(p_doctor, p_password, true);
  perform public.write_audit('RESET_PASSWORD', 'doctors', p_doctor::text, null, null,
    jsonb_build_object('doctor', (select name from public.doctors where id = p_doctor)));
end $$;

-- 醫師：修改自己的密碼（要輸入目前密碼）
create or replace function public.change_my_password(p_old text, p_new text)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_hash text;
begin
  select encrypted_password into v_hash from auth.users where id = auth.uid();
  if v_hash is null or v_hash <> extensions.crypt(coalesce(p_old, ''), v_hash) then
    raise exception '目前的密碼不正確';
  end if;
  if p_new is null or length(p_new) < 6 then
    raise exception '新密碼至少 6 碼';
  end if;
  if p_new = p_old then
    raise exception '新密碼不能和目前的密碼相同';
  end if;
  update auth.users set encrypted_password = extensions.crypt(p_new, extensions.gen_salt('bf')), updated_at = now()
   where id = auth.uid();
  update public.doctors set must_change_password = false where auth_user_id = auth.uid();
  perform public.write_audit('CHANGE_PASSWORD', 'doctors', public.my_doctor_id()::text, null, null, null);
end $$;

-- ── RPC：管理員建立月份（自動產生平日 AM/PM 時段）───────────────────────────────
create or replace function public.create_period(p_year int, p_month int, p_capacity int)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id    uuid;
  v_first date;
begin
  if not public.is_admin() then
    raise exception '只有管理員可以建立月份';
  end if;
  if p_capacity is null or p_capacity < 0 then
    raise exception '每時段上限必須 >= 0';
  end if;
  v_first := make_date(p_year, p_month, 1);

  perform set_config('app.skip_row_audit', 'on', true);
  insert into public.periods(year, month, default_capacity)
  values (p_year, p_month, p_capacity) returning id into v_id;

  insert into public.slots(period_id, work_date, half, capacity)
  select v_id, d::date, h.half, p_capacity
    from generate_series(v_first, (v_first + interval '1 month' - interval '1 day')::date, interval '1 day') d
   cross join (values ('AM'), ('PM')) as h(half)
   where extract(isodow from d) between 1 and 5;
  perform set_config('app.skip_row_audit', 'off', true);

  perform public.write_audit('CREATE_PERIOD', 'periods', v_id::text, v_id, null,
    jsonb_build_object('year', p_year, 'month', p_month, 'default_capacity', p_capacity,
                       'slots', (select count(*) from public.slots where period_id = v_id)));
  return v_id;
end $$;

-- ── RPC：管理員把所有時段上限設成同一個數字 ────────────────────────────────────
create or replace function public.set_all_capacity(p_period uuid, p_capacity int)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception '只有管理員可以修改上限';
  end if;
  if p_capacity is null or p_capacity < 0 then
    raise exception '每時段上限必須 >= 0';
  end if;
  perform set_config('app.skip_row_audit', 'on', true);
  update public.periods set default_capacity = p_capacity where id = p_period;
  update public.slots set capacity = p_capacity where period_id = p_period;
  perform set_config('app.skip_row_audit', 'off', true);
  perform public.write_audit('SET_ALL_CAPACITY', 'slots', p_period::text, p_period, null,
    jsonb_build_object('capacity', p_capacity));
end $$;

-- ── 內部：時段的顯示名稱、時段清單（編輯紀錄用）──────────────────────────────────
create or replace function public.slot_label(p_date date, p_half text) returns text
language sql immutable as $$
  select extract(month from p_date)::int || '/' || extract(day from p_date)::int
         || case p_half when 'AM' then '上午' else '下午' end
$$;

create or replace function public.slots_json(p_slots uuid[]) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('date', s.work_date, 'half', s.half) order by s.work_date, s.half), '[]'::jsonb)
    from public.slots s where s.id = any(p_slots)
$$;

-- ── 時段防護：已有人登記請假的時段不能直接改成假日 ──────────────────────────────
create or replace function public.slots_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'holiday' and old.status <> 'holiday'
     and exists (select 1 from public.leaves where slot_id = new.id) then
    raise exception '% 已有人登記請假，請先取消這些請假再設為假日', public.slot_label(new.work_date, new.half);
  end if;
  return new;
end $$;

drop trigger if exists slots_guard on public.slots;
create trigger slots_guard before update on public.slots
  for each row execute function public.slots_guard();

-- ── 讀取：某月份所有人的請假 ─────────────────────────────────────────────────────
-- 大家都看得到「誰在哪個時段請假」（用來看剩餘名額）；
-- 備註（請假原因）只有管理員和本人看得到，其他人拿到的是 null。
create or replace function public.period_leaves(p_period uuid)
returns table (slot_id uuid, doctor_id uuid, by_admin boolean, note text, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  select l.slot_id, l.doctor_id, l.by_admin,
         case when public.is_admin() or l.doctor_id = public.my_doctor_id() then l.note end,
         l.created_at
    from public.leaves l
    join public.periods p on p.id = l.period_id
   where l.period_id = p_period
     and public.my_doctor_id() is not null            -- 停用／未連結的帳號看不到
     and (p.status <> 'draft' or public.is_admin())   -- 草稿只有管理員看得到
   order by l.created_at, l.doctor_id
$$;

-- ── RPC：醫師登記請假（先登記先得；每個時段額滿就不能再登記）──────────────────────
create or replace function public.register_my_leaves(p_period uuid, p_slots uuid[], p_note text default '')
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_doc    uuid := public.my_doctor_id();
  v_status text;
  v_note   text := trim(coalesce(p_note, ''));
  v_slots  uuid[];
  v_bad    text;
begin
  if v_doc is null then
    raise exception '您的帳號尚未連結到主治醫師名單（或已停用）';
  end if;
  if not (select is_doctor from public.doctors where id = v_doc) then
    raise exception '管理帳號不能登記請假';
  end if;
  -- 鎖住月份，避免與管理員「截止」同時發生
  select status into v_status from public.periods where id = p_period for share;
  if v_status is null then
    raise exception '找不到此月份';
  end if;
  if v_status <> 'open' then
    raise exception '此月份目前不開放登記';
  end if;
  select array_agg(distinct x) into v_slots from unnest(p_slots) as x;
  if v_slots is null then
    raise exception '沒有選到任何時段';
  end if;
  if length(v_note) > 200 then
    raise exception '備註最多 200 字';
  end if;

  -- 鎖住這些時段：多人同時登記同一個時段會排隊處理，名額不會超過上限
  perform 1 from public.slots where id = any(v_slots) order by id for update;

  if exists (
    select 1 from unnest(v_slots) as x
     where not exists (select 1 from public.slots s
                        where s.id = x and s.period_id = p_period and s.status = 'open')
  ) then
    raise exception '有時段不開放登記，請重新整理頁面後再試';
  end if;

  select string_agg(public.slot_label(s.work_date, s.half), '、' order by s.work_date, s.half) into v_bad
    from public.slots s
   where s.id = any(v_slots)
     and exists (select 1 from public.leaves l where l.slot_id = s.id and l.doctor_id = v_doc);
  if v_bad is not null then
    raise exception '你已經登記過：%', v_bad;
  end if;

  select string_agg(public.slot_label(s.work_date, s.half), '、' order by s.work_date, s.half) into v_bad
    from public.slots s
   where s.id = any(v_slots)
     and (select count(*) from public.leaves l where l.slot_id = s.id) >= s.capacity;
  if v_bad is not null then
    raise exception '已額滿：%（請重新整理頁面看最新名額）', v_bad;
  end if;

  insert into public.leaves(period_id, slot_id, doctor_id, by_admin, note, created_by)
  select p_period, x, v_doc, false, v_note, v_doc from unnest(v_slots) as x;

  perform public.write_audit('REGISTER_LEAVE', 'leaves', v_doc::text, p_period, null,
    jsonb_build_object('doctor', (select name from public.doctors where id = v_doc),
                       'note', v_note, 'slots', public.slots_json(v_slots)));
end $$;

-- ── RPC：醫師取消自己的請假（限開放登記期間；管理員代為登記的不能自行取消）──────────
create or replace function public.cancel_my_leaves(p_period uuid, p_slots uuid[])
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_doc     uuid := public.my_doctor_id();
  v_status  text;
  v_deleted uuid[];
begin
  if v_doc is null then
    raise exception '您的帳號尚未連結到主治醫師名單（或已停用）';
  end if;
  select status into v_status from public.periods where id = p_period for share;
  if v_status is null then
    raise exception '找不到此月份';
  end if;
  if v_status <> 'open' then
    raise exception '此月份已截止，不能自行取消（請洽管理員）';
  end if;
  if exists (select 1 from public.leaves
              where period_id = p_period and doctor_id = v_doc and by_admin and slot_id = any(p_slots)) then
    raise exception '管理員代為登記的請假不能自行取消（請洽管理員）';
  end if;
  with d as (
    delete from public.leaves
     where period_id = p_period and doctor_id = v_doc and slot_id = any(p_slots)
    returning slot_id
  ) select array_agg(slot_id) into v_deleted from d;
  if v_deleted is null then
    raise exception '找不到你的這筆登記（可能已經取消）';
  end if;
  perform public.write_audit('CANCEL_LEAVE', 'leaves', v_doc::text, p_period, null,
    jsonb_build_object('doctor', (select name from public.doctors where id = v_doc),
                       'slots', public.slots_json(v_deleted)));
end $$;

-- ── RPC：修改請假備註（本人：自己登記的、限開放期間；管理員：任何一筆）──────────────
create or replace function public.set_leave_note(p_doctor uuid, p_slot uuid, p_note text)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_me   uuid := public.my_doctor_id();
  v_l    public.leaves%rowtype;
  v_note text := trim(coalesce(p_note, ''));
begin
  if v_me is null then
    raise exception '您的帳號尚未連結到主治醫師名單（或已停用）';
  end if;
  select * into v_l from public.leaves where doctor_id = p_doctor and slot_id = p_slot for update;
  if not found then
    raise exception '找不到這筆請假';
  end if;
  if not public.is_admin() then
    if p_doctor <> v_me then
      raise exception '只能修改自己的備註';
    end if;
    if v_l.by_admin then
      raise exception '管理員代為登記的請假，備註請洽管理員修改';
    end if;
    if (select status from public.periods where id = v_l.period_id) <> 'open' then
      raise exception '此月份已截止，不能修改';
    end if;
  end if;
  if length(v_note) > 200 then
    raise exception '備註最多 200 字';
  end if;
  if v_note = v_l.note then
    return;
  end if;
  update public.leaves set note = v_note where doctor_id = p_doctor and slot_id = p_slot;
  perform public.write_audit('LEAVE_NOTE', 'leaves', p_doctor::text, v_l.period_id,
    jsonb_build_object('note', v_l.note),
    jsonb_build_object('doctor', (select name from public.doctors where id = p_doctor),
                       'note', v_note, 'slots', public.slots_json(array[p_slot])));
end $$;

-- ── RPC：管理員代為登記／取消請假（既有請假：預排休假、公假等）───────────────────────
-- 代為登記：不受人數上限限制、可放在「不開放」時段、任何月份狀態都可以；醫師不能自行取消。
-- 醫師原本自己登記的同一時段會轉成管理員登記（備註空白時保留原備註）。
-- 取消：該醫師在這些時段的請假全部刪除（不論是誰登記的）。
create or replace function public.admin_set_leaves(
  p_period uuid, p_doctor uuid, p_slots uuid[], p_on boolean, p_note text default ''
) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_name  text;
  v_note  text := trim(coalesce(p_note, ''));
  v_slots uuid[];
begin
  if not public.is_admin() then
    raise exception '只有管理員可以代為登記請假';
  end if;
  if not exists (select 1 from public.periods where id = p_period) then
    raise exception '找不到此月份';
  end if;
  select name into v_name from public.doctors where id = p_doctor and is_doctor;
  if v_name is null then
    raise exception '找不到這位醫師';
  end if;
  select array_agg(distinct x) into v_slots from unnest(p_slots) as x;
  if v_slots is null then
    raise exception '沒有選到任何時段';
  end if;
  if length(v_note) > 200 then
    raise exception '備註最多 200 字';
  end if;

  if p_on then
    if exists (
      select 1 from unnest(v_slots) as x
       where not exists (select 1 from public.slots s
                          where s.id = x and s.period_id = p_period and s.status <> 'holiday')
    ) then
      raise exception '時段不存在或是假日';
    end if;
    insert into public.leaves as l (period_id, slot_id, doctor_id, by_admin, note, created_by)
    select p_period, x, p_doctor, true, v_note, public.my_doctor_id() from unnest(v_slots) as x
    on conflict (doctor_id, slot_id) do update
      set by_admin = true,
          note = case when excluded.note <> '' then excluded.note else l.note end;
  else
    delete from public.leaves where period_id = p_period and doctor_id = p_doctor and slot_id = any(v_slots);
  end if;

  perform public.write_audit('ADMIN_LEAVE', 'leaves', p_doctor::text, p_period, null,
    jsonb_build_object('doctor', v_name, 'on', p_on, 'note', v_note, 'slots', public.slots_json(v_slots)));
end $$;

-- ── Row Level Security ───────────────────────────────────────────────────────
alter table public.doctors   enable row level security;
alter table public.periods   enable row level security;
alter table public.slots     enable row level security;
alter table public.leaves    enable row level security;
alter table public.audit_log enable row level security;
alter table public.account_defaults enable row level security;   -- 沒有任何 policy → 網頁角色完全讀不到

-- 醫師名單：登入者都能看（顯示姓名用）；只有管理員能改
create policy doctors_select on public.doctors for select to authenticated using (true);
-- （新增醫師請用 admin_add_doctor RPC，才會同時建立登入帳號）
create policy doctors_admin_update on public.doctors for update to authenticated using (public.is_admin()) with check (public.is_admin());
create policy doctors_admin_delete on public.doctors for delete to authenticated using (public.is_admin());

-- 月份：草稿只有管理員看得到
create policy periods_select on public.periods for select to authenticated
  using (status <> 'draft' or public.is_admin());
create policy periods_admin_update on public.periods for update to authenticated using (public.is_admin()) with check (public.is_admin());
create policy periods_admin_delete on public.periods for delete to authenticated using (public.is_admin());
-- （新增月份請用 create_period RPC）

-- 時段
create policy slots_select on public.slots for select to authenticated
  using (public.is_admin() or exists (
    select 1 from public.periods p where p.id = period_id and p.status <> 'draft'));
create policy slots_admin_update on public.slots for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- 請假（含備註）：直接讀表只有管理員和本人；別人的請假透過 period_leaves()（備註遮掉）
-- 寫入一律透過 RPC
create policy leaves_select on public.leaves for select to authenticated
  using (public.is_admin() or doctor_id = public.my_doctor_id());

-- 編輯紀錄：管理員看全部；醫師看自己做的
create policy audit_select on public.audit_log for select to authenticated
  using (public.is_admin() or actor_auth_id = auth.uid());

-- ── 權限 ─────────────────────────────────────────────────────────────────────
-- 新版 Supabase 專案不會自動開放資料表給 authenticated，這裡明確授權（實際能看／能改哪幾筆由上面的 RLS 決定）
revoke all on public.doctors, public.periods, public.slots, public.leaves, public.audit_log, public.account_defaults from anon, authenticated;
grant usage on schema public to authenticated;
grant select on public.doctors, public.periods, public.slots, public.leaves, public.audit_log to authenticated;
grant update, delete on public.doctors, public.periods to authenticated;   -- 只有管理員（RLS）
grant update on public.slots to authenticated;                             -- 只有管理員（RLS）
-- leaves / audit_log / 新增醫師 / 建立月份 一律透過 RPC 函式寫入

-- 先全部收回（Supabase 預設會把 public schema 的函式開放給 anon / authenticated）
revoke execute on all functions in schema public from public, anon, authenticated;

-- 登入的醫師可以呼叫的（各函式內部再檢查身分）
grant execute on function public.my_doctor_id(), public.is_admin(),
  public.create_period(int, int, int), public.set_all_capacity(uuid, int),
  public.period_leaves(uuid), public.register_my_leaves(uuid, uuid[], text),
  public.cancel_my_leaves(uuid, uuid[]), public.set_leave_note(uuid, uuid, text),
  public.admin_set_leaves(uuid, uuid, uuid[], boolean, text),
  public.admin_add_doctor(text, text, text), public.admin_set_password(uuid, text), public.admin_restore_default(uuid),
  public.change_my_password(text, text)
  to authenticated;
-- 其餘（write_audit、_set_password、seed_doctor、slots_json…）只給內部或 SQL Editor 使用

-- =============================================================================
-- 建立帳號：在 SQL Editor 執行（只有 SQL Editor 能呼叫 seed_admin / seed_doctor）
--   select public.seed_admin('vghuser', 'vghuser');                          -- 純管理帳號（第一次登入要改密碼）
--   select public.seed_doctor('姓名', '燈號', '預設密碼(麻專字號)');
--   select public.seed_doctor('姓名', '燈號', '預設密碼(麻專字號)', true);   -- 醫師同時是管理員
-- 已存在的燈號重跑只會更新姓名／管理員，不會重設密碼。
-- =============================================================================
