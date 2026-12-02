// Supabase 連線設定（這兩個值本來就是公開的，可以放在網頁裡；
// 資料的寫入權限由資料庫的 Row Level Security 控管）
window.BOWLING_CONFIG = {
  supabaseUrl: "https://lhkijbjkfieynidwnpsh.supabase.co",   // 例如 https://xxxxxxxx.supabase.co
  supabaseKey: "sb_publishable_hA2McoLVKv_ndEJiRqtaog_PxCGCa8G",   // Publishable key（sb_publishable_...）或 anon key
};
