-- 修正 1：登入後出現「permission denied for table doctors」
-- 原因：新版 Supabase 專案不會自動把資料表開放給登入的使用者（authenticated）。
-- 在 SQL Editor 執行這份即可（不會動到任何資料）；schema.sql 已同步修正，新專案不需要另外執行。

revoke all on public.doctors, public.periods, public.slots, public.bids, public.results, public.audit_log from anon, authenticated;
grant usage on schema public to authenticated;
grant select on public.doctors, public.periods, public.slots, public.bids, public.results, public.audit_log to authenticated;
grant update, delete on public.doctors, public.periods to authenticated;   -- 實際只有管理員能改（RLS）
grant update on public.slots to authenticated;                             -- 實際只有管理員能改（RLS）
