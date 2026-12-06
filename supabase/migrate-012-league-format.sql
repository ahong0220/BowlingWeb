-- 競賽賽制：記錄每場競賽的人數與賽制
-- format = { "size": 競賽人數, "type": "ladder5"（五人階梯賽）或 "", "seeds": [排名一, …, 排名五] }
-- 在 Supabase 後台 → SQL Editor 貼上執行一次即可。

alter table public.sessions add column if not exists format jsonb not null default '{}'::jsonb;
alter table public.sessions drop constraint if exists sessions_format_object;
alter table public.sessions add constraint sessions_format_object check (jsonb_typeof(format) = 'object');
