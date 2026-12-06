-- 群組：記錄是否還在「進行中」
-- is_open = true 的紀錄會顯示在網頁上方的「進行中的群組」，按「完成」後改為 false。
-- 在 Supabase 後台 → SQL Editor 貼上執行一次即可。

alter table public.sessions add column if not exists is_open boolean not null default false;

-- 已經建立、但還沒有人輸入分數的群組，維持進行中
update public.sessions set is_open = true where scores = '{}'::jsonb;
