// Supabase 連線設定
// 到 Supabase 後台 → Project Settings → API（或 Data API）複製：
//   Project URL          → SUPABASE_URL
//   anon / publishable key → SUPABASE_ANON_KEY
// 這把 key 本來就是公開給瀏覽器用的（權限由資料庫 RLS 控管），可以放在網頁裡。
// ⚠ 絕對不要把 service_role / secret key 放進來。
export const SUPABASE_URL = 'https://dkgbhvkwfhonrgsknjyq.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable__r8Dn9WO3X5hVKySIJYAcw_9XxKjQ5e';

// 燈號登入用的內部帳號網域（不會寄信）。要和 supabase/schema.sql 的 login_email() 一致，不用改。
export const LOGIN_EMAIL_DOMAIN = 'anes-leave.local';
