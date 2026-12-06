-- 一天可以有多筆紀錄
-- 原本每筆紀錄以「日期＋類型」為唯一鍵（同一天同類型只能一筆），
-- 改為每筆紀錄有自己的編號 id，同一天可以有多筆週賽或練習。
-- 在 Supabase 後台 → SQL Editor 貼上執行一次即可（需先執行過 migrate-009、migrate-010）。

alter table public.sessions add column if not exists id uuid not null default gen_random_uuid();
alter table public.sessions add column if not exists created_at timestamptz not null default now();

-- 主鍵由 (date, mode) 改為 id
alter table public.sessions drop constraint if exists sessions_pkey;
alter table public.sessions add primary key (id);
create index if not exists sessions_date_idx on public.sessions (date desc, created_at desc);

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
