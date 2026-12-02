-- 新增「類型」欄位：league = 週賽、personal = 個人
-- 既有紀錄一律設為 personal（個人）。
-- 主鍵改為（日期, 類型），同一天可以同時有週賽與個人紀錄。

alter table public.sessions
  add column if not exists mode text not null default 'personal';

do $$
begin
  alter table public.sessions add constraint sessions_mode_check check (mode in ('league', 'personal'));
exception when duplicate_object then null;
end $$;

alter table public.sessions drop constraint if exists sessions_pkey;
alter table public.sessions add primary key (date, mode);
