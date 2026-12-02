-- 每局圖片：images 為陣列，第 i 個元素是第 i+1 局的圖片網址（沒有則為 null）
alter table public.sessions
  add column if not exists images jsonb not null default '[]'::jsonb;

do $$
begin
  alter table public.sessions add constraint sessions_images_check check (jsonb_typeof(images) = 'array');
exception when duplicate_object then null;
end $$;

-- 圖片存放空間 photos：公開可看，單檔上限 5MB，只接受圖片
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('photos', 'photos', true, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

-- 只有管理員可以上傳／修改／刪除圖片
drop policy if exists "編輯者可上傳圖片" on storage.objects;
drop policy if exists "編輯者可修改圖片" on storage.objects;
drop policy if exists "編輯者可刪除圖片" on storage.objects;
create policy "編輯者可上傳圖片" on storage.objects for insert to authenticated
  with check (bucket_id = 'photos' and public.is_editor());
create policy "編輯者可修改圖片" on storage.objects for update to authenticated
  using (bucket_id = 'photos' and public.is_editor()) with check (bucket_id = 'photos' and public.is_editor());
create policy "編輯者可刪除圖片" on storage.objects for delete to authenticated
  using (bucket_id = 'photos' and public.is_editor());
