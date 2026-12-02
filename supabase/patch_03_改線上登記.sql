-- 修正 3：抽籤 → 線上登記請假
-- 在 Supabase → SQL Editor 執行一次。schema.sql 已同步修改，新專案不需要另外執行。
--
-- 做了什麼：
--   * 新增 leaves（請假登記）資料表與登記／取消／代為登記／備註的函式。
--   * 舊資料轉入 leaves：
--       - 管理員預排請假（bids.fixed）→ 管理員代為登記（備註保留）
--       - 已抽籤獲准的籤（results.won）→ 本人登記
--       - 其餘還沒抽籤的籤 → 不轉（抽籤機制取消）
--   * 月份狀態「已公布結果」→「已截止」；移除抽籤欄位與抽籤函式。
--   * 舊的 bids / results 不刪，改名為 old_bids_lottery / old_results_lottery 留存（網頁讀不到）；
--     確認不需要後可自行執行：drop table public.old_bids_lottery, public.old_results_lottery;
-- 整份包在一個交易中：中途有錯會全部還原，不會改到一半。
-- 不需要先跑 patch_01（已包含在內）。patch_02（還原預設密碼）在這份之前或之後執行都可以。

begin;

-- ── 1. 新資料表 ──────────────────────────────────────────────────────────────
create table if not exists public.leaves (
  period_id   uuid not null references public.periods(id) on delete cascade,
  slot_id     uuid not null references public.slots(id) on delete cascade,
  doctor_id   uuid not null references public.doctors(id) on delete cascade,
  by_admin    boolean not null default false,
  note        text not null default '' check (length(note) <= 200),
  created_at  timestamptz not null default now(),
  created_by  uuid references public.doctors(id) on delete set null,
  primary key (doctor_id, slot_id)
);
create index if not exists leaves_period_idx on public.leaves(period_id);
create index if not exists leaves_slot_idx on public.leaves(slot_id);

-- ── 2. 舊資料轉入 ─────────────────────────────────────────────────────────────
insert into public.leaves(period_id, slot_id, doctor_id, by_admin, note, created_at)
select b.period_id, b.slot_id, b.doctor_id, true, left(b.note, 200), b.created_at
  from public.bids b join public.slots s on s.id = b.slot_id
 where b.fixed and s.status <> 'holiday'
on conflict (doctor_id, slot_id) do nothing;

insert into public.leaves(period_id, slot_id, doctor_id, by_admin, note, created_at)
select r.period_id, r.slot_id, r.doctor_id, false, '', coalesce(p.drawn_at, now())
  from public.results r join public.periods p on p.id = r.period_id
 where r.won and not r.fixed
on conflict (doctor_id, slot_id) do nothing;

-- ── 3. 月份：取消抽籤狀態與欄位 ──────────────────────────────────────────────────
drop trigger if exists periods_guard on public.periods;
select set_config('app.skip_row_audit', 'on', true);
update public.periods set status = 'closed' where status = 'published';
select set_config('app.skip_row_audit', 'off', true);
alter table public.periods drop constraint if exists periods_status_check;
alter table public.periods add constraint periods_status_check check (status in ('draft', 'open', 'closed'));
alter table public.periods drop column if exists draw_seed, drop column if exists drawn_at, drop column if exists drawn_by;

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

-- ── 4. 移除抽籤函式；舊資料表改名留存 ───────────────────────────────────────────
drop function if exists public.run_draw(uuid);
drop function if exists public.set_my_bids(uuid, uuid[]);
drop function if exists public.set_fixed_leaves(uuid, uuid, uuid[], boolean, text);
drop function if exists public.renumber_bids(uuid, uuid);
drop function if exists public.bids_snapshot(uuid, uuid);
drop function if exists public.period_ticket_count(uuid);
alter table public.bids rename to old_bids_lottery;
alter table public.results rename to old_results_lottery;
revoke all on public.old_bids_lottery, public.old_results_lottery from anon, authenticated;

-- ── 5. 新函式（與 schema.sql 相同）──────────────────────────────────────────────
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

-- ── 6. 權限 ─────────────────────────────────────────────────────────────────
alter table public.leaves enable row level security;
drop policy if exists leaves_select on public.leaves;
create policy leaves_select on public.leaves for select to authenticated
  using (public.is_admin() or doctor_id = public.my_doctor_id());
-- 資料表授權（含 patch_01 的內容：新版 Supabase 專案不會自動開放資料表；跑過 patch_01 再跑一次也沒關係）
revoke all on public.doctors, public.periods, public.slots, public.leaves, public.audit_log from anon, authenticated;
grant usage on schema public to authenticated;
grant select on public.doctors, public.periods, public.slots, public.leaves, public.audit_log to authenticated;
grant update, delete on public.doctors, public.periods to authenticated;   -- 實際只有管理員能改（RLS）
grant update on public.slots to authenticated;                             -- 實際只有管理員能改（RLS）

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function public.my_doctor_id(), public.is_admin(),
  public.create_period(int, int, int), public.set_all_capacity(uuid, int),
  public.period_leaves(uuid), public.register_my_leaves(uuid, uuid[], text),
  public.cancel_my_leaves(uuid, uuid[]), public.set_leave_note(uuid, uuid, text),
  public.admin_set_leaves(uuid, uuid, uuid[], boolean, text),
  public.admin_add_doctor(text, text, text), public.admin_set_password(uuid, text),
  public.change_my_password(text, text)
  to authenticated;
-- 「還原預設密碼」是 patch_02 加的：有跑過才授權（沒跑過的話，之後再跑 patch_02 即可，順序不拘）
do $$
begin
  if to_regprocedure('public.admin_restore_default(uuid)') is not null then
    grant execute on function public.admin_restore_default(uuid) to authenticated;
  end if;
end $$;

select public.write_audit('MIGRATE', null, null, null, null,
  jsonb_build_object('patch', 'patch_03_改線上登記', 'leaves', (select count(*) from public.leaves)));

commit;

-- 結果：轉入了幾筆請假
select count(*) filter (where by_admin) as 管理員代為登記, count(*) filter (where not by_admin) as 本人登記 from public.leaves;
