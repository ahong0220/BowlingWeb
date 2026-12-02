"use strict";

const LS_KEY = "bowling-data-v1";

let data = { sessions: [] };      // { sessions: [{ date, note, scores: { 選手: [分數|null, ...] } }] }
let siteData = { sessions: [] };  // data.json 原始內容
let sortKey = "avg", sortDir = -1;
let editingIndex = -1;

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (n, d = 1) => (n == null || isNaN(n) ? "—" : n.toFixed(d));
const sum = (a) => a.reduce((x, y) => x + y, 0);
const valid = (arr) => (arr || []).filter((v) => typeof v === "number" && !isNaN(v));

/* ---------- 資料載入 / 儲存 ---------- */
async function load() {
  try {
    const res = await fetch("data.json", { cache: "no-store" });
    if (res.ok) siteData = normalize(await res.json());
  } catch (e) { /* 以 file:// 開啟時無法 fetch，略過 */ }
  const local = localStorage.getItem(LS_KEY);
  data = local ? normalize(JSON.parse(local)) : structuredClone(siteData);
  render();
}

function normalize(d) {
  const sessions = Array.isArray(d?.sessions) ? d.sessions : [];
  return {
    sessions: sessions.map((s) => ({
      date: String(s.date || ""),
      note: String(s.note || ""),
      scores: Object.fromEntries(Object.entries(s.scores || {}).map(([k, v]) => [k, (v || []).map((x) => (x === null || x === "" ? null : Number(x)))])),
    })).sort((a, b) => b.date.localeCompare(a.date)),
  };
}

function save() {
  data.sessions.sort((a, b) => b.date.localeCompare(a.date));
  if (JSON.stringify(data) === JSON.stringify(siteData)) localStorage.removeItem(LS_KEY);
  else localStorage.setItem(LS_KEY, JSON.stringify(data));
  render();
}

/* ---------- 統計 ---------- */
function playerStats() {
  const map = new Map();
  // 由舊到新，方便算近期
  [...data.sessions].reverse().forEach((s) => {
    for (const [name, arr] of Object.entries(s.scores)) {
      const g = valid(arr);
      if (!g.length) continue;
      if (!map.has(name)) map.set(name, { name, days: 0, games: [], bestSeries: 0, daily: [] });
      const p = map.get(name);
      p.days++;
      p.games.push(...g);
      p.bestSeries = Math.max(p.bestSeries, sum(g));
      p.daily.push({ date: s.date, avg: sum(g) / g.length });
    }
  });
  return [...map.values()].map((p) => {
    const total = sum(p.games);
    const recent = p.daily.slice(-3);
    return {
      name: p.name,
      days: p.days,
      count: p.games.length,
      total,
      avg: total / p.games.length,
      high: Math.max(...p.games),
      low: Math.min(...p.games),
      bestSeries: p.bestSeries,
      recent: sum(recent.map((r) => r.avg)) / recent.length,
      over200: p.games.filter((x) => x >= 200).length,
      daily: p.daily,
    };
  });
}

/* ---------- 畫面 ---------- */
function render() {
  $("#localNotice").hidden = !localStorage.getItem(LS_KEY);
  const stats = playerStats();
  renderSummary(stats);
  renderRanking(stats);
  renderMonths();
  $("#playerList").innerHTML = stats.map((p) => `<option value="${esc(p.name)}">`).join("");
}

function renderSummary(stats) {
  const all = data.sessions.flatMap((s) => Object.values(s.scores).flatMap(valid));
  let high = null;
  data.sessions.forEach((s) => Object.entries(s.scores).forEach(([n, arr]) => valid(arr).forEach((v) => {
    if (!high || v > high.v) high = { v, n, d: s.date };
  })));
  const top = [...stats].sort((a, b) => b.avg - a.avg)[0];
  const cards = [
    ["打球日數", data.sessions.length, data.sessions[0] ? `最近：${data.sessions[0].date}` : ""],
    ["總局數", all.length, `${stats.length} 位選手`],
    ["整體生涯均分", all.length ? fmt(sum(all) / all.length) : "—", ""],
    ["最高單局", high ? high.v : "—", high ? `${high.n}・${high.d}` : ""],
    ["均分王", top ? esc(top.name) : "—", top ? `生涯均分 ${fmt(top.avg)}` : ""],
  ];
  $("#summary").innerHTML = cards.map(([l, v, s]) =>
    `<div class="card"><div class="label">${l}</div><div class="value">${typeof v === "string" ? v : v}</div><div class="sub">${esc(s)}</div></div>`).join("");
}

const COLS = [
  ["name", "選手"], ["avg", "生涯均分"], ["recent", "近 3 次均分"], ["count", "局數"], ["days", "出席日數"],
  ["total", "生涯總分"], ["high", "最高局"], ["low", "最低局"], ["bestSeries", "單日最高總分"], ["over200", "200+ 局數"],
];

function renderRanking(stats) {
  const t = $("#ranking");
  if (!stats.length) { t.innerHTML = `<tr><td class="empty">尚無資料，按「新增一日紀錄」開始。</td></tr>`; return; }
  stats.sort((a, b) => {
    const x = a[sortKey], y = b[sortKey];
    return (typeof x === "string" ? x.localeCompare(y, "zh-Hant") : x - y) * sortDir;
  });
  const best = Math.max(...stats.map((p) => p.avg));
  t.innerHTML =
    `<thead><tr><th>#</th>${COLS.map(([k, l]) => `<th class="sortable ${k === sortKey ? "sorted" : ""}" data-k="${k}">${l}${k === sortKey ? (sortDir < 0 ? " ▼" : " ▲") : ""}</th>`).join("")}</tr></thead><tbody>` +
    stats.map((p, i) => `<tr><td>${i + 1}</td>
      <td style="text-align:left">${esc(p.name)}</td>
      <td class="${p.avg === best ? "best" : "strong"}">${fmt(p.avg)}</td>
      <td>${fmt(p.recent)}</td><td>${p.count}</td><td>${p.days}</td><td>${p.total}</td>
      <td>${p.high}</td><td>${p.low}</td><td>${p.bestSeries}</td><td>${p.over200}</td></tr>`).join("") + "</tbody>";
  t.querySelectorAll("th.sortable").forEach((th) => th.onclick = () => {
    const k = th.dataset.k;
    if (k === sortKey) sortDir = -sortDir; else { sortKey = k; sortDir = k === "name" ? 1 : -1; }
    renderRanking(playerStats());
  });
}

const openMonths = new Set(); // 使用者展開的月份（重新繪製時保留）

function renderMonths() {
  const el = $("#months");
  if (!el) return;
  if (!data.sessions.length) { el.innerHTML = `<div class="table-wrap"><div class="empty">尚無紀錄，按「新增一日紀錄」開始。</div></div>`; return; }
  // 依月份分組（data.sessions 已由新到舊排序）
  const groups = new Map();
  data.sessions.forEach((s, idx) => {
    const m = s.date.slice(0, 7);
    if (!groups.has(m)) groups.set(m, []);
    groups.get(m).push({ s, idx });
  });
  el.innerHTML = [...groups.entries()].map(([m, list]) => monthHtml(m, list)).join("");
  el.querySelectorAll("[data-edit]").forEach((b) => b.onclick = () => openEditor(+b.dataset.edit));
  el.querySelectorAll("details[data-month]").forEach((d) => d.ontoggle = () => {
    d.open ? openMonths.add(d.dataset.month) : openMonths.delete(d.dataset.month);
  });
}

function monthHtml(m, list) {
  const label = `${m.slice(0, 4)} 年 ${+m.slice(5)} 月`;
  const map = new Map();
  list.forEach(({ s }) => {
    for (const [name, arr] of Object.entries(s.scores)) {
      const g = valid(arr);
      if (!g.length) continue;
      if (!map.has(name)) map.set(name, { name, days: 0, games: [], bestSeries: 0 });
      const p = map.get(name);
      p.days++;
      p.games.push(...g);
      p.bestSeries = Math.max(p.bestSeries, sum(g));
    }
  });
  const rows = [...map.values()].map((p) => ({
    ...p, total: sum(p.games), avg: sum(p.games) / p.games.length,
    high: Math.max(...p.games), low: Math.min(...p.games), over200: p.games.filter((x) => x >= 200).length,
  })).sort((a, b) => b.avg - a.avg);
  const all = rows.flatMap((r) => r.games);
  const bestAvg = rows[0]?.avg;
  const monthHigh = Math.max(...all);
  const table = `<table>
    <thead><tr><th>#</th><th>選手</th><th>${+m.slice(5)} 月均分</th><th>${+m.slice(5)} 月總分</th><th>局數</th><th>出席日數</th><th>最高局</th><th>最低局</th><th>單日最高總分</th><th>200+ 局數</th></tr></thead>
    <tbody>${rows.map((r, i) => `<tr><td>${i + 1}</td><td style="text-align:left">${esc(r.name)}</td>
      <td class="${r.avg === bestAvg ? "best" : "strong"}">${fmt(r.avg)}</td><td>${r.total}</td><td>${r.games.length}</td><td>${r.days}</td>
      <td class="${r.high === monthHigh ? "best" : ""}">${r.high}</td><td>${r.low}</td><td>${r.bestSeries}</td><td>${r.over200}</td></tr>`).join("")}</tbody>
    <tfoot><tr><td></td><td style="text-align:left">全體</td><td>${fmt(sum(all) / all.length)}</td><td>${sum(all)}</td><td>${all.length}</td><td>${list.length}</td><td>${monthHigh}</td><td>${Math.min(...all)}</td><td></td><td>${all.filter((x) => x >= 200).length}</td></tr></tfoot>
  </table>`;
  return `<section class="month">
    <h2>${label}</h2>
    <div class="table-wrap">${table}</div>
    <details data-month="${m}" ${openMonths.has(m) ? "open" : ""}>
      <summary>每日打球明細（${list.length} 天）</summary>
      <p class="color-key"><span class="game-high">■</span> 該局最高分　<span class="day-high">■</span> 當日最高分</p>
      ${list.map(({ s, idx }) => sessionHtml(s, idx)).join("")}
    </details>
  </section>`;
}

function sessionHtml(s, idx) {
  const players = Object.entries(s.scores).filter(([, a]) => valid(a).length);
  const nGames = Math.max(0, ...players.map(([, a]) => a.length));
  const dayAll = players.flatMap(([, a]) => valid(a));
  const dayHigh = Math.max(...dayAll);
  const rows = players.map(([n, a]) => ({ n, a, g: valid(a) })).map((r) => ({ ...r, tot: sum(r.g), avg: sum(r.g) / r.g.length }))
    .sort((p, q) => q.avg - p.avg);
  const bestAvg = rows[0]?.avg;
  const head = `<tr><th>選手</th>${Array.from({ length: nGames }, (_, i) => `<th>第 ${i + 1} 局</th>`).join("")}<th>總分</th><th>均分</th></tr>`;
  // 每局（每欄）的最高分
  const gameHigh = Array.from({ length: nGames }, (_, i) => Math.max(...valid(rows.map((r) => r.a[i]))));
  const body = rows.map((r) => `<tr><td>${esc(r.n)}</td>${Array.from({ length: nGames }, (_, i) => {
    const v = r.a[i];
    const cls = typeof v !== "number" ? "" : v === dayHigh ? "day-high" : v === gameHigh[i] ? "game-high" : "";
    return `<td class="${cls}">${typeof v === "number" ? v : "—"}</td>`;
  }).join("")}<td>${r.tot}</td><td class="${r.avg === bestAvg ? "best" : "strong"}">${fmt(r.avg)}</td></tr>`).join("");
  const gameAvgs = Array.from({ length: nGames }, (_, i) => {
    const col = valid(rows.map((r) => r.a[i]));
    return `<td>${col.length ? fmt(sum(col) / col.length) : "—"}</td>`;
  }).join("");
  const foot = `<tfoot><tr><td>各局均分</td>${gameAvgs}<td>${sum(dayAll)}</td><td>${fmt(sum(dayAll) / dayAll.length)}</td></tr></tfoot>`;
  return `<div class="session">
    <div class="session-head"><h3>${esc(s.date)}</h3><span class="meta">${esc(s.note)}${s.note ? "・" : ""}${rows.length} 人・${dayAll.length} 局</span>
    <button data-edit="${idx}">編輯</button></div>
    <div class="table-wrap"><table><thead>${head}</thead><tbody>${body}</tbody>${foot}</table></div></div>`;
}

/* ---------- 編輯器 ---------- */
let edRows = [], edGames = 3;

function openEditor(idx = -1) {
  editingIndex = idx;
  $("#edError").textContent = "";
  if (idx >= 0) {
    const s = data.sessions[idx];
    $("#editorTitle").textContent = `編輯 ${s.date}`;
    $("#edDate").value = s.date;
    $("#edNote").value = s.note;
    edRows = Object.entries(s.scores).map(([name, a]) => ({ name, scores: a.map((v) => (v == null ? "" : String(v))) }));
    edGames = Math.max(1, ...edRows.map((r) => r.scores.length));
    $("#edDelete").hidden = false;
  } else {
    $("#editorTitle").textContent = "新增一日紀錄";
    $("#edDate").value = new Date().toLocaleDateString("sv-SE");
    $("#edNote").value = data.sessions[0]?.note || "";
    // 預設帶入上一次出席的選手
    const last = data.sessions[0] ? Object.keys(data.sessions[0].scores) : [];
    edRows = (last.length ? last : ["", ""]).map((name) => ({ name, scores: [] }));
    edGames = 3;
    $("#edDelete").hidden = true;
  }
  drawGrid();
  $("#editor").showModal();
}

function drawGrid() {
  const t = $("#edGrid");
  t.innerHTML = `<thead><tr><th>選手</th>${Array.from({ length: edGames }, (_, i) => `<th>第 ${i + 1} 局</th>`).join("")}<th>均分</th><th></th></tr></thead><tbody>` +
    edRows.map((r, ri) => `<tr>
      <td><input class="name" list="playerList" data-r="${ri}" value="${esc(r.name)}" placeholder="姓名"></td>
      ${Array.from({ length: edGames }, (_, gi) => `<td><input class="score" inputmode="numeric" data-r="${ri}" data-g="${gi}" value="${esc(r.scores[gi] ?? "")}"></td>`).join("")}
      <td class="avg" data-r="${ri}"></td>
      <td><button type="button" class="rm" data-rm="${ri}" title="移除">✕</button></td></tr>`).join("") + "</tbody>";
  t.querySelectorAll("input.name").forEach((i) => i.oninput = () => edRows[i.dataset.r].name = i.value);
  t.querySelectorAll("input.score").forEach((i) => i.oninput = () => {
    edRows[i.dataset.r].scores[i.dataset.g] = i.value.trim();
    updateRowAvg(+i.dataset.r);
  });
  t.querySelectorAll("[data-rm]").forEach((b) => b.onclick = () => { edRows.splice(+b.dataset.rm, 1); drawGrid(); });
  edRows.forEach((_, ri) => updateRowAvg(ri));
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
  $(`#edGrid td.avg[data-r="${ri}"]`).textContent = vals.length ? fmt(sum(vals) / vals.length) : "—";
}

$("#edAddPlayer").onclick = () => { edRows.push({ name: "", scores: [] }); drawGrid(); $(`#edGrid input.name[data-r="${edRows.length - 1}"]`).focus(); };
$("#edAddGame").onclick = () => { edGames++; drawGrid(); };
$("#edRemoveGame").onclick = () => {
  if (edGames <= 1) return;
  if (edRows.some((r) => (r.scores[edGames - 1] ?? "") !== "") && !confirm(`第 ${edGames} 局已有分數，確定移除？`)) return;
  edGames--; edRows.forEach((r) => r.scores.length = Math.min(r.scores.length, edGames)); drawGrid();
};
$("#edCancel").onclick = () => $("#editor").close();
$("#edDelete").onclick = () => {
  if (editingIndex < 0 || !confirm(`確定刪除 ${data.sessions[editingIndex].date} 的紀錄？`)) return;
  data.sessions.splice(editingIndex, 1);
  $("#editor").close();
  save();
};

$("#editorForm").onsubmit = (e) => {
  e.preventDefault();
  const err = (m) => { $("#edError").textContent = m; };
  const date = $("#edDate").value;
  if (!date) return err("請選擇日期。");
  const scores = {};
  for (const r of edRows) {
    const name = r.name.trim();
    const arr = Array.from({ length: edGames }, (_, i) => parseScore((r.scores[i] ?? "").trim()));
    const any = arr.some((v) => v !== null);
    if (!name && !any) continue;
    if (!name) return err("有一列填了分數但沒有姓名。");
    if (arr.some((v) => Number.isNaN(v))) return err(`「${name}」有不正確的分數（須為 0–300 的整數）。`);
    if (!any) continue;
    if (scores[name]) return err(`選手「${name}」重複了。`);
    while (arr.length && arr[arr.length - 1] === null) arr.pop();
    scores[name] = arr;
  }
  if (!Object.keys(scores).length) return err("至少要輸入一位選手的分數。");
  const dup = data.sessions.findIndex((s, i) => s.date === date && i !== editingIndex);
  if (dup >= 0 && !confirm(`${date} 已有紀錄，要覆蓋嗎？`)) return;
  const session = { date, note: $("#edNote").value.trim(), scores };
  if (editingIndex >= 0) data.sessions.splice(editingIndex, 1, session);
  else data.sessions.push(session);
  if (dup >= 0) data.sessions = data.sessions.filter((s, i) => !(s.date === date && s !== session));
  $("#editor").close();
  save();
};

/* ---------- 選手管理（改名） ---------- */
let plNames = [];

function openPlayers() {
  const stats = playerStats().sort((a, b) => a.name.localeCompare(b.name, "zh-Hant"));
  if (!stats.length) return alert("目前沒有選手。");
  plNames = stats.map((p) => p.name);
  $("#plError").textContent = "";
  $("#plGrid").innerHTML = `<thead><tr><th>目前姓名</th><th>新姓名</th><th>局數</th><th>生涯均分</th><th>生涯總分</th></tr></thead><tbody>` +
    stats.map((p, i) => `<tr><td>${esc(p.name)}</td>
      <td><input class="name" data-i="${i}" value="${esc(p.name)}"></td>
      <td>${p.count}</td><td>${fmt(p.avg)}</td><td>${p.total}</td></tr>`).join("") + "</tbody>";
  $("#players").showModal();
}

$("#btnPlayers").onclick = openPlayers;
$("#plCancel").onclick = () => $("#players").close();
$("#playersForm").onsubmit = (e) => {
  e.preventDefault();
  const err = (m) => { $("#plError").textContent = m; };
  const map = {};
  for (const i of document.querySelectorAll("#plGrid input.name")) {
    const nv = i.value.trim();
    if (!nv) return err("姓名不能空白。");
    map[plNames[i.dataset.i]] = nv;
  }
  const changed = Object.entries(map).filter(([o, n]) => o !== n);
  if (!changed.length) { $("#players").close(); return; }
  // 檢查合併衝突：同一天兩個舊名對應到同一個新名
  for (const s of data.sessions) {
    const seen = {};
    for (const name of Object.keys(s.scores)) {
      const n = map[name] ?? name;
      if (seen[n]) return err(`${s.date} 同時有「${seen[n]}」與「${name}」，無法合併成「${n}」。`);
      seen[n] = name;
    }
  }
  const merged = new Set(Object.values(map)).size < Object.keys(map).length;
  if (merged && !confirm("有選手會被合併成同一人，確定嗎？")) return;
  data.sessions.forEach((s) => {
    s.scores = Object.fromEntries(Object.entries(s.scores).map(([n, a]) => [map[n] ?? n, a]));
  });
  $("#players").close();
  save();
};

/* ---------- 匯出 / 匯入 / 還原 ---------- */
$("#btnNew").onclick = () => openEditor();
$("#btnExport").onclick = () => {
  const blob = new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "data.json" });
  a.click();
  URL.revokeObjectURL(a.href);
};
$("#fileImport").onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    data = normalize(JSON.parse(await f.text()));
    save();
  } catch { alert("檔案格式不正確。"); }
  e.target.value = "";
};
$("#btnReset").onclick = () => {
  if (!localStorage.getItem(LS_KEY)) return alert("目前已是網站上的資料。");
  if (!confirm("捨棄瀏覽器內的所有修改？（建議先匯出備份）")) return;
  localStorage.removeItem(LS_KEY);
  data = structuredClone(siteData);
  render();
};

load();
