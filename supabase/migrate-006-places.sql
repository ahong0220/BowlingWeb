-- 地點清單：編輯視窗的地點下拉選單從這裡讀取，可在「選手／地點管理」新增、改名、刪除
create table if not exists public.places (
  name       text primary key check (length(trim(name)) > 0),
  created_at timestamptz not null default now()
);

alter table public.places enable row level security;
grant select on public.places to anon, authenticated;
grant insert, update, delete on public.places to authenticated;

drop policy if exists "任何人可讀地點" on public.places;
drop policy if exists "編輯者可新增地點" on public.places;
drop policy if exists "編輯者可修改地點" on public.places;
drop policy if exists "編輯者可刪除地點" on public.places;
create policy "任何人可讀地點"   on public.places for select to anon, authenticated using (true);
create policy "編輯者可新增地點" on public.places for insert to authenticated with check (public.is_editor());
create policy "編輯者可修改地點" on public.places for update to authenticated using (public.is_editor()) with check (public.is_editor());
create policy "編輯者可刪除地點" on public.places for delete to authenticated using (public.is_editor());

-- 把現有紀錄用過的地點先放進清單
insert into public.places (name)
select distinct trim(note) from public.sessions where trim(note) <> ''
on conflict (name) do nothing;

-- 即時更新
do $$
begin
  alter publication supabase_realtime add table public.places;
exception when duplicate_object then null;
end $$;
