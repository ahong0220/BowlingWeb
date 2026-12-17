"use strict";

let allSessions = [];             // 所有紀錄 [{ date, mode, note, scores: { 選手: [分數|null, ...] } }]
let data = { sessions: [] };      // 目前模式篩選後的紀錄（畫面統計都用這個）

// 模式：league = 競賽、personal = 練習、all = 全部
const MODES = { league: "競賽", personal: "練習", all: "全部" };
const urlMode = new URLSearchParams(location.search).get("mode");
let viewMode = MODES[urlMode] ? urlMode : (MODES[localStorage.getItem("bowling-mode")] ? localStorage.getItem("bowling-mode") : "all");
// 每筆紀錄的識別：資料庫有 id（migrate-011 之後）就用 id，否則用「日期|類型」
const keyOf = (s) => s.id || `${s.date}|${s.mode}`;
let hasIds = false;   // 資料庫是否已支援一天多筆紀錄（sessions 有 id 欄位）
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (+c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (+c / 4)))).toString(16)));
// 有任何一位選手打了至少一局（空的群組不算進統計）
const hasScores = (s) => Object.values(s.scores).some((a) => (a || []).some((v) => typeof v === "number"));
let sortKey = "avg", sortDir = -1, sortMode = "";
let editingSession = null;   // 正在完整編輯的那筆紀錄（新增時為 null）

// Supabase：有設定 config.js 就從資料庫讀寫；沒有或連不上時改讀 data.json（唯讀）
const CFG = window.BOWLING_CONFIG || {};
const sb = CFG.supabaseUrl && CFG.supabaseKey && window.supabase
  ? window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, {
      // 不使用瀏覽器的跨分頁鎖：手機重新整理時，舊頁面還沒放開鎖，新頁面讀登入狀態會卡好幾秒
      auth: { lock: async (_name, _timeout, fn) => await fn() },
    })
  : null;
let user = null;      // 目前登入的帳號
let isEditor = false; // 是否在編輯者名單中
let online = false;   // 目前資料是否來自 Supabase
document.body.classList.add("view-mode");

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (n, d = 1) => (n == null || isNaN(n) ? "—" : n.toFixed(d));
const sum = (a) => a.reduce((x, y) => x + y, 0);
const plink = (n) => `<a class="plink" href="#p=${encodeURIComponent(n)}">${esc(n)}</a>`;
const medal = (i) => `<span class="rk ${i < 3 ? "rk" + (i + 1) : ""}">${i + 1}</span>`;
// 均分長條寬度：以 100 分為底，最高者為 100%
const barW = (v, max) => `${Math.max(6, Math.min(100, ((v - 100) / Math.max(1, max - 100)) * 100)).toFixed(1)}%`;
const monthLabel = (m) => `${m.slice(0, 4)} 年 ${+m.slice(5)} 月`;
const safeUrl = (u) => {
  try { const x = new URL(String(u).trim()); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; }
};
const valid = (arr) => (arr || []).filter((v) => typeof v === "number" && !isNaN(v));

/* ---------- 資料載入 / 寫入 ---------- */
async function load() {
  if (sb) {
    // 官方建議：不要在 onAuthStateChange 回呼裡直接 await 其他 Supabase 呼叫
    sb.auth.onAuthStateChange((_event, session) => { setTimeout(() => setUser(session?.user ?? null), 0); });
    // 重新整理時，讀取登入狀態偶爾會卡住或出錯（例如同時開了好幾個分頁）；
    // 不讓它擋住資料載入，登入狀態之後會由 onAuthStateChange 再補上。
    // 讀登入狀態與讀資料同時進行，資料一到就先顯示
    const authP = (async () => {
      let session = null;
      try { ({ data: { session } } = await withTimeout(sb.auth.getSession(), 6000)); }
      catch (e) { console.error("讀取登入狀態失敗", e); }
      await setUser(session?.user ?? null);
    })();
    await fetchRemote();
    routeHash();
    hideLoader();
    startLive();
    await authP;
  } else {
    await loadBackup();
    routeHash();
    hideLoader();
  }
}
// 超過時間就放棄等待（避免某個請求卡住整個頁面）
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("逾時")), ms))]);
}
function hideLoader() {
  const el = $("#pageLoader");
  if (!el || el.classList.contains("done")) return;
  el.classList.add("done");
  setTimeout(() => el.remove(), 400);
}

/* ---------- 即時更新 ----------
   手機切到背景、螢幕關閉或網路切換時，即時連線常會默默斷掉，
   所以除了 Realtime 之外，回到頁面／恢復網路時都重新讀取，並在連線中斷時自動重連。 */
let liveCh = null, liveRetry = null, refreshTimer = null;
function scheduleRefresh(delay = 300) {   // 合併短時間內的多次通知，只讀一次
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => fetchRemote(), delay);
}
function startLive() {
  clearTimeout(liveRetry);
  if (liveCh) { sb.removeChannel(liveCh); liveCh = null; }
  const ch = sb.channel("sessions-changes-" + Date.now().toString(36));
  liveCh = ch;
  ch.on("postgres_changes", { event: "*", schema: "public", table: "sessions" }, () => scheduleRefresh())
    .on("postgres_changes", { event: "*", schema: "public", table: "places" }, () => scheduleRefresh())
    .subscribe((status) => {
      if (ch !== liveCh) return;
      $("#liveDot").hidden = status !== "SUBSCRIBED";
      if (status === "SUBSCRIBED") scheduleRefresh(0);   // 重新連上時補抓斷線期間的變更
      else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        liveRetry = setTimeout(startLive, 5000);
      }
    });
}
function resumeLive() {
  if (!sb || document.hidden) return;
  scheduleRefresh(0);
  if (!liveCh || liveCh.state !== "joined") startLive();
}
document.addEventListener("visibilitychange", resumeLive);
window.addEventListener("focus", resumeLive);
window.addEventListener("online", resumeLive);
window.addEventListener("pageshow", (e) => { if (e.persisted) resumeLive(); });
// 保險：頁面開著時每 60 秒檢查一次
setInterval(() => { if (sb && !document.hidden) fetchRemote(); }, 60000);

let fetchSeq = 0, sweptOnce = false, lastSig = "";
async function fetchRemote() {
  const seq = ++fetchSeq;
  let rows, error;
  try { ({ data: rows, error } = await withTimeout(sb.from("sessions").select("*").order("date", { ascending: false }), 12000)); }
  catch (e) { error = e; }
  if (seq !== fetchSeq) return;   // 已有較新的讀取，丟掉舊結果避免畫面被蓋回舊資料
  if (error) {
    console.error(error);
    if (online) return;   // 已有線上資料時，偶發的讀取失敗就保留目前畫面
    if (!allSessions.length) await loadBackup();
    notice("暫時讀不到線上資料庫，正在重新連線…（目前顯示的可能是較舊的備份資料）");
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => fetchRemote(), 3000);   // 幾秒後自動再試，不用等 60 秒
    return;
    return;
  }
  online = true;
  if (rows.length) hasIds = "id" in rows[0];
  allSessions = normalize({ sessions: rows }).sessions;
  const pl = await sb.from("places").select("name,created_at").then((r) => r, (e) => ({ error: e }));
  if (seq !== fetchSeq) return;
  placeList = pl.error ? null : pl.data;
  notice("");
  // 資料跟上次一樣就不重畫，避免正在滑動的表格被重設
  const sig = JSON.stringify([rows, placeList]);
  if (sig === lastSig) return;
  lastSig = sig;
  render();
  if (isEditor && !sweptOnce) { sweptOnce = true; sweepQuiet(); }
}

async function loadBackup() {
  online = false;
  lastSig = "";
  try {
    const res = await fetch("data.json", { cache: "no-store" });
    if (res.ok) allSessions = normalize(await res.json()).sessions;
  } catch (e) { /* 以 file:// 開啟時無法 fetch，略過 */ }
  render();
}

function notice(msg) {
  $("#notice").textContent = msg;
  $("#notice").hidden = !msg;
}

function normalize(d) {
  const sessions = Array.isArray(d?.sessions) ? d.sessions : [];
  return {
    sessions: sessions.map((s) => ({
      id: typeof s.id === "string" && s.id ? s.id : null,
      createdAt: String(s.created_at || s.createdAt || ""),
      date: String(s.date || ""),
      mode: s.mode === "league" ? "league" : "personal",
      note: String(s.note || ""),
      // 群組是否還在進行中；資料庫還沒有 is_open 欄位時為 null
      isOpen: "is_open" in s ? !!s.is_open : (typeof s.isOpen === "boolean" ? s.isOpen : null),
      format: cleanFormat(s.format),
      videos: (Array.isArray(s.videos) ? s.videos : []).map((u) => (u ? safeUrl(u) : null)),
      images: (Array.isArray(s.images) ? s.images : []).map((u) => (u ? safeUrl(u) : null)),
      bonus: Object.fromEntries(Object.entries(s.bonus || {}).filter(([, v]) => Number.isFinite(Number(v)) && Number(v) !== 0).map(([k, v]) => [k, Math.round(Number(v))])),
      scores: Object.fromEntries(Object.entries(s.scores || {}).map(([k, v]) => [k, (v || []).map((x) => (x === null || x === "" ? null : Number(x)))])),
      frames: Object.fromEntries(Object.entries(s.frames && typeof s.frames === "object" ? s.frames : {})
        .map(([k, v]) => [k, (Array.isArray(v) ? v : []).map(cleanFrames)]).filter(([, v]) => v.some(Boolean))),
    })).map((s) => {
      // 有 10 格紀錄的局，分數以 10 格計算結果為準
      for (const [n, arr] of Object.entries(s.frames)) arr.forEach((g, i) => {
        if (g && s.scores[n]) s.scores[n][i] = gameScore(g);
      });
      return s;
    }).sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt)),
  };
}

// 寫入資料庫：先新增／更新，再刪除（避免改日期／類型時資料遺失）
async function persist(upserts = [], deletes = []) {
  if (!sb || !isEditor) { alert("請先以管理員身分登入。"); return false; }
  document.body.classList.add("busy");
  try {
    if (upserts.length) {
      let rows = upserts.map((x) => ({ ...(hasIds ? { id: x.id || newId() } : {}), date: x.date, mode: x.mode, note: x.note, scores: x.scores, bonus: x.mode === "league" ? (x.bonus || {}) : {}, videos: x.videos || [], images: x.images || [], frames: x.frames || {}, is_open: !!x.isOpen, format: x.mode === "league" ? (x.format || {}) : {} }));
      const onConflict = hasIds ? "id" : "date,mode";
      let { error } = await sb.from("sessions").upsert(rows, { onConflict });
      // 資料庫還沒有某個新欄位（尚未執行對應的 migrate）：這次沒用到就不帶這個欄位再存一次，有用到就提示要執行哪個檔案
      const OPTIONAL = {
        is_open: ["migrate-010-group-open.sql", (x) => x.is_open],
        frames: ["migrate-008-frames.sql", (x) => Object.keys(x.frames).length],
        format: ["migrate-012-league-format.sql", (x) => Object.keys(x.format).length],
      };
      for (let k = 0; error && k < 3; k++) {
        const msg = error.message || "";
        const col = Object.keys(OPTIONAL).find((c) => msg.includes(`'${c}'`) || msg.includes(`"${c}"`));
        if (!col) break;
        if (rows.some(OPTIONAL[col][1])) throw new Error(`資料庫還沒有需要的欄位，請先在 Supabase 執行 ${OPTIONAL[col][0]}。`);
        rows = rows.map(({ [col]: _drop, ...x }) => x);
        ({ error } = await sb.from("sessions").upsert(rows, { onConflict }));
      }
      if (error) throw error;
    }
    for (const d of deletes) {  // d = { id } 或 { date, mode }
      const { error } = d.id ? await sb.from("sessions").delete().eq("id", d.id)
        : await sb.from("sessions").delete().eq("date", d.date).eq("mode", d.mode);
      if (error) throw error;
    }
    await fetchRemote();
    sweepQuiet();
    return true;
  } catch (e) {
    console.error(e);
    alert("儲存失敗：" + (e.message || e));
    return false;
  } finally {
    document.body.classList.remove("busy");
  }
}

/* ---------- 登入 ---------- */
async function setUser(u) {
  user = u;
  isEditor = false;
  let checkFailed = false;
  if (u && sb) {
    try {
      const { data: rows, error } = await withTimeout(sb.from("editors").select("user_id").eq("user_id", u.id), 8000);
      if (error) throw error;
      isEditor = !!rows?.length;
    } catch (e) {
      console.error("讀取編輯權限失敗", e);
      checkFailed = true;
      setTimeout(() => { if (user?.id === u.id) setUser(u); }, 3000);   // 稍後再試

    }
  }
  document.body.classList.toggle("view-mode", !isEditor);
  if (isEditor && online && !sweptOnce) { sweptOnce = true; sweepQuiet(); }   // 登入後順便清理用不到的圖片
  $("#btnLogin").hidden = !sb || !!u;
  $("#btnLogout").hidden = !u;
  $("#btnPass").hidden = !u;
  // 不顯示管理員信箱；只在登入的帳號沒有編輯權限時提示
  $("#whoami").textContent = checkFailed ? "正在確認管理員權限…" : u && !isEditor ? "此帳號沒有編輯權限" : "";
}

if (sb) {
  $("#btnLogin").onclick = () => { $("#lgError").textContent = ""; $("#login").showModal(); $("#lgEmail").focus(); };
  $("#lgCancel").onclick = () => $("#login").close();
  $("#loginForm").onsubmit = async (e) => {
    e.preventDefault();
    $("#lgSubmit").disabled = true;
    $("#lgError").textContent = "";
    const { error } = await sb.auth.signInWithPassword({ email: $("#lgEmail").value.trim(), password: $("#lgPass").value });
    $("#lgSubmit").disabled = false;
    if (error) { $("#lgError").textContent = "登入失敗：" + (error.message === "Invalid login credentials" ? "帳號或密碼錯誤" : error.message); return; }
    $("#lgPass").value = "";
    $("#login").close();
  };
  $("#btnLogout").onclick = () => sb.auth.signOut();
  // 修改密碼
  $("#btnPass").onclick = () => { $("#passForm").reset(); $("#pwError").textContent = ""; $("#passDlg").showModal(); $("#pwNew").focus(); };
  $("#pwCancel").onclick = () => $("#passDlg").close();
  $("#passForm").onsubmit = async (e) => {
    e.preventDefault();
    const p1 = $("#pwNew").value, p2 = $("#pwNew2").value;
    if (p1.length < 6) return ($("#pwError").textContent = "密碼至少要 6 個字元。");
    if (p1 !== p2) return ($("#pwError").textContent = "兩次輸入的密碼不一樣。");
    $("#pwSubmit").disabled = true;
    const { error } = await sb.auth.updateUser({ password: p1 });
    $("#pwSubmit").disabled = false;
    if (error) {
      const m = error.message || String(error);
      $("#pwError").textContent = /same|different/i.test(m) ? "新密碼不能和舊密碼相同。"
        : /weak|short|characters/i.test(m) ? `密碼強度不足：${m}`
        : /reauthenticat|recent/i.test(m) ? "為了安全，請先登出再重新登入，然後馬上修改密碼。"
        : `修改失敗：${m}`;
      return;
    }
    $("#passDlg").close();
    alert("密碼已更新，下次登入請使用新密碼。");
  };
}

/* ---------- 模式切換 ---------- */
function renderModeTabs() {
  const count = (m) => allSessions.filter((s) => hasScores(s) && (m === "all" || s.mode === m)).length;
  $("#modeTabs").innerHTML = ["league", "personal", "all"].map((m) =>
    `<button type="button" data-mode="${m}" class="${m === viewMode ? "on" : ""}">${MODES[m]}<span>${count(m)}</span></button>`).join("");
  $("#modeTabs").querySelectorAll("button").forEach((b) => b.onclick = () => {
    viewMode = b.dataset.mode;
    localStorage.setItem("bowling-mode", viewMode);
    const u = new URL(location.href);
    u.searchParams.set("mode", viewMode);
    history.replaceState(null, "", u);
    render();
  });
  document.querySelectorAll(".mode-name").forEach((el) => el.textContent = MODES[viewMode]);
}
// 競賽加分：只用於該場競賽的排名（加分後總分 = 實際總分 + 加分 × 局數），不計入任何統計
const bonusOf = (s, n) => (s.mode === "league" ? s.bonus[n] || 0 : 0);

/* ---------- 競賽賽制 ----------
   format = { size: 競賽人數, type: "ladder5"（五人積分賽）、"step5"（五人淘汰賽）或 ""（依加分後總分排名）, seeds: [排名一, …, 排名五],
              ties: { "第幾局(0–5)+組別(A/B)": { 選手: [第 1 球加賽瓶數, 第 2 球, …] } } } */
function cleanTies(t) {
  const ties = {};
  if (!t || typeof t !== "object") return ties;
  for (const [k, v] of Object.entries(t)) {
    if (!/^[0-5][AB]$/.test(k) || !v || typeof v !== "object") continue;
    const o = {};
    for (const [n, a] of Object.entries(v)) {
      const arr = (Array.isArray(a) ? a : []).map(Number);
      if (arr.length && arr.every((x) => Number.isInteger(x) && x >= 0 && x <= 10)) o[n] = arr;
    }
    if (Object.keys(o).length) ties[k] = o;
  }
  return ties;
}
// 五人賽制：ladder5 積分賽（6 局，給積分）、step5 淘汰賽（4 局，賽季冠軍戰）
const FIXED5 = new Set(["ladder5", "step5"]);
function cleanFormat(f) {
  if (!f || typeof f !== "object") return {};
  const size = Number.isInteger(+f.size) && +f.size >= 2 && +f.size <= 12 ? +f.size : null;
  if (!size) return {};
  const seeds = Array.isArray(f.seeds) ? f.seeds.map((n) => String(n || "")) : [];
  return FIXED5.has(f.type) && size === 5 && seeds.length === 5 && new Set(seeds).size === 5 && seeds.every(Boolean)
    ? { size, type: f.type, seeds, ties: cleanTies(f.ties), ...(f.type === "ladder5" && +f.games === 5 ? { games: 5 } : {}) } : { size, type: "", seeds: [] };
}
const isLadder = (s) => s.mode === "league" && FIXED5.has(s.format?.type);   // 五人賽制（積分賽或淘汰賽）
const isStep = (s) => isLadder(s) && s.format.type === "step5";               // 淘汰賽
const isPts = (s) => isLadder(s) && !isStep(s);                               // 積分賽
const fixedGames = (s) => (isStep(s) ? STEP_GAMES : planOf(s).length);
// 積分賽可選 6 局（有輪空）或 5 局（每局都是 A、B 組，不輪空，另有每局加分）
const perGame = (s) => isPts(s) && s.format.games === 5;
const planOf = (s) => (s.format?.games === 5 ? ["AB", "AB", "AB", "AB", "AB"] : LADDER_PLAN);
const STEP_GAMES = 4;
const LADDER_PLAN = ["AB", "AB", "C", "AB", "AB", "C"];   // 共 6 局
// 五人積分賽：
//   G1、G2、G4、G5：A 組＝第 1、2 位捉對；B 組＝第 3–5 位三人比
//   G3、G6：第 1、5 位輪空；B 組＝第 2–4 位三人比
//   每局依勝負重排位置，G6 結束後的位置就是最終排名。比的是加分後的分數；
//   同分時同分的選手進行一球加賽（倒瓶多者勝），仍同分就再加賽一球，直到分出勝負。
// 一組選手打第 g 局，依讓分後分數排出名次（勝者在前）；有人還沒有分數，或同分還沒加賽分出勝負時為 null
function groupRank(s, names, g, grp, ties) {   // ties：收集需要加賽但還沒有結果的組別
  const list = names.map((n) => { const v = s.scores[n]?.[g]; return { n, v: typeof v === "number" ? v + bonusOf(s, n) : null }; });
  if (list.some((x) => x.v == null)) return null;
  const key = `${g}${grp}`, tb = s.format.ties?.[key] || {};
  // 加賽：逐球比較，一方還沒有那一球的紀錄時為未分出勝負（null）
  const cmpTb = (a, b) => {
    const x = tb[a.n] || [], y = tb[b.n] || [];
    for (let k = 0; ; k++) {
      if (x[k] == null || y[k] == null) return null;
      if (x[k] !== y[k]) return y[k] - x[k];
    }
  };
  const sorted = [...list].sort((a, b) => b.v - a.v || cmpTb(a, b) || 0);
  let open = null;
  for (let k = 1; k < sorted.length; k++) {
    const p = sorted[k - 1], q = sorted[k];
    if (p.v === q.v && !(cmpTb(p, q) < 0)) {
      open = open || new Set();
      open.add(p.n); open.add(q.n);   // 只列出還沒分出先後的人
    }
  }
  if (open) { ties.push({ key, g, grp, names: [...open] }); return null; }
  return sorted.map((x) => x.n);
}
// 淘汰賽：G1 排名五對排名四，勝者 G2 挑戰排名三、G3 挑戰排名二、G4 挑戰排名一；G4 勝者是賽季冠軍
function step5(s) {
  const sd = s.format.seeds, games = [], ties = [], out = [];
  let champ = sd[4];
  for (let g = 0; g < STEP_GAMES; g++) {
    const names = [sd[3 - g], champ], res = groupRank(s, names, g, "A", ties);
    games.push({ names, res, done: !!res, ties: ties.filter((t) => t.g === g) });
    if (!res) return { games, final: null };
    champ = res[0];
    out.unshift(res[1]);
  }
  return { games, final: [champ, ...out] };
}
function ladder5(s) {
  if (isStep(s)) return step5(s);
  let pos = [...s.format.seeds];
  const games = [];
  const ties = [];   // 需要加賽但還沒有結果的組別
  const play = (idx, g, grp) => groupRank(s, idx.map((i) => pos[i]), g, grp, ties);
  const plan = planOf(s);
  for (let g = 0; g < plan.length; g++) {
    const ab = plan[g] === "AB";
    const A = ab ? [0, 1] : [], B = ab ? [2, 3, 4] : [1, 2, 3], bye = ab ? [] : [0, 4];
    const ra = ab ? play(A, g, "A") : [], rb = play(B, g, "B");
    const rec = { pos: [...pos], A, B, bye, ra, rb, done: !!(ra && rb), ties: ties.filter((t) => t.g === g) };
    games.push(rec);
    if (!rec.done) return { games, final: null };
    if (!ab) pos = [pos[0], ...rb, pos[4]];
    else if (plan[g + 1] !== "AB") pos = [ra[0], ra[1], ...rb];   // 下一局輪空制或已是最後一局：A 組排前兩位
    // 下一局也是 A、B 組：A 組敗者與 B 組勝者交換
    else pos = [ra[0], rb[0], ra[1], rb[1], rb[2]];
  }
  return { games, final: pos };
}
// 本賽季的紀錄：最近一次打完的淘汰賽之後（sessions 由新到舊）
function seasonOf(sessions) {
  const i = sessions.findIndex((s) => isStep(s) && ladder5(s).final);
  return i < 0 ? sessions : sessions.slice(0, i);
}
// 羅馬數字（賽季用，從第 0 季開始；羅馬數字沒有 0，第 0 季直接寫 0）
const roman = (n) => n === 0 ? "0" : [[50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"]].reduce((t, [v, c]) => { while (n >= v) { t += c; n -= v; } return t; }, "");
// 歷屆賽季冠軍（由新到舊）
const seasonChamps = () => allSessions.filter(isStep).map((s) => ({ s, n: ladder5(s).final?.[0] })).filter((x) => x.n);
// 淘汰賽的預設排名：本季積分（同分看本季競賽均分）
function stepSeeds(date, exclude) {
  const list = seasonOf(allSessions.filter((s) => s.mode === "league" && keyOf(s) !== exclude && s.date <= date));
  const avg = (n) => { const g = list.flatMap((s) => valid(s.scores[n] || [])); return g.length ? sum(g) / g.length : 0; };
  const names = [...pointsMap(list)].sort((a, b) => b[1] - a[1] || avg(b[0]) - avg(a[0])).map(([n]) => n).slice(0, 5);
  if (!names.length) return defaultSeeds(date, exclude);
  while (names.length < 5) names.push("");
  return names;
}
// 新競賽的預設排名：上一次五人競賽結束的排名；還沒有任何結果時，用 2026-12-01 的均分排名
const LADDER_START = "2026-12-01";
function defaultSeeds(date, exclude) {
  for (const s of allSessions) {   // 由新到舊
    if (keyOf(s) === exclude || s.date > date || !isLadder(s)) continue;
    const L = ladder5(s);
    if (L.final) return L.final;
  }
  const g = new Map();
  allSessions.filter((s) => s.date === LADDER_START).forEach((s) => Object.entries(s.scores).forEach(([n, a]) => g.set(n, (g.get(n) || []).concat(valid(a)))));
  const list = [...g].filter(([, a]) => a.length).sort((x, y) => sum(y[1]) / y[1].length - sum(x[1]) / x[1].length).map(([n]) => n);
  while (list.length < 5) list.push("");
  return list.slice(0, 5);
}
const tieNoteHtml = (s, last) => (last?.ties || []).map((t) => `<div class="tie-note">⚠ G${t.g + 1} ${isStep(s) ? "" : t.grp === "A" ? "捉對" : "三人組"}同分：${t.names.map(esc).join("、")}，需要一球加賽
    <button type="button" class="edit-only" data-tie="${esc(keyOf(s))}" data-tie-key="${t.key}" data-tie-names="${esc(JSON.stringify(t.names))}">輸入加賽結果</button></div>`).join("");
// 淘汰賽還沒打到的局：[{ g 第幾局, n 等待的選手, i 排名 }]
const stepWaiting = (seeds, from) => Array.from({ length: STEP_GAMES - from }, (_, k) => ({ g: from + k, n: seeds[3 - from - k], i: 3 - from - k }));
// 群組畫面的淘汰賽：每局一張卡，只列真正上場的兩位；還沒打到的局先列出等待的選手，對手是前一局的勝者
function duelCards(s) {
  const L = step5(s), key = esc(keyOf(s));
  const row = (rec, n, g) => {
    const v = s.scores[n]?.[g], b = bonusOf(s, n), tb = s.format.ties?.[`${g}A`]?.[n];
    const fr = s.frames[n]?.[g], part = fr && !frDoneG(fr);
    const sc = typeof v === "number" ? `<b>${v}</b>${b ? `<small>+${b}</small>` : ""}` : part ? `<small>第 ${bowlGame(fr.r).frame + 1} 格</small>` : '<span class="muted">—</span>';
    const cls = rec.res ? (rec.res[0] === n ? " win" : " lose") : "";
    return `<div class="dc-row${cls}" data-gpick="${key}" data-gpn="${esc(n)}" title="只輸入 ${esc(n)} 的分數"><span class="seed-no">${s.format.seeds.indexOf(n) + 1}</span><span class="dc-n">${esc(n)}</span>${rec.res?.[0] === n ? '<span class="dc-w">勝</span>' : ""}<span class="dc-s">${tb ? `<small class="tb">加賽 ${tb.join("/")}</small>` : ""}${sc}</span></div>`;
  };
  return `<div class="ladder-box"><div class="ladder-title">五人淘汰賽${L.final ? ` <span class="st-champ">賽季冠軍　${esc(L.final[0])}</span>` : ""}</div>${tieNoteHtml(s, L.games[L.games.length - 1])}
    <div class="duel-cards">${L.games.map((rec, g) => `<div class="dc"><div class="dc-h">G${g + 1}</div>${rec.names.map((n) => row(rec, n, g)).join("")}
      <button type="button" class="${rec.done ? "" : "primary"}" data-duel="${key}" data-dg="${g}">輸入</button></div>`).join("")}${stepWaiting(s.format.seeds, L.games.length).map(({ g, n, i }) => `<div class="dc wait"><div class="dc-h">G${g + 1}</div>
      <div class="dc-row"><span class="seed-no">${i + 1}</span><span class="dc-n">${esc(n)}</span></div>
      <div class="dc-row"><span class="seed-no">?</span><span class="dc-n">G${g} 勝者</span></div>
      <div class="dc-wait">等 G${g} 分出勝負</div></div>`).join("")}</div></div>`;
}
// 淘汰賽的賽程表：由左下往右上，勝者一路挑戰上一位排名
function stepHtml(s, pick) {
  if (pick) return duelCards(s);
  const L = step5(s), sd = s.format.seeds;
  const cell = (i, g) => {
    const top = i === 3 - g, bot = i === 4 - g;   // 上：被挑戰的排名；下：挑戰者（第 1 局是排名五）
    if (!top && !bot) return `<td class="st-none"></td>`;
    const rec = L.games[g], n = top ? sd[i] : g === 0 ? sd[4] : rec?.names[1];
    if (!n) return `<td class="st-cell wait"><span class="ln">G${g} 勝者</span><span class="ls">待定</span></td>`;
    const v = rec && s.scores[n]?.[g], b = bonusOf(s, n), tb = s.format.ties?.[`${g}A`]?.[n];
    const sc = typeof v === "number" ? `${v}${b ? `<small>+${b}</small>` : ""}${tb ? `<small class="tb">加賽 ${tb.join("/")}</small>` : ""}` : "…";
    const cls = rec?.res ? (rec.res[0] === n ? " st-win" : " st-lose") : "";
    const pk = pick && rec ? ` data-gpick="${esc(keyOf(s))}" data-gpn="${esc(n)}" title="輸入 ${esc(n)} 的分數"` : "";
    return `<td class="st-cell${cls}${pk ? " pick" : ""}"${pk}><span class="ln">${esc(n)}</span><span class="ls">${sc}</span></td>`;
  };
  const rows = [0, 1, 2, 3, 4].map((i) => `<tr><th>${i + 1}</th>${[0, 1, 2, 3].map((g) => cell(i, g)).join("")}<td class="l-final">${L.final ? `${medal(i)} ${plink(L.final[i])}${i === 0 ? ' <span class="st-champ">賽季冠軍</span>' : ""}` : '<span class="muted">—</span>'}</td></tr>`).join("");
  return `<div class="ladder-box"><div class="ladder-title">五人淘汰賽 <span class="hint">從第四、五名開始，勝者往上挑戰下一位，G4 勝者就是賽季冠軍</span></div>${tieNoteHtml(s, L.games[L.games.length - 1])}
    <div class="table-wrap"><table class="ladder step stick1"><thead><tr><th>排名</th>${[1, 2, 3, 4].map((g) => `<th>G${g}</th>`).join("")}<th>最終名次</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
}
// 每日紀錄上方的賽程表（列＝位置、欄＝G1–G6，與賽制圖相同的排法）
function ladderHtml(s, pick = false) {   // pick：群組畫面，點選手的格子可直接輸入他的分數
  if (isStep(s)) return stepHtml(s, pick);
  const L = ladder5(s), GP = gamePoints(s), np = nightPoints(s);
  const cell = (rec, i, g) => {
    if (!rec) return `<td class="lc-none">—</td>`;
    const n = rec.pos[i], v = s.scores[n]?.[g], b = bonusOf(s, n);
    const inA = rec.A.includes(i), inB = rec.B.includes(i);
    const cls = inA ? "m-a" : inB ? "m-b" : "m-bye";
    // 只標下一局會換組的人：上組＝捉對（或第 1 位輪空），下組＝三人組（或第 5 位輪空）
    const next = L.games[g + 1];
    const upper = (r, k) => r.A.includes(k) || (r.bye.includes(k) && k === 0);
    const k2 = rec.done && next ? next.pos.indexOf(n) : -1;
    const win = k2 >= 0 && !upper(rec, i) && upper(next, k2);
    const lose = k2 >= 0 && upper(rec, i) && !upper(next, k2);
    const tb = (inA || inB) && s.format.ties?.[`${g}${inA ? "A" : "B"}`]?.[n];
    const sc = (typeof v === "number" ? `${v}${b ? `<small>+${b}</small>` : ""}${tb ? `<small class="tb">加賽 ${tb.join("/")}</small>` : ""}${GP.per[g]?.has(n) ? `<small class="gp">+${GP.per[g].get(n)} 分</small>` : ""}` : "…");
    const pk = pick ? ` data-gpick="${esc(keyOf(s))}" data-gpn="${esc(n)}" title="輸入 ${esc(n)} 的分數"` : "";
    return `<td class="${cls}${win ? " win" : ""}${lose ? " lose" : ""}${pick ? " pick" : ""}"${pk}><span class="ln">${esc(n)}</span><span class="ls">${sc}</span></td>`;
  };
  const plan = planOf(s), cur = L.final ? -1 : L.games.length - 1;
  // 群組畫面：點表頭的 G1、G2… 可以一次輸入該局所有選手的 10 格
  const head = (g) => pick ? `<th><button type="button" class="lh-btn${g === cur ? " on" : ""}" data-duel="${esc(keyOf(s))}" data-dg="${g}" title="輸入 G${g + 1} 所有選手的 10 格">G${g + 1}</button></th>` : `<th>G${g + 1}</th>`;
  const rows = [0, 1, 2, 3, 4].map((i) => `<tr><th>${i + 1}</th>${plan.map((_, g) => cell(L.games[g], i, g)).join("")}<td class="l-final">${L.final ? `${medal(i)} ${plink(L.final[i])}` : '<span class="muted">—</span>'}</td><td class="l-pts">${np ? signed(np.get(L.final[i])) : '<span class="muted">—</span>'}</td></tr>`).join("");
  const last = L.games[L.games.length - 1];
  const tieNote = tieNoteHtml(s, last);
  return `<div class="ladder-box"><div class="ladder-title">五人積分賽${perGame(s) ? "（5 局）" : ""} <span class="hint">${perGame(s) ? "綠＝A組、紅＝B組；每局 A組勝 +3、敗 +2，B組 +2／+1／+0；積分＝最後排名＋每局加分" : "綠＝A組、紅＝B組、灰＝輪空"}；▲ 下一局升到上組、▼ 下一局降到下組</span></div>${tieNote}
    <div class="table-wrap"><table class="ladder stick1"><thead><tr><th>位置</th>${plan.map((_, g) => head(g)).join("")}<th>排名</th><th>積分</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
}
// 選手最近一次競賽的加分（新增紀錄時自動帶入）
// 某場紀錄的名次：競賽依加分後總分，練習依均分；回傳 Map(選手 → { place, people, hcp })
// 競賽排名：先比加分後總分，同分再比最高一局、第二高一局……（皆含加分）；全部相同才並列
// 練習紀錄：依均分排名
function rankKey(s, n) {
  const g = valid(s.scores[n]);
  if (s.mode !== "league") return [sum(g) / g.length];
  const b = bonusOf(s, n);
  const games = g.map((v) => v + b).sort((x, y) => y - x);
  return [sum(games), ...games];
}
function cmpKey(a, b) {  // 由大到小；局數較少的一方缺少的局視為較小
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? -Infinity, y = b[i] ?? -Infinity;
    if (x !== y) return y - x;
  }
  return 0;
}
function placesOf(s) {
  const rows = Object.entries(s.scores).filter(([, a]) => valid(a).length).map(([n]) => ({ n, key: rankKey(s, n) }));
  rows.sort((p, q) => cmpKey(p.key, q.key));
  // 五人賽制打完：名次依賽制
  const L = isLadder(s) ? ladder5(s) : null;
  if (L?.final) {
    const res = new Map();
    const rest = rows.filter((r) => !L.final.includes(r.n));
    [...L.final, ...rest.map((r) => r.n)].forEach((n, i) => res.set(n, { place: i + 1, people: L.final.length + rest.length, order: i }));
    return res;
  }
  const res = new Map();
  rows.forEach((r, i) => {
    const place = i > 0 && cmpKey(rows[i - 1].key, r.key) === 0 ? res.get(rows[i - 1].n).place : i + 1;
    res.set(r.n, { place, people: rows.length, order: i });
  });
  return res;
}
// 競賽積分：五人積分賽打完後，依最終排名第 1～5 名給分（由成績即時計算，不另外存）
const LADDER_POINTS = [20, 15, 10, 5, 0];
const GAME_POINTS = { A: [3, 2], B: [2, 1, 0] };   // 5 局積分賽的每局加分：A 組勝／敗、B 組第一／二／三
// 每局加分：Map(選手 → 已打完的局累計的加分)；第 g 局各人的加分在 per[g]
function gamePoints(s) {
  const map = new Map(), per = [];
  if (perGame(s)) ladder5(s).games.forEach((rec, g) => {
    per[g] = new Map();
    if (!rec.done) return;
    [["A", rec.ra], ["B", rec.rb]].forEach(([k, res]) => res.forEach((n, i) => {
      per[g].set(n, GAME_POINTS[k][i]);
      map.set(n, (map.get(n) || 0) + GAME_POINTS[k][i]);
    }));
  });
  return { map, per };
}
// 一場積分賽各人拿到的積分（最後排名＋每局加分），打完才算；回傳 Map 或 null
function nightPoints(s) {
  const fin = ladder5(s).final;
  if (!fin) return null;
  const gp = gamePoints(s).map;
  return new Map(fin.map((n, i) => [n, LADDER_POINTS[i] + (gp.get(n) || 0)]));
}
const signed = (v) => (v < 0 ? String(v) : `+${v}`);
// 累計積分：Map(選手 → 積分)，只有打完的五人積分賽才有
function pointsMap(sessions) {
  const map = new Map();
  sessions.filter(isPts).forEach((s) => {
    nightPoints(s)?.forEach((v, n) => map.set(n, (map.get(n) || 0) + v));
  });
  return map;
}
// 本賽季打完的積分賽（由舊到新）：[{ s, final }]
const ladderFinals = () => seasonOf(data.sessions).filter(isPts).map((s) => ({ s, final: ladder5(s).final })).filter((x) => x.final).reverse();
/* 競賽積分榜：依積分排序（同分看均分），
   rank 名次、prev 上一場之前的名次、wins 冠軍次數、played 場次、form 歷次名次、delta 最近一場拿到的積分 */
function standings(stats) {
  const finals = ladderFinals(), map = new Map();
  if (!finals.length) return [];
  const rankAll = (key, to) => {
    const list = [...map.values()].filter((x) => x[key] != null).sort((a, b) => b[key] - a[key]);
    list.forEach((x) => x[to] = 1 + list.filter((y) => y[key] > x[key]).length);
  };
  finals.forEach(({ s, final }, k) => {
    const np = nightPoints(s);
    if (k === finals.length - 1) map.forEach((x) => x.before = x.points);
    final.forEach((n, i) => {
      if (!map.has(n)) map.set(n, { name: n, points: 0, wins: 0, played: 0, form: [], delta: null });
      const x = map.get(n);
      x.points += np.get(n); x.played++; x.form.push(i + 1);
      if (i === 0) x.wins++;
      if (k === finals.length - 1) x.delta = np.get(n);
    });
  });
  rankAll("points", "rank"); rankAll("before", "prev");
  const avg = new Map(stats.map((p) => [p.name, p.avg]));
  return [...map.values()].sort((a, b) => b.points - a.points || (avg.get(b.name) || 0) - (avg.get(a.name) || 0));
}

/* ---------- 競賽跑馬燈（賽季戰報）：點一下看完整排名 ---------- */
let tickerHtml = "", tickerPaused = false;
function renderTicker(cards, label = "", off = 0) {   // off：點項目時對應 focusLists 的起始位置
  const el = $("#ticker");
  el.querySelector(".tk-label").textContent = label;
  el.setAttribute("aria-label", `${label}跑馬燈`);
  const html = cards.map(([l, v, sub], i) => `<button type="button" class="tk-item" data-focus="${i + off}" title="查看排名"><span class="tk-l">${l}</span><b>${v}</b><span class="tk-d">${sub}</span></button>`).join("");
  el.hidden = !html;
  if (html === tickerHtml) return;   // 內容沒變就不重畫，跑馬燈才不會跳回開頭
  tickerHtml = html;
  layoutTicker();
}
function layoutTicker() {
  const el = $("#ticker"), track = el.querySelector(".tk-track");
  if (el.hidden) return;
  track.innerHTML = `<div class="tk-group">${tickerHtml}</div>`;
  const one = track.firstChild.getBoundingClientRect().width || 600;
  const k = Math.max(1, Math.ceil(el.clientWidth / one));   // 內容不夠長就重複，捲動時才不會出現空白
  const copy = (first) => `<div class="tk-group">${Array.from({ length: k }, (_, i) => first && !i ? tickerHtml : `<div class="tk-copy" aria-hidden="true">${tickerHtml.replaceAll("<button ", '<button tabindex="-1" ')}</div>`).join("")}</div>`;
  track.innerHTML = copy(true) + copy(false);
  track.style.animationDuration = `${Math.max(8, (one * k) / 35)}s`;
}
$("#tkPause").onclick = () => {
  tickerPaused = !tickerPaused;
  $("#ticker").classList.toggle("paused", tickerPaused);
  $("#tkPause").textContent = tickerPaused ? "▶" : "❚❚";
  $("#tkPause").setAttribute("aria-label", tickerPaused ? "繼續跑馬燈" : "暫停跑馬燈");
};
let tickerW = innerWidth;
addEventListener("resize", () => { if (innerWidth !== tickerW) { tickerW = innerWidth; layoutTicker(); } });

// 競賽模式的排行榜以積分排序
const byPoints = () => viewMode === "league";
const lastBonus = (n) => allSessions.find((s) => s.mode === "league" && n in s.scores)?.bonus[n] ?? "";
const modeTag = (m) => `<span class="mode-tag ${m}">${MODES[m]}</span>`;

/* ---------- 統計 ---------- */
function playerStats(sessions = data.sessions) {
  const pts = pointsMap(seasonOf(sessions));   // 淘汰賽打完後積分歸零，開始新賽季
  const map = new Map();
  // 由舊到新，方便算近期
  [...sessions].reverse().forEach((s) => {
    for (const [name, arr] of Object.entries(s.scores)) {
      const g = valid(arr);
      if (!g.length) continue;
      if (!map.has(name)) map.set(name, { name, dates: new Set(), games: [], bestSeries: 0, daily: [], fgames: [] });
      const p = map.get(name);
      p.dates.add(s.date);
      p.games.push(...g);
      p.fgames.push(...(s.frames[name] || []).filter(Boolean));
      p.bestSeries = Math.max(p.bestSeries, sum(g));
      p.daily.push({ date: s.date, avg: sum(g) / g.length });
    }
  });
  return [...map.values()].map((p) => {
    const total = sum(p.games);
    return {
      name: p.name,
      points: pts.get(p.name) ?? null,
      days: p.dates.size,
      count: p.games.length,
      total,
      avg: total / p.games.length,
      high: Math.max(...p.games),
      low: Math.min(...p.games),
      bestSeries: p.bestSeries,
      over200: p.games.filter((x) => x >= 200).length,
      over250: p.games.filter((x) => x >= 250).length,
      daily: p.daily,
      ...rateFields(p.fgames),
    };
  });
}

/* ---------- 畫面 ---------- */
// 每個表格的識別，用來在重畫後還原左右捲動位置
const wrapKey = (w) => w.querySelector("table[id]")?.id || w.closest("[data-day]")?.dataset.day || (w.closest("section.month") ? "m:" + w.closest("section.month").dataset.m : "");
function render() {
  const scrolls = new Map([...document.querySelectorAll("main .table-wrap")].map((w) => [wrapKey(w), w.scrollLeft]).filter(([k, x]) => k && x));
  renderAll();
  document.querySelectorAll("main .table-wrap").forEach((w) => { const x = scrolls.get(wrapKey(w)); if (x) w.scrollLeft = x; });
}
function renderAll() {
  data = { sessions: (viewMode === "all" ? allSessions : allSessions.filter((s) => s.mode === viewMode)).filter(hasScores) };
  renderModeTabs();
  renderGroups();
  const stats = playerStats();
  const st = byPoints() ? standings(stats) : [];
  $("#secRank").textContent = st.length ? `第 ${roman(seasonChamps().length)} 季・積分排名` : "生涯統計";
  renderSummary(st);
  renderRanking(stats);
  renderMonths();
  $("#playerList").innerHTML = stats.map((p) => `<option value="${esc(p.name)}">`).join("");
}

// 最上方卡片：以最近一個有紀錄的月份為準
function renderSummary(st = []) {
  const el = $("#summary");
  if (!data.sessions.length) { el.innerHTML = ""; $("#curMonth").innerHTML = ""; renderTicker([]); return; }
  const m = data.sessions[0].date.slice(0, 7); // sessions 由新到舊
  $("#curMonth").innerHTML = `<span class="yr">${m.slice(0, 4)}</span><b>${+m.slice(5)}</b><span class="mo">月</span>`;
  // 競賽：統計本賽季（標題為「本季焦點」）；練習、全部：統計本月
  const sea = byPoints(), P = sea ? "本季" : "本月";
  $("#focusTitle").textContent = `${P}焦點`;
  const sess = sea ? seasonOf(data.sessions) : data.sessions.filter((s) => s.date.startsWith(m));
  const games = new Map();               // 選手 -> 本月（本季）所有局
  let high = [], series = [], dayAvg = []; // 最高單局、單日最高總分、單日最高均分（同分全列）
  const best = (list, item) => (!list.length || item.v > list[0].v ? [item] : item.v === list[0].v ? [...list, item] : list);
  sess.forEach((s) => Object.entries(s.scores).forEach(([n, a]) => {
    const g = valid(a);
    if (!g.length) return;
    games.set(n, (games.get(n) || []).concat(g));
    series = best(series, { v: sum(g), n, d: s.date, g: g.length });
    dayAvg = best(dayAvg, { v: Math.round((sum(g) / g.length) * 1000) / 1000, n, d: s.date, g: g.length });
    g.forEach((v) => (high = best(high, { v, n, d: s.date })));
  }));
  let avgKing = [];
  games.forEach((g, n) => {
    avgKing = best(avgKing, { v: Math.round((sum(g) / g.length) * 1000) / 1000, n, g: g.length });
  });
  // 點卡片看前 10 名用的完整清單
  const lg = [], ls = [], la = [], lm = [], mdays = new Map();
  sess.forEach((s) => Object.entries(s.scores).forEach(([n, a]) => {
    const g = valid(a);
    if (!g.length) return;
    mdays.set(n, (mdays.get(n) || new Set()).add(s.date));
    ls.push({ v: sum(g), n, s, g: g.length });
    la.push({ v: sum(g) / g.length, n, s, g: g.length });
    a.forEach((v, gi) => { if (typeof v === "number") lg.push({ v, n, s, gi }); });
  }));
  games.forEach((g, n) => lm.push({ v: sum(g) / g.length, n, g: g.length, days: mdays.get(n).size }));
  focusLists = [
    { title: `${P}最高分`, head: ["分數", "日期", "局次"], list: lg,
      row: (x) => [frBtn(x.s, x.n, x.gi, x.v), dateTxt(x.s), `第 ${x.gi + 1} 局`] },
    { title: "單日最高總分", head: ["總分", "局數", "日期"], list: ls,
      row: (x) => [x.v, x.g, dateTxt(x.s)] },
    { title: "單日最高均分", head: ["均分", "局數", "日期"], list: la,
      row: (x) => [fmt(x.v), x.g, dateTxt(x.s)] },
    { title: `${P}最高均分`, head: ["均分", "局數", "打球天數"], list: lm,
      row: (x) => [fmt(x.v), x.g, x.days] },
  ];
  focusMonth = sea ? `第 ${roman(seasonChamps().length)} 季` : monthLabel(m);
  // 四格卡片：本月（本季）焦點，每個模式都顯示
  const uniq = (a) => [...new Set(a)];
  const who = (list) => uniq(list.map((x) => esc(x.n))).join("、");
  const when = (list) => uniq(list.map((x) => x.d.slice(5).replace("-", "/"))).join("、");
  const gamesOf = (list) => `${uniq(list.map((x) => x.g)).join("／")} 局`;
  const whoDay = (list) => list.map((x) => `${esc(x.n)}・${x.d.slice(5).replace("-", "/")}`).join("；");
  const unit = (list) => `<small class="unit">${gamesOf(list)}</small>`;
  const cards = !games.size ? [] : [   // 剛開始新賽季、還沒有紀錄時不顯示卡片
    [`${P}最高分`, high[0].v, whoDay(high)],
    ["單日最高總分", `${series[0].v}${unit(series)}`, whoDay(series)],
    ["單日最高均分", `${fmt(dayAvg[0].v)}${unit(dayAvg)}`, whoDay(dayAvg)],
    [`${P}最高均分`, `${fmt(avgKing[0].v)}${unit(avgKing)}`, avgKing.map((x) => `${esc(x.n)}・${sea ? focusMonth : `${+m.slice(5)} 月`}`).join("；")],
  ];
  el.innerHTML = !cards.length ? `<p class="hint">${P}還沒有紀錄。</p>` : cards.map(([l, v, sub], i) =>
    `<div class="card focus-card" data-focus="${i}" role="button" tabindex="0" title="查看前 10 名"><div class="label">${l}<span class="focus-more">前 10 ›</span></div><div class="value">${v}</div><div class="sub">${sub}</div></div>`).join("");
  // 跑馬燈：競賽播報最新一次競賽，練習、全部播報本月焦點
  if (byPoints()) {
    const news = battleNews(st, data.sessions[0]);
    focusLists.push(...news.map((x) => x.list));
    renderTicker(news.map((x) => [x.label, x.value, x.sub]), "本季焦點", 4);
    return;
  }
  renderTicker([
    ["本月最高分", who(high), `<b>${high[0].v}</b> 分・${when(high)}`],
    ["單日最高總分", who(series), `<b>${series[0].v}</b> 分・${gamesOf(series)}・${when(series)}`],
    ["單日最高均分", who(dayAvg), `均分 <b>${fmt(dayAvg[0].v)}</b>・${gamesOf(dayAvg)}・${when(dayAvg)}`],
    ["本月最高均分", who(avgKing), `均分 <b>${fmt(avgKing[0].v)}</b>・${gamesOf(avgKing)}`],
  ], "本月焦點");
}

/* 賽季戰報：最新一次競賽的四個重點
   積分領跑（本季積分最高）、本場贏家（當日第一名）、火力全開（當日最高分）、穩定輸出（當日最高均分） */
function battleNews(st, s) {
  const out = [], day = `${s.date.slice(5).replace("-", "/")}${s.note ? `・${esc(s.note)}` : ""}`;
  const names = (a) => [...new Set(a)].map(esc).join("、");
  const add = (label, who, sub, list) => out.push({ label, value: names(who), sub, list: { title: label, sub: dateTxt(s), ...list } });
  const rows = Object.entries(s.scores).map(([n, a]) => ({ n, a, g: valid(a) })).filter((x) => x.g.length);
  // 本季積分
  if (st.length) {
    const lead = st.filter((x) => x.rank === 1);
    add("積分領跑", lead.map((x) => x.name), `<b>${lead[0].points}</b> 分`,
      { sub: "本賽季累計", head: ["積分", "單場第一", "場次"], list: st.map((x) => ({ v: x.points, n: x.name, x })), row: ({ x }) => [x.points, x.wins, x.played] });
  }
  // 當日第一名：淘汰賽打完是賽季冠軍；還沒打完時是目前的擂主（淘汰賽）或暫時領先者
  const L = isLadder(s) ? ladder5(s) : null, step = isStep(s);
  const duel = step && !L.final ? [...L.games].reverse().find((g) => g.res) : null;
  if (!step || L.final || duel) {
    const places = placesOf(s), first = duel ? [duel.res[0]] : rows.filter((x) => places.get(x.n)?.place === 1).map((x) => x.n);
    const label = step ? (L.final ? "賽季冠軍" : "目前擂主") : L && !L.final ? "暫時領先" : "本場贏家";
    const list = duel ? { head: ["分數"], list: duel.res.map((n, i) => ({ v: -i, n, t: s.scores[n][L.games.indexOf(duel)] })), row: (x) => [x.t] }
      : { head: ["總分"], list: rows.map((x) => ({ v: -places.get(x.n).place, n: x.n, t: sum(x.g) })), row: (x) => [x.t] };
    add(label, first, day, list);
  }
  // 當日最高分、最高均分（原始分數）
  const all = rows.flatMap((x) => x.a.map((v, gi) => ({ v, n: x.n, gi, s })).filter((y) => typeof y.v === "number"));
  const hi = Math.max(...all.map((x) => x.v)), his = all.filter((x) => x.v === hi);
  add("火力全開", his.map((x) => x.n), `單局 <b>${hi}</b> 分${his.length === 1 ? `・第 ${his[0].gi + 1} 局` : ""}`,
    { head: ["分數", "局次"], list: all, row: (x) => [frBtn(s, x.n, x.gi, x.v), `第 ${x.gi + 1} 局`] });
  const avgs = rows.map((x) => ({ v: sum(x.g) / x.g.length, n: x.n, k: x.g.length })), top = Math.max(...avgs.map((x) => x.v));
  add("穩定輸出", avgs.filter((x) => Math.abs(x.v - top) < 1e-9).map((x) => x.n), `均分 <b>${fmt(top)}</b>`,
    { head: ["均分", "局數"], list: avgs, row: (x) => [fmt(x.v), x.k] });
  return out;
}

/* 本月焦點：點跑馬燈上的項目，彈出該項目的前 10 名 */
let focusLists = [], focusMonth = "";
const dateTxt = (s) => `${esc(s.date.slice(5).replace("-", "/"))}${s.note ? `<span class="muted">・${esc(s.note)}</span>` : ""}`;
const frBtn = (s, n, gi, v) => s.frames?.[n]?.[gi]
  ? `<button type="button" class="fr-score" data-frs="${data.sessions.indexOf(s)}" data-frn="${esc(n)}" data-frg="${gi}" title="查看 10 格紀錄">${v}</button>` : v;
function openFocus(i) {
  const f = focusLists[i];
  if (!f) return;
  const list = [...f.list].sort((a, b) => b.v - a.v || (b.s && a.s ? b.s.date.localeCompare(a.s.date) : 0));
  // 同分同名次；只列名次在前 10 的
  const rows = [];
  list.forEach((x, k) => {
    const rank = k && Math.abs(x.v - list[k - 1].v) < 1e-9 ? rows[k - 1].rank : k + 1;
    if (rank <= 10) rows.push({ x, rank });
    else rows.push({ x, rank, out: true });
  });
  const shown = rows.filter((r) => !r.out);
  $("#tvTitle").innerHTML = `${f.title}<span class="fv-sub">${f.sub || `${focusMonth}・前 10 名`}</span>`;
  $("#tvBody").innerHTML = `<div class="table-wrap"><table class="top-table"><thead><tr><th>#</th><th>選手</th>${f.head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>` +
    shown.map(({ x, rank }) => `<tr class="${rank === 1 ? "top1" : ""}"><td>${medal(rank - 1)}</td><td>${plink(x.n)}</td>${f.row(x).map((c, j) => `<td class="${j === 0 ? "strong" : ""}">${c}</td>`).join("")}</tr>`).join("") +
    `</tbody></table></div>`;
  $("#topView").showModal();
  $("#topView").scrollTop = 0;
}
document.addEventListener("click", (e) => {
  const c = e.target.closest("[data-focus]");
  if (c && !e.target.closest("a")) openFocus(+c.dataset.focus);
  if (e.target.closest("#topView a.plink")) $("#topView").close();
});
document.addEventListener("keydown", (e) => {
  const c = e.target.closest?.("[data-focus]");
  if (c && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openFocus(+c.dataset.focus); }
});

const COLS = [
  ["name", "選手"], ["avg", "生涯均分"], ["count", "局數"],
  ["high", "最高分"], ["bestSeries", "單日最高總分"],
  ["strikeRate", "全倒率"], ["spareRate", "補中率"], ["splitRate", "開花率"], ["clean", "Clean Game"],
  ["over200", "200+ 局數"], ["over250", "250+ 局數"],
];
// 數字越小越好的欄位（開花率）
const LOWER_BETTER = new Set(["splitRate"]);
// 從 10 格紀錄算出三個比率（百分比）；沒有資料時為 null
function rateFields(fgames) {
  const t = frameRates(fgames);
  return {
    fcount: t.games,
    strikeRate: t.fresh ? (t.strike / t.fresh) * 100 : null,
    spareRate: t.chance ? (t.spare / t.chance) * 100 : null,
    splitRate: t.fresh ? (t.split / t.fresh) * 100 : null,
    clean: t.games ? t.clean : null,
  };
}
const numCell = (v) => (v == null ? `<span class="muted">—</span>` : v);
const pctCell = (v) => (v == null ? `<span class="muted">—</span>` : `${fmt(v)}%`);

function renderRanking(stats) {
  const st = byPoints() ? new Map(standings(stats).map((x) => [x.name, x])) : new Map();
  if (st.size) stats = playerStats(seasonOf(data.sessions));   // 積分排名：所有欄位只算本季
  stats.forEach((p) => { const x = st.get(p.name); Object.assign(p, { wins: x?.wins ?? null }); });
  const champs = byPoints() ? seasonChamps() : [];
  if (champs.length) stats.forEach((p) => p.titles = champs.filter((x) => x.n === p.name).length);
  const titleCol = champs.length ? [["titles", "賽季冠軍"]] : [];
  const cols = byPoints() ? [COLS[0], ["points", "積分"], ["wins", "單場第一"], ...titleCol, ...COLS.slice(1).map(([k, l]) => [k, k === "avg" && st.size ? "本季均分" : l])] : COLS;
  if (!cols.some(([k]) => k === sortKey) || (sortKey === "points" && stats.every((p) => p.points == null))) { sortKey = "avg"; sortDir = -1; }
  const t = $("#ranking");
  if (!stats.length) { t.innerHTML = `<tr><td class="empty">尚無資料。</td></tr>`; return; }
  // 切到競賽改用積分排序，切到其他模式時換回均分
  const modeNow = viewMode + (stats.some((p) => p.points != null) ? "+" : "");   // 有沒有積分也算，新賽季第一場打完會切回積分排序
  if (sortMode !== modeNow) {
    if (byPoints() && stats.some((p) => p.points != null)) { sortKey = "points"; sortDir = -1; }
    else if (sortKey === "points") { sortKey = "avg"; sortDir = -1; }
    sortMode = modeNow;
  }
  stats.sort((a, b) => {
    const x = a[sortKey], y = b[sortKey];
    if (x == null || y == null) return (x == null) - (y == null) || b.avg - a.avg;   // 沒有資料的排最後
    return (typeof x === "string" ? x.localeCompare(y, "zh-Hant") : x - y) * sortDir || b.avg - a.avg;
  });
  const bestAvg = Math.max(...stats.map((p) => p.avg));
  // 目前排序的欄位：表現最好的人（同分都算）用亮色標示；開花率是越低越好
  const numeric = sortKey !== "name", lower = LOWER_BETTER.has(sortKey);
  const vals = numeric ? stats.map((p) => p[sortKey]).filter((v) => v != null) : [];
  const top = vals.length ? (lower ? Math.min(...vals) : Math.max(...vals)) : null;
  const isTop = (p) => numeric && top != null && p[sortKey] === top;
  const bestFirst = numeric && (lower ? sortDir > 0 : sortDir < 0);
  // 名次：由高到低排序時同分同名次
  const place = (i) => {
    if (!numeric) return i + 1;
    let j = i;
    while (j > 0 && stats[j - 1][sortKey] === stats[i][sortKey]) j--;
    return j + 1;
  };
  const cell = (p, k, v) => `<td class="${k === sortKey && isTop(p) ? "best" : ""}">${v}</td>`;
  t.innerHTML =
    `<thead><tr><th>#</th>${cols.map(([k, l]) => `<th class="${k ? "sortable" : ""} ${k === sortKey ? "sorted" : ""}" data-k="${k}">${l}${k === sortKey ? (sortDir < 0 ? " ▼" : " ▲") : ""}</th>`).join("")}</tr></thead><tbody>` +
    stats.map((p, i) => `<tr class="${isTop(p) ? "top1" : ""}"><td>${bestFirst && p[sortKey] != null ? medal(place(i) - 1) : `<span class="rk">${p[sortKey] == null ? "—" : place(i)}</span>`}</td>
      <td style="text-align:left">${plink(p.name)}</td>
      ${byPoints() ? cell(p, "points", numCell(p.points)) + cell(p, "wins", numCell(p.wins)) + (champs.length ? cell(p, "titles", p.titles ? `<span class="title-cup">🏆 ${p.titles}</span>` : numCell(null)) : "") : ""}
      <td class="bar ${sortKey === "avg" && isTop(p) ? "best" : "strong"}" style="--w:${barW(p.avg, bestAvg)}">${fmt(p.avg)}</td>
      ${cell(p, "count", p.count)}
      ${cell(p, "high", p.high)}${cell(p, "bestSeries", p.bestSeries)}${cell(p, "strikeRate", pctCell(p.strikeRate))}${cell(p, "spareRate", pctCell(p.spareRate))}${cell(p, "splitRate", pctCell(p.splitRate))}${cell(p, "clean", numCell(p.clean))}
      ${cell(p, "over200", p.over200)}${cell(p, "over250", p.over250)}</tr>`).join("") + "</tbody>";
  t.querySelectorAll("th.sortable").forEach((th) => th.onclick = () => {
    const k = th.dataset.k;
    if (k === sortKey) sortDir = -sortDir; else { sortKey = k; sortDir = k === "name" || LOWER_BETTER.has(k) ? 1 : -1; }
    renderRanking(playerStats());
  });
}

const openMonths = new Set(); // 使用者展開的月份（重新繪製時保留）
const openDays = new Set();   // 使用者展開的單日紀錄（date|mode）
// 每月排行榜：最新月份預設展開，其他月份預設收合；使用者點過就記住
const rankToggled = new Map();
let newestMonth = "";
const rankOpen = (m) => rankToggled.has(m) ? rankToggled.get(m) : m === newestMonth;

function renderMonths() {
  const el = $("#months");
  if (!el) return;
  if (!data.sessions.length) { el.innerHTML = `<div class="table-wrap"><div class="empty">${viewMode === "all" ? "尚無紀錄。" : `「${MODES[viewMode]}」目前還沒有紀錄。`}</div></div>`; return; }
  // 依月份分組（data.sessions 已由新到舊排序）
  const groups = new Map();
  data.sessions.forEach((s, idx) => {
    const m = s.date.slice(0, 7);
    if (!groups.has(m)) groups.set(m, []);
    groups.get(m).push({ s, idx });
  });
  // 各月每位選手的均分，供「較前次」比較
  const keys = [...groups.keys()];  // 新到舊
  newestMonth = keys[0] || "";
  const avgOf = new Map(keys.map((m) => [m, monthPlayerAvgs(groups.get(m))]));
  el.innerHTML = keys.map((m, i) => monthHtml(m, groups.get(m), avgOf, keys.slice(i + 1))).join("");
  // 編輯按鈕在可折疊的標題列裡，按下時不要同時展開／收合
  el.querySelectorAll("[data-edit]").forEach((b) => b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); openEditor(+b.dataset.edit); });
  el.querySelectorAll("details[data-month]").forEach((d) => d.ontoggle = () => {
    d.open ? openMonths.add(d.dataset.month) : openMonths.delete(d.dataset.month);
  });
  el.querySelectorAll("details[data-rank]").forEach((d) => d.ontoggle = () => rankToggled.set(d.dataset.rank, d.open));
  el.querySelectorAll("details[data-day]").forEach((d) => d.ontoggle = () => {
    d.open ? openDays.add(d.dataset.day) : openDays.delete(d.dataset.day);
  });
}

function monthPlayerAvgs(list) {
  const g = new Map();
  list.forEach(({ s }) => Object.entries(s.scores).forEach(([n, a]) => {
    const v = valid(a);
    if (v.length) g.set(n, (g.get(n) || []).concat(v));
  }));
  const res = new Map([...g].map(([n, v]) => [n, sum(v) / v.length]));
  const all = [...g.values()].flat();
  res.set("\u0000全體", all.length ? sum(all) / all.length : NaN);
  return res;
}

// 與該選手「上一個有打球的月份」比較
function diffHtml(name, avg, avgOf, olderMonths) {
  const pm = olderMonths.find((k) => avgOf.get(k).has(name));
  if (!pm) return { html: `<span class="muted">—</span>`, diff: null };
  const d = avg - avgOf.get(pm).get(name);
  const r = Math.round(d * 10) / 10;
  const cls = r > 0 ? "up" : r < 0 ? "down" : "muted";
  const arrow = r > 0 ? "↑" : r < 0 ? "↓" : "＝";
  return { html: `<span class="${cls}" title="與 ${monthLabel(pm)} 比較">${arrow} ${fmt(Math.abs(r))}</span>`, diff: d };
}

function monthHtml(m, list, avgOf, olderMonths) {
  const map = new Map();
  list.forEach(({ s }) => {
    for (const [name, arr] of Object.entries(s.scores)) {
      const g = valid(arr);
      if (!g.length) continue;
      if (!map.has(name)) map.set(name, { name, dates: new Set(), games: [], bestSeries: 0, fgames: [] });
      const p = map.get(name);
      p.dates.add(s.date);
      p.games.push(...g);
      p.fgames.push(...(s.frames[name] || []).filter(Boolean));
      p.bestSeries = Math.max(p.bestSeries, sum(g));
    }
  });
  const pts = byPoints() ? pointsMap(list.map(({ s }) => s)) : new Map();
  const rows = [...map.values()].map((p) => ({
    ...p, points: pts.get(p.name) ?? null, days: p.dates.size, total: sum(p.games), avg: sum(p.games) / p.games.length,
    high: Math.max(...p.games), over200: p.games.filter((x) => x >= 200).length, over250: p.games.filter((x) => x >= 250).length,
    ...rateFields(p.fgames),
  })).sort((a, b) => (a.points == null) - (b.points == null) || (b.points ?? 0) - (a.points ?? 0) || b.avg - a.avg);
  // 名次：本月有積分就依積分（同分同名次、沒積分的不排名），否則依均分
  const rankCell = (r, i) => !pts.size ? medal(i) : r.points == null ? '<span class="rk">—</span>' : medal(rows.findIndex((x) => x.points === r.points));
  const isFirst = (r, i) => (pts.size ? r.points === rows[0].points : i === 0);
  // 三個比率各自最好的值（開花率取最低）
  const bestOf = (k) => { const v = rows.map((r) => r[k]).filter((x) => x != null); return v.length ? (LOWER_BETTER.has(k) ? Math.min(...v) : Math.max(...v)) : null; };
  const bestRate = { strikeRate: bestOf("strikeRate"), spareRate: bestOf("spareRate"), splitRate: bestOf("splitRate") };
  const rateTd = (r, k) => `<td class="${r[k] != null && r[k] === bestRate[k] ? "best" : ""}">${pctCell(r[k])}</td>`;
  const all = rows.flatMap((r) => r.games);
  const bestAvg = Math.max(...rows.map((r) => r.avg));
  const monthHigh = Math.max(...all);
  const monthTotal = Math.max(...rows.map((r) => r.total)), monthSeries = Math.max(...rows.map((r) => r.bestSeries));
  rows.forEach((r) => Object.assign(r, { cmp: diffHtml(r.name, r.avg, avgOf, olderMonths) }));
  const improved = rows.filter((r) => r.cmp.diff > 0).sort((a, b) => b.cmp.diff - a.cmp.diff)[0];
  const badge = improved ? `<span class="badge">本月進步最多：${plink(improved.name)} ↑ ${fmt(improved.cmp.diff)}</span>` : "";
  const table = `<table class="stick2">
    <thead><tr><th>#</th><th>選手</th>${byPoints() ? "<th>積分</th>" : ""}<th>月均分</th><th>較前次</th><th>局數</th><th>月總分</th><th>單日最高總分</th><th>最高分</th><th>全倒率</th><th>補中率</th><th>開花率</th><th>Clean Game</th><th>200+ 局數</th><th>250+ 局數</th></tr></thead>
    <tbody>${rows.map((r, i) => `<tr class="${isFirst(r, i) ? "top1" : ""}"><td>${rankCell(r, i)}</td><td style="text-align:left">${plink(r.name)}</td>${byPoints() ? `<td class="${pts.size && isFirst(r, i) ? "best" : "strong"}">${numCell(r.points)}</td>` : ""}
      <td class="bar ${r.avg === bestAvg ? "best" : "strong"}" style="--w:${barW(r.avg, bestAvg)}">${fmt(r.avg)}</td><td>${r.cmp.html}</td><td>${r.games.length}</td>
      <td class="${r.total === monthTotal ? "best" : ""}">${r.total}</td><td class="${r.bestSeries === monthSeries ? "best" : ""}">${r.bestSeries}</td><td class="${r.high === monthHigh ? "best" : ""}">${r.high}</td>${rateTd(r, "strikeRate")}${rateTd(r, "spareRate")}${rateTd(r, "splitRate")}<td class="${r.clean && r.clean === bestOf("clean") ? "best" : ""}">${numCell(r.clean)}</td><td>${r.over200}</td><td>${r.over250}</td></tr>`).join("")}</tbody>
  </table>`;
  return `<section class="month" data-m="${m}">
    <details class="month-fold" data-rank="${m}" ${rankOpen(m) ? "open" : ""}>
    <summary class="month-head"><span class="mchev" aria-hidden="true"></span><h2><span class="yr">${m.slice(0, 4)}</span>${+m.slice(5)} 月</h2>${badge}</summary>
    <div class="table-wrap month-rank">${table}</div>
    <details class="recs" data-month="${m}" ${openMonths.has(m) ? "open" : ""}>
      <summary class="recs-head"><span class="mchev" aria-hidden="true"></span><h3>本月打球紀錄</h3><span class="p-sub">${list.length} 次</span></summary>
      <p class="color-key"><span><span class="game-high">■</span> 該局最高分</span><span><span class="day-high">■</span> 當日最高分</span>${list.some(({ s }) => s.videos.some(Boolean)) ? `<span><span class="vid demo">▶ 第 N 局</span> 點一下觀看該局影片</span>` : ""}${list.some(({ s }) => s.images.some(Boolean)) ? `<span><span class="img-btn demo">${IMG_ICON}</span> 點一下查看該局圖片</span>` : ""}${list.some(({ s }) => Object.keys(s.frames).length) ? `<span><span class="fr-score demo">190</span> 點分數查看該局 10 格紀錄</span>` : ""}</p>
      ${list.map(({ s, idx }) => sessionHtml(s, idx)).join("")}
    </details>
    </details>
  </section>`;
}

function sessionHtml(s, idx) {
  const league = s.mode === "league";
  const players = Object.entries(s.scores).filter(([, a]) => valid(a).length);
  const nGames = Math.max(0, ...players.map(([, a]) => a.length));
  const dayAll = players.flatMap(([, a]) => valid(a));
  const dayHigh = Math.max(...dayAll);
  const places = placesOf(s);
  const rows = players.map(([n, a]) => ({ n, a, g: valid(a) }))
    .map((r) => ({ ...r, tot: sum(r.g), avg: sum(r.g) / r.g.length, pl: places.get(r.n) }))
    .sort((p, q) => (league ? p.pl.order - q.pl.order : q.avg - p.avg));
  const bestAvg = Math.max(...rows.map((r) => r.avg));
  // 當日 10 格紀錄的全倒率／補中率／開花率（當天有人輸入 10 格才顯示這三欄）
  const hasFr = rows.some((r) => (s.frames[r.n] || []).some(Boolean));
  rows.forEach((r) => Object.assign(r, rateFields((s.frames[r.n] || []).filter(Boolean))));
  const dayBest = {};
  for (const k of ["strikeRate", "spareRate", "splitRate"]) {
    const v = rows.map((r) => r[k]).filter((x) => x != null);
    dayBest[k] = v.length ? (LOWER_BETTER.has(k) ? Math.min(...v) : Math.max(...v)) : null;
  }
  const rateCols = (r) => hasFr ? ["strikeRate", "spareRate", "splitRate"].map((k) => `<td class="${r[k] != null && r[k] === dayBest[k] && rows.filter((x) => x[k] != null).length > 1 ? "best" : ""}">${pctCell(r[k])}</td>`).join("") + `<td class="${r.clean && r.clean === dayClean ? "best" : ""}">${numCell(r.clean)}</td>` : "";
  const dayClean = Math.max(0, ...rows.map((r) => r.clean || 0));
  const dayRates = rateFields(rows.flatMap((r) => (s.frames[r.n] || []).filter(Boolean)));
  const gameHigh = Array.from({ length: nGames }, (_, i) => Math.max(...valid(rows.map((r) => r.a[i]))));
  const games = Array.from({ length: nGames }, (_, i) => i);
  const head = `<tr>${league ? "<th>名次</th>" : ""}<th>選手</th>${games.map((i) => `<th><span class="gh">${s.videos[i] ? `<a class="vid" href="${esc(s.videos[i])}" target="_blank" rel="noopener" title="觀看第 ${i + 1} 局影片">▶ 第 ${i + 1} 局</a>` : `第 ${i + 1} 局`}${s.images[i] ? imgBtn(s.images[i], `${s.date}　第 ${i + 1} 局`) : ""}</span></th>`).join("")}<th>總分</th><th>均分</th>${hasFr ? "<th>全倒率</th><th>補中率</th><th>開花率</th><th>Clean Game</th>" : ""}</tr>`;
  const body = rows.map((r) => `<tr class="${league && r.pl.place === 1 ? "top1" : ""}">
    ${league ? `<td>${medal(r.pl.place - 1)}</td>` : ""}
    <td>${plink(r.n)}</td>
    ${games.map((i) => {
      const v = r.a[i];
      const cls = typeof v !== "number" ? "" : v === dayHigh ? "day-high" : v === gameHigh[i] ? "game-high" : "";
      const fr = typeof v === "number" && s.frames[r.n]?.[i];
      return `<td class="${cls}">${typeof v !== "number" ? "—" : fr ? `<button type="button" class="fr-score" data-frs="${idx}" data-frn="${esc(r.n)}" data-frg="${i}" title="查看 10 格紀錄">${v}</button>` : v}</td>`;
    }).join("")}
    <td>${r.tot}</td><td class="${r.avg === bestAvg ? "best" : "strong"}">${fmt(r.avg)}</td>${rateCols(r)}</tr>`).join("");
  const gameAvgs = games.map((i) => {
    const col = valid(rows.map((r) => r.a[i]));
    return `<td>${col.length ? fmt(sum(col) / col.length) : "—"}</td>`;
  }).join("");
  const foot = `<tfoot><tr>${league ? "<td></td>" : ""}<td>各局均分</td>${gameAvgs}<td>${sum(dayAll)}</td><td>${fmt(sum(dayAll) / dayAll.length)}</td>${hasFr ? `<td>${pctCell(dayRates.strikeRate)}</td><td>${pctCell(dayRates.spareRate)}</td><td>${pctCell(dayRates.splitRate)}</td><td>${numCell(dayRates.clean)}</td>` : ""}</tr></tfoot>`;
  const key = keyOf(s);
  return `<details class="session" data-day="${esc(key)}" ${openDays.has(key) ? "open" : ""}>
    <summary class="session-head"><span class="chev" aria-hidden="true"></span><h3><span class="d-full">${esc(s.date)}</span><span class="d-short">${esc(s.date.slice(5).split("-").map(Number).join("/"))}</span></h3><span class="sh-tag">${modeTag(s.mode)}</span><span class="sh-place">${esc(s.note) || '<span class="muted">—</span>'}</span><span class="sh-num">${rows.length} 人</span><span class="sh-num">${isStep(s) ? nGames : Math.max(0, ...rows.map((r) => valid(r.a).length))} 局</span><span class="sh-edit"><button type="button" class="edit-only" data-edit="${idx}">編輯</button></span></summary>
    ${isLadder(s) ? ladderHtml(s) + (ladder5(s).final ? "" : '<p class="session-note">賽制還沒打完，下表名次暫依讓分後總分</p>')
      : league ? '<p class="session-note" title="同分時依序比較最高一局、第二高一局……（皆含加分）">依加分後總分排名，同分比最高局</p>' : ""}
    <div class="table-wrap"><table class="${league ? "league-table stick2" : "stick1"}"><thead>${head}</thead><tbody>${body}</tbody>${foot}</table></div></details>`;
}

/* ---------- 個人頁面 ---------- */
function routeHash() {
  const m = location.hash.match(/^#p=(.+)$/);
  if (m) openPlayer(decodeURIComponent(m[1]));
  else if ($("#player").open) $("#player").close();
}
window.addEventListener("hashchange", routeHash);
$("#player").addEventListener("close", () => {
  if (location.hash.startsWith("#p=")) history.replaceState(null, "", location.pathname + location.search);
});
// 重整網頁：先立刻顯示載入動畫、關掉即時連線，再重新載入（手機上才不會看起來沒反應）
$("#btnReload").onclick = () => {
  if (!$("#pageLoader")) document.body.insertAdjacentHTML("afterbegin", `<div id="pageLoader" class="page-loader" role="status" aria-label="載入中"><div class="spinner"></div><p>重新整理中…</p></div>`);
  try { if (sb) sb.removeAllChannels(); } catch (e) { /* 略過 */ }
  requestAnimationFrame(() => setTimeout(() => location.reload(), 30));
};
$("#tvClose").onclick = () => $("#topView").close();
$("#pClose").onclick = () => $("#player").close();

// 選手頁各區塊的展開狀態（歷史紀錄預設收合、其他預設展開；資料自動更新時保留使用者的選擇）
const pFold = new Map();
const pFoldOpen = (k) => pFold.has(k) ? pFold.get(k) : k !== "days";
function openPlayer(name) {
  const stats = playerStats().sort((a, b) => b.avg - a.avg);
  const p = stats.find((x) => x.name === name);
  if (!p) return;
  const rank = stats.indexOf(p) + 1;
  // 歷史紀錄（新到舊）
  const days = data.sessions.filter((s) => valid(s.scores[name]).length).map((s) => {
    const a = s.scores[name], g = valid(a);
    const pl = placesOf(s).get(name);
    const avg = sum(g) / g.length;
    return { s, a, g, avg, tot: sum(g), place: pl.place, people: pl.people };
  });
  let highDate = "", seriesDate = "";
  days.forEach((d) => {
    if (!highDate && d.g.includes(p.high)) highDate = d.s.date;
    if (!seriesDate && d.tot === p.bestSeries) seriesDate = d.s.date;
  });
  // 每月
  const months = new Map();
  [...days].reverse().forEach((d) => {
    const m = d.s.date.slice(0, 7);
    if (!months.has(m)) months.set(m, { m, games: [], dates: new Set() });
    const x = months.get(m);
    x.games.push(...d.g); x.dates.add(d.s.date);
  });
  const mlist = [...months.values()].map((x) => ({ ...x, days: x.dates.size, avg: sum(x.games) / x.games.length, total: sum(x.games), high: Math.max(...x.games) }));
  mlist.forEach((x, i) => x.diff = i ? x.avg - mlist[i - 1].avg : null);
  mlist.reverse();
  const bestMonth = Math.max(...mlist.map((x) => x.avg));

  const cards = [
    ["生涯均分", fmt(p.avg), `排名 ${rank} / ${stats.length}・${p.count} 局・${p.days} 天`],
    ["最高分", p.high, highDate],
    ["單日最高總分", p.bestSeries, seriesDate],
    ["200+ 局數", p.over200, p.count ? `占 ${fmt((p.over200 / p.count) * 100)}%` : ""],
    ["250+ 局數", p.over250, p.count ? `占 ${fmt((p.over250 / p.count) * 100)}%` : ""],
  ];
  // 10 格紀錄統計
  const fgames = days.flatMap((d) => (d.s.frames[name] || []).filter(Boolean));
  const fr = frameRates(fgames);
  const pct = (a, b) => (b ? `${fmt((a / b) * 100)}<small class="unit">%</small>` : "—");
  const rates = [
    ["全倒率", pct(fr.strike, fr.fresh), fr.fresh ? `${fr.strike} / ${fr.fresh}` : ""],
    ["補中率", pct(fr.spare, fr.chance), fr.chance ? `${fr.spare} / ${fr.chance}` : ""],
    ["開花率", pct(fr.split, fr.fresh), fr.fresh ? `${fr.split} / ${fr.fresh}` : ""],
    ["Clean Game %", pct(fr.clean, fr.games), fr.games ? `${fr.clean} / ${fr.games}` : ""],
  ];
  const ratesHtml = `<div class="rates">${rates.map(([l, v, sub]) => `<div class="rate"><div class="label">${l}</div><div class="value">${v}</div><div class="sub">${sub}</div></div>`).join("")}</div>
    <p class="rates-note">${fr.games ? `依 ${fr.games} 局 10 格紀錄計算` : "還沒有 10 格紀錄，輸入後會自動計算"}</p>`;
  const diffCell = (d) => {
    if (d == null) return `<td><span class="muted">—</span></td>`;
    const r = Math.round(d * 10) / 10;
    return `<td><span class="${r > 0 ? "up" : r < 0 ? "down" : "muted"}">${r > 0 ? "↑" : r < 0 ? "↓" : "＝"} ${fmt(Math.abs(r))}</span></td>`;
  };
  const monthTable = `<table><thead><tr><th>月份</th><th>月均分</th><th>較前次</th><th>月總分</th><th>局數</th><th>出席日數</th><th>最高分</th></tr></thead><tbody>` +
    mlist.map((x) => `<tr><td>${monthLabel(x.m)}</td><td class="${x.avg === bestMonth ? "best" : "strong"}">${fmt(x.avg)}</td>${diffCell(x.diff)}<td>${x.total}</td><td>${x.games.length}</td><td>${x.days}</td><td>${x.high}</td></tr>`).join("") + `</tbody></table>`;
  const nGames = Math.max(...days.map((d) => d.a.length));
  const bestDay = Math.max(...days.map((d) => d.avg));
  days.forEach((d) => { const t = frameRates((d.s.frames?.[name] || []).filter(Boolean)); d.clean = t.games ? (t.clean / t.games) * 100 : null; });
  const bestClean = Math.max(0, ...days.map((d) => d.clean || 0));
  const dayTable = `<table><thead><tr><th>日期</th>${Array.from({ length: nGames }, (_, i) => `<th>第 ${i + 1} 局</th>`).join("")}<th>總分</th><th>均分</th><th>Clean Game %</th><th>當日名次</th></tr></thead><tbody>` +
    days.map((d) => `<tr><td>${(d.s.frames?.[name] || []).some(Boolean)
      ? `<button type="button" class="fr-score" data-frday="${data.sessions.indexOf(d.s)}" data-frn="${esc(name)}" title="查看當日 10 格明細">${esc(d.s.date)}</button>`
      : esc(d.s.date)}</td>${Array.from({ length: nGames }, (_, i) => {
      const v = d.a[i];
      const cls = typeof v !== "number" ? "" : v === p.high ? "day-high" : v >= 200 ? "game-high" : "";
      return `<td class="${cls}">${typeof v === "number" ? v : "—"}</td>`;
    }).join("")}<td>${d.tot}</td><td class="${d.avg === bestDay ? "best" : "strong"}">${fmt(d.avg)}</td><td class="${d.clean && d.clean === bestClean ? "best" : ""}">${pctCell(d.clean)}</td><td>${d.place} / ${d.people}</td></tr>`).join("") + `</tbody></table>`;

  // 200+ 紀錄：前 10 高分
  const tops = days.flatMap((d) => d.a.map((v, gi) => ({ v, gi, d })))
    .filter((x) => typeof x.v === "number" && x.v >= 200)
    .sort((a, b) => b.v - a.v || b.d.s.date.localeCompare(a.d.s.date) || a.gi - b.gi);
  const topTable = tops.length
    ? `<table><thead><tr><th>#</th><th>分數</th><th>日期</th><th>局次</th><th>地點</th></tr></thead><tbody>` +
      tops.slice(0, 10).map((x, i) => {
        const si = data.sessions.indexOf(x.d.s), fr = x.d.s.frames?.[name]?.[x.gi];
        const sc = fr ? `<button type="button" class="fr-score" data-frs="${si}" data-frn="${esc(name)}" data-frg="${x.gi}" title="查看 10 格紀錄">${x.v}</button>` : x.v;
        return `<tr><td>${i + 1}</td><td class="${x.v === p.high ? "day-high" : "game-high"}">${sc}</td><td>${esc(x.d.s.date)}</td><td>第 ${x.gi + 1} 局</td><td>${esc(x.d.s.note || "—")}</td></tr>`;
      }).join("") + `</tbody></table>`
    : `<p class="muted p-empty">還沒有 200 分以上的紀錄。</p>`;
  const fold = (key, title, sub, body) => `<details class="month-fold p-fold" data-pfold="${key}" ${pFoldOpen(key) ? "open" : ""}>
    <summary class="month-head p-head"><span class="mchev" aria-hidden="true"></span><h3>${title}</h3>${sub ? `<span class="p-sub">${sub}</span>` : ""}</summary>${body}</details>`;

  $("#pName").innerHTML = `${esc(name)} ${modeTag(viewMode)}`;
  $("#pBody").innerHTML = `
    <div class="cards">${cards.map(([l, v, sub]) => `<div class="card"><div class="label">${l}</div><div class="value">${v}</div><div class="sub">${esc(sub)}</div></div>`).join("")}</div>
    ${ratesHtml}
    ${fold("month", "每月均分", `${mlist.length} 個月`, `<div class="table-wrap">${monthTable}</div>`)}
    ${fold("top", "200+ 紀錄", tops.length ? `共 ${tops.length} 局${tops.length > 10 ? "・顯示前 10 高" : ""}` : "", tops.length ? `<div class="table-wrap">${topTable}</div>` : topTable)}
    ${fold("days", "歷史紀錄", `${new Set(days.map((d) => d.s.date)).size} 天${new Set(days.map((d) => d.s.date)).size !== days.length ? `・${days.length} 筆` : ""}`, `<p class="color-key"><span class="day-high">■</span> 個人最高分　<span class="game-high">■</span> 200 分以上</p>
    <div class="table-wrap">${dayTable}</div>`)}`;
  $("#pBody").querySelectorAll("details[data-pfold]").forEach((d) => d.ontoggle = () => pFold.set(d.dataset.pfold, d.open));
  if (!$("#player").open) $("#player").showModal();
  $("#player").scrollTop = 0;
}

/* ---------- 每局圖片 ---------- */
const IMG_ICON = `<svg viewBox="0 0 20 16" aria-hidden="true"><rect x="1" y="1" width="18" height="14" rx="3" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="6.5" cy="5.5" r="1.6" fill="currentColor"/><path d="M2 13l5-4.5 3.5 3 3-2.5L18 13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`;
const imgBtn = (url, title) => `<button type="button" class="img-btn" data-img="${esc(url)}" data-title="${esc(title)}" title="查看圖片">${IMG_ICON}</button>`;
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-img]");
  if (!b) return;
  $("#imgShow").src = b.dataset.img;
  $("#imgTitle").textContent = b.dataset.title || "";
  $("#imgView").showModal();
});
$("#imgClose").onclick = () => $("#imgView").close();
$("#imgView").addEventListener("click", (e) => { if (e.target.id === "imgView" || e.target.id === "imgShow") $("#imgView").close(); });
$("#imgView").addEventListener("close", () => { $("#imgShow").removeAttribute("src"); });

// 上傳前先縮小（長邊最多 1920px）並轉成 JPEG，節省空間
function shrinkImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, 1920 / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      c.toBlob((b) => (b ? resolve(b) : reject(new Error("圖片轉換失敗"))), "image/jpeg", 0.85);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("無法讀取這個圖片檔")); };
    img.src = url;
  });
}
async function uploadImage(file, game) {
  if (!sb || !isEditor) throw new Error("需要管理員登入才能上傳圖片");
  const blob = await shrinkImage(file);
  const date = $("#edDate").value || "nodate";
  const path = `${date}/${getEdMode()}-g${game + 1}-${Date.now().toString(36)}.jpg`;
  const { error } = await sb.storage.from("photos").upload(path, blob, { contentType: "image/jpeg", upsert: false });
  if (error) throw error;
  return sb.storage.from("photos").getPublicUrl(path).data.publicUrl;
}

/* 刪除用不到的圖片：網頁上移除、換掉或整筆刪除後，Storage 裡的檔案也一起刪掉 */
const PHOTO_PREFIX = "/storage/v1/object/public/photos/";
const photoPath = (u) => {
  try { const p = new URL(u).pathname, i = p.indexOf(PHOTO_PREFIX); return i < 0 ? null : decodeURIComponent(p.slice(i + PHOTO_PREFIX.length)); }
  catch { return null; }
};
const usedPhotos = () => new Set(allSessions.flatMap((s) => s.images).map((u) => u && photoPath(u)).filter(Boolean));
// 只刪除目前沒有任何紀錄在用的檔案
async function removePhotos(urls) {
  if (!sb || !isEditor || !online) return;
  const used = usedPhotos();
  const paths = [...new Set(urls.map((u) => u && photoPath(u)).filter((p) => p && !used.has(p)))];
  if (!paths.length) return;
  const { error } = await sb.storage.from("photos").remove(paths);
  if (error) console.error(error);
}
// 清掉以前留下的孤兒檔案（只刪 6 小時以前上傳、且沒有紀錄在用的，避免誤刪別人正在編輯中剛上傳的圖）
// graceMs：只刪這麼久以前上傳的；手動清理時用較短的時間。回傳 { total, used, removed } 方便顯示結果
let sweeping = false;
async function sweepPhotos(graceMs = 6 * 3600e3) {
  if (!sb || !isEditor || !online || sweeping) return null;
  sweeping = true;
  let total = 0;
  try {
    const bucket = sb.storage.from("photos"), used = usedPhotos(), cutoff = Date.now() - graceMs, orphans = [];
    const scan = async (dir) => {
      const { data, error } = await bucket.list(dir, { limit: 1000 });
      if (error) throw error;
      for (const f of data || []) {
        const p = dir ? `${dir}/${f.name}` : f.name;
        if (!f.id) { await scan(p); continue; }   // 資料夾
        total++;
        const t = Date.parse(f.created_at || f.updated_at || "");
        if (!used.has(p) && (!t || t < cutoff)) orphans.push(p);
      }
    };
    await scan("");
    let removed = 0;
    for (let i = 0; i < orphans.length; i += 100) {
      const { data, error } = await bucket.remove(orphans.slice(i, i + 100));
      if (error) throw error;
      removed += (data || []).length;
    }
    return { total, used: used.size, orphans: orphans.length, removed };
  } catch (e) { console.error("清理圖片失敗", e); throw e; }
  finally { sweeping = false; }
}
const sweepQuiet = () => sweepPhotos().catch(() => {});
$("#phClean").onclick = async () => {
  const b = $("#phClean"), msg = $("#phMsg");
  b.disabled = true; msg.textContent = "清理中…";
  try {
    const r = await sweepPhotos(10 * 60e3);   // 手動：只保留 10 分鐘內剛上傳的
    if (!r) msg.textContent = "請先以管理員登入，並確認目前是線上資料。";
    else if (!r.total) msg.textContent = "讀不到任何圖片檔案。若後台明明有圖片，請確認已執行 migrate-007-photo-cleanup.sql。";
    else if (r.orphans && !r.removed) msg.textContent = `找到 ${r.orphans} 張未使用的圖片，但沒有刪除成功，請確認已執行 migrate-007。`;
    else msg.textContent = `共 ${r.total} 張圖片，使用中 ${r.total - r.orphans} 張，已刪除 ${r.removed} 張。`;
  } catch (e) { msg.textContent = "清理失敗：" + (e.message || e); }
  b.disabled = false;
};

/* ---------- 地點下拉選單 ---------- */
const NEW_PLACE = "__new_place__";
let placeList = null; // 線上地點表 [{name, created_at}]；讀不到時為 null，改用紀錄裡出現過的地點
const lastUsed = (name) => allSessions.find((s) => s.note.trim() === name)?.date || "";
// 地點清單：最近使用（或最近新增）的排前面
function knownPlaces() {
  if (!placeList) return [...new Set(allSessions.map((s) => s.note.trim()).filter(Boolean))];
  const key = (p) => { const u = lastUsed(p.name), c = (p.created_at || "").slice(0, 10); return u > c ? u : c; };
  return [...placeList].sort((a, b) => key(b).localeCompare(key(a)) || a.name.localeCompare(b.name, "zh-Hant")).map((p) => p.name);
}
// 儲存紀錄時，新地點自動加入清單
async function ensurePlace(name) {
  if (!name || !sb || !online || !placeList || placeList.some((p) => p.name === name)) return;
  const { error } = await sb.from("places").upsert({ name }, { onConflict: "name" });
  if (error) console.error(error);
}
function fillPlaces(selected) {
  const list = knownPlaces();
  if (selected && !list.includes(selected)) list.unshift(selected);
  $("#edPlace").innerHTML = list.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join("") +
    `<option value="${NEW_PLACE}">＋ 新增地點…</option>`;
  $("#edPlace").value = selected || list[0] || NEW_PLACE;
  $("#edNote").value = "";
  syncPlace();
}
function syncPlace() {
  const isNew = $("#edPlace").value === NEW_PLACE;
  $("#edNote").hidden = !isNew;
  if (isNew && $("#editor").open) $("#edNote").focus();
}
$("#edPlace").onchange = syncPlace;
const getPlace = () => ($("#edPlace").value === NEW_PLACE ? $("#edNote").value.trim() : $("#edPlace").value);

/* ---------- 日期欄：顯示成 2026/12/3，點一下開啟系統的日期選擇器 ---------- */
function syncDateText() {
  const v = $("#edDate").value;
  $("#edDateText").textContent = v ? v.split("-").map(Number).join("/") : "選擇日期";
}
$("#edDate").addEventListener("input", syncDateText);
$("#edDate").addEventListener("change", syncDateText);
$("#edDate").addEventListener("click", () => { try { $("#edDate").showPicker?.(); } catch (e) { /* 部分瀏覽器不支援 */ } });


/* ---------- 10 格計分 ----------
   一局的 10 格紀錄存成 { r: [每一球倒瓶數], s: [開花那一球在 r 裡的位置] } */
// 一局 10 格的分數：打完才算分，還沒打完的局為 null（不計入任何統計）
const gameScore = (g) => { const b = bowlGame(g.r); return b.done ? b.total : null; };
const frDoneG = (g) => !!g && bowlGame(g.r).done;
// 編輯畫面「10 格」按鈕的文字
const frLabel = (g) => !g ? "10 格" : frDoneG(g) ? "✓ 10 格" : `… 第 ${bowlGame(g.r).frame + 1} 格`;
function bowlGame(rolls) {
  const fr = Array.from({ length: 10 }, () => ({ marks: [], idx: [], cum: null }));
  let f = 0, ball = 0, fresh = true, left = 10, done = false;
  const freshAt = [];   // 每一球是不是新一輪（10 瓶全站）的第一球
  for (let i = 0; i < rolls.length && !done; i++) {
    const v = rolls[i], F = fr[f], wasFresh = fresh;
    freshAt.push(wasFresh);
    F.marks.push(wasFresh ? (v === 10 ? "X" : v === 0 ? "-" : String(v)) : (v === left ? "/" : v === 0 ? "-" : String(v)));
    F.idx.push(i);
    if (f < 9) {
      if (wasFresh && v === 10) { f++; ball = 0; fresh = true; left = 10; }
      else if (ball === 0) { ball = 1; fresh = false; left = 10 - v; }
      else { f++; ball = 0; fresh = true; left = 10; }
    } else {
      ball++;
      if (wasFresh) { if (v === 10) { fresh = true; left = 10; } else { fresh = false; left = 10 - v; } }
      else { fresh = true; left = 10; }
      const r = F.idx.map((k) => rolls[k]);
      if (ball === 3 || (ball === 2 && r[0] !== 10 && r[0] + r[1] < 10)) done = true;
    }
  }
  // 每格累計分數（還缺後面的球時先空著）
  let run = 0;
  for (let k = 0; k < 10; k++) {
    const F = fr[k];
    if (!F.idx.length) break;
    const st = F.idx[0], R = (j) => rolls[st + j];
    let sc = null;
    if (k < 9) {
      if (F.marks[0] === "X") sc = R(1) != null && R(2) != null ? 10 + R(1) + R(2) : null;
      else if (F.marks[1] === "/") sc = R(2) != null ? 10 + R(2) : null;
      else if (F.idx.length === 2) sc = R(0) + R(1);
    } else if (done) sc = F.idx.reduce((a, j) => a + rolls[j], 0);
    if (sc == null) break;
    run += sc; F.cum = run;
  }
  return { frames: fr, done, total: done ? run : null, fresh, left: done ? 0 : fresh ? 10 : left, frame: Math.min(f, 9), freshAt };
}
// 讀進來的 10 格資料檢查：每球 0–10 的整數、合法的紀錄（可以是還沒打完的一局，從第 1 格連續填起）
function cleanFrames(g) {
  if (!g || !Array.isArray(g.r) || !g.r.length || g.r.length > 21) return null;
  const r = g.r.map(Number);
  if (r.some((v) => !Number.isInteger(v) || v < 0 || v > 10)) return null;
  const b = bowlGame(r);
  if (b.frames.flatMap((F) => F.idx).length !== r.length) return null;
  // 開花只能是新一輪的第一球、倒 1–8 瓶
  const s = [...new Set((Array.isArray(g.s) ? g.s : []).map(Number))].filter((i) => b.freshAt[i] && r[i] >= 1 && r[i] <= 8).sort((x, y) => x - y);
  return { r, s };
}
/* 以「格」為單位的 10 格資料：fr = [[第1格各球], …, [第10格各球]]，可以有尚未填的空格 */
function rollsToFrames(g) {
  const b = bowlGame(g.r), fr = b.frames.map((F) => F.idx.map((i) => g.r[i]));
  const sp = new Set();
  b.frames.forEach((F, f) => F.idx.forEach((i, j) => { if ((g.s || []).includes(i)) sp.add(`${f}:${j}`); }));
  return { fr, sp };
}
// 某一格第 j 球能不能打、打之前是不是全新一輪、剩幾瓶
function ballState(fr, f, j) {
  const a = fr[f];
  if (j > a.length) return { ok: false };
  if (f < 9) {
    if (j === 0) return { ok: true, fresh: true, left: 10 };
    if (j === 1 && a[0] < 10) return { ok: true, fresh: false, left: 10 - a[0] };
    return { ok: false };
  }
  if (j === 0) return { ok: true, fresh: true, left: 10 };
  if (j === 1) return a[0] === 10 ? { ok: true, fresh: true, left: 10 } : { ok: true, fresh: false, left: 10 - a[0] };
  if (j === 2) {
    if (a[1] == null) return { ok: false };
    if (a[0] === 10) return a[1] === 10 ? { ok: true, fresh: true, left: 10 } : { ok: true, fresh: false, left: 10 - a[1] };
    if (a[0] + a[1] === 10) return { ok: true, fresh: true, left: 10 };
  }
  return { ok: false };
}
const frameDone = (fr, f) => {
  const a = fr[f];
  return f < 9 ? a[0] === 10 || a.length === 2 : a.length === 3 || (a.length === 2 && a[0] !== 10 && a[0] + a[1] < 10);
};
// 每格的符號與累計分數（中間有空格時，後面的累計先空著）
function scoreFrames(fr) {
  const out = [];
  let run = 0, stop = false;
  for (let f = 0; f < 10; f++) {
    const a = fr[f], marks = [];
    let fresh = true, left = 10;
    a.forEach((v) => {
      marks.push(fresh ? (v === 10 ? "X" : v === 0 ? "-" : String(v)) : (v === left ? "/" : v === 0 ? "-" : String(v)));
      if (fresh) { if (v === 10) left = 10; else { fresh = false; left = 10 - v; } } else { fresh = true; left = 10; }
    });
    let sc = null;
    if (!stop && frameDone(fr, f)) {
      const next = [];
      for (let g = f + 1; g < 10 && next.length < 2; g++) { next.push(...fr[g]); if (!frameDone(fr, g)) break; }
      if (f === 9) sc = sum(a);
      else if (a[0] === 10) sc = next.length >= 2 ? 10 + next[0] + next[1] : null;
      else if (a[0] + a[1] === 10) sc = next.length >= 1 ? 10 + next[0] : null;
      else sc = a[0] + a[1];
    }
    if (sc == null) stop = true; else run += sc;
    out.push({ marks, cum: sc == null ? null : run });
  }
  const done = fr.every((_, f) => frameDone(fr, f));
  return { frames: out, done, total: done ? run : null, run };
}
// 依目前已輸入的球，剩下的每一球都打最好（全倒／補中）時可以拿到的最高分；還沒輸入任何一球時為 0
function maxScore(fr) {
  if (!fr.some((a) => a.length)) return 0;
  const best = fr.map((a) => [...a]);
  for (let f = 0; f < 10; f++) {
    for (let st = ballState(best, f, best[f].length); st.ok; st = ballState(best, f, best[f].length)) best[f].push(st.left);
  }
  return scoreFrames(best).run;
}
// 10 格計分板；editable 時每一球都可以點，cur = 目前要輸入的那一球
function boardFrames(fr, sp, cur = null, editable = false) {
  const sc = scoreFrames(fr);
  return `<div class="fboard${editable ? " editable" : ""}">${sc.frames.map((F, f) => {
    // 第 1–9 格的全倒畫在右邊那一小格（跟球館計分螢幕一樣）
    const cells = f < 9 && fr[f][0] === 10 ? [{ m: "", j: 0 }, { m: "X", j: 0 }]
      : Array.from({ length: f === 9 ? 3 : 2 }, (_, j) => ({ m: F.marks[j] ?? "", j }));
    return `<div class="fb${f === 9 ? " f10" : ""}${cur && cur.f === f ? " cur" : ""}" data-f="${f}">
    <div class="fb-n">${f + 1}</div>
    <div class="fb-m">${cells.map((c, k) => {
      const on = cur && cur.f === f && cur.j === c.j && (k === cells.length - 1 || cells[k + 1].j !== c.j);
      const cls = [c.m === "X" ? "x" : c.m === "/" ? "sl" : "", sp.has(`${f}:${c.j}`) && c.m ? "sp" : "", on ? "on" : ""].join(" ").trim();
      return `<span class="${cls}"${editable ? ` data-f="${f}" data-j="${c.j}"` : ""}>${c.m}</span>`;
    }).join("")}</div>
    <div class="fb-c">${F.cum ?? ""}</div></div>`;
  }).join("")}</div>`;
}
function boardHtml(g) {
  const { fr, sp } = rollsToFrames(g);
  return boardFrames(fr, sp);
}

/* 全倒率／補中率／開花率：只用有 10 格紀錄的局計算
   全倒率 = 全倒次數 ÷ 全新一輪（10 瓶全站）的球數
   補中率 = 補中次數 ÷ 第一球沒全倒、要補的次數
   開花率 = 開花次數 ÷ 全新一輪的球數 */
function frameRates(games) {
  games = games.filter(frDoneG);   // 還沒打完的局不算
  const t = { games: games.length, fresh: 0, strike: 0, chance: 0, spare: 0, split: 0, clean: 0 };
  for (const g of games) {
    const b = bowlGame(g.r);
    let left = 10;
    g.r.forEach((v, i) => {
      if (b.freshAt[i]) { t.fresh++; if (v === 10) t.strike++; else left = 10 - v; }
      else { t.chance++; if (v === left) t.spare++; }
    });
    t.split += (g.s || []).length;
    // Clean Game：10 格都是全倒或補中（第 10 格只看有沒有全倒／補中，獎勵球不算開格）
    if (b.frames.every((F) => F.marks[0] === "X" || F.marks[1] === "/")) t.clean++;
  }
  return t;
}

/* 輸入 10 格的視窗：點計分板上的任一格可跳過去修改 */
let frEdit = null; // { ri, gi, fr, sp, cur: {f, j} | null }
const firstHole = (fr) => { const f = fr.findIndex((_, k) => !frameDone(fr, k)); return f < 0 ? null : { f, j: fr[f].length }; };
// row：要寫入的那一列（{ name, scores, frames }）；redraw：寫入後重畫的函式
function openFrameEditor(ri, gi, row = edRows[ri], redraw = drawGrid) {
  const g = row.frames?.[gi];
  const { fr, sp } = g ? rollsToFrames(g) : { fr: Array.from({ length: 10 }, () => []), sp: new Set() };
  frEdit = { ri, gi, fr, sp, cur: firstHole(fr), row, redraw };
  duel = null;
  $("#frameDlg").classList.remove("duel");
  $("#frTitle").textContent = `${row.name.trim() || "選手"}・第 ${gi + 1} 局`;
  $("#frClear").hidden = !g;
  $("#frError").textContent = "";
  drawFrameEditor();
  $("#frameDlg").showModal();
}
/* 統一輸入：同一局的所有選手在同一個視窗輸入 10 格（淘汰賽是對戰的兩位）。
   sides 各自有 { name, fr, sp, cur, bonus }，frEdit 指向目前正在輸入的那一位；點另一位才會切換 */
let duel = null;
function makeSide(name, g, v, bonus, row = null) {
  const { fr, sp } = g ? rollsToFrames(g) : { fr: Array.from({ length: 10 }, () => []), sp: new Set() };
  const x = { name, row, fr, sp, cur: firstHole(fr), had: !!g, score: !g && typeof v === "number" && !Number.isNaN(v) ? v : null, bonus: bonus ? String(bonus) : "" };
  x.orig = sideSig(x);
  return x;
}
const sideSig = (x) => JSON.stringify([packFrames(x.fr, x.sp), x.bonus]);   // 用來判斷有沒有改過，沒改的不寫入
const sideOf = (s, name, gi) => makeSide(name, s.frames[name]?.[gi], s.scores[name]?.[gi], s.mode === "league" ? s.bonus[name] ?? lastBonus(name) : "");
function openDuel(s, gi) {
  let names;
  if (isStep(s)) names = step5(s).games[gi]?.names;
  else if (isLadder(s)) names = ladder5(s).games[gi]?.pos || s.format.seeds;   // 積分賽：五位都打，照當局位置排
  else {   // 一般群組：已經有資料的人；還沒有人輸入時，先列上一次同類型出席的選手
    names = [...new Set([...Object.keys(s.scores), ...Object.keys(s.frames)])];
    if (!names.length) names = Object.keys(allSessions.find((x) => x.mode === s.mode && keyOf(x) !== keyOf(s) && hasScores(x))?.scores || {});
    if (!names.length) names = knownPlayers().slice(0, 1);
  }
  if (!names?.length) return alert("還沒有選手，請先按「輸入我的分數」新增選手。");
  showDuel({ key: keyOf(s), gi, sides: names.map((n) => sideOf(s, n, gi)), league: s.mode === "league", add: !isLadder(s),
    title: isStep(s) ? `淘汰賽 G${gi + 1}` : isLadder(s) ? `積分賽 G${gi + 1}` : `第 ${gi + 1} 局` });
}
// 編輯畫面的統一輸入：先寫回編輯表格，按儲存／完成時才存進資料庫
function openEdDuel(gi) {
  const rows = edStep ? (edStepGames()[gi]?.names || []).map((n) => edRows.find((x) => x.name === n)) : edRows.filter((x) => x.name.trim());
  if (!rows.length) { $("#edError").textContent = "請先選擇選手。"; return; }
  showDuel({ gi, sides: rows.map((r) => makeSide(r.name.trim(), r.frames?.[gi], parseScore((r.scores[gi] ?? "").trim()), r.bonus, r)), local: true, league: getEdMode() === "league",
    title: edStep ? `淘汰賽 G${gi + 1}` : edLadder ? `積分賽 G${gi + 1}` : `第 ${gi + 1} 局` });
}
function showDuel(d) {
  const { sides } = d;
  duel = { dirty: false, ...d };
  frEdit = sides.find((x) => x.score == null && !scoreFrames(x.fr).done) || sides[0];   // 從還沒打完的那位開始
  $("#frTitle").textContent = d.title;
  $("#frClear").hidden = true;
  $("#frError").textContent = "";
  $("#frameDlg").classList.add("duel");
  drawFrameEditor();
  $("#frameDlg").showModal();
  $("#frameDlg").scrollTop = 0;
}
// 群組與編輯畫面的「統一輸入」按鈕列：一局一個
const uniBtns = (n, attr, label, cur = -1) => `<div class="uni"><span class="uni-l">統一輸入</span>${Array.from({ length: n }, (_, g) => `<button type="button" class="${g === cur ? "primary" : ""}" ${attr(g)}>${label(g)}</button>`).join("")}</div>`;
function groupUni(s) {
  const key = esc(keyOf(s)), attr = (g) => `data-duel="${key}" data-dg="${g}"`;
  const used = Math.max(0, ...[...Object.values(s.scores), ...Object.values(s.frames)].map((a) => a.length));
  return uniBtns(Math.max(5, used + 1), attr, (g) => `第 ${g + 1} 局`);
}
function duelSwitch(x) {
  if (x === frEdit) return;
  frEdit = x;
  frEdit.cur = firstHole(x.fr);
}
function drawDuel() {
  const many = duel.sides.length > 2;   // 人多時只展開正在輸入的那位，其他人縮成一行
  $("#frBoard").innerHTML = duel.sides.map((x, i) => {
    const on = x === frEdit, full = on || !many, sc = scoreFrames(x.fr), any = x.fr.some((a) => a.length);
    const pts = sc.done ? `總分 <b>${sc.total}</b>` : any ? `MAX <b>${maxScore(x.fr)}</b>` : x.score != null ? `已輸入 <b>${x.score}</b>` : "";
    return `<div class="duel-side${on ? " on" : ""}${full ? "" : " mini"}" data-side="${i}"><div class="duel-h"><span class="duel-n">${esc(x.name)}</span>${on ? '<span class="duel-now">輸入中</span>' : '<span class="duel-tap">點此輸入</span>'}${full && duel.league ? `<label class="duel-b">讓分<input inputmode="numeric" data-db="${i}" value="${esc(x.bonus)}" placeholder="0"></label>` : ""}<span class="fr-total">${pts}</span></div>${full ? boardFrames(x.fr, x.sp, on ? x.cur : null, true) : ""}</div>`;
  }).join("") + (duel.add ? `<select class="duel-add" data-dadd><option value="">＋ 加入選手…</option>${knownPlayers().filter((n) => !duel.sides.some((x) => x.name === n)).map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("")}<option value="${NEW_PLAYER}">＋ 新增選手…</option></select>` : "");
  $("#frBoard").querySelectorAll("[data-db]").forEach((i) => i.oninput = () => { duel.sides[i.dataset.db].bonus = i.value.trim(); duel.dirty = true; });
  const add = $("#frBoard").querySelector("[data-dadd]");
  if (add) add.onchange = () => {
    const n = (add.value === NEW_PLAYER ? prompt("新選手姓名") || "" : add.value).trim();
    const s = allSessions.find((y) => keyOf(y) === duel.key);
    if (n && s) {
      let x = duel.sides.find((y) => y.name === n);
      if (!x) duel.sides.push(x = sideOf(s, n, duel.gi));
      duelSwitch(x);
    }
    drawFrameEditor();
  };
  $("#frTotal").innerHTML = "";
}
async function saveDuel() {
  const err = (m) => { $("#frError").textContent = m; };
  const jobs = [];
  for (const x of duel.sides) {
    const sc = scoreFrames(x.fr), any = x.fr.some((a) => a.length);
    const hole = x.fr.findIndex((_, k) => !frameDone(x.fr, k));
    if (!sc.done && x.fr.some((a, k) => k > hole && a.length)) return err(`「${x.name}」第 ${hole + 1} 格還沒填完，後面的格子要等前面填完才能先存。`);
    const bonus = parseBonus(x.bonus);
    if (Number.isNaN(bonus)) return err(`「${x.name}」的讓分不正確（須為 0–300 的整數）。`);
    if ((any || x.had) && sideSig(x) !== x.orig) jobs.push({ x, sc, any, bonus });   // 只存有改過的人
  }
  const d = duel;
  if (d.local) {
    for (const x of d.sides) x.row.bonus = x.bonus;
    for (const { x, sc, any } of jobs) {
      x.row.frames = x.row.frames || [];
      x.row.frames[d.gi] = any ? packFrames(x.fr, x.sp) : null;
      x.row.scores[d.gi] = sc.done ? String(sc.total) : "";
    }
    d.dirty = false;
    $("#frameDlg").close();
    drawGrid();
    return;
  }
  for (const { x, sc, any, bonus } of jobs) {
    const s = allSessions.find((y) => keyOf(y) === d.key);   // 每次都用最新資料，只改這一局
    if (!s) return err("找不到這個群組，可能已被刪除。");
    const n = Math.max(isLadder(s) ? fixedGames(s) : 0, d.gi + 1, (s.scores[x.name] || []).length);
    const scores = Array.from({ length: n }, (_, i) => s.scores[x.name]?.[i] ?? null);
    const frames = Array.from({ length: n }, (_, i) => s.frames[x.name]?.[i] ?? null);
    scores[d.gi] = sc.done ? sc.total : null;
    frames[d.gi] = any ? packFrames(x.fr, x.sp) : null;
    if (!(await savePlayer({ id: s.id, date: s.date, mode: s.mode }, x.name, scores, frames.some(Boolean) ? frames : null, bonus || null))) return;
  }
  d.dirty = false;
  $("#frameDlg").close();
}
const duelLeave = () => !duel?.dirty || confirm("剛剛輸入的 10 格還沒儲存，確定要關閉嗎？");
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-duel]");
  if (!b) return;
  const s = allSessions.find((x) => keyOf(x) === b.dataset.duel);
  if (s) openDuel(s, +b.dataset.dg);
});
// 開花的對象：游標所在那一球（已填）或剛輸入的上一球
function splitTarget() {
  const { fr, cur } = frEdit;
  if (cur && fr[cur.f][cur.j] != null) return cur;
  if (cur && cur.j > 0) return { f: cur.f, j: cur.j - 1 };
  const f = cur ? cur.f - 1 : 9;
  for (let g = f; g >= 0; g--) if (fr[g].length) return { f: g, j: fr[g].length - 1 };
  return null;
}
const splitOk = (fr, p) => p && fr[p.f][p.j] >= 1 && fr[p.f][p.j] <= 8 && ballState(fr, p.f, p.j).fresh;
// 改了某一球後，同一格後面不合理的球清掉、不合理的開花標記拿掉
function tidyFrame(f) {
  const { fr, sp } = frEdit, a = fr[f];
  for (let k = 1; k < a.length; k++) {
    const st = ballState(fr, f, k);
    if (!st.ok || a[k] > st.left) { a.length = k; break; }
  }
  for (const key of [...sp]) { const [x, y] = key.split(":").map(Number); if (!splitOk(fr, { f: x, j: y })) sp.delete(key); }
}
function drawFrameEditor() {
  const { fr, sp, cur } = frEdit;
  if (duel) drawDuel();
  else {
    $("#frBoard").innerHTML = boardFrames(fr, sp, cur, true);
    $("#frTotal").innerHTML = `MAX <b>${maxScore(fr)}</b>`;
  }
  const st = cur ? ballState(fr, cur.f, cur.j) : { ok: false };
  const tgt = splitTarget();
  document.querySelectorAll("#frPad [data-k]").forEach((btn) => {
    const k = btn.dataset.k;
    let ok;
    if (k === "back") ok = fr.some((a) => a.length);
    else if (k === "split") ok = splitOk(fr, tgt);
    else if (!st.ok) ok = false;
    else if (k === "X") ok = st.fresh;
    else if (k === "/") ok = !st.fresh;
    else ok = +k < st.left;
    btn.disabled = !ok;
    if (k === "split") btn.classList.toggle("on", !!tgt && sp.has(`${tgt.f}:${tgt.j}`));
  });
  const sides = duel ? duel.sides : [frEdit];
  $("#frDone").disabled = !sides.some((x) => x.had || x.fr.some((a) => a.length));
  $("#frDone").textContent = sides.every((x) => scoreFrames(x.fr).done) ? "完成" : "先存到這裡";
}
function frameKey(k) {
  if (duel) duel.dirty = true;
  const e = frEdit, { fr, sp } = e;
  if (k === "back") {
    let p = e.cur;
    if (!p || fr[p.f][p.j] == null) {   // 游標在空格：退回上一球
      p = p && p.j > 0 ? { f: p.f, j: p.j - 1 } : null;
      if (!p) for (let g = (e.cur ? e.cur.f : 10) - 1; g >= 0; g--) if (fr[g].length) { p = { f: g, j: fr[g].length - 1 }; break; }
      if (!p) return;
    }
    fr[p.f].length = p.j;
    tidyFrame(p.f);
    e.cur = p;
  } else if (k === "split") {
    const t = splitTarget();
    if (!splitOk(fr, t)) return;
    const key = `${t.f}:${t.j}`;
    sp.has(key) ? sp.delete(key) : sp.add(key);
  } else {
    if (!e.cur) return;
    const { f, j } = e.cur, st = ballState(fr, f, j);
    if (!st.ok) return;
    const v = k === "X" ? 10 : k === "/" ? st.left : +k;
    if ((k === "X" && !st.fresh) || (k === "/" && st.fresh) || (k !== "X" && k !== "/" && v >= st.left)) return;
    fr[f][j] = v;
    tidyFrame(f);
    // 輸入後跳到下一個還沒填的球（從頭找第一個空位）
    e.cur = firstHole(fr);
  }
  drawFrameEditor();
}
$("#frPad").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-k]");
  if (btn && !btn.disabled) frameKey(btn.dataset.k);
});
// 點計分板：點某一球就跳到那一球；點格子其他地方就跳到該格第一球
$("#frBoard").addEventListener("click", (e) => {
  if (e.target.closest(".duel-b, .duel-add")) return;
  const side = duel && e.target.closest("[data-side]");
  if (side && duel.sides[side.dataset.side] !== frEdit) {   // 點另一位選手：換成輸入他的
    duelSwitch(duel.sides[side.dataset.side]);
    if (!e.target.closest(".fb[data-f]")) return drawFrameEditor();
  }
  const { fr } = frEdit;
  const cell = e.target.closest("[data-j]"), box = e.target.closest(".fb[data-f]");
  if (!box) return;
  const f = +box.dataset.f;
  let j = cell ? +cell.dataset.j : 0;
  if (!ballState(fr, f, j).ok) j = Math.min(fr[f].length, j);          // 不能跳過前面還沒填的球
  while (j > 0 && !ballState(fr, f, j).ok) j--;
  frEdit.cur = { f, j };
  drawFrameEditor();
});
$("#frameDlg").addEventListener("keydown", (e) => {
  if (e.target.matches("input, select")) return;
  const map = { x: "X", X: "X", "/": "/", "-": "0", Backspace: "back", s: "split", S: "split" };
  const k = /^[0-9]$/.test(e.key) ? e.key : map[e.key];
  if (!k) return;
  e.preventDefault();
  const btn = document.querySelector(`#frPad [data-k="${k}"]`);
  if (btn && !btn.disabled) frameKey(k);
});
$("#frCancel").onclick = () => { if (duelLeave()) $("#frameDlg").close(); };
$("#frameDlg").addEventListener("cancel", (e) => { if (!duelLeave()) e.preventDefault(); });
$("#frClear").onclick = () => {
  if (!confirm("確定清除這一局的 10 格紀錄？分數會改回手動輸入。")) return;
  const row = frEdit.row;
  if (row.frames) row.frames[frEdit.gi] = null;
  $("#frameDlg").close();
  frEdit.redraw();
};
// 10 格資料轉成存檔格式
function packFrames(fr, sp) {
  const r = [], s = [];
  fr.forEach((a, f) => a.forEach((v, j) => { if (sp.has(`${f}:${j}`)) s.push(r.length); r.push(v); }));
  return { r, s };
}
$("#frDone").onclick = () => {
  if (duel) { saveDuel(); return; }
  const { fr, sp } = frEdit, sc = scoreFrames(fr);
  if (!sc.done) {   // 還沒打完：可以先存，但要從第 1 格連續填，中間不能空格
    const hole = fr.findIndex((_, k) => !frameDone(fr, k));
    if (fr.some((a, k) => k > hole && a.length)) { $("#frError").textContent = `第 ${hole + 1} 格還沒填完，後面的格子要等前面填完才能先存。`; return; }
  }
  const row = frEdit.row;
  row.frames = row.frames || [];
  row.frames[frEdit.gi] = packFrames(fr, sp);
  row.scores[frEdit.gi] = sc.done ? String(sc.total) : "";
  $("#frameDlg").close();
  frEdit.redraw();
};

/* 選手頁歷史紀錄：點日期，彈出當天每一局的 10 格明細 */
document.addEventListener("click", (e) => {
  const c = e.target.closest("[data-frday]");
  if (!c) return;
  const s = data.sessions[+c.dataset.frday], name = c.dataset.frn;
  if (!s) return;
  const a = s.scores[name] || [], fs = s.frames?.[name] || [];
  const r = frameRates(fs.filter(Boolean));
  const pct = (x, y) => (y ? `${fmt((x / y) * 100)}%` : "—");
  const games = a.map((v, gi) => typeof v !== "number" ? "" : `<div class="fv-game">
      <div class="fv-gh"><span>第 ${gi + 1} 局</span><b>${v}</b></div>
      ${fs[gi] ? boardHtml(fs[gi]) : `<p class="muted fv-none">這局沒有 10 格紀錄</p>`}</div>`).join("");
  const g = valid(a);
  $("#fvTitle").innerHTML = `${esc(name)}<span class="fv-sub">${esc(s.date)}${s.note ? `・${esc(s.note)}` : ""}</span>`;
  $("#fvBody").innerHTML = games + `<div class="fv-total fv-day">
      ${r.games ? `<span>全倒率 <i>${pct(r.strike, r.fresh)}</i></span><span>補中率 <i>${pct(r.spare, r.chance)}</i></span><span>開花率 <i>${pct(r.split, r.fresh)}</i></span>` : ""}
      <span>總分 <b>${sum(g)}</b></span><span>均分 <b>${fmt(sum(g) / (g.length || 1))}</b></span></div>`;
  $("#frameView").showModal();
  $("#frameView").scrollTop = 0;
});

/* 每日紀錄：點有 10 格紀錄的分數，彈出該局計分板 */
document.addEventListener("click", (e) => {
  const c = e.target.closest("[data-frs]");
  if (!c) return;
  const s = data.sessions[+c.dataset.frs], name = c.dataset.frn, gi = +c.dataset.frg;
  const g = s?.frames?.[name]?.[gi];
  if (!g) return;
  $("#fvTitle").innerHTML = `${esc(name)}<span class="fv-sub">${esc(s.date)}・第 ${gi + 1} 局</span>`;
  $("#fvBody").innerHTML = boardHtml(g) + `<div class="fv-total">總分 <b>${bowlGame(g.r).total}</b></div>`;
  $("#frameView").showModal();
});
$("#fvClose").onclick = () => $("#frameView").close();
$("#frameView").addEventListener("click", (e) => { if (e.target.id === "frameView") $("#frameView").close(); });

/* ---------- 編輯器 ---------- */
let edRows = [], edGames = 3, edVideos = [], edImages = [];
let edUploaded = [], edSaved = false; // 這次編輯上傳過的圖片；沒儲存就關掉時要刪掉

let edFinish = false;   // 從「進行中的群組」打開：按鈕為「完成」，存檔後結束群組
let edKeepOpen = false; // 按的是群組的「儲存」（存檔、不結束群組）
$("#edSaveOnly").onclick = () => {
  edKeepOpen = true;
  const f = $("#editorForm");
  if (f.requestSubmit) f.requestSubmit(); else f.dispatchEvent(new Event("submit", { cancelable: true }));
};
function openEditor(idx = -1, finish = false) {
  const s = typeof idx === "object" ? idx : idx >= 0 ? data.sessions[idx] : null;
  editingSession = s;
  edFinish = !!(s && finish);
  edUploaded = []; edSaved = false; edRoster = [];
  $("#edError").textContent = "";
  setEdKind("full");
  $("#edKindRow").hidden = !!s;
  if (s) {
    $("#editorTitle").textContent = `編輯 ${s.date}`;
    edSize = isStep(s) ? "5s" : s.format?.size ? String(s.format.size) : "";
    edLadderN = fixedGames(s) === 5 ? 5 : 6;
    edSeeds = isLadder(s) ? [...s.format.seeds] : defaultSeeds(s.date, keyOf(s));
    $("#edDate").value = s.date;
    syncDateText();
    setEdMode(s.mode);
    fillPlaces(s.note);
    edRows = Object.entries(s.scores).map(([name, a]) => ({ name, bonus: s.bonus[name] ? String(s.bonus[name]) : "", scores: a.map((v) => (v == null ? "" : String(v))), frames: [...(s.frames[name] || [])] }));
    edGames = Math.max(1, ...edRows.map((r) => r.frames.length));
    edVideos = s.videos.map((u) => u || "");
    edImages = s.images.map((u) => u || "");
    edGames = Math.max(1, edVideos.length, edImages.length, ...edRows.map((r) => r.scores.length));
    $("#edDelete").hidden = false;
  } else {
    $("#editorTitle").textContent = "新增紀錄";
    edSize = "";
    edLadderN = 5;   // 新增紀錄預設 5 局
    edSeeds = defaultSeeds(new Date().toLocaleDateString("sv-SE"));
    $("#edDate").value = new Date().toLocaleDateString("sv-SE");
    syncDateText();
    setEdMode(viewMode === "personal" ? "personal" : "league");
    fillPlaces(allSessions[0]?.note || "");
    // 預設帶入上一次出席的選手
    const last = data.sessions[0] ? Object.keys(data.sessions[0].scores) : [];
    edRows = (last.length ? last : ["", ""]).map((name) => ({ name, bonus: name ? String(lastBonus(name)) : "", scores: [] }));
    edGames = 5;
    edVideos = [];
    edImages = [];
    $("#edDelete").hidden = true;
  }
  edLadder = edStep = false;   // 清掉上一次編輯的賽制狀態，syncFormat 會重新判斷
  drawGrid();
  syncFormat();
  syncBonusCol();
  // 對話框打開時會自動聚焦第一個欄位（日期），手機上會直接跳出日期選擇器；
  // 編輯既有紀錄時先暫時停用日期欄，避免自動跳出。
  const dateEl = $("#edDate");
  if (s) dateEl.disabled = true;
  $("#editor").showModal();
  if (s) {
    dateEl.disabled = false;
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  }
}

// 新增方式：full = 直接輸入全部分數；group = 先建立空的群組，之後各自輸入
const getEdKind = () => document.querySelector('input[name="edKind"]:checked')?.value || "full";
function setEdKind(k) {
  document.querySelectorAll('input[name="edKind"]').forEach((r) => r.checked = r.value === k);
  syncEdKind();
}
function syncEdKind() {
  const g = getEdKind() === "group";
  $("#editor").classList.toggle("kind-group", g);
  $("#edSubmit").textContent = g ? "建立群組" : edFinish ? "完成" : "儲存";
  $("#edSaveOnly").hidden = !edFinish || g;
  drawRoster();
}
// 建立群組：先選好這次的選手名單（五人賽制用上面的排名，不需要另外選）
let edRoster = [];
function drawRoster() {
  const box = $("#edRoster");
  box.hidden = !(getEdKind() === "group" && !editingSession && !edLadder && !$("#editor").classList.contains("need-size"));
  if (box.hidden) return;
  const list = [...new Set([...edRoster, ...knownPlayers()])];
  box.innerHTML = `<div class="seeds-title">選手名單 <span class="hint">點選這次要打的選手（已選 ${edRoster.length} 人）</span></div><div class="roster-list">`
    + list.map((n) => `<button type="button" class="chip-btn${edRoster.includes(n) ? " on" : ""}" data-roster="${esc(n)}">${edRoster.includes(n) ? "✓ " : ""}${esc(n)}</button>`).join("")
    + `<button type="button" class="chip-btn add" data-roster-new>＋ 新增選手</button></div>`;
  box.querySelectorAll("[data-roster]").forEach((b) => b.onclick = () => {
    const n = b.dataset.roster;
    edRoster = edRoster.includes(n) ? edRoster.filter((x) => x !== n) : [...edRoster, n];
    drawRoster();
  });
  box.querySelector("[data-roster-new]").onclick = () => {
    const n = (prompt("新選手姓名") || "").trim();
    if (n && !edRoster.includes(n)) edRoster.push(n);
    drawRoster();
  };
}
document.querySelectorAll('input[name="edKind"]').forEach((r) => r.onchange = syncEdKind);

function setEdMode(m) { document.querySelectorAll('input[name="edMode"]').forEach((r) => r.checked = r.value === m); }
const getEdMode = () => document.querySelector('input[name="edMode"]:checked')?.value || "league";
// 加分欄只在競賽顯示
function syncBonusCol() {
  $("#edGrid").classList.toggle("no-bonus", getEdMode() !== "league");
  edRows.forEach((_, ri) => updateRowAvg(ri));
}
document.querySelectorAll('input[name="edMode"]').forEach((r) => r.onchange = () => { syncFormat(); syncBonusCol(); });

// 競賽：先選人數；五人時使用淘汰賽制，排名一～五決定選手順序
let edSize = "", edSeeds = [], edLadder = false, edStep = false, edLadderN = 6;
function syncFormat() {
  const league = getEdMode() === "league";
  $("#edFmtRow").hidden = !league;
  edStep = league && edSize === "5s";
  edLadder = league && (edSize === "5" || edStep);
  // 選單只有五人賽制；編輯以前其他人數的競賽時，補上原本的選項
  const sel = $("#edSize");
  sel.querySelectorAll("[data-old]").forEach((o) => o.remove());
  if (edSize && ![...sel.options].some((o) => o.value === edSize)) sel.insertAdjacentHTML("beforeend", `<option value="${esc(edSize)}" data-old>${esc(edSize)} 人</option>`);
  sel.value = edSize;
  const isNew = !editingSession;
  $("#editor").classList.toggle("need-size", league && isNew && !edSize);
  $("#edFmtNote").textContent = !league ? "" : !edSize ? (isNew ? "請先選擇競賽人數" : "")
    : edStep ? "五人淘汰賽（共 4 局）：排名一～五預設為本季積分排名，可以調整；打完後積分歸零、開始新賽季"
    : edLadder ? `五人積分賽（共 ${edLadderN} 局${edLadderN === 5 ? "，每局 A、B 組不輪空，另有每局加分" : ""}）：排名一～五預設為上次競賽結束的排名，可以調整`
    : "這個人數還沒有賽制，依加分後總分排名";
  // 五人淘汰賽：選手與局數（6 局）都是固定的
  $("#edLadderNBox").hidden = !edLadder || edStep;
  $("#edLadderN").value = String(edLadderN);
  $("#edAddPlayer").hidden = edLadder;
  $("#edAddGame").hidden = edLadder;
  $("#edRemoveGame").hidden = edLadder;
  drawSeeds();
  drawRoster();
  if (edLadder) {
    syncLadderRows();
    edGames = edStep ? STEP_GAMES : edLadderN;
  }
  if ($("#editor").open || edLadder) drawGrid();
}
function syncLadderRows() {
  edRows = edSeeds.map((n) => edRows.find((r) => r.name && r.name === n) || { name: n, bonus: n ? String(lastBonus(n)) : "", scores: [], frames: [] });
}
function drawSeeds() {
  const box = $("#edSeeds");
  box.hidden = !edLadder;
  if (!edLadder) { box.innerHTML = ""; return; }
  const list = [...new Set([...edSeeds.filter(Boolean), ...knownPlayers()])];
  box.innerHTML = `<div class="seeds-title">${edStep ? "排名（本季積分排名）" : "排名（上次競賽結束的排名）"}</div><div class="seeds-grid">` + edSeeds.map((n, i) => `<label class="seed">
      <span class="seed-no">${i + 1}</span>
      <select data-seed="${i}"><option value="" ${n ? "" : "selected"} disabled>選擇選手…</option>${list.map((p) => `<option value="${esc(p)}" ${p === n ? "selected" : ""}>${esc(p)}</option>`).join("")}</select>
    </label>`).join("") + `</div>`;
  box.querySelectorAll("select[data-seed]").forEach((sel) => sel.onchange = () => {
    const i = +sel.dataset.seed, v = sel.value, j = edSeeds.indexOf(v);
    if (j >= 0 && j !== i) edSeeds[j] = edSeeds[i];   // 選了已在別的排名的選手：兩人交換
    edSeeds[i] = v;
    syncFormat();
  });
}
$("#edSize").onchange = () => {
  edSize = $("#edSize").value;
  if (edSize === "5" || edSize === "5s") {
    const old = editingSession, type = edSize === "5s" ? "step5" : "ladder5";
    edSeeds = old && old.format?.type === type ? [...old.format.seeds] : (edSize === "5s" ? stepSeeds : defaultSeeds)($("#edDate").value || "9999", old && keyOf(old));
  }
  syncFormat();
};
$("#edLadderN").onchange = () => {
  const n = +$("#edLadderN").value;
  if (n < edLadderN && edRows.some((r) => (r.scores[5] ?? "").trim() || r.frames?.[5]) && !confirm("G6 已經有分數，改成 5 局會刪掉 G6 的分數，確定嗎？")) {
    $("#edLadderN").value = String(edLadderN);
    return;
  }
  edLadderN = n;
  syncFormat();
};

/* 選手下拉選單：列出已建立的選手（最近出席的排前面），可選「＋ 新增選手」輸入新名字 */
const NEW_PLAYER = "__new_player__";
function knownPlayers() {
  const seen = new Set();
  for (const s of allSessions) for (const n of Object.keys(s.scores)) seen.add(n);
  return [...seen];
}
function playerPicker(r, ri) {
  const list = knownPlayers();
  const isNew = r.isNew || (r.name && !list.includes(r.name));
  const taken = new Set(edRows.filter((x, i) => i !== ri).map((x) => x.name.trim()));
  const opts = list.map((n) => `<option value="${esc(n)}" ${!isNew && n === r.name ? "selected" : ""}>${esc(n)}${taken.has(n) ? "（已在名單）" : ""}</option>`).join("");
  return `<div class="name-pick">
    <select class="name-sel" data-r="${ri}">
      <option value="" ${!r.name && !isNew ? "selected" : ""} disabled>選擇選手…</option>${opts}
      <option value="${NEW_PLAYER}" ${isNew ? "selected" : ""}>＋ 新增選手…</option>
    </select>
    <input class="name" data-r="${ri}" value="${esc(isNew ? r.name : "")}" placeholder="輸入新選手姓名" enterkeyhint="next" ${isNew ? "" : "hidden"}>
  </div>`;
}

// 編輯中的淘汰賽：依目前輸入的分數推出每一局上場的兩位；排名還沒選好時為空
function edStepGames() {
  if (edSeeds.some((n) => !n) || new Set(edSeeds).size !== 5) return [];
  const scores = {}, bonus = {};
  edRows.forEach((r) => {
    scores[r.name] = Array.from({ length: STEP_GAMES }, (_, i) => { const v = parseScore((r.scores[i] ?? "").trim()); return Number.isNaN(v) ? null : v; });
    bonus[r.name] = parseBonus(r.bonus ?? "") || 0;
  });
  return step5({ mode: "league", scores, bonus, format: { type: "step5", seeds: edSeeds, ties: editingSession?.format?.ties } }).games;
}
let edStepSig = "";
function edStepHtml() {
  const games = edStepGames();
  edStepSig = JSON.stringify(games.map((g) => [g.names, g.res]));
  if (!games.length) return `<tbody><tr><td class="dg-td">請先選好排名一～五。</td></tr></tbody>`;
  return `<tbody>` + games.map((rec, gi) => `<tr><td class="dg-td"><div class="dg-h"><b>G${gi + 1}</b><button type="button" data-edduel="${gi}">輸入</button></div>` + rec.names.map((n) => {
    const ri = edRows.findIndex((x) => x.name === n), r = edRows[ri], hf = !!r.frames?.[gi];
    return `<div class="dg-row${rec.res?.[0] === n ? " win" : ""}"><span class="seed-name"><span class="seed-no">${edSeeds.indexOf(n) + 1}</span>${esc(n)}${rec.res?.[0] === n ? '<span class="dc-w">勝</span>' : ""}</span>
      <label class="dg-b">讓分<input class="bonus-in" inputmode="numeric" data-r="${ri}" value="${esc(r.bonus ?? "")}" placeholder="0" enterkeyhint="next"></label>
      <input class="score${hf ? " has-fr" : ""}" inputmode="numeric" pattern="[0-9]*" enterkeyhint="next" data-r="${ri}" data-g="${gi}" value="${esc(r.scores[gi] ?? "")}" placeholder="${hf && !frDoneG(r.frames[gi]) ? "未打完" : "分數"}" ${hf ? 'readonly title="分數由 10 格紀錄計算"' : ""}>
      <button type="button" class="fr-open${hf ? " on" : ""}" data-r="${ri}" data-g="${gi}">${frLabel(r.frames?.[gi])}</button></div>`;
  }).join("") + `</td></tr>`).join("") + stepWaiting(edSeeds, games.length).map(({ g, n, i }) => `<tr class="wait"><td class="dg-td"><div class="dg-h"><b>G${g + 1}</b><span class="dc-wait">等 G${g} 分出勝負</span></div>
      <div class="dg-row"><span class="seed-name"><span class="seed-no">${i + 1}</span>${esc(n)}</span></div>
      <div class="dg-row"><span class="seed-name"><span class="seed-no">?</span>G${g} 勝者</span></div></td></tr>`).join("") + `</tbody>`;
}
// 分數改了之後，若上場的選手或勝負有變就重畫（保留目前的輸入位置）
function edStepRefresh() {
  if (!edStep || JSON.stringify(edStepGames().map((g) => [g.names, g.res])) === edStepSig) return;
  const a = document.activeElement, at = a?.closest?.("#edGrid") && a.matches("input") ? `#edGrid input.${a.classList.contains("score") ? "score" : "bonus-in"}[data-r="${a.dataset.r}"]${a.dataset.g ? `[data-g="${a.dataset.g}"]` : ""}` : "";
  drawGrid();
  if (at) document.querySelector(at)?.focus();
}
function drawGrid() {
  const t = $("#edGrid");
  t.classList.toggle("step", edStep);
  const uni = $("#edUni");   // 淘汰賽的按鈕在每一局旁邊，這裡不用
  uni.innerHTML = edStep ? "" : uniBtns(edGames, (g) => `data-edduel="${g}"`, (g) => (edLadder ? `G${g + 1}` : `第 ${g + 1} 局`));
  uni.querySelectorAll("[data-edduel]").forEach((b) => b.onclick = () => openEdDuel(+b.dataset.edduel));
  t.innerHTML = edStep ? edStepHtml() : `<thead><tr><th>選手</th><th class="bonus-col" title="競賽每一局都會加上這個分數">加分</th>${Array.from({ length: edGames }, (_, i) => `<th>第 ${i + 1} 局</th>`).join("")}<th>均分</th><th></th></tr></thead><tbody>` +
    edRows.map((r, ri) => `<tr>
      <td class="nm">${edLadder ? `<span class="seed-name"><span class="seed-no">${ri + 1}</span>${esc(r.name || "（未選）")}</span>` : playerPicker(r, ri)}</td>
      <td class="bonus-col" data-l="加分"><input class="bonus-in" inputmode="numeric" data-r="${ri}" value="${esc(r.bonus ?? "")}" placeholder="0" enterkeyhint="next"></td>
      ${Array.from({ length: edGames }, (_, gi) => { const hf = !!r.frames?.[gi]; return `<td class="sc" data-l="第 ${gi + 1} 局"><div class="sc-wrap"><input class="score${hf ? " has-fr" : ""}" inputmode="numeric" pattern="[0-9]*" enterkeyhint="next" data-r="${ri}" data-g="${gi}" value="${esc(r.scores[gi] ?? "")}" ${hf ? `readonly placeholder="${frDoneG(r.frames[gi]) ? "" : "未打完"}" title="分數由 10 格紀錄計算；點「10 格」修改"` : ""}><button type="button" class="fr-open${hf ? " on" : ""}" data-r="${ri}" data-g="${gi}" title="輸入這一局的 10 格紀錄">${frLabel(r.frames?.[gi])}</button></div></td>`; }).join("")}
      <td class="avg" data-r="${ri}" data-l="均分"></td>
      <td class="rmc">${edLadder ? "" : `<button type="button" class="rm" data-rm="${ri}" title="移除">✕</button>`}</td></tr>`).join("") + "</tbody>";
  // 選好選手後，若加分是空的，自動帶入他上次競賽的加分
  const fillBonus = (ri) => {
    const r = edRows[ri], b = lastBonus(r.name.trim());
    if (!r.bonus && b !== "") { r.bonus = String(b); t.querySelector(`input.bonus-in[data-r="${ri}"]`).value = r.bonus; updateRowAvg(ri); }
  };
  t.querySelectorAll("select.name-sel").forEach((sel) => sel.onchange = () => {
    const ri = +sel.dataset.r, r = edRows[ri], inp = t.querySelector(`input.name[data-r="${ri}"]`);
    if (sel.value === NEW_PLAYER) {
      r.isNew = true; r.name = ""; inp.value = ""; inp.hidden = false; inp.focus();
    } else {
      r.isNew = false; r.name = sel.value; inp.hidden = true;
      fillBonus(ri);
      if (sel.value) t.querySelector(`input.score[data-r="${ri}"]`)?.focus();
    }
  });
  t.querySelectorAll("input.name").forEach((i) => {
    i.oninput = () => edRows[i.dataset.r].name = i.value;
    i.onchange = () => fillBonus(+i.dataset.r);
  });
  t.querySelectorAll("input.bonus-in").forEach((i) => i.oninput = () => {
    edRows[i.dataset.r].bonus = i.value.trim();
    t.querySelectorAll(`input.bonus-in[data-r="${i.dataset.r}"]`).forEach((x) => { if (x !== i) x.value = i.value; });   // 淘汰賽：同一位選手會出現在好幾局
    updateRowAvg(+i.dataset.r);
  });
  if (edStep) {
    t.querySelectorAll("input").forEach((i) => i.onchange = () => setTimeout(edStepRefresh));
    t.querySelectorAll("[data-edduel]").forEach((b) => b.onclick = () => openEdDuel(+b.dataset.edduel));
  }
  t.querySelectorAll("input.score").forEach((i) => i.oninput = () => {
    edRows[i.dataset.r].scores[i.dataset.g] = i.value.trim();
    updateRowAvg(+i.dataset.r);
    // 打滿 3 位數（100–300）自動跳到下一格
    if (/^\d{3}$/.test(i.value.trim()) && +i.value <= 300) focusNext(i);
  });
  // 按鍵盤的「下一個／Enter」跳到下一格
  t.querySelectorAll("input").forEach((i) => i.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); focusNext(i); }
  }));
  t.querySelectorAll("[data-rm]").forEach((b) => b.onclick = () => { edRows.splice(+b.dataset.rm, 1); drawGrid(); });
  t.querySelectorAll(".fr-open").forEach((b) => b.onclick = () => openFrameEditor(+b.dataset.r, +b.dataset.g));
  t.querySelectorAll("input.score.has-fr").forEach((i) => i.onclick = () => openFrameEditor(+i.dataset.r, +i.dataset.g));
  edRows.forEach((_, ri) => updateRowAvg(ri));
  drawVideos();
}

function drawVideos() {
  const el = $("#edVideos");
  el.innerHTML = Array.from({ length: edGames }, (_, i) => `<div class="vg">
    <label>第 ${i + 1} 局
      <input type="url" class="video-in" data-g="${i}" value="${esc(edVideos[i] ?? "")}" placeholder="影片網址 https://youtu.be/..."></label>
    <div class="img-row">${edImages[i]
      ? `<img class="thumb" src="${esc(edImages[i])}" alt="" data-img="${esc(edImages[i])}" data-title="第 ${i + 1} 局"><button type="button" class="img-rm" data-g="${i}">移除圖片</button>`
      : `<label class="btn img-up">${IMG_ICON}<span>上傳圖片</span><input type="file" accept="image/*" data-g="${i}" hidden></label>`}</div>
  </div>`).join("");
  el.querySelectorAll("input.video-in").forEach((i) => i.oninput = () => {
    edVideos[i.dataset.g] = i.value.trim();
    i.classList.toggle("invalid", !!i.value.trim() && !safeUrl(i.value));
  });
  el.querySelectorAll(".img-rm").forEach((b) => b.onclick = () => { edImages[b.dataset.g] = ""; drawVideos(); });
  el.querySelectorAll('input[type="file"]').forEach((f) => f.onchange = async () => {
    const file = f.files[0], g = +f.dataset.g;
    if (!file) return;
    const lbl = f.closest(".img-up");
    lbl.classList.add("loading"); lbl.querySelector("span").textContent = "上傳中…";
    $("#edError").textContent = "";
    try { edImages[g] = await uploadImage(file, g); edUploaded.push(edImages[g]); }
    catch (e) { $("#edError").textContent = `第 ${g + 1} 局圖片上傳失敗：${e.message || e}`; }
    drawVideos();
  });
}

function focusNext(el) {
  const all = [...$("#edGrid").querySelectorAll("input")].filter((x) => x.offsetParent !== null);
  const next = all[all.indexOf(el) + 1];
  if (next) { next.focus(); next.select?.(); }
}

function parseBonus(s) {
  s = String(s).trim();
  if (s === "") return 0;
  if (!/^\+?\d+$/.test(s)) return NaN;
  const n = Number(s.replace("+", ""));
  return n <= 300 ? n : NaN;
}

function parseScore(s) {
  if (s === "" || s == null) return null;
  if (!/^\d+$/.test(s)) return NaN;
  const n = Number(s);
  return n >= 0 && n <= 300 ? n : NaN;
}

function updateRowAvg(ri) {
  const r = edRows[ri];
  const vals = [];
  document.querySelectorAll(`#edGrid input.score[data-r="${ri}"]`).forEach((i) => {
    const v = parseScore(i.value.trim());
    i.classList.toggle("invalid", Number.isNaN(v));
    if (typeof v === "number" && !isNaN(v)) vals.push(v);
  });
  const bi = $(`#edGrid input.bonus-in[data-r="${ri}"]`);
  const b = parseBonus(r.bonus ?? "");
  if (bi) bi.classList.toggle("invalid", Number.isNaN(b));
  const avg = vals.length ? sum(vals) / vals.length : null;
  const at = $(`#edGrid td.avg[data-r="${ri}"]`);
  if (at) at.textContent = avg == null ? "—" : getEdMode() === "league" && b > 0 ? `${fmt(avg)} → ${fmt(avg + b)}` : fmt(avg);
}

$("#edAddPlayer").onclick = () => { edRows.push({ name: "", bonus: "", scores: [] }); drawGrid(); $(`#edGrid select.name-sel[data-r="${edRows.length - 1}"]`).focus(); };
$("#edAddGame").onclick = () => { edGames++; drawGrid(); };
$("#edRemoveGame").onclick = () => {
  if (edGames <= 1) return;
  if ((edRows.some((r) => (r.scores[edGames - 1] ?? "") !== "" || r.frames?.[edGames - 1]) || edVideos[edGames - 1] || edImages[edGames - 1]) && !confirm(`第 ${edGames} 局已有分數、影片或圖片，確定移除？`)) return;
  edGames--; edRows.forEach((r) => { r.scores.length = Math.min(r.scores.length, edGames); if (r.frames) r.frames.length = Math.min(r.frames.length, edGames); }); edVideos.length = Math.min(edVideos.length, edGames); edImages.length = Math.min(edImages.length, edGames); drawGrid();
};
$("#edCancel").onclick = () => $("#editor").close();
// 沒儲存就關閉：這次上傳的圖片都用不到了
$("#editor").addEventListener("close", () => { if (!edSaved && edUploaded.length) removePhotos(edUploaded); edUploaded = []; });
$("#edDelete").onclick = async () => {
  const s = editingSession;
  if (!s) return;
  if (!confirm(`確定刪除 ${s.date}（${MODES[s.mode]}）的紀錄？`)) return;
  if (await persist([], [s.id ? { id: s.id } : { date: s.date, mode: s.mode }])) {
    edSaved = true;
    removePhotos([...s.images, ...edUploaded]);
    $("#editor").close();
  }
};

$("#editorForm").onsubmit = async (e) => {
  e.preventDefault();
  const err = (m) => { $("#edError").textContent = m; };
  const date = $("#edDate").value;
  if (!date) return err("請選擇日期。");
  const scores = {}, bonus = {}, frames = {};
  const mode = getEdMode();
  if (mode === "league" && !editingSession && !edSize) return err("請先選擇競賽人數。");
  if (edLadder && (edSeeds.some((n) => !n) || new Set(edSeeds).size !== 5)) return err("五人賽制需要選好排名一～五的 5 位不同選手。");
  const format = mode === "league" && edSize ? cleanFormat({ size: parseInt(edSize, 10), type: edStep ? "step5" : edLadder ? "ladder5" : "", seeds: edLadder ? edSeeds : [], games: edLadderN, ties: editingSession?.format?.ties }) : {};
  if (!editingSession && getEdKind() === "group") {
    const ex = !hasIds && allSessions.find((s) => s.date === date && s.mode === mode);
    if (ex) return err(`${date} 已經有「${MODES[mode]}」的紀錄了。要在同一天建立多筆，請先在 Supabase 執行 migrate-011-multi-sessions.sql。`);
    if (!edLadder && !edRoster.length) return err("請先選擇選手名單。");
    // 名單上的選手先放空白分數，群組的「統一輸入」與「輸入我的分數」就會列出他們
    const g = { id: hasIds ? newId() : null, date, mode, note: getPlace(), scores: edLadder ? {} : Object.fromEntries(edRoster.map((n) => [n, []])), bonus: {}, videos: [], images: [], frames: {}, isOpen: true, format };
    await ensurePlace(g.note);
    if (await persist([g])) {
      edSaved = true;
      if (edUploaded.length) removePhotos(edUploaded);
      $("#editor").close();
    }
    return;
  }
  for (const r of edRows) {
    const name = r.name.trim();
    const arr = Array.from({ length: edGames }, (_, i) => parseScore((r.scores[i] ?? "").trim()));
    const fa = Array.from({ length: edGames }, (_, i) => r.frames?.[i] || null);
    const any = arr.some((v) => v !== null) || fa.some(Boolean);
    if (!name && !any) continue;
    if (!name) return err("有一列填了分數但沒有姓名。");
    if (arr.some((v) => Number.isNaN(v))) return err(`「${name}」有不正確的分數（須為 0–300 的整數）。`);
    if (!any) continue;
    if (scores[name]) return err(`選手「${name}」重複了。`);
    // 有 10 格紀錄的局，以 10 格計算的分數為準（還沒打完的局沒有分數）
    fa.forEach((g, i) => { if (g) arr[i] = gameScore(g); });
    while (arr.length && arr[arr.length - 1] === null && !fa[arr.length - 1]) arr.pop();
    scores[name] = arr;
    fa.length = arr.length;
    if (fa.some(Boolean)) frames[name] = fa.map((g) => g || null);
    if (mode === "league") {
      const b = parseBonus(r.bonus ?? "");
      if (Number.isNaN(b)) return err(`「${name}」的加分不正確（須為 0–300 的整數）。`);
      if (b) bonus[name] = b;
    }
  }
  if (!Object.keys(scores).length) return err("至少要輸入一位選手的分數。");
  const keepOpen = edKeepOpen;   // 群組的「儲存」：存檔但不結束群組
  edKeepOpen = false;
  if (edFinish && !keepOpen && Object.values(frames).some((a) => a.some((g) => g && !frDoneG(g)))
    && !confirm("還有 10 格沒打完的局，這些局不會計分。仍要完成嗎？")) return;
  const old = editingSession;
  // 還不支援一天多筆時，同一天同類型只能一筆
  const dup = !hasIds && allSessions.some((s) => s.date === date && s.mode === mode && (!old || keyOf(s) !== keyOf(old)));
  if (dup && !confirm(`${date} 已有「${MODES[mode]}」紀錄，要覆蓋嗎？\n（要在同一天存多筆，請先在 Supabase 執行 migrate-011-multi-sessions.sql）`)) return;
  const videos = [];
  for (let i = 0; i < edGames; i++) {
    const u = (edVideos[i] || "").trim();
    if (u && !safeUrl(u)) return err(`第 ${i + 1} 局的影片連結不是有效網址（需以 http:// 或 https:// 開頭）。`);
    videos.push(u ? safeUrl(u) : null);
  }
  while (videos.length && videos[videos.length - 1] === null) videos.pop();
  if ($("#edVideos .img-up.loading")) return err("圖片還在上傳中，請稍候再儲存。");
  const images = Array.from({ length: edGames }, (_, i) => safeUrl(edImages[i] || "") || null);
  while (images.length && images[images.length - 1] === null) images.pop();
  if (edFinish && !keepOpen && !confirm("確定完成這個群組？完成後會從「進行中的群組」移除，之後仍可在每日紀錄中編輯。")) return;
  const session = { format, id: old?.id || (hasIds ? newId() : null), date, mode, note: getPlace(), scores, bonus, videos, images, frames, isOpen: edFinish ? keepOpen : !!old?.isOpen };
  // 編輯時改了日期或類型：新資料寫入後，刪掉舊的那筆
  const deletes = old && keyOf(old) !== keyOf(session) ? [old.id ? { id: old.id } : { date: old.date, mode: old.mode }] : [];
  await ensurePlace(session.note);
  // 會被換掉的圖片：原本這筆的、被覆蓋的那筆的、這次上傳但又移除的
  const replaced = !hasIds && allSessions.find((s) => s.date === date && s.mode === mode);
  const candidates = [...(old?.images || []), ...((replaced && replaced.images) || []), ...edUploaded];
  if (await persist([session], deletes)) {
    edSaved = true;
    removePhotos(candidates);
    if (keepOpen) {   // 群組的「儲存」：留在編輯畫面，可以繼續輸入
      editingSession = allSessions.find((s) => keyOf(s) === keyOf(session)) || session;
      edUploaded = []; edSaved = false;
      $("#edError").innerHTML = `<span class="ok">已儲存（${new Date().toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit" })}），群組仍在進行中。</span>`;
    } else $("#editor").close();
  }
};

/* ---------- 競賽加賽：同分的選手各打一球，倒瓶多者勝；仍同分就再加賽一球 ---------- */
let tieS = null, tieKey = "", tieNames = [], tieRounds = [];
function openTie(s, key, names) {
  tieS = s; tieKey = key; tieNames = names;
  const old = s.format.ties?.[key] || {};
  const n = Math.max(1, ...names.map((x) => (old[x] || []).length));
  tieRounds = Array.from({ length: n }, (_, r) => Object.fromEntries(names.map((x) => [x, old[x]?.[r] != null ? String(old[x][r]) : ""])));
  $("#tieTitle").textContent = `G${+key[0] + 1} ${isStep(s) ? "" : key[1] === "A" ? "捉對" : "三人組"}加賽`;
  $("#tieError").textContent = "";
  drawTie();
  $("#tieDlg").showModal();
}
function drawTie() {
  $("#tieGrid").innerHTML = `<thead><tr><th></th>${tieNames.map((n) => `<th>${esc(n)}</th>`).join("")}</tr></thead><tbody>` +
    tieRounds.map((r, ri) => `<tr><th>第 ${ri + 1} 球</th>${tieNames.map((n) => `<td><input class="tie-in" inputmode="numeric" data-r="${ri}" data-n="${esc(n)}" value="${esc(r[n])}" placeholder="瓶數"></td>`).join("")}</tr>`).join("") + "</tbody>";
  $("#tieGrid").querySelectorAll(".tie-in").forEach((i) => i.oninput = () => tieRounds[i.dataset.r][i.dataset.n] = i.value.trim());
}
$("#tieAdd").onclick = () => { tieRounds.push(Object.fromEntries(tieNames.map((n) => [n, ""]))); drawTie(); };
$("#tieCancel").onclick = () => $("#tieDlg").close();
$("#tieForm").onsubmit = async (e) => {
  e.preventDefault();
  const err = (m) => { $("#tieError").textContent = m; };
  const data = {};
  for (const n of tieNames) {
    const arr = tieRounds.map((r) => r[n]);
    while (arr.length && arr[arr.length - 1] === "") arr.pop();
    if (arr.some((v) => v === "" || !/^\d+$/.test(v) || +v > 10)) return err(`「${n}」的加賽瓶數不正確（每球 0–10，中間不能空著）。`);
    if (arr.length) data[n] = arr.map(Number);
  }
  const format = { ...tieS.format, ties: { ...(tieS.format.ties || {}), [tieKey]: data } };
  // 檢查是否已分出勝負；還沒有就提示再加賽一球（仍會先存下目前的結果）
  const L = ladder5({ ...tieS, format });
  const still = L.games.flatMap((g) => g.ties).some((t) => t.key === tieKey);
  if (!(await saveFormat(tieS, format))) return;
  if (still) {
    tieS = allSessions.find((x) => keyOf(x) === keyOf(tieS)) || tieS;
    if (tieRounds.every((r) => tieNames.some((n) => r[n] !== ""))) { tieRounds.push(Object.fromEntries(tieNames.map((n) => [n, ""]))); drawTie(); }
    return err("已儲存，但還沒有分出勝負（或有人還沒填），請再加賽一球。");
  }
  $("#tieDlg").close();
};
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-tie]");
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  const s = allSessions.find((x) => keyOf(x) === b.dataset.tie);
  if (s) openTie(s, b.dataset.tieKey, JSON.parse(b.dataset.tieNames));
});
// 只更新一筆紀錄的賽制欄位（不會動到分數）
async function saveFormat(s, format) {
  if (!sb || !isEditor) { alert("請先以管理員身分登入。"); return false; }
  document.body.classList.add("busy");
  try {
    const q = sb.from("sessions").update({ format });
    const { error } = await (s.id ? q.eq("id", s.id) : q.eq("date", s.date).eq("mode", s.mode));
    if (error) throw error;
    await fetchRemote();
    return true;
  } catch (e) {
    console.error(e);
    alert("儲存失敗：" + (e.message || e));
    return false;
  } finally {
    document.body.classList.remove("busy");
  }
}

/* ---------- 群組：先建立空的紀錄，各管理員再分別輸入自己的分數 ---------- */
// 上方「進行中的群組」：建立後還沒按「完成」的群組（資料庫還沒有 is_open 欄位時，只顯示還沒有人輸入的群組）
const isOpenGroup = (s) => s.isOpen === true || (s.isOpen === null && !hasScores(s));
// 群組的選手：名單上還沒輸入的人以灰字顯示
function grpWho(s, names) {
  const roster = isLadder(s) ? [] : Object.keys(s.scores).filter((n) => !names.includes(n));
  if (!names.length && !roster.length) return '<span class="muted">還沒有人輸入</span>';
  return [names.length ? `已輸入 ${names.length} 人：${names.map(esc).join("、")}` : "", roster.length ? `<span class="muted">${names.length ? "；" : ""}還沒輸入：${roster.map(esc).join("、")}</span>` : ""].join("");
}
function renderGroups() {
  const el = $("#groups");
  if (!el) return;
  const list = allSessions.filter(isOpenGroup);
  el.hidden = !list.length;
  el.innerHTML = list.length ? `<div class="grp-title">進行中的群組</div>` + list.map((s) => {
    const names = [...new Set([...Object.keys(s.scores), ...Object.keys(s.frames)])].filter((n) => valid(s.scores[n] || []).length || (s.frames[n] || []).some(Boolean));
    return `<div class="grp">
      <span class="grp-date">${esc(s.date.slice(5).split("-").map(Number).join("/"))}</span>${modeTag(s.mode)}${s.mode === "league" && s.format?.size ? `<span class="grp-fmt">${s.format.size} 人${isStep(s) ? "淘汰賽" : isLadder(s) ? "積分賽" : ""}</span>` : ""}
      <span class="grp-place">${esc(s.note) || '<span class="muted">—</span>'}</span>
      <span class="grp-who">${grpWho(s, names)}</span>
      <span class="grp-act"><button type="button" class="primary" data-gentry="${esc(keyOf(s))}">輸入我的分數</button><button type="button" data-gedit="${esc(keyOf(s))}">編輯全部／完成</button></span>
      ${isLadder(s) ? "" : groupUni(s)}
      ${isLadder(s) ? `<div class="grp-ladder">${ladderHtml(s, true)}<p class="hint">${isStep(s) ? "按「輸入」可以輸入兩位選手的 10 格；點選手那一列則只輸入他一人的分數。" : "點表頭的 G1、G2…可以一次輸入該局五位選手的 10 格；點選手的格子則只輸入他一人的分數。"}</p></div>` : ""}
    </div>`;
  }).join("") : "";
  const find = (k) => allSessions.find((s) => keyOf(s) === k);
  el.querySelectorAll("[data-gentry]").forEach((b) => b.onclick = () => { const s = find(b.dataset.gentry); if (s) openEntry(s); });
  el.querySelectorAll("[data-gedit]").forEach((b) => b.onclick = () => { const s = find(b.dataset.gedit); if (s) openEditor(s, true); });
  el.querySelectorAll("[data-gpick]").forEach((c) => c.onclick = () => {
    const s = find(c.dataset.gpick);
    if (!s) return;
    openEntry(s);
    loadEntryPlayer(c.dataset.gpn);
  });
}

// 「輸入我的分數」：只寫入一位選手，不會蓋掉其他管理員同時輸入的分數
let enSession = null, enRow = null, enGames = 3;
const ME_KEY = "bowling-me";
function openEntry(s) {
  enSession = { id: s.id, date: s.date, mode: s.mode, key: keyOf(s) };
  $("#enTitle").textContent = "輸入分數";
  $("#enSub").innerHTML = `${esc(s.date)} ${modeTag(s.mode)} ${esc(s.note || "")}`;
  $("#enError").textContent = "";
  const me = localStorage.getItem(ME_KEY) || "";
  loadEntryPlayer(me);
  $("#entry").showModal();
}
const enCur = () => allSessions.find((x) => keyOf(x) === enSession.key);
function loadEntryPlayer(name) {
  const s = enCur();
  if (s && isLadder(s) && name && !s.format.seeds.includes(name)) name = "";
  const a = (s && s.scores[name]) || [];
  enRow = { name, isNew: false, scores: a.map((v) => (v == null ? "" : String(v))), frames: [...((s && s.frames[name]) || [])] };
  const b = s?.bonus[name] ?? (name ? lastBonus(name) : "");
  $("#enBonus").value = b === "" || b == null ? "" : String(b);
  enGames = s && isLadder(s) ? fixedGames(s) : Math.max(5, enRow.scores.length, enRow.frames.length);
  $("#enAddGame").hidden = $("#enRmGame").hidden = !!(s && isLadder(s));   // 五人淘汰賽固定 6 局
  $("#enRemove").hidden = !(s && name && name in s.scores);
  drawEntry();
}
function drawEntry() {
  const s = enCur();
  const ladder = s && isLadder(s);
  const list = ladder ? s.format.seeds : knownPlayers();   // 五人淘汰賽只能選這 5 位
  const isNew = !ladder && (enRow.isNew || (enRow.name && !list.includes(enRow.name)));
  const has = new Set(s ? Object.keys(s.scores).filter((n) => valid(s.scores[n]).length) : []);
  $("#enPick").innerHTML = `<select id="enSel">
      <option value="" ${!enRow.name && !isNew ? "selected" : ""} disabled>選擇選手…</option>
      ${list.map((n) => `<option value="${esc(n)}" ${!isNew && n === enRow.name ? "selected" : ""}>${esc(n)}${has.has(n) ? "（已輸入）" : ""}</option>`).join("")}
      ${ladder ? "" : `<option value="${NEW_PLAYER}" ${isNew ? "selected" : ""}>＋ 新增選手…</option>`}
    </select>
    <input id="enName" value="${esc(isNew ? enRow.name : "")}" placeholder="輸入新選手姓名" ${isNew ? "" : "hidden"}>`;
  $("#enBonusRow").hidden = enSession.mode !== "league";
  const duels = s && isStep(s) && enRow.name ? step5(s).games : null;
  $("#enGames").innerHTML = Array.from({ length: enGames }, (_, gi) => {
    const hf = !!enRow.frames?.[gi];
    // 淘汰賽：沒有上場的局不顯示（已有分數的照樣顯示）
    if (duels && !duels[gi]?.names.includes(enRow.name) && !hf && !(enRow.scores[gi] ?? "")) return "";
    return `<div class="en-g"><span class="en-l">第 ${gi + 1} 局</span>
      <input class="score${hf ? " has-fr" : ""}" inputmode="numeric" pattern="[0-9]*" enterkeyhint="next" data-g="${gi}" value="${esc(enRow.scores[gi] ?? "")}" placeholder="${hf ? "未打完" : "分數"}" ${hf ? 'readonly title="分數由 10 格紀錄計算"' : ""}>
      <button type="button" class="fr-open${hf ? " on" : ""}" data-g="${gi}">${frLabel(enRow.frames?.[gi])}</button></div>`;
  }).join("") || '<p class="hint">這位選手還沒輪到上場，等前一局分出勝負後就能輸入。</p>';
  $("#enSel").onchange = () => {
    const v = $("#enSel").value;
    if (v === NEW_PLAYER) { enRow.isNew = true; enRow.name = ""; $("#enName").hidden = false; $("#enName").focus(); $("#enRemove").hidden = true; }
    else loadEntryPlayer(v);
  };
  $("#enName").oninput = () => enRow.name = $("#enName").value;
  const g = $("#enGames");
  g.querySelectorAll("input.score").forEach((i) => {
    i.oninput = () => {
      enRow.scores[i.dataset.g] = i.value.trim();
      i.classList.toggle("invalid", Number.isNaN(parseScore(i.value.trim())));
      if (/^\d{3}$/.test(i.value.trim()) && +i.value <= 300) g.querySelector(`input.score[data-g="${+i.dataset.g + 1}"]`)?.focus();
    };
    if (i.classList.contains("has-fr")) i.onclick = () => openFrameEditor(-1, +i.dataset.g, enRow, drawEntry);
  });
  g.querySelectorAll(".fr-open").forEach((b) => b.onclick = () => {
    if (!enRow.name.trim()) { $("#enError").textContent = "請先選擇選手。"; return; }
    openFrameEditor(-1, +b.dataset.g, enRow, drawEntry);
  });
}
$("#enAddGame").onclick = () => { enGames++; drawEntry(); };
$("#enRmGame").onclick = () => {
  if (enGames <= 1) return;
  const gi = enGames - 1;
  if (((enRow.scores[gi] ?? "") !== "" || enRow.frames?.[gi]) && !confirm(`第 ${enGames} 局已有分數，確定移除？`)) return;
  enGames--; enRow.scores.length = Math.min(enRow.scores.length, enGames); enRow.frames.length = Math.min(enRow.frames.length, enGames);
  drawEntry();
};
$("#enCancel").onclick = () => $("#entry").close();

// 只更新一位選手：優先用資料庫函式（同時有人儲存也不會互相覆蓋），沒有時改為讀取最新資料後再寫回
async function savePlayer(key, name, scores, frames, bonus) {
  if (!sb || !isEditor) { alert("請先以管理員身分登入。"); return false; }
  document.body.classList.add("busy");
  try {
    const byKey = (q) => key.id ? q.eq("id", key.id) : q.eq("date", key.date).eq("mode", key.mode);
    let { error } = key.id
      ? await sb.rpc("set_session_player", { p_id: key.id, p_name: name, p_scores: scores, p_frames: frames, p_bonus: bonus })
      : await sb.rpc("set_player_scores", { p_date: key.date, p_mode: key.mode, p_name: name, p_scores: scores, p_frames: frames, p_bonus: bonus });
    if (error && (error.code === "PGRST202" || /set_player_scores|set_session_player/.test(error.message || ""))) {
      const { data: row, error: e1 } = await byKey(sb.from("sessions").select("*")).maybeSingle();
      if (e1) throw e1;
      if (!row) throw new Error("找不到這個群組，可能已被刪除。");
      const sc = { ...row.scores }, bo = { ...row.bonus }, fr = { ...(row.frames || {}) };
      if (scores) sc[name] = scores; else delete sc[name];
      if (bonus) bo[name] = bonus; else delete bo[name];
      if (frames) fr[name] = frames; else delete fr[name];
      const upd = { scores: sc, bonus: bo };
      if ("frames" in row) upd.frames = fr;
      else if (frames) throw new Error("資料庫還沒有 10 格紀錄欄位，請先在 Supabase 執行 migrate-008-frames.sql。");
      ({ error } = await byKey(sb.from("sessions").update(upd)));
    }
    if (error) throw error;
    await fetchRemote();
    return true;
  } catch (e) {
    console.error(e);
    alert("儲存失敗：" + (e.message || e));
    return false;
  } finally {
    document.body.classList.remove("busy");
  }
}
$("#entryForm").onsubmit = async (e) => {
  e.preventDefault();
  const err = (m) => { $("#enError").textContent = m; };
  const name = enRow.name.trim();
  if (!name) return err("請選擇選手。");
  const arr = Array.from({ length: enGames }, (_, i) => parseScore((enRow.scores[i] ?? "").trim()));
  if (arr.some((v) => Number.isNaN(v))) return err("有不正確的分數（須為 0–300 的整數）。");
  const fa = Array.from({ length: enGames }, (_, i) => enRow.frames?.[i] || null);
  fa.forEach((g, i) => { if (g) arr[i] = gameScore(g); });
  // 可以只輸入一部分，之後再回來補；沒填的局保留空位
  if (!arr.some((v) => v !== null) && !fa.some(Boolean)) return err("至少要輸入一局分數或 10 格；要刪掉這位選手的分數請按「移除」。");
  let bonus = null;
  if (enSession.mode === "league") {
    const b = parseBonus($("#enBonus").value);
    if (Number.isNaN(b)) return err("加分不正確（須為 0–300 的整數）。");
    bonus = b || null;
  }
  if (await savePlayer(enSession, name, arr, fa.some(Boolean) ? fa : null, bonus)) {
    localStorage.setItem(ME_KEY, name);
    $("#entry").close();
  }
};
$("#enRemove").onclick = async () => {
  const name = enRow.name.trim();
  if (!name || !confirm(`確定移除「${name}」在這天的分數？`)) return;
  if (await savePlayer(enSession, name, null, null, null)) $("#entry").close();
};

/* ---------- 選手管理（改名） ---------- */
let plNames = [];

function openPlayers() {
  const stats = playerStats(allSessions).sort((a, b) => a.name.localeCompare(b.name, "zh-Hant"));
  if (!stats.length) return alert("目前沒有選手。");
  plNames = stats.map((p) => p.name);
  $("#plError").textContent = "";
  $("#phMsg").textContent = "";
  $("#plGrid").innerHTML = `<thead><tr><th>目前姓名</th><th>新姓名</th><th>局數</th><th>生涯均分</th></tr></thead><tbody>` +
    stats.map((p, i) => `<tr><td>${esc(p.name)}</td>
      <td><input class="name" data-i="${i}" value="${esc(p.name)}"></td>
      <td>${p.count}</td><td>${fmt(p.avg)}</td></tr>`).join("") + "</tbody>";
  plcRows = knownPlaces().map((name) => ({ orig: name, val: name, del: false }));
  drawPlaces();
  $("#players").showModal();
}

let plcRows = [];
function drawPlaces() {
  const box = $("#plcList");
  if (!placeList) {
    box.innerHTML = `<p class="hint">${online ? "請先在 Supabase 執行地點清單的資料庫更新（migrate-006-places.sql）。" : "目前顯示的是備份資料，無法管理地點。"}</p>`;
    $("#plcAdd").hidden = true;
    return;
  }
  $("#plcAdd").hidden = false;
  const count = (n) => allSessions.filter((s) => s.note.trim() === n).length;
  box.innerHTML = plcRows.length ? plcRows.map((r, i) => `<div class="plc-row${r.del ? " del" : ""}">
      <input class="plc-in" data-i="${i}" value="${esc(r.val)}" placeholder="地點名稱" ${r.del ? "disabled" : ""}>
      <span class="plc-count">${r.orig ? `${count(r.orig)} 筆紀錄` : "新地點"}</span>
      <button type="button" class="plc-del" data-i="${i}">${r.del ? "復原" : "刪除"}</button>
    </div>`).join("") : `<p class="hint">還沒有任何地點。</p>`;
  box.querySelectorAll(".plc-in").forEach((i) => i.oninput = () => plcRows[i.dataset.i].val = i.value);
  box.querySelectorAll(".plc-del").forEach((b) => b.onclick = () => {
    const r = plcRows[b.dataset.i];
    if (!r.orig) plcRows.splice(+b.dataset.i, 1); else r.del = !r.del;
    drawPlaces();
  });
}
$("#plcAdd").onclick = () => {
  plcRows.push({ orig: null, val: "", del: false });
  drawPlaces();
  const ins = $("#plcList").querySelectorAll(".plc-in");
  ins[ins.length - 1]?.focus();
};

$("#btnPlayers").onclick = openPlayers;
$("#plCancel").onclick = () => $("#players").close();
$("#playersForm").onsubmit = async (e) => {
  e.preventDefault();
  const err = (m) => { $("#plError").textContent = m; };
  const map = {};
  for (const i of document.querySelectorAll("#plGrid input.name")) {
    const nv = i.value.trim();
    if (!nv) return err("姓名不能空白。");
    map[plNames[i.dataset.i]] = nv;
  }
  // 地點：改名、刪除、新增
  const placeMap = {}, keep = new Set(), removed = [];
  if (placeList) {
    for (const r of plcRows) {
      const v = r.val.trim();
      if (r.del) { removed.push(r.orig); continue; }
      if (!v) { if (r.orig) return err("地點名稱不能空白；不要的地點請按「刪除」。"); continue; }
      keep.add(v);
      if (r.orig && r.orig !== v) placeMap[r.orig] = v;
    }
    const used = removed.filter((n) => allSessions.some((s) => s.note.trim() === n));
    if (used.length && !confirm(`「${used.join("」、「")}」有紀錄使用中。刪除只會從下拉選單移除，舊紀錄仍保留原本的地點名稱。確定嗎？`)) return;
  }
  const placeDel = placeList ? placeList.map((p) => p.name).filter((n) => !keep.has(n)) : [];
  const placeAdd = placeList ? [...keep].filter((n) => !placeList.some((p) => p.name === n)) : [];
  const changed = Object.entries(map).filter(([o, n]) => o !== n);
  if (!changed.length && !Object.keys(placeMap).length && !placeDel.length && !placeAdd.length) { $("#players").close(); return; }
  // 檢查合併衝突：同一天兩個舊名對應到同一個新名
  for (const s of allSessions) {
    const seen = {};
    for (const name of Object.keys(s.scores)) {
      const n = map[name] ?? name;
      if (seen[n]) return err(`${s.date} 同時有「${seen[n]}」與「${name}」，無法合併成「${n}」。`);
      seen[n] = name;
    }
  }
  const merged = new Set(Object.values(map)).size < Object.keys(map).length;
  if (merged && !confirm("有選手會被合併成同一人，確定嗎？")) return;
  // 只更新有出現被改名選手的日期
  const affected = allSessions
    .filter((s) => [...Object.keys(s.scores), ...(s.format?.seeds || [])].some((n) => map[n] && map[n] !== n) || placeMap[s.note.trim()])
    .map((s) => ({
      ...s,
      note: placeMap[s.note.trim()] ?? s.note,
      scores: Object.fromEntries(Object.entries(s.scores).map(([n, a]) => [map[n] ?? n, a])),
      bonus: Object.fromEntries(Object.entries(s.bonus).map(([n, b]) => [map[n] ?? n, b])),
      frames: Object.fromEntries(Object.entries(s.frames).map(([n, f]) => [map[n] ?? n, f])),
      format: s.format?.seeds?.length ? { ...s.format, seeds: s.format.seeds.map((n) => map[n] ?? n),
        ties: Object.fromEntries(Object.entries(s.format.ties || {}).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).map(([n, a]) => [map[n] ?? n, a]))])) } : s.format,
    }));
  if (placeAdd.length || placeDel.length) {
    document.body.classList.add("busy");
    try {
      if (placeAdd.length) { const { error } = await sb.from("places").upsert(placeAdd.map((name) => ({ name })), { onConflict: "name" }); if (error) throw error; }
      if (placeDel.length) { const { error } = await sb.from("places").delete().in("name", placeDel); if (error) throw error; }
    } catch (e) {
      document.body.classList.remove("busy");
      return err(`地點儲存失敗：${e.message || e}`);
    }
    document.body.classList.remove("busy");
  }
  if (await persist(affected)) $("#players").close();
};

/* ---------- 匯出備份 / 匯入 ---------- */
$("#btnNew").onclick = () => openEditor();
$("#btnExport").onclick = () => {
  const blob = new Blob([JSON.stringify({ sessions: allSessions }, null, 2) + "\n"], { type: "application/json" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `bowling-backup-${new Date().toLocaleDateString("sv-SE")}.json` });
  a.click();
  URL.revokeObjectURL(a.href);
};
$("#fileImport").onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  e.target.value = "";
  let incoming;
  try { incoming = normalize(JSON.parse(await f.text())); } catch { return alert("檔案格式不正確。"); }
  if (!incoming.sessions.length) return alert("檔案裡沒有任何紀錄。");
  // 檔案裡沒有 id 的紀錄：同一天同類型只有一筆現有紀錄時，視為同一筆（覆蓋）
  incoming.sessions.forEach((s) => {
    if (s.id) return;
    const same = allSessions.filter((x) => x.date === s.date && x.mode === s.mode);
    if (same.length === 1 && same[0].id) s.id = same[0].id;
  });
  const overlap = incoming.sessions.filter((s) => allSessions.some((x) => keyOf(x) === keyOf(s))).length;
  if (!confirm(`將匯入 ${incoming.sessions.length} 筆紀錄${overlap ? `，其中 ${overlap} 筆會覆蓋現有資料` : ""}。確定嗎？`)) return;
  await persist(incoming.sessions);
};
load().catch((e) => { console.error(e); hideLoader(); });
