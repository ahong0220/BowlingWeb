"use strict";

const LS_KEY = "bowling-data-v1";
const COLORS = ["#2563eb", "#e8590c", "#2f9e44", "#c2255c", "#7048e8", "#0c8599", "#b7791f", "#5c636a"];

let data = { sessions: [] };      // { sessions: [{ date, note, scores: { 選手: [分數|null, ...] } }] }
let siteData = { sessions: [] };  // data.json 原始內容
let sortKey = "avg", sortDir = -1;
let hiddenPlayers = new Set();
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
  renderChart(stats);
  renderSessions();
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
    ["整體均分", all.length ? fmt(sum(all) / all.length) : "—", ""],
    ["最高單局", high ? high.v : "—", high ? `${high.n}・${high.d}` : ""],
    ["均分王", top ? esc(top.name) : "—", top ? `均分 ${fmt(top.avg)}` : ""],
  ];
  $("#summary").innerHTML = cards.map(([l, v, s]) =>
    `<div class="card"><div class="label">${l}</div><div class="value">${typeof v === "string" ? v : v}</div><div class="sub">${esc(s)}</div></div>`).join("");
}

const COLS = [
  ["name", "選手"], ["avg", "均分"], ["recent", "近 3 次均分"], ["count", "局數"], ["days", "出席日數"],
  ["total", "總分"], ["high", "最高局"], ["low", "最低局"], ["bestSeries", "單日最高總分"], ["over200", "200+ 局數"],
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

function renderChart(stats) {
  const el = $("#chart");
  const dates = [...new Set(data.sessions.map((s) => s.date))].sort();
  if (dates.length < 2) { el.innerHTML = `<div class="empty">至少需要兩天的紀錄才會顯示走勢。</div>`; return; }
  const W = 900, H = 280, L = 40, R = 16, T = 12, B = 28;
  const shown = stats.filter((p) => !hiddenPlayers.has(p.name));
  const vals = shown.flatMap((p) => p.daily.map((d) => d.avg));
  let lo = vals.length ? Math.floor(Math.min(...vals) / 20) * 20 : 100;
  let hi = vals.length ? Math.ceil(Math.max(...vals) / 20) * 20 : 200;
  if (hi === lo) hi = lo + 20;
  const x = (d) => L + (dates.indexOf(d) / (dates.length - 1)) * (W - L - R);
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="每日均分走勢">`;
  for (let v = lo; v <= hi; v += 20) svg += `<line class="axis" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
  const step = Math.ceil(dates.length / 8);
  dates.forEach((d, i) => { if (i % step === 0 || i === dates.length - 1) svg += `<text x="${x(d)}" y="${H - 8}" text-anchor="middle">${d.slice(5)}</text>`; });
  const names = stats.map((p) => p.name).sort((a, b) => a.localeCompare(b, "zh-Hant"));
  const color = (n) => COLORS[names.indexOf(n) % COLORS.length];
  shown.forEach((p) => {
    const c = color(p.name);
    const pts = p.daily.map((d) => `${x(d.date).toFixed(1)},${y(d.avg).toFixed(1)}`);
    svg += `<polyline fill="none" stroke="${c}" stroke-width="2" stroke-linejoin="round" points="${pts.join(" ")}"/>`;
    p.daily.forEach((d) => svg += `<circle cx="${x(d.date)}" cy="${y(d.avg)}" r="3.5" fill="${c}"><title>${esc(p.name)} ${d.date}：${fmt(d.avg)}</title></circle>`);
  });
  svg += "</svg>";
  const legend = names.map((n) => `<span data-n="${esc(n)}" class="${hiddenPlayers.has(n) ? "off" : ""}"><i style="background:${color(n)}"></i>${esc(n)}</span>`).join("");
  el.innerHTML = svg + `<div class="legend">${legend}</div>`;
  el.querySelectorAll(".legend span").forEach((s) => s.onclick = () => {
    const n = s.dataset.n;
    hiddenPlayers.has(n) ? hiddenPlayers.delete(n) : hiddenPlayers.add(n);
    renderChart(playerStats());
  });
}

function renderSessions() {
  const el = $("#sessions");
  if (!data.sessions.length) { el.innerHTML = `<div class="table-wrap"><div class="empty">尚無紀錄。</div></div>`; return; }
  el.innerHTML = data.sessions.map((s, idx) => {
    const players = Object.entries(s.scores).filter(([, a]) => valid(a).length);
    const nGames = Math.max(0, ...players.map(([, a]) => a.length));
    const dayAll = players.flatMap(([, a]) => valid(a));
    const dayHigh = Math.max(...dayAll);
    const rows = players.map(([n, a]) => ({ n, a, g: valid(a) })).map((r) => ({ ...r, tot: sum(r.g), avg: sum(r.g) / r.g.length }))
      .sort((p, q) => q.avg - p.avg);
    const bestAvg = rows[0]?.avg;
    const head = `<tr><th>選手</th>${Array.from({ length: nGames }, (_, i) => `<th>第 ${i + 1} 局</th>`).join("")}<th>總分</th><th>均分</th></tr>`;
    const body = rows.map((r) => `<tr><td>${esc(r.n)}</td>${Array.from({ length: nGames }, (_, i) => {
      const v = r.a[i];
      return `<td class="${v === dayHigh ? "best" : ""}">${typeof v === "number" ? v : "—"}</td>`;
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
  }).join("");
  el.querySelectorAll("[data-edit]").forEach((b) => b.onclick = () => openEditor(+b.dataset.edit));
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
