-- =============================================================================
-- 主治醫師排休抽籤系統 — Supabase 資料庫設定
--
-- 使用方式：Supabase 後台 → SQL Editor → 貼上整份 → Run（只需執行一次）。
-- 重跑會先刪掉舊的資料表（資料會清空），正式上線後請勿重跑。
--
-- 規則摘要：
--   * 每個月份（period）自動產生每個平日的上午(AM)/下午(PM)時段（slot）。
--   * 每位主治醫師的籤數 = 該月非假日時段數（= 平日上班天數 × 2），編號 1..N。
--   * 醫師把籤放到想休的時段：籤序清單中第 k 個時段就是「第 k 號籤」。
--   * 抽籤時每個時段各自比較：號碼小者優先；同號者用亂數種子決定先後；
--     取前 capacity 位為「獲准」。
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
drop table if exists public.results cascade;
drop table if exists public.bids cascade;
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
  is_doctor             boolean not null default true,    -- false = 純管理帳號（不參加放籤、不列入醫師名單）
  active                boolean not null default true,
  must_change_password  boolean not null default true,   -- 用預設密碼 → 登入後必須先改
  auth_user_id          uuid unique references auth.users(id) on delete set null,
  created_at            timestamptz not null default now()
);

-- 月份
-- 預設密碼的 bcrypt 雜湊（「還原預設密碼」用）。不存原文；不開放給任何網頁角色讀取，只有內部函式使用
create table public.account_defaults (
  doctor_id     uuid primary key references public.doctors(id) on delete cascade,
  default_hash  text not null,
  updated_at    timestamptz not null default now()
);

create table public.periods (
  id                uuid primary key default gen_random_uuid(),
  year              int  not null check (year between 2000 and 2100),
  month             int  not null check (month between 1 and 12),
  default_capacity  int  not null default 2 check (default_capacity >= 0),
  -- draft=草稿(醫師看不到) open=開放放籤 closed=已截止 published=已公布結果
  status            text not null default 'draft'
                    check (status in ('draft', 'open', 'closed', 'published')),
  note              text not null default '',         -- 給醫師看的公告（例如截止時間）
  draw_seed         text,
  drawn_at          timestamptz,
  drawn_by          uuid references public.doctors(id) on delete set null,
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
  -- open=可放籤 closed=上班日但不開放請假 holiday=假日(不計入籤數)
  status     text not null default 'open' check (status in ('open', 'closed', 'holiday')),
  unique (period_id, work_date, half)
);
create index slots_period_idx on public.slots(period_id);

-- 放籤：一位醫師在一個時段最多一張籤；同一月份每個號碼只能用一次
-- fixed = 管理員預排的已知請假：一定獲准、占用名額，並用掉該醫師最小的號碼（依日期先後）
create table public.bids (
  period_id   uuid not null references public.periods(id) on delete cascade,
  doctor_id   uuid not null references public.doctors(id) on delete cascade,
  slot_id     uuid not null references public.slots(id) on delete cascade,
  ticket_no   int  not null check (ticket_no >= 1),
  fixed       boolean not null default false,
  note        text not null default '',
  created_at  timestamptz not null default now(),
  primary key (doctor_id, slot_id),
  unique (period_id, doctor_id, ticket_no)
);
create index bids_period_idx on public.bids(period_id);
create index bids_slot_idx on public.bids(slot_id);

-- 抽籤結果
create table public.results (
  period_id    uuid not null references public.periods(id) on delete cascade,
  slot_id      uuid not null references public.slots(id) on delete cascade,
  doctor_id    uuid not null references public.doctors(id) on delete cascade,
  ticket_no    int  not null,
  tie_break    text not null,     -- md5(seed:slot_id:doctor_id)，同號時小者優先，可事後驗算
  rank         int  not null,     -- 該時段內的順位（1 起算）
  won          boolean not null,  -- 預排 或 順位 <= 上限 → 獲准
  by_lottery   boolean not null,  -- 是否由同號抽籤決定獲准與否
  fixed        boolean not null default false,  -- 管理員預排
  primary key (slot_id, doctor_id)
);
create index results_period_idx on public.results(period_id);

-- 編輯紀錄
create table public.audit_log (
  id             bigint generated always as identity primary key,
  at             timestamptz not null default now(),
  actor_auth_id  uuid,
  actor_name     text,
  action         text not null,   -- INSERT / UPDATE / DELETE / SET_BIDS / CREATE_PERIOD / SET_ALL_CAPACITY / DRAW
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

-- 每人籤數 = 非假日時段數（= 平日上班天數 × 2）
create or replace function public.period_ticket_count(p_period uuid) returns int
language sql stable security definer set search_path = public as $$
  select count(*)::int from public.slots where period_id = p_period and status <> 'holiday'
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

-- ── 自動稽核（doctors / periods / slots 的每一筆增修刪）────────────────────────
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
  if (new.draw_seed, new.drawn_at, new.drawn_by) is distinct from (old.draw_seed, old.drawn_at, old.drawn_by)
     and current_setting('app.in_draw', true) is distinct from 'on' then
    raise exception '抽籤欄位只能由抽籤功能寫入';
  end if;
  if new.status = 'published' and old.status <> 'published' and new.drawn_at is null then
    raise exception '尚未抽籤，不能公布結果';
  end if;
  -- 重新開放放籤（或退回草稿）：舊的抽籤結果作廢；種子仍保留在編輯紀錄的 DRAW 中
  if new.status in ('draft', 'open') and old.status in ('closed', 'published') and old.drawn_at is not null then
    delete from public.results where period_id = new.id;
    new.draw_seed := null;
    new.drawn_at  := null;
    new.drawn_by  := null;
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

-- 只能在 SQL Editor 執行：建立純管理帳號（不是醫師、不參加放籤）。已存在就只確保是管理員，不動密碼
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

-- ── 內部：某醫師某月份的籤（編輯紀錄用快照）──────────────────────────────────────
create or replace function public.bids_snapshot(p_period uuid, p_doctor uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('ticket', b.ticket_no, 'date', s.work_date, 'half', s.half, 'fixed', b.fixed)
                            order by b.ticket_no), '[]'::jsonb)
    from public.bids b join public.slots s on s.id = b.slot_id
   where b.period_id = p_period and b.doctor_id = p_doctor
$$;

-- ── 內部：重新編號。預排請假依日期先後用 1..k 號，其餘維持原本順序接在後面 ──────────
create or replace function public.renumber_bids(p_period uuid, p_doctor uuid) returns void
language sql security definer set search_path = public as $$
  update public.bids set ticket_no = ticket_no + 100000
   where period_id = p_period and doctor_id = p_doctor;
  update public.bids b set ticket_no = o.rn
    from (select b2.slot_id,
                 row_number() over (
                   order by b2.fixed desc,
                            case when b2.fixed then s.work_date end,
                            case when b2.fixed then s.half end,
                            b2.ticket_no)::int as rn
            from public.bids b2 join public.slots s on s.id = b2.slot_id
           where b2.period_id = p_period and b2.doctor_id = p_doctor) o
   where b.period_id = p_period and b.doctor_id = p_doctor and b.slot_id = o.slot_id;
$$;

-- ── RPC：管理員設定／取消預排請假（已知請假的醫師；可一次多個時段）────────────────
create or replace function public.set_fixed_leaves(
  p_period uuid, p_doctor uuid, p_slots uuid[], p_on boolean, p_note text default ''
) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_status text;
  v_drawn  timestamptz;
  v_name   text;
  v_old    jsonb;
  v_new    jsonb;
begin
  if not public.is_admin() then
    raise exception '只有管理員可以設定預排請假';
  end if;
  select status, drawn_at into v_status, v_drawn from public.periods where id = p_period for update;
  if v_status is null then
    raise exception '找不到此月份';
  end if;
  if v_drawn is not null then
    raise exception '此月份已抽籤：請先把狀態改回「開放放籤」（會作廢抽籤結果）再修改預排請假';
  end if;
  select name into v_name from public.doctors where id = p_doctor and is_doctor;
  if v_name is null then
    raise exception '找不到這位醫師';
  end if;
  if coalesce(array_length(p_slots, 1), 0) = 0 then
    raise exception '沒有選到任何時段';
  end if;
  if exists (
    select 1 from unnest(p_slots) as x
     where not exists (select 1 from public.slots s
                        where s.id = x and s.period_id = p_period and s.status <> 'holiday')
  ) then
    raise exception '時段不存在或是假日';
  end if;

  v_old := public.bids_snapshot(p_period, p_doctor);
  if p_on then
    -- 醫師原本自己放的籤 → 轉成預排
    update public.bids set fixed = true, note = coalesce(p_note, '')
     where period_id = p_period and doctor_id = p_doctor and slot_id = any(p_slots);
    insert into public.bids(period_id, doctor_id, slot_id, ticket_no, fixed, note)
    select p_period, p_doctor, t.x, 200000 + row_number() over ()::int, true, coalesce(p_note, '')
      from (select distinct x from unnest(p_slots) as x) t
     where not exists (select 1 from public.bids b where b.doctor_id = p_doctor and b.slot_id = t.x);
  else
    delete from public.bids
     where period_id = p_period and doctor_id = p_doctor and fixed and slot_id = any(p_slots);
  end if;
  perform public.renumber_bids(p_period, p_doctor);
  v_new := public.bids_snapshot(p_period, p_doctor);

  perform public.write_audit('FIXED_LEAVE', 'bids', p_doctor::text, p_period, v_old,
    jsonb_build_object(
      'doctor', v_name, 'on', p_on, 'note', coalesce(p_note, ''),
      'slots', (select jsonb_agg(jsonb_build_object('date', s.work_date, 'half', s.half) order by s.work_date, s.half)
                  from public.slots s where s.id = any(p_slots)),
      'tickets', v_new));
end $$;

-- ── RPC：醫師儲存自己的籤序（整份清單取代）─────────────────────────────────────
-- 預排請假占用 1..k 號；清單中第 i 個時段 = 第 k+i 號籤
create or replace function public.set_my_bids(p_period uuid, p_slots uuid[])
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_doc     uuid := public.my_doctor_id();
  v_status  text;
  v_n       int  := coalesce(array_length(p_slots, 1), 0);
  v_fixed   int;
  v_tickets int;
  v_old     jsonb;
  v_new     jsonb;
begin
  if v_doc is null then
    raise exception '您的帳號尚未連結到主治醫師名單（或已停用）';
  end if;
  if not (select is_doctor from public.doctors where id = v_doc) then
    raise exception '管理帳號不參加放籤';
  end if;

  -- 鎖住月份，避免與管理員「截止」同時發生
  select status into v_status from public.periods where id = p_period for share;
  if v_status is null then
    raise exception '找不到此月份';
  end if;
  if v_status <> 'open' then
    raise exception '此月份目前不開放放籤';
  end if;

  if (select count(distinct x) from unnest(p_slots) as x) <> v_n then
    raise exception '同一個時段不能放兩張籤';
  end if;

  if exists (select 1 from public.bids b
              where b.period_id = p_period and b.doctor_id = v_doc and b.fixed and b.slot_id = any(p_slots)) then
    raise exception '清單中有管理員預排的請假時段（已自動占用），請重新整理頁面後再試';
  end if;

  select count(*) into v_fixed from public.bids
   where period_id = p_period and doctor_id = v_doc and fixed;
  v_tickets := public.period_ticket_count(p_period);
  if v_fixed + v_n > v_tickets then
    raise exception '籤數超過上限（每人 % 張，其中 % 張已用於預排請假）', v_tickets, v_fixed;
  end if;

  if exists (
    select 1 from unnest(p_slots) as x
     where not exists (select 1 from public.slots s
                        where s.id = x and s.period_id = p_period and s.status = 'open')
  ) then
    raise exception '清單中有不開放放籤的時段，請重新整理頁面後再試';
  end if;

  v_old := public.bids_snapshot(p_period, v_doc);

  delete from public.bids where period_id = p_period and doctor_id = v_doc and not fixed;
  perform public.renumber_bids(p_period, v_doc);   -- 確保預排是 1..k
  insert into public.bids(period_id, doctor_id, slot_id, ticket_no)
  select p_period, v_doc, t.slot_id, v_fixed + t.ord::int
    from unnest(p_slots) with ordinality as t(slot_id, ord);

  v_new := public.bids_snapshot(p_period, v_doc);

  if v_old is distinct from v_new then
    perform public.write_audit('SET_BIDS', 'bids', v_doc::text, p_period, v_old, v_new);
  end if;
end $$;

-- ── RPC：管理員抽籤（需先「截止」；可重抽，每次產生新種子並記錄）────────────────
create or replace function public.run_draw(p_period uuid)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_status  text;
  v_seed    text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  v_summary jsonb;
begin
  if not public.is_admin() then
    raise exception '只有管理員可以抽籤';
  end if;
  select status into v_status from public.periods where id = p_period for update;
  if v_status is null then
    raise exception '找不到此月份';
  end if;
  if v_status <> 'closed' then
    raise exception '請先把月份狀態設為「已截止」再抽籤（已公布者請先改回已截止）';
  end if;

  delete from public.results where period_id = p_period;

  -- 預排請假排最前面且一定獲准；其餘依籤號，同號依種子
  insert into public.results(period_id, slot_id, doctor_id, ticket_no, tie_break, rank, won, by_lottery, fixed)
  select r.period_id, r.slot_id, r.doctor_id, r.ticket_no, r.tb, r.rnk,
         r.fixed or r.rnk <= r.capacity,
         -- 同號的一群人跨過上限線 → 這群人是靠抽籤決定
         (not r.fixed and r.grp_size > 1 and r.grp_min <= r.capacity and r.grp_max > r.capacity),
         r.fixed
    from (
      select q.*,
             count(*) over (partition by q.slot_id, q.fixed, q.ticket_no) as grp_size,
             min(q.rnk) over (partition by q.slot_id, q.fixed, q.ticket_no) as grp_min,
             max(q.rnk) over (partition by q.slot_id, q.fixed, q.ticket_no) as grp_max
        from (
          select b.period_id, b.slot_id, b.doctor_id, b.ticket_no, b.fixed, s.capacity,
                 md5(v_seed || ':' || b.slot_id::text || ':' || b.doctor_id::text) as tb,
                 row_number() over (
                   partition by b.slot_id
                   order by b.fixed desc,
                            b.ticket_no,
                            md5(v_seed || ':' || b.slot_id::text || ':' || b.doctor_id::text),
                            b.doctor_id
                 )::int as rnk
            from public.bids b
            join public.slots s on s.id = b.slot_id
           where b.period_id = p_period and (s.status = 'open' or (b.fixed and s.status <> 'holiday'))
        ) q
    ) r;

  -- 種子另記在下方 DRAW 紀錄，這裡不重複記逐筆修改
  perform set_config('app.in_draw', 'on', true);
  perform set_config('app.skip_row_audit', 'on', true);
  update public.periods
     set draw_seed = v_seed, drawn_at = now(), drawn_by = public.my_doctor_id()
   where id = p_period;
  perform set_config('app.skip_row_audit', 'off', true);
  perform set_config('app.in_draw', 'off', true);

  select jsonb_build_object(
           'seed', v_seed,
           'bids', count(*),
           'won', count(*) filter (where won),
           'lost', count(*) filter (where not won),
           'fixed', count(*) filter (where fixed),
           'decided_by_lottery', count(*) filter (where by_lottery))
    into v_summary
    from public.results where period_id = p_period;

  perform public.write_audit('DRAW', 'results', p_period::text, p_period, null, v_summary);
  return v_summary;
end $$;

-- ── Row Level Security ───────────────────────────────────────────────────────
alter table public.doctors   enable row level security;
alter table public.periods   enable row level security;
alter table public.slots     enable row level security;
alter table public.bids      enable row level security;
alter table public.results   enable row level security;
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

-- 放籤：公開。啟用中的醫師可看到非草稿月份所有人的籤（含姓名與籤號），據以決定自己的籤序；
-- 管理員看全部。寫入一律透過 set_my_bids，只能改自己的
create policy bids_select on public.bids for select to authenticated
  using (public.is_admin() or (
    public.my_doctor_id() is not null
    and exists (select 1 from public.periods p where p.id = period_id and p.status <> 'draft')));

-- 結果：公布後大家都看得到；管理員隨時可看
create policy results_select on public.results for select to authenticated
  using (public.is_admin() or exists (
    select 1 from public.periods p where p.id = period_id and p.status = 'published'));

-- 編輯紀錄：管理員看全部；醫師看自己做的
create policy audit_select on public.audit_log for select to authenticated
  using (public.is_admin() or actor_auth_id = auth.uid());

-- ── 權限 ─────────────────────────────────────────────────────────────────────
-- 新版 Supabase 專案不會自動開放資料表給 authenticated，這裡明確授權（實際能看／能改哪幾筆由上面的 RLS 決定）
revoke all on public.doctors, public.periods, public.slots, public.bids, public.results, public.audit_log, public.account_defaults from anon, authenticated;
grant usage on schema public to authenticated;
grant select on public.doctors, public.periods, public.slots, public.bids, public.results, public.audit_log to authenticated;
grant update, delete on public.doctors, public.periods to authenticated;   -- 只有管理員（RLS）
grant update on public.slots to authenticated;                             -- 只有管理員（RLS）
-- bids / results / audit_log / 新增醫師 / 建立月份 一律透過 RPC 函式寫入

-- 先全部收回（Supabase 預設會把 public schema 的函式開放給 anon / authenticated）
revoke execute on all functions in schema public from public, anon, authenticated;

-- 登入的醫師可以呼叫的（各函式內部再檢查是不是管理員）
grant execute on function public.my_doctor_id(), public.is_admin(), public.period_ticket_count(uuid),
  public.create_period(int, int, int), public.set_all_capacity(uuid, int),
  public.set_my_bids(uuid, uuid[]), public.run_draw(uuid),
  public.set_fixed_leaves(uuid, uuid, uuid[], boolean, text),
  public.admin_add_doctor(text, text, text), public.admin_set_password(uuid, text), public.admin_restore_default(uuid),
  public.change_my_password(text, text)
  to authenticated;
-- 其餘（write_audit、_set_password、seed_doctor、renumber_bids…）只給內部或 SQL Editor 使用

-- =============================================================================
-- 建立帳號：在 SQL Editor 執行（只有 SQL Editor 能呼叫 seed_admin / seed_doctor）
--   select public.seed_admin('vghuser', 'vghuser');                          -- 純管理帳號（第一次登入要改密碼）
--   select public.seed_doctor('姓名', '燈號', '預設密碼(麻專字號)');
--   select public.seed_doctor('姓名', '燈號', '預設密碼(麻專字號)', true);   -- 醫師同時是管理員
-- 已存在的燈號重跑只會更新姓名／管理員，不會重設密碼。
-- =============================================================================
