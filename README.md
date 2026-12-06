# 🎳 Strike Board

保齡球分數統計網站。

純靜態網頁（HTML + CSS + JavaScript，無需建置），記錄每次打保齡球時多名選手、多局的分數，並自動計算：

- 每位選手的生涯均分、局數、最高分、單日最高總分、200+／250+ 局數（表頭可點擊排序）
- 每月獨立區塊：該月每位選手的月均分、較前次進步／退步（與該選手上一個有打球的月份比較）、本月進步最多、月總分、局數、單日最高總分、最高分、全倒率／補中率／開花率等
- 每月的「本月打球紀錄」：點開先列出當月每次打球的日期、地點、人數、局數，再點某一天才顯示當天每人每局分數、總分、均分、各局均分
- 個人頁面：點選手名字，查看生涯數據、每月均分變化、每次打球紀錄與當日名次（網址 `#p=姓名` 可直接分享）
- 一天可以有多筆紀錄（例如同一天兩場競賽或在不同地點練習；需執行 `supabase/migrate-011-multi-sessions.sql`）
- 競賽賽制：新增競賽時先選人數；5 人使用「五人階梯賽」（共 6 局：G1、G2、G4、G5 為第 1、2 位捉對＋第 3–5 位三人組，G3、G6 第 1、5 位輪空＋第 2–4 位三人組；每局依勝負換位置；比加分後分數，同分時進行一球加賽，仍同分再加賽一球直到分出勝負），排名一～五預設為上一次五人競賽結束的排名（第一次以 2026-12-01 的均分排名），每日紀錄會顯示賽程表與最終排名（需執行 `supabase/migrate-012-league-format.sql`）
- 群組：新增紀錄時可選「建立群組」，先建立空白的日期／類型／地點，之後每位管理員在「進行中的群組」按「輸入我的分數」各自輸入分數與 10 格（只更新自己那一列，多人同時儲存不會互相覆蓋；需執行 `supabase/migrate-009-player-scores.sql`）。在「編輯全部／完成」按「完成」後群組結束，需執行 `supabase/migrate-010-group-open.sql`
- 選手管理：修改選手姓名，所有日期的紀錄一起更新（改成已存在的名稱會合併兩人紀錄）

## 模式

每天的紀錄分為「競賽」或「練習」兩種類型（同一天可同時有兩種）。網站上方可切換「競賽／練習／全部」，所有統計只計算目前模式的紀錄；網址加上 `?mode=league`、`?mode=personal` 或 `?mode=all` 可直接指定模式。

競賽可為每位選手設定「加分」，只用於該場競賽的排名：加分後總分 = 實際總分 + 加分 × 局數。同分時依序比較最高一局、第二高一局……（皆含加分），全部相同才並列。生涯、每月、均分、最高分等統計一律使用實際分數。新增競賽紀錄時會自動帶入該選手上一次競賽的加分。

## 架構

- 網頁：GitHub Pages 上的純靜態檔案（`index.html`、`style.css`、`app.js`）。
- 資料庫：[Supabase](https://supabase.com)（免費方案）。`config.js` 填入 Project URL 與 Publishable key。
  - 任何人都能讀取；只有登入且列在 `editors` 表中的帳號能新增／修改／刪除（Row Level Security）。
  - 有人修改資料時，開著網頁的人會即時更新。
- 備份：若讀不到資料庫，網頁會改顯示 `data.json`（唯讀）。請定期用「匯出備份」下載並更新 `data.json`。
- `.github/workflows/keepalive.yml`：每 3 天讀一次資料庫，避免免費方案閒置 7 天被暫停。

## 使用方式

1. 點右上的「管理員登入」，用 Supabase 中建立的帳號登入。
2. 按「＋ 新增紀錄」輸入分數，按儲存後立即寫入資料庫，所有人都看得到。

## 建置 Supabase（只需一次）

1. 在 Supabase 建立專案。
2. SQL Editor 執行 `supabase/schema.sql`（建立資料表與權限），再執行 `supabase/seed.sql`（匯入既有資料）。
   （2026-12 以前建立的資料庫，依序執行 `supabase/migrate-002-mode.sql`、`supabase/migrate-003-bonus.sql`。）
3. Authentication → Sign In / Providers：關閉「Allow new users to sign up」。
4. Authentication → Users → Add user：建立管理員帳號（勾選 Auto Confirm）。
5. SQL Editor 執行，把該帳號加入編輯者名單：
   ```sql
   insert into public.editors (user_id)
   select id from auth.users where email = '你的 email';
   ```
6. Project Settings → API Keys：把 Project URL 與 Publishable key 填進 `config.js`。

## 資料格式（data.json）

```json
{
  "sessions": [
    {
      "date": "2026-11-29",
      "note": "地點或備註",
      "scores": {
        "選手A": [168, 182, 175],
        "選手B": [145, null, 160]
      }
    }
  ]
}
```

`null` 代表該局沒打，不列入均分計算。

## 本機預覽

直接雙擊 `index.html` 無法讀取 `data.json`（瀏覽器限制），請用簡易伺服器：

```bash
python -m http.server 8000
# 開啟 http://localhost:8000
```
