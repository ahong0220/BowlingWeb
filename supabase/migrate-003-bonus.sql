-- 週賽加分：bonus 格式 { "選手": 加分 }，週賽分數 = 實際分數 + 加分
alter table public.sessions
  add column if not exists bonus jsonb not null default '{}'::jsonb;

do $$
begin
  alter table public.sessions add constraint sessions_bonus_check check (jsonb_typeof(bonus) = 'object');
exception when duplicate_object then null;
end $$;
