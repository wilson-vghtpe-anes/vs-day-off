-- 修正 2：管理員「還原預設密碼」功能
-- 在 Supabase → SQL Editor 執行一次（不會刪除資料）。schema.sql 已同步修正，新專案不需要另外執行。
-- 只存預設密碼的 bcrypt 雜湊，不存原文；網頁上任何角色都讀不到這張表。

create table if not exists public.account_defaults (
  doctor_id     uuid primary key references public.doctors(id) on delete cascade,
  default_hash  text not null,
  updated_at    timestamptz not null default now()
);
alter table public.account_defaults enable row level security;
revoke all on public.account_defaults from anon, authenticated;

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

revoke execute on function public._set_password(uuid, text, boolean), public.admin_restore_default(uuid) from public, anon, authenticated;
grant execute on function public.admin_restore_default(uuid) to authenticated;

-- 補記既有帳號的預設密碼：還沒改過密碼的帳號，目前的密碼就是預設密碼
insert into public.account_defaults(doctor_id, default_hash)
select d.id, u.encrypted_password
  from public.doctors d join auth.users u on u.id = d.auth_user_id
 where d.must_change_password
on conflict (doctor_id) do nothing;

-- 結果：有幾個帳號可以一鍵還原（已經改過密碼的帳號不在內，需要時用「重設密碼」手動設定一次即可）
select count(*) as 可還原帳號數 from public.account_defaults;
