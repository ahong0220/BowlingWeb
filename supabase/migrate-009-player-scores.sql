-- 群組：各管理員分別輸入自己的分數
-- 新增一個資料庫函式，只更新「一位選手」的分數／10 格／加分，
-- 多人同時儲存也不會互相覆蓋。在 Supabase 後台 → SQL Editor 貼上執行一次即可。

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
