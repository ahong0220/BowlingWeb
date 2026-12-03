-- 007：讓網站可以真正刪除 Storage 裡的圖片
-- Supabase 刪除檔案時除了 delete 權限，也需要能「讀取檔案清單」(select) 的權限；
-- 沒有這條規則時，網頁按刪除不會出錯，但檔案其實還留在 photos 裡。
-- 只開放給編輯者（管理員）；一般訪客仍然只能透過公開網址看圖片。

drop policy if exists "編輯者可列出圖片" on storage.objects;
create policy "編輯者可列出圖片" on storage.objects for select to authenticated
  using (bucket_id = 'photos' and public.is_editor());
