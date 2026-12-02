-- 每局影片連結：videos 為陣列，第 i 個元素是第 i+1 局的網址（沒有則為 null）
alter table public.sessions
  add column if not exists videos jsonb not null default '[]'::jsonb;

do $$
begin
  alter table public.sessions add constraint sessions_videos_check check (jsonb_typeof(videos) = 'array');
exception when duplicate_object then null;
end $$;
