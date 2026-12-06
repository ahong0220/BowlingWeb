-- 保齡球分數統計：Supabase 資料庫建置
-- 在 Supabase 後台 → SQL Editor 貼上整份執行一次即可。

-- 每筆打球紀錄：一天可以有多筆（週賽／練習各自可多筆），scores 格式與 data.json 相同 { "選手": [分數或 null, ...] }
-- mode：league = 週賽、personal = 個人；同一天可同時有兩種紀錄
create table if not exists public.sessions (
  id         uuid not null default gen_random_uuid() primary key,  -- 每筆紀錄的編號（一天可以有多筆，見 migrate-011）
  date       date not null,
  mode       text not null default 'personal' check (mode in ('league', 'personal')),
  note       text not null default '',
  scores     jsonb not null default '{}'::jsonb check (jsonb_typeof(scores) = 'object'),
  bonus      jsonb not null default '{}'::jsonb check (jsonb_typeof(bonus) = 'object'),  -- 週賽加分 { "選手": 加分 }
  videos     jsonb not null default '[]'::jsonb check (jsonb_typeof(videos) = 'array'),   -- 每局影片連結 [第1局網址, 第2局網址, ...]
  images     jsonb not null default '[]'::jsonb check (jsonb_typeof(images) = 'array'),   -- 每局圖片網址（存在 Storage 的 photos）
  frames     jsonb not null default '{}'::jsonb check (jsonb_typeof(frames) = 'object'), -- 每局 10 格紀錄（見 migrate-008-frames.sql）
  is_open    boolean not null default false,
  format     jsonb not null default '{}'::jsonb check (jsonb_typeof(format) = 'object'),  -- 競賽人數與賽制（見 migrate-012-league-format.sql）  -- 群組是否還在進行中（見 migrate-010-group-open.sql）
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists sessions_date_idx on public.sessions (date desc, created_at desc);

-- 編輯者名單：只有列在這裡的登入帳號可以新增／修改／刪除
create table if not exists public.editors (
  user_id uuid primary key references auth.users (id) on delete cascade
);

create or replace function public.is_editor()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.editors where user_id = auth.uid());
$$;

alter table public.sessions enable row level security;
alter table public.editors  enable row level security;

-- 開放網頁存取資料表（新專案預設不開放）；實際能做什麼仍由下方的 policy 控管
grant usage on schema public to anon, authenticated;
grant select on public.sessions to anon, authenticated;
grant insert, update, delete on public.sessions to authenticated;
grant select on public.editors to authenticated;
grant execute on function public.is_editor() to authenticated;

drop policy if exists "任何人可讀" on public.sessions;
drop policy if exists "編輯者可新增" on public.sessions;
drop policy if exists "編輯者可修改" on public.sessions;
drop policy if exists "編輯者可刪除" on public.sessions;
create policy "任何人可讀"   on public.sessions for select to anon, authenticated using (true);
create policy "編輯者可新增" on public.sessions for insert to authenticated with check (public.is_editor());
create policy "編輯者可修改" on public.sessions for update to authenticated using (public.is_editor()) with check (public.is_editor());
create policy "編輯者可刪除" on public.sessions for delete to authenticated using (public.is_editor());

drop policy if exists "可查看自己是否為編輯者" on public.editors;
create policy "可查看自己是否為編輯者" on public.editors for select to authenticated using (user_id = auth.uid());

-- 自動更新 updated_at
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;
drop trigger if exists sessions_touch on public.sessions;
create trigger sessions_touch before update on public.sessions
  for each row execute function public.touch_updated_at();

-- 即時更新：有人改資料時，開著網頁的人會自動看到
do $$
begin
  alter publication supabase_realtime add table public.sessions;
exception when duplicate_object then null;
end $$;

-- 每局圖片的存放空間（見 migrate-005-images.sql）
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('photos', 'photos', true, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;
drop policy if exists "編輯者可上傳圖片" on storage.objects;
drop policy if exists "編輯者可修改圖片" on storage.objects;
drop policy if exists "編輯者可刪除圖片" on storage.objects;
drop policy if exists "編輯者可列出圖片" on storage.objects;
create policy "編輯者可上傳圖片" on storage.objects for insert to authenticated
  with check (bucket_id = 'photos' and public.is_editor());
create policy "編輯者可修改圖片" on storage.objects for update to authenticated
  using (bucket_id = 'photos' and public.is_editor()) with check (bucket_id = 'photos' and public.is_editor());
create policy "編輯者可刪除圖片" on storage.objects for delete to authenticated
  using (bucket_id = 'photos' and public.is_editor());
-- 刪除檔案也需要 select 權限（見 migrate-007-photo-cleanup.sql）
create policy "編輯者可列出圖片" on storage.objects for select to authenticated
  using (bucket_id = 'photos' and public.is_editor());

-- 地點清單（見 migrate-006-places.sql）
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

-- 群組：只更新一位選手的分數（見 migrate-009-player-scores.sql）
create or replace function public.set_player_scores(
  p_date   date,
  p_mode   text,
  p_name   text,
  p_scores jsonb,   -- [分數或 null, ...]；null = 移除這位選手
  p_frames jsonb,   -- [10 格紀錄或 null, ...]；null = 沒有 10 格紀錄
  p_bonus  int      -- 週賽加分；null 或 0 = 沒有加分
)
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  if not public.is_editor() then
    raise exception '沒有編輯權限';
  end if;
  if coalesce(trim(p_name), '') = '' then
    raise exception '選手姓名不能空白';
  end if;
  update public.sessions set
    scores = case when p_scores is null then scores - p_name
                  else scores || jsonb_build_object(p_name, p_scores) end,
    frames = case when p_frames is null then frames - p_name
                  else frames || jsonb_build_object(p_name, p_frames) end,
    bonus  = case when p_bonus is null or p_bonus = 0 or mode <> 'league' then bonus - p_name
                  else bonus || jsonb_build_object(p_name, p_bonus) end
  where date = p_date and mode = p_mode;
  if not found then
    raise exception '找不到這個群組，可能已被刪除';
  end if;
end $$;

grant execute on function public.set_player_scores(date, text, text, jsonb, jsonb, int) to authenticated;

-- 只更新某一筆紀錄中「一位選手」的分數（以 id 指定紀錄）
create or replace function public.set_session_player(
  p_id     uuid,
  p_name   text,
  p_scores jsonb,   -- [分數或 null, ...]；null = 移除這位選手
  p_frames jsonb,   -- [10 格紀錄或 null, ...]；null = 沒有 10 格紀錄
  p_bonus  int      -- 週賽加分；null 或 0 = 沒有加分
)
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  if not public.is_editor() then
    raise exception '沒有編輯權限';
  end if;
  if coalesce(trim(p_name), '') = '' then
    raise exception '選手姓名不能空白';
  end if;
  update public.sessions set
    scores = case when p_scores is null then scores - p_name
                  else scores || jsonb_build_object(p_name, p_scores) end,
    frames = case when p_frames is null then frames - p_name
                  else frames || jsonb_build_object(p_name, p_frames) end,
    bonus  = case when p_bonus is null or p_bonus = 0 or mode <> 'league' then bonus - p_name
                  else bonus || jsonb_build_object(p_name, p_bonus) end
  where id = p_id;
  if not found then
    raise exception '找不到這筆紀錄，可能已被刪除';
  end if;
end $$;

grant execute on function public.set_session_player(uuid, text, jsonb, jsonb, int) to authenticated;
