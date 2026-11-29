// The History page: a line chart, a "busiest hours" heatmap and a list of recent cleans.
// All charts are drawn by hand as SVG: no chart library, so the project keeps having no build step.
//
// Where the data comes from: Rust writes down RAM usage every 10 seconds (history.rs) and this
// file asks for it with invoke("get_history"). Rust already thins the data to ~300 points.

import { t, fmt, getLanguage } from "./i18n.js";

const { invoke } = window.__TAURI__.core;

const RANGES = { "1h": 3600, "24h": 86400, "7d": 604800 };
const MAX_POINTS = 300; // must match what we ask Rust for, it decides the bucket width
const HEAT_POINTS = 672; // 7 days in 15-minute pieces
const CHART_HEIGHT = 280;
const PAD = { top: 12, right: 14, bottom: 26, left: 40 };
const SVG_NS = "http://www.w3.org/2000/svg";

let range = "1h";
let data = null; // answer for the chosen range (drives the line chart and the stats)
let week = null; // answer for 7 days (drives the heatmap and the clean list)
let open = false;
let hovering = false; // while the mouse is on the chart we don't redraw it under the cursor
let redrawLater = false;
let drawAnimation = true; // the line "draws itself" once per range change, not on every refresh
let confirmAsk = null;
let el = {};

try {
  const saved = localStorage.getItem("histRange");
  if (RANGES[saved]) range = saved;
} catch (e) {}

// ---------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------

function svg(tag, attrs = {}, parent = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (parent) parent.appendChild(node);
  return node;
}

function html(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function memText(mb) {
  return mb >= 1024 ? `${fmt(mb / 1024, 1)} GB` : `${fmt(mb)} MB`;
}

function clockText(seconds, withSeconds = false) {
  const opts = { hour: "2-digit", minute: "2-digit" };
  if (withSeconds) opts.second = "2-digit";
  return new Date(seconds * 1000).toLocaleTimeString(getLanguage(), opts);
}

function dayTimeText(seconds) {
  return new Date(seconds * 1000).toLocaleString(getLanguage(), {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function weekdayText(date) {
  return date.toLocaleDateString(getLanguage(), { weekday: "short" });
}

/// A hole in the data longer than this breaks the line (the PC was off or asleep).
function gapLimit() {
  const bucket = Math.max(1, Math.floor(RANGES[range] / MAX_POINTS));
  return Math.max(bucket * 2.5, 60);
}

/// Index of the sample closest in time to `seconds` (samples are sorted by time).
function nearestIndex(samples, seconds) {
  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t < seconds) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(samples[lo - 1].t - seconds) <= Math.abs(samples[lo].t - seconds)) lo--;
  return lo;
}

/// Tick times aligned to the local clock (so ticks fall on 14:00, not 14:03).
function alignedTicks(from, to, step) {
  const offset = new Date(from * 1000).getTimezoneOffset() * 60;
  const ticks = [];
  for (let tick = Math.ceil((from - offset) / step) * step + offset; tick <= to; tick += step) {
    ticks.push(tick);
  }
  return ticks;
}

// ---------------------------------------------------------------------
// Summary numbers above the chart
// ---------------------------------------------------------------------

function statCard(label, value, sub = "") {
  const card = html("div", "stat");
  card.append(html("small", "", label), html("strong", "", value), html("small", "sub", sub));
  return card;
}

function renderStats() {
  const samples = data?.samples ?? [];
  const cleans = data?.cleans ?? [];
  const dash = "\u2013";

  let avg = dash;
  let peak = dash;
  let low = dash;
  let peakAt = "";
  if (samples.length) {
    let sum = 0;
    let max = samples[0];
    let min = samples[0];
    for (const s of samples) {
      sum += s.p;
      if (s.p > max.p) max = s;
      if (s.p < min.p) min = s;
    }
    avg = `${fmt(sum / samples.length, 0)}%`;
    peak = `${fmt(max.p, 0)}%`;
    low = `${fmt(min.p, 0)}%`;
    peakAt = t("hist.at", { time: range === "1h" ? clockText(max.t) : dayTimeText(max.t) });
  }

  const freed = cleans.reduce((sum, c) => sum + c.freed_mb, 0);
  el.stats.replaceChildren(
    statCard(t("hist.avg"), avg),
    statCard(t("hist.peak"), peak, peakAt),
    statCard(t("hist.low"), low),
    statCard(t("hist.freed"), cleans.length ? memText(freed) : dash, cleans.length ? t("hist.cleansCount", { n: cleans.length }) : "")
  );
}

// ---------------------------------------------------------------------
// The line chart
// ---------------------------------------------------------------------

function renderChart() {
  const width = el.wrap.clientWidth;
  if (!width || !data) return;
  const chart = el.chart;
  const height = CHART_HEIGHT;
  const innerW = width - PAD.left - PAD.right;
  const innerH = height - PAD.top - PAD.bottom;
  const span = RANGES[range];
  const to = data.now;
  const from = to - span;

  const x = (seconds) => PAD.left + Math.min(1, Math.max(0, (seconds - from) / span)) * innerW;
  const y = (percent) => PAD.top + (1 - percent / 100) * innerH;

  chart.setAttribute("viewBox", `0 0 ${width} ${height}`);
  chart.replaceChildren();

  const defs = svg("defs", {}, chart);
  const gradient = svg("linearGradient", { id: "ch-grad", x1: "0", y1: "0", x2: "0", y2: "1" }, defs);
  svg("stop", { class: "ch-stop-top", offset: "0" }, gradient);
  svg("stop", { class: "ch-stop-bottom", offset: "1" }, gradient);

  // orange band 80-90%, red band 90-100% (the same colors as the gauge)
  svg("rect", { class: "ch-zone-warn", x: PAD.left, y: y(90), width: innerW, height: y(80) - y(90) }, chart);
  svg("rect", { class: "ch-zone-danger", x: PAD.left, y: y(100), width: innerW, height: y(90) - y(100) }, chart);

  for (const level of [0, 25, 50, 75, 100]) {
    svg("line", { class: "ch-grid", x1: PAD.left, x2: PAD.left + innerW, y1: y(level), y2: y(level) }, chart);
    const label = svg("text", { class: "ch-label", x: PAD.left - 8, y: y(level) + 4, "text-anchor": "end" }, chart);
    label.textContent = `${level}%`;
  }

  // time labels along the bottom
  const step = range === "1h" ? 600 : range === "24h" ? 4 * 3600 : 86400;
  for (const tick of alignedTicks(from, to, step)) {
    const label = svg("text", { class: "ch-label", x: x(tick), y: height - 6, "text-anchor": "middle" }, chart);
    label.textContent = range === "7d" ? weekdayText(new Date(tick * 1000)) : clockText(tick);
  }

  const samples = data.samples;
  el.empty.hidden = samples.length >= 2;
  if (samples.length < 2) return;

  // cut the data into pieces wherever there is a hole
  const limit = gapLimit();
  const pieces = [[samples[0]]];
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].t - samples[i - 1].t > limit) pieces.push([]);
    pieces[pieces.length - 1].push(samples[i]);
  }

  const bottom = y(0);
  for (const piece of pieces) {
    if (piece.length === 1) {
      svg("circle", { class: "ch-point", cx: x(piece[0].t), cy: y(piece[0].p), r: 3 }, chart);
      continue;
    }
    const line = piece.map((s, i) => `${i ? "L" : "M"}${x(s.t).toFixed(1)} ${y(s.p).toFixed(1)}`).join("");
    svg("path", { class: "ch-area", d: `${line}L${x(piece[piece.length - 1].t).toFixed(1)} ${bottom}L${x(piece[0].t).toFixed(1)} ${bottom}Z`, fill: "url(#ch-grad)" }, chart);
    svg("path", { class: drawAnimation ? "ch-line draw" : "ch-line", d: line, pathLength: "1" }, chart);
  }
  drawAnimation = false;

  // green dashed lines where a clean happened
  const cleans = data.cleans.filter((c) => c.t >= from && c.t <= to);
  for (const c of cleans) {
    svg("line", { class: "ch-clean-line", x1: x(c.t), x2: x(c.t), y1: PAD.top + 6, y2: bottom }, chart);
    svg("circle", { class: "ch-clean-dot", cx: x(c.t), cy: PAD.top + 6, r: 4.5 }, chart);
  }

  // hover: a vertical line, a dot on the curve and a tooltip with the exact numbers
  const cursor = svg("line", { class: "ch-cursor", y1: PAD.top, y2: bottom, visibility: "hidden" }, chart);
  const point = svg("circle", { class: "ch-point", r: 4.5, visibility: "hidden" }, chart);
  const catcher = svg("rect", { x: PAD.left, y: PAD.top, width: innerW, height: innerH, fill: "transparent" }, chart);

  const hide = () => {
    hovering = false;
    cursor.setAttribute("visibility", "hidden");
    point.setAttribute("visibility", "hidden");
    el.tip.hidden = true;
    if (redrawLater) {
      redrawLater = false;
      renderChart();
    }
  };

  catcher.addEventListener("mouseleave", hide);
  catcher.addEventListener("mousemove", (e) => {
    const box = catcher.getBoundingClientRect();
    const seconds = from + ((e.clientX - box.left) / box.width) * span;
    const s = samples[nearestIndex(samples, seconds)];
    if (Math.abs(s.t - seconds) > limit) return hide();
    hovering = true;

    const sx = x(s.t);
    const sy = y(s.p);
    cursor.setAttribute("x1", sx);
    cursor.setAttribute("x2", sx);
    cursor.setAttribute("visibility", "visible");
    point.setAttribute("cx", sx);
    point.setAttribute("cy", sy);
    point.setAttribute("visibility", "visible");

    // cleans that happened within a few pixels of the cursor
    const reach = (span / innerW) * 8;
    const near = cleans.filter((c) => Math.abs(c.t - seconds) <= reach);

    el.tip.replaceChildren(
      html("strong", "", `${fmt(s.p, 1)}%`),
      html("small", "", `${fmt(s.u, 1)} GB \u00b7 ${range === "1h" ? clockText(s.t, true) : dayTimeText(s.t)}`)
    );
    for (const c of near) {
      el.tip.appendChild(html("div", "tip-clean", t(c.auto ? "hist.tipAuto" : "hist.tipManual", { mb: fmt(c.freed_mb) })));
    }
    el.tip.hidden = false;
    const tipWidth = el.tip.offsetWidth;
    el.tip.style.left = `${sx + 14 + tipWidth > width ? sx - 14 - tipWidth : sx + 14}px`;
    el.tip.style.top = `${Math.max(0, Math.min(sy - 30, height - el.tip.offsetHeight - PAD.bottom))}px`;
  });
}

// ---------------------------------------------------------------------
// Heatmap: average usage per day and hour, last 7 days
// ---------------------------------------------------------------------

function dayKey(date) {
  return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
}

function renderHeatmap() {
  const samples = week?.samples ?? [];
  const now = week ? week.now : Math.floor(Date.now() / 1000);

  const today = new Date(now * 1000);
  today.setHours(0, 0, 0, 0);
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    days.push(d);
  }
  const row = new Map(days.map((d, i) => [dayKey(d), i]));

  const sum = days.map(() => new Array(24).fill(0));
  const count = days.map(() => new Array(24).fill(0));
  for (const s of samples) {
    const d = new Date(s.t * 1000);
    const r = row.get(dayKey(d));
    if (r === undefined) continue;
    sum[r][d.getHours()] += s.p;
    count[r][d.getHours()]++;
  }

  const cells = [html("span")];
  for (let h = 0; h < 24; h++) cells.push(html("span", "heat-hour", h % 3 === 0 ? String(h).padStart(2, "0") : ""));

  days.forEach((d, r) => {
    cells.push(html("span", "heat-day", weekdayText(d)));
    for (let h = 0; h < 24; h++) {
      const cell = html("span", "heat-cell");
      if (!count[r][h]) {
        cell.classList.add("none");
      } else {
        const avg = sum[r][h] / count[r][h];
        // 0 = faint, 1 = strong. Below 80% the accent color, then orange, then red (like the gauge).
        cell.style.setProperty("--v", (0.18 + 0.82 * Math.min(1, avg / 80)).toFixed(2));
        if (avg >= 90) cell.classList.add("crit");
        else if (avg >= 80) cell.classList.add("hot");
        cell.title = t("hist.heatTip", { when: `${weekdayText(d)} ${String(h).padStart(2, "0")}:00`, pct: fmt(avg) });
      }
      cells.push(cell);
    }
  });
  el.heatmap.replaceChildren(...cells);
}

// ---------------------------------------------------------------------
// Recent cleans
// ---------------------------------------------------------------------

function renderCleans() {
  const list = [...(week?.cleans ?? [])].reverse().slice(0, 30); // newest first
  el.cleanList.replaceChildren();
  if (!list.length) {
    el.cleanList.appendChild(html("div", "list-empty", t("hist.cleansEmpty")));
    return;
  }

  const biggest = Math.max(1, ...list.map((c) => c.freed_mb));
  for (const c of list) {
    const when = new Date(c.t * 1000).toLocaleString(getLanguage(), {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
    const rowEl = html("div", c.auto ? "clean-row auto" : "clean-row");
    const text = html("div", "cr-text", when);
    text.appendChild(html("small", "", t("hist.cleansDetail", { n: c.cleaned })));
    const bar = html("div", "cr-bar");
    const fill = html("i");
    fill.style.width = `${Math.max(3, (c.freed_mb / biggest) * 100)}%`;
    bar.appendChild(fill);
    rowEl.append(html("span", "cr-badge", t(c.auto ? "hist.auto" : "hist.manual")), text, html("span", "cr-val", memText(c.freed_mb)), bar);
    el.cleanList.appendChild(rowEl);
  }
}

// ---------------------------------------------------------------------
// Loading and drawing
// ---------------------------------------------------------------------

function drawAll() {
  renderStats();
  if (hovering) redrawLater = true;
  else renderChart();
  renderHeatmap();
  renderCleans();
}

export async function refreshHistory() {
  if (!open) return;
  try {
    const [mine, all] = await Promise.all([
      invoke("get_history", { rangeSecs: RANGES[range], maxPoints: MAX_POINTS }),
      invoke("get_history", { rangeSecs: RANGES["7d"], maxPoints: HEAT_POINTS }),
    ]);
    data = mine;
    week = all;
    drawAll();
  } catch (e) {
    console.error("history failed", e);
  }
}

/// Called by main.js when the user switches between Dashboard and History.
export function setHistoryOpen(isOpen) {
  open = isOpen;
  if (isOpen) {
    drawAnimation = true;
    refreshHistory();
  }
}

/// Redraw with the current data (used when the language changes: labels and dates need new text).
export function rerenderHistory() {
  if (open && data) drawAll();
}

export function setupHistory({ confirm }) {
  confirmAsk = confirm;
  el = {
    stats: document.querySelector("#hist-stats"),
    wrap: document.querySelector("#chart-wrap"),
    chart: document.querySelector("#usage-chart"),
    tip: document.querySelector("#chart-tip"),
    empty: document.querySelector("#chart-empty"),
    heatmap: document.querySelector("#heatmap"),
    cleanList: document.querySelector("#clean-list"),
    clear: document.querySelector("#clear-history-btn"),
  };

  for (const radio of document.querySelectorAll('input[name="hist-range"]')) {
    radio.checked = radio.value === range;
    radio.addEventListener("change", () => {
      range = radio.value;
      try {
        localStorage.setItem("histRange", range);
      } catch (e) {}
      drawAnimation = true;
      data = null;
      refreshHistory();
    });
  }

  el.clear.addEventListener("click", async () => {
    const yes = await confirmAsk(t("hist.clearTitle"), t("hist.clearBody"), t("hist.clearConfirm"), t("btn.cancel"));
    if (!yes) return;
    await invoke("clear_history");
    await refreshHistory();
  });

  // redraw when the window is resized (the chart is drawn at its real pixel width)
  let frame = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (open && data && !hovering) renderChart();
    });
  }).observe(el.wrap);
}
