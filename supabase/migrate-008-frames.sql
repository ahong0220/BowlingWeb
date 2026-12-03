-- 008：每局 10 格紀錄
-- frames 格式：{ "選手": [ 第1局, 第2局, ... ] }，每一局是 null（沒有 10 格紀錄）
-- 或 { "r": [每一球倒瓶數...], "s": [開花的那一球在 r 裡的位置...] }
alter table public.sessions
  add column if not exists frames jsonb not null default '{}'::jsonb;

do $$
begin
  alter table public.sessions add constraint sessions_frames_check check (jsonb_typeof(frames) = 'object');
exception when duplicate_object then null;
end $$;
