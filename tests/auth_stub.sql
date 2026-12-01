-- 測試用：模擬 Supabase 的角色、auth schema（只含 schema.sql 用到的欄位）與預設權限
create role anon nologin;
create role authenticated nologin;
create schema extensions;
create extension pgcrypto with schema extensions;
create schema auth;
create table auth.users (
  instance_id uuid, id uuid primary key, aud text, role text, email text unique,
  encrypted_password text, email_confirmed_at timestamptz,
  raw_app_meta_data jsonb, raw_user_meta_data jsonb,
  created_at timestamptz, updated_at timestamptz,
  confirmation_token text, email_change text, email_change_token_new text, recovery_token text
);
create table auth.identities (
  id uuid primary key default gen_random_uuid(),
  provider_id text not null, user_id uuid not null references auth.users(id) on delete cascade,
  identity_data jsonb not null, provider text not null,
  last_sign_in_at timestamptz, created_at timestamptz, updated_at timestamptz,
  unique (provider_id, provider)
);
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema public, auth to anon, authenticated;
grant execute on function auth.uid() to anon, authenticated;
-- 模擬最嚴格的情況（新版 Supabase 專案）：資料表不會自動開放給 anon / authenticated，
-- 但函式在 PostgreSQL 預設可被 PUBLIC 執行 → schema.sql 必須自己 grant / revoke 才能通過測試
-- （舊版專案會自動開放全部；schema.sql 一開始就 revoke 再 grant，兩種情況結果相同）
alter default privileges in schema public grant execute on functions to anon, authenticated;
