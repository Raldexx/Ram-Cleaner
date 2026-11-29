import { t, fmt, applyStatic, setLanguage, getLanguage, detectLanguage, onLanguageChange, LANGUAGES } from "./i18n.js";
import { setupHistory, setHistoryOpen, refreshHistory, rerenderHistory } from "./history.js";
import { setupUpdates, loadPendingUpdate, rerenderUpdates } from "./updates.js";

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

// =====================================================================
// State
// =====================================================================

let settings = null;          // JS copy of Rust's Settings; changed -> persistSettings()
let allProcesses = [];        // raw list from Rust (one entry per process)
let originalNames = new Map(); // "chrome.exe" -> "chrome.exe" as Windows spells it
let sortKey = "memory_mb";    // "memory_mb" | "name"
let sortDir = "desc";         // "asc" | "desc"
let activeTab = "whitelist";  // "whitelist" | "blacklist" | "guard_list"
const expanded = new Set();   // app keys whose PID section is open
const rowCache = new Map();   // app key -> its DOM row (rows are reused, not rebuilt)
let el = {};                  // DOM references, filled in DOMContentLoaded
let active = null;            // true while the window is on screen; false in the tray or minimized
let pollTimers = [];

const $ = (selector) => document.querySelector(selector);

// =====================================================================
// Names, avatars, formatting
// =====================================================================

// Friendly names for common apps. Everything else is auto-capitalized ("discord.exe" -> "Discord").
const APP_NAMES = {
  chrome: "Google Chrome", msedge: "Microsoft Edge", msedgewebview2: "Edge WebView",
  firefox: "Firefox", brave: "Brave", opera: "Opera", vivaldi: "Vivaldi",
  discord: "Discord", spotify: "Spotify", steam: "Steam", steamwebhelper: "Steam Web Helper",
  code: "Visual Studio Code", devenv: "Visual Studio",
  teams: "Microsoft Teams", "ms-teams": "Microsoft Teams",
  slack: "Slack", zoom: "Zoom", onedrive: "OneDrive",
  outlook: "Outlook", winword: "Word", excel: "Excel", powerpnt: "PowerPoint",
  telegram: "Telegram", whatsapp: "WhatsApp", obs64: "OBS Studio", vlc: "VLC",
  powershell: "PowerShell", windowsterminal: "Windows Terminal", node: "Node.js",
  "ram-cleaner": "RAM Cleaner", ram_cleaner: "RAM Cleaner",
};

// Windows' own apps have names that Windows itself translates, so they live in the language files.
const WINDOWS_APPS = ["explorer", "taskmgr", "notepad", "cmd", "dwm", "svchost"];

function displayName(name) {
  const lower = name.toLowerCase();
  const key = lower.replace(/\.exe$/, "");
  if (WINDOWS_APPS.includes(key)) return t(`app.${key}`);
  if (APP_NAMES[key]) return APP_NAMES[key];
  const original = originalNames.get(lower) || name;
  const pretty = original
    .replace(/\.exe$/i, "")
    .split(/[\s_]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");
  return pretty || name;
}

// App key ("chrome.exe") -> PNG data URL, or null when the app has no readable icon.
// Kept in localStorage so icons show instantly on the next launch, even for apps that aren't running.
const iconCache = new Map();
try {
  for (const [key, url] of Object.entries(JSON.parse(localStorage.getItem("icons") || "{}"))) iconCache.set(key, url);
} catch (e) {}

function paintAvatar(node, name) {
  const key = name.toLowerCase();
  const icon = iconCache.get(key);
  const look = icon ? "icon" : "letter";
  if (node.dataset.key === key && node.dataset.look === look) return; // already painted
  node.dataset.key = key;
  node.dataset.look = look;

  if (icon) {
    node.textContent = "";
    node.classList.add("has-icon");
    node.style.background = `url("${icon}") center / 66% no-repeat, var(--card-solid)`;
    return;
  }

  node.classList.remove("has-icon");
  node.textContent = (displayName(name)[0] || "?").toUpperCase();
  let hue = 0;
  for (const c of key.replace(/\.exe$/, "")) hue = (hue * 31 + c.charCodeAt(0)) % 360;
  node.style.background = `linear-gradient(145deg, hsl(${hue} 72% 58%), hsl(${(hue + 30) % 360} 70% 45%))`;
}

function repaintAvatars(key) {
  for (const node of document.querySelectorAll(".avatar")) {
    if (node.dataset.key === key) paintAvatar(node, key);
  }
}

// ---- Icon loading: one app at a time, only while the window is visible ----

const iconQueue = [];
const iconPending = new Set();
let iconWorking = false;
let iconSaveTimer = 0;

function iconToDataUrl({ width, height, rgba }) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
  return canvas.toDataURL("image/png");
}

function requestIcon(group) {
  if (iconCache.has(group.key) || iconPending.has(group.key)) return;
  iconPending.add(group.key);
  iconQueue.push(group);
  drainIcons();
}

async function drainIcons() {
  if (iconWorking) return;
  iconWorking = true;
  while (iconQueue.length && active) {
    const group = iconQueue.shift();
    let url = null;
    // the first PIDs may be protected processes; a few tries are enough
    for (const p of group.procs.slice(0, 3)) {
      try {
        const data = await invoke("get_app_icon", { pid: p.pid });
        if (data) {
          url = iconToDataUrl(data);
          break;
        }
      } catch (e) {}
    }
    iconCache.set(group.key, url);
    iconPending.delete(group.key);
    if (url) {
      repaintAvatars(group.key);
      clearTimeout(iconSaveTimer);
      iconSaveTimer = setTimeout(saveIcons, 1500);
    }
    await new Promise((resolve) => setTimeout(resolve, 20)); // keep the UI thread breathing
  }
  iconWorking = false;
}

function saveIcons() {
  const out = {};
  for (const [key, url] of iconCache) if (url) out[key] = url;
  try {
    localStorage.setItem("icons", JSON.stringify(out));
  } catch (e) {}
}

function formatMem(mb) {
  return mb >= 1024 ? `${fmt(mb / 1024, 1)} GB` : `${fmt(mb)} MB`;
}

// Fuzzy match: returns a score (higher = better) or -1 if no match.
// Quality order: exact > starts with > contains > letters appear in order ("chm" -> "chrome").
function fuzzyScore(query, text) {
  query = query.toLowerCase();
  text = text.toLowerCase();
  if (!query) return 0;
  if (text === query) return 1000;
  if (text.startsWith(query)) return 800 - text.length;
  const idx = text.indexOf(query);
  if (idx >= 0) return 600 - idx;
  let qi = 0, gaps = 0, last = -1;
  for (let i = 0; i < text.length && qi < query.length; i++) {
    if (text[i] === query[qi]) {
      if (last >= 0) gaps += i - last - 1;
      last = i;
      qi++;
    }
  }
  return qi === query.length ? 300 - gaps : -1;
}

// Best score of a query against both the raw name and the friendly name
function appScore(query, key) {
  return Math.max(fuzzyScore(query, key.replace(/\.exe$/, "")), fuzzyScore(query, displayName(key)));
}

// "Result" line under the Clean button, with a small fade-in each time it changes
function setResult(text) {
  el.result.textContent = text;
  el.result.classList.remove("flash");
  void el.result.offsetWidth; // forces the browser to restart the animation
  el.result.classList.add("flash");
}

function pulseGauge() {
  el.gauge.classList.remove("pulse");
  void el.gauge.offsetWidth;
  el.gauge.classList.add("pulse");
}

// =====================================================================
// RAM gauge
// =====================================================================

const CIRCUMFERENCE = 2 * Math.PI * 52; // matches r="52" in the SVG
let shownPercent = 0;
let percentAnimId = 0;

// Counts the big number up/down smoothly instead of jumping
function animatePercent(target) {
  if (Math.abs(target - shownPercent) < 0.5) {
    shownPercent = target;
    el.percent.textContent = Math.round(target);
    return;
  }
  const id = ++percentAnimId;
  const from = shownPercent;
  const start = performance.now();
  const duration = 800;
  function tick(now) {
    if (id !== percentAnimId) return; // a newer animation took over
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    shownPercent = from + (target - from) * eased;
    el.percent.textContent = Math.round(shownPercent);
    if (t < 1) requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

async function refreshMemory() {
  const info = await invoke("get_memory_info");
  const pct = info.percent_used;

  el.gaugeFill.style.strokeDashoffset = CIRCUMFERENCE * (1 - pct / 100);
  el.gauge.classList.toggle("warn", pct >= 80 && pct < 90); // orange from 80%
  el.gauge.classList.toggle("danger", pct >= 90);           // red from 90%
  animatePercent(pct);

  el.statUsed.textContent = `${fmt(info.used_gb, 1)} GB`;
  el.statFree.textContent = `${fmt(info.available_gb, 1)} GB`;
  el.statTotal.textContent = `${fmt(info.total_gb, 1)} GB`;
}

// =====================================================================
// Running apps (grouped by app name, expandable to show PIDs)
// =====================================================================

async function refreshProcesses() {
  allProcesses = await invoke("get_processes");
  originalNames = new Map(allProcesses.map((p) => [p.name.toLowerCase(), p.name]));
  renderProcesses();
  renderQuickAdd(false);
}

// 12 chrome.exe processes become ONE row: "Google Chrome - 1.8 GB"
function buildGroups() {
  const map = new Map();
  for (const p of allProcesses) {
    const key = p.name.toLowerCase();
    let g = map.get(key);
    if (!g) {
      g = { key, name: "", mb: 0, procs: [] };
      map.set(key, g);
    }
    g.mb += p.memory_mb;
    g.procs.push(p);
  }
  for (const g of map.values()) g.name = displayName(g.key);
  return [...map.values()];
}

function matchesQuery(query, g) {
  if (/^\d+$/.test(query) && g.procs.some((p) => String(p.pid).includes(query))) return true; // PID search
  return appScore(query, g.key) >= 0;
}

function createRow() {
  const row = document.createElement("div");
  row.className = "app-row enter";
  row.innerHTML = `
    <div class="app-main" tabindex="0" role="button" aria-expanded="false">
      <span class="chev">&rsaquo;</span>
      <div class="avatar"></div>
      <div class="app-info"><span class="app-name"></span><small class="app-sub"></small></div>
      <div class="app-mem"><span class="mem-val"></span><div class="mem-bar"><i></i></div></div>
      <div class="app-actions">
        <button type="button" class="btn ghost mini" data-act="clean" data-i18n="apps.clean"></button>
        <button type="button" class="btn ghost mini" data-act="exclude" data-i18n="apps.exclude" data-i18n-title="apps.excludeTitle"></button>
      </div>
    </div>
    <div class="app-details"><div class="app-details-inner"></div></div>`;
  applyStatic(row);

  const main = row.querySelector(".app-main");
  const toggle = () => {
    const key = row._g.key;
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    applyOpenState(row);
  };
  main.addEventListener("click", (e) => {
    if (!e.target.closest("button")) toggle();
  });
  main.addEventListener("keydown", (e) => {
    if (e.target === main && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      toggle();
    }
  });
  row.querySelector('[data-act="clean"]').addEventListener("click", (e) => cleanGroup(row._g, e.currentTarget));
  row.querySelector('[data-act="exclude"]').addEventListener("click", () => addToList("whitelist", row._g.key));
  // The entry animation only plays once; moving the row later must not replay it
  row.addEventListener("animationend", (e) => {
    if (e.target === row) row.classList.remove("enter");
  });
  return row;
}

function applyOpenState(row) {
  const open = expanded.has(row._g.key);
  row.classList.toggle("open", open);
  row.querySelector(".app-main").setAttribute("aria-expanded", String(open));
  if (open) renderDetails(row);
}

// The expandable part: one line per PID
function renderDetails(row) {
  const g = row._g;
  const inner = row.querySelector(".app-details-inner");
  inner.replaceChildren();

  const head = document.createElement("div");
  head.className = "pid-head";
  head.textContent = t("apps.processes", { n: g.procs.length });
  inner.appendChild(head);

  for (const p of [...g.procs].sort((a, b) => b.memory_mb - a.memory_mb)) {
    const line = document.createElement("div");
    line.className = "pid-row";
    const pid = document.createElement("span");
    pid.textContent = t("apps.pid", { pid: p.pid });
    const mem = document.createElement("span");
    mem.textContent = formatMem(p.memory_mb);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn ghost mini";
    btn.textContent = t("apps.clean");
    btn.addEventListener("click", () => cleanPid(p, g, btn));
    line.append(pid, mem, btn);
    inner.appendChild(line);
  }
}

function updateRow(row, g, maxMb) {
  row._g = g;
  row.dataset.key = g.key;
  paintAvatar(row.querySelector(".avatar"), g.key);
  row.querySelector(".app-name").textContent = g.name;
  row.querySelector(".app-sub").textContent = g.procs.length > 1 ? t("apps.processes", { n: g.procs.length }) : "";
  row.querySelector(".mem-val").textContent = formatMem(g.mb);
  row.querySelector(".mem-bar i").style.width = `${Math.max(2, (g.mb / maxMb) * 100)}%`;
  applyOpenState(row);
}

// Filters + sorts, then reconciles the DOM: existing rows are updated in place and only
// moved when the order really changed. That keeps hover, scroll position and animations steady.
function renderProcesses() {
  const query = el.filter.value.trim();
  let groups = buildGroups();
  if (query) groups = groups.filter((g) => matchesQuery(query, g));

  groups.sort((a, b) => {
    const cmp = sortKey === "name" ? a.name.localeCompare(b.name) : a.mb - b.mb;
    return sortDir === "asc" ? cmp : -cmp;
  });

  el.appsCount.textContent = groups.length;
  el.appsEmpty.hidden = groups.length > 0;

  const keep = new Set(groups.map((g) => g.key));
  for (const [key, row] of rowCache) {
    if (!keep.has(key)) {
      row.remove();
      rowCache.delete(key);
    }
  }

  const maxMb = Math.max(1, ...groups.map((g) => g.mb));
  groups.forEach((g, i) => {
    let row = rowCache.get(g.key);
    if (!row) {
      row = createRow();
      row._g = g;
      rowCache.set(g.key, row);
    }
    updateRow(row, g, maxMb);
    if (el.appList.children[i] !== row) el.appList.insertBefore(row, el.appList.children[i] || null);
    requestIcon(g);
  });
}

async function cleanGroup(g, btn) {
  btn.disabled = true;
  let ok = 0;
  for (const p of g.procs) {
    if (await invoke("clean_single", { pid: p.pid })) ok++;
  }
  setResult(t("apps.groupCleaned", { name: g.name, ok, n: g.procs.length }));
  await refreshAll();
  btn.disabled = false;
}

async function cleanPid(p, g, btn) {
  btn.disabled = true;
  const ok = await invoke("clean_single", { pid: p.pid });
  setResult(t(ok ? "apps.pidCleaned" : "apps.pidFailed", { name: g.name, pid: p.pid }));
  await refreshAll();
  btn.disabled = false;
}

function setupSorting() {
  for (const btn of document.querySelectorAll(".sort-btn")) {
    btn.addEventListener("click", () => {
      const key = btn.dataset.sort;
      if (sortKey === key) {
        sortDir = sortDir === "asc" ? "desc" : "asc";
      } else {
        sortKey = key;
        sortDir = key === "name" ? "asc" : "desc"; // names read best A-Z, memory biggest-first
      }
      for (const b of document.querySelectorAll(".sort-btn")) {
        const active = b.dataset.sort === sortKey;
        b.classList.toggle("active", active);
        if (active) b.dataset.dir = sortDir;
        else delete b.dataset.dir;
      }
      renderProcesses();
    });
  }
}

// =====================================================================
// Clean everything
// =====================================================================

function formatResult(r) {
  const parts = [t("clean.freed", { mb: fmt(r.freed_mb) }), t("clean.cleaned", { n: r.cleaned })];
  if (r.skipped) parts.push(t("clean.skipped", { n: r.skipped }));
  if (r.failed) parts.push(t("clean.inaccessible", { n: r.failed }));
  return parts.join(" \u00b7 ");
}

async function refreshAll() {
  await Promise.all([refreshMemory(), refreshProcesses()]);
}

async function cleanAll() {
  el.cleanBtn.disabled = true;
  el.cleanBtn.textContent = t("btn.cleaning");

  try {
    let result = await invoke("clean_all");

    // Rust says "a critical app is running": ask first, then retry with force
    if (result.blocked_by) {
      const name = displayName(result.blocked_by);
      const ok = await confirmDialog(t("guard.title"), t("guard.body", { name }), t("guard.confirm"), t("btn.cancel"));
      if (!ok) {
        setResult(t("clean.cancelled", { name }));
        return;
      }
      result = await invoke("clean_all", { force: true });
    }

    setResult(formatResult(result));
    pulseGauge();
    await refreshAll();
  } finally {
    el.cleanBtn.disabled = false;
    el.cleanBtn.textContent = t("btn.clean");
  }
}

// =====================================================================
// Settings: load / save / render
// =====================================================================

// list name in settings -> the word used in the language files (prot.hint.guard, prot.added.guard...)
const LIST_KEYS = { whitelist: "whitelist", blacklist: "blacklist", guard_list: "guard" };

async function loadSettings() {
  settings = await invoke("get_settings");
  renderSettings();
}

// Send the change to Rust; Rust tidies it (lowercase, limits) and returns the final version
async function persistSettings() {
  settings = await invoke("save_settings", { settings });
  renderSettings();
}

async function addToList(listName, rawName) {
  if (!settings) return;
  const name = rawName.trim().toLowerCase();
  if (!name || settings[listName].includes(name)) return;
  settings[listName].push(name);
  setResult(t(`prot.added.${LIST_KEYS[listName]}`, { name: displayName(name) }));
  await persistSettings();
}

function renderSettings() {
  if (!settings) return;

  el.autoEnabled.checked = settings.auto_enabled;
  el.autoBody.classList.toggle("off", !settings.auto_enabled);
  for (const r of document.querySelectorAll('input[name="auto-trigger"]')) r.checked = r.value === settings.auto_trigger;
  el.intervalInput.value = settings.interval_minutes;
  el.thresholdInput.value = settings.threshold_percent;
  el.intervalRow.hidden = settings.auto_trigger !== "interval";
  el.thresholdRow.hidden = settings.auto_trigger !== "threshold";

  for (const r of document.querySelectorAll('input[name="clean-mode"]')) r.checked = r.value === settings.mode;
  el.modeHint.textContent = t(settings.mode === "blacklist_only" ? "prot.modeHint.blacklist" : "prot.modeHint.all");

  el.checkUpdates.checked = settings.check_updates;
  el.languageSelect.value = settings.language || getLanguage();

  renderListPanel(false);
}

let lastRendered = { tab: null, items: [] };

function renderListPanel(tabChanged) {
  const items = settings[activeTab];

  for (const t of document.querySelectorAll("#list-tabs .tab")) {
    t.classList.toggle("active", t.dataset.list === activeTab);
    t.querySelector(".tab-count").textContent = settings[t.dataset.list].length;
  }
  el.listHint.textContent = t(`prot.hint.${LIST_KEYS[activeTab]}`);

  // Only items that are NEW since the last render get the pop-in animation
  const previous = lastRendered.tab === activeTab ? new Set(lastRendered.items) : null;
  el.listItems.replaceChildren();
  if (tabChanged) {
    el.listItems.classList.remove("swap");
    void el.listItems.offsetWidth;
    el.listItems.classList.add("swap");
  }

  if (items.length === 0) {
    const empty = document.createElement("div");
    empty.className = "list-empty";
    empty.textContent = t("prot.empty");
    el.listItems.appendChild(empty);
  }

  for (const name of items) {
    const row = document.createElement("div");
    row.className = "list-item";
    if (previous && !previous.has(name)) row.classList.add("enter");

    const avatar = document.createElement("div");
    avatar.className = "avatar";
    paintAvatar(avatar, name);

    const text = document.createElement("div");
    text.className = "li-text";
    const title = document.createElement("strong");
    title.textContent = displayName(name);
    text.appendChild(title);
    const plain = name.replace(/\.exe$/, "");
    if (title.textContent.toLowerCase() !== plain) {
      const sub = document.createElement("small");
      sub.textContent = plain;
      text.appendChild(sub);
    }

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "x-btn";
    remove.title = t("prot.remove");
    remove.setAttribute("aria-label", t("prot.removeAria", { name: title.textContent }));
    remove.textContent = "\u00d7";
    remove.addEventListener("click", async () => {
      settings[activeTab] = settings[activeTab].filter((n) => n !== name);
      await persistSettings();
    });

    row.append(avatar, text, remove);
    el.listItems.appendChild(row);
  }

  lastRendered = { tab: activeTab, items: [...items] };
  renderQuickAdd(true);
}

// ---- Running apps helper (used by suggestions and quick add) ----

function runningApps() {
  const map = new Map();
  for (const p of allProcesses) {
    const key = p.name.toLowerCase();
    const entry = map.get(key) || { key, count: 0, mb: 0 };
    entry.count++;
    entry.mb += p.memory_mb;
    map.set(key, entry);
  }
  return [...map.values()];
}

// "Quick add": the 5 biggest RAM users not yet on the current list, one click each.
// It only redraws when the set changes, so a click is never eaten by a refresh.
let quickSignature = "";
function renderQuickAdd(force) {
  if (!settings) return;
  const already = new Set(settings[activeTab]);
  const top = runningApps()
    .filter((a) => !already.has(a.key))
    .sort((a, b) => b.mb - a.mb)
    .slice(0, 5);

  const signature = activeTab + "|" + top.map((a) => a.key).join(",");
  if (!force && signature === quickSignature) return;
  quickSignature = signature;

  el.quickChips.replaceChildren();
  el.quickAdd.hidden = top.length === 0;
  for (const a of top) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip-btn";
    chip.textContent = `+ ${displayName(a.key)}`;
    chip.addEventListener("click", () => addToList(activeTab, a.key));
    el.quickChips.appendChild(chip);
  }
}

// ---- Typeahead for the "add app" box ----

let suggestionItems = [];
let suggestionActive = -1;

function hideSuggestions() {
  el.suggestions.hidden = true;
  suggestionActive = -1;
}

function computeSuggestions() {
  const query = el.listInput.value.trim();
  const already = new Set(settings ? settings[activeTab] : []);
  return runningApps()
    .filter((a) => !already.has(a.key))
    .map((a) => ({ ...a, score: appScore(query, a.key) }))
    .filter((a) => a.score >= 0)
    // empty query: biggest RAM first; otherwise best match first
    .sort((a, b) => (query ? b.score - a.score || a.key.localeCompare(b.key) : b.mb - a.mb))
    .slice(0, 8);
}

function showSuggestions() {
  suggestionItems = computeSuggestions();
  el.suggestions.replaceChildren();
  if (suggestionItems.length === 0) {
    hideSuggestions();
    return;
  }
  for (const a of suggestionItems) {
    const row = document.createElement("div");
    row.className = "suggestion";
    const avatar = document.createElement("div");
    avatar.className = "avatar";
    paintAvatar(avatar, a.key);
    const name = document.createElement("span");
    name.className = "s-name";
    name.textContent = displayName(a.key);
    const meta = document.createElement("small");
    meta.textContent = formatMem(a.mb);
    row.append(avatar, name, meta);
    // mousedown (not click) so the input keeps focus and the box doesn't close first
    row.addEventListener("mousedown", (e) => {
      e.preventDefault();
      chooseApp(a.key);
    });
    el.suggestions.appendChild(row);
  }
  suggestionActive = -1;
  el.suggestions.hidden = false;
}

async function chooseApp(key) {
  await addToList(activeTab, key);
  el.listInput.value = "";
  hideSuggestions();
  el.listInput.focus();
}

// Typed text -> the key we store. "chrome" becomes "chrome.exe" if it is running;
// for apps that are not running we simply add ".exe" ourselves.
function resolveTyped(text) {
  const typed = text.trim().toLowerCase();
  if (!typed) return "";
  const best = computeSuggestions()[0];
  if (best && best.score >= 700) return best.key; // exact or starts-with match
  return typed.includes(".") ? typed : `${typed}.exe`;
}

function setupListEditor() {
  el.listInput.addEventListener("input", showSuggestions);
  el.listInput.addEventListener("focus", showSuggestions);
  el.listInput.addEventListener("blur", hideSuggestions);
  el.listInput.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (el.suggestions.hidden) showSuggestions();
      if (suggestionItems.length === 0) return;
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      suggestionActive = (suggestionActive + step + suggestionItems.length) % suggestionItems.length;
      [...el.suggestions.children].forEach((node, i) => node.classList.toggle("active", i === suggestionActive));
    } else if (e.key === "Enter") {
      const key = suggestionActive >= 0 ? suggestionItems[suggestionActive].key : resolveTyped(el.listInput.value);
      if (key) chooseApp(key);
    } else if (e.key === "Escape") {
      hideSuggestions();
    }
  });
  el.listAddBtn.addEventListener("click", () => {
    const key = resolveTyped(el.listInput.value);
    if (key) chooseApp(key);
  });

  for (const tab of document.querySelectorAll("#list-tabs .tab")) {
    tab.addEventListener("click", () => {
      if (activeTab === tab.dataset.list) return;
      activeTab = tab.dataset.list;
      el.listInput.value = "";
      hideSuggestions();
      renderListPanel(true);
    });
  }
}

function setupSettingsUi() {
  el.checkUpdates.addEventListener("change", () => {
    settings.check_updates = el.checkUpdates.checked;
    persistSettings();
  });
  el.languageSelect.addEventListener("change", () => {
    settings.language = el.languageSelect.value;
    setLanguage(settings.language);
    persistSettings(); // Rust also needs it, for the tray menu
  });
  el.autoEnabled.addEventListener("change", () => {
    settings.auto_enabled = el.autoEnabled.checked;
    persistSettings();
  });
  for (const r of document.querySelectorAll('input[name="auto-trigger"]')) {
    r.addEventListener("change", () => {
      settings.auto_trigger = r.value;
      persistSettings();
    });
  }
  el.intervalInput.addEventListener("change", () => {
    settings.interval_minutes = parseInt(el.intervalInput.value, 10) || 30;
    persistSettings();
  });
  el.thresholdInput.addEventListener("change", () => {
    settings.threshold_percent = parseInt(el.thresholdInput.value, 10) || 85;
    persistSettings();
  });
  for (const r of document.querySelectorAll('input[name="clean-mode"]')) {
    r.addEventListener("change", () => {
      settings.mode = r.value;
      persistSettings();
    });
  }
  setupListEditor();
}

// =====================================================================
// Theme (Auto / Light / Dark)
// =====================================================================

const THEMES = ["auto", "light", "dark"];

let currentTheme = "auto";

function applyTheme(mode) {
  currentTheme = mode;
  const root = document.documentElement;
  if (mode === "auto") delete root.dataset.theme;
  else root.dataset.theme = mode;
  el.themeBtn.dataset.mode = mode;
  el.themeBtn.title = t("theme.title", { mode: t(`theme.${mode}`) });
}

function setupTheme() {
  let mode = "auto";
  try {
    const saved = localStorage.getItem("theme");
    if (THEMES.includes(saved)) mode = saved;
  } catch (e) {}
  applyTheme(mode);

  el.themeBtn.addEventListener("click", () => {
    mode = THEMES[(THEMES.indexOf(mode) + 1) % THEMES.length];
    try {
      localStorage.setItem("theme", mode);
    } catch (e) {}
    applyTheme(mode);
    el.themeBtn.classList.remove("spin");
    void el.themeBtn.offsetWidth;
    el.themeBtn.classList.add("spin");
  });
}

// =====================================================================
// Custom dialog
// One <dialog> reused for everything. ask() fills it and waits for a button;
// the caller decides when to close it (so the welcome tour can swap steps smoothly).
// =====================================================================

let dialogEl, dialogTitle, dialogStep, dialogBody, dialogPrimary, dialogSecondary;
let dialogResolve = null;

function setupDialog() {
  dialogEl = $("#app-dialog");
  dialogTitle = $("#dialog-title");
  dialogStep = $("#dialog-step");
  dialogBody = $("#dialog-body");
  dialogPrimary = $("#dialog-primary");
  dialogSecondary = $("#dialog-secondary");

  dialogPrimary.addEventListener("click", () => dialogResolve?.("primary"));
  dialogSecondary.addEventListener("click", () => dialogResolve?.("secondary"));
  // Esc key: don't let the browser close it behind our back, report it as "dismiss"
  dialogEl.addEventListener("cancel", (e) => {
    e.preventDefault();
    dialogResolve?.("dismiss");
  });
}

function ask({ title, step = "", body, primary = t("btn.ok"), secondary = null, busy = false }) {
  dialogTitle.textContent = title;
  dialogStep.textContent = step;
  dialogStep.hidden = !step;

  if (typeof body === "string") {
    const p = document.createElement("p");
    p.textContent = body;
    body = p;
  }
  dialogBody.replaceChildren(body);
  dialogBody.classList.remove("swap");
  void dialogBody.offsetWidth;
  dialogBody.classList.add("swap");

  dialogPrimary.textContent = primary;
  dialogSecondary.textContent = secondary ?? "";
  dialogSecondary.hidden = !secondary;
  dialogPrimary.disabled = busy; // "busy" = something is running (the update download)
  dialogSecondary.disabled = busy;

  if (!dialogEl.open) dialogEl.showModal();
  dialogPrimary.focus();
  return new Promise((resolve) => {
    dialogResolve = resolve;
  });
}

function closeDialog() {
  dialogResolve = null;
  dialogEl.close();
}

async function confirmDialog(title, message, primary = t("btn.ok"), secondary = t("btn.cancel")) {
  const result = await ask({ title, body: message, primary, secondary });
  closeDialog();
  return result === "primary";
}

// =====================================================================
// Windows accent color
// =====================================================================

function readableTextOn(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  // perceived brightness: bright accent -> black text, dark accent -> white text
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6 ? "#000000" : "#ffffff";
}

async function applyAccent() {
  const hex = await invoke("get_accent_color"); // null if Windows doesn't tell us
  if (!hex) return;
  const root = document.documentElement.style;
  root.setProperty("--accent", hex);
  root.setProperty("--accent-fg", readableTextOn(hex));
}

// =====================================================================
// Welcome tour (first run)
// =====================================================================

function infoBody(...paragraphs) {
  const box = document.createElement("div");
  for (const text of paragraphs) {
    const p = document.createElement("p");
    p.textContent = text;
    box.appendChild(p);
  }
  return box;
}

function radioOption(name, value, label, checked, onPick) {
  const wrap = document.createElement("label");
  wrap.className = "option";
  const input = document.createElement("input");
  input.type = "radio";
  input.name = name;
  input.checked = checked;
  input.addEventListener("change", () => onPick(value));
  wrap.append(input, document.createTextNode(label));
  return wrap;
}

async function runOnboarding() {
  // choices are collected here and only applied when the user presses Finish
  const choice = {
    auto: settings.auto_enabled ? settings.auto_trigger : "off",
    autostart: await invoke("get_autostart"),
  };

  const steps = [
    {
      title: t("tour.1.title"),
      build: () => infoBody(t("tour.1.p1"), t("tour.1.p2")),
    },
    {
      title: t("tour.2.title"),
      build: () => infoBody(t("tour.2.p1"), t("tour.2.p2")),
    },
    {
      title: t("tour.3.title"),
      build: () => infoBody(t("tour.3.p1"), t("tour.3.p2"), t("tour.3.p3")),
    },
    {
      title: t("tour.4.title"),
      build: () => {
        const box = document.createElement("div");
        box.append(
          radioOption("tour-auto", "off", t("tour.4.off"), choice.auto === "off", (v) => (choice.auto = v)),
          radioOption("tour-auto", "interval", t("tour.4.interval"), choice.auto === "interval", (v) => (choice.auto = v)),
          radioOption("tour-auto", "threshold", t("tour.4.threshold"), choice.auto === "threshold", (v) => (choice.auto = v))
        );
        const startup = document.createElement("label");
        startup.className = "option";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = choice.autostart;
        cb.addEventListener("change", () => (choice.autostart = cb.checked));
        startup.append(cb, document.createTextNode(t("tour.4.startup")));
        box.appendChild(startup);

        const note = document.createElement("p");
        note.className = "note";
        note.textContent = t("tour.4.note");
        box.appendChild(note);
        return box;
      },
    },
  ];

  let i = 0;
  while (true) {
    const step = steps[i];
    const isLast = i === steps.length - 1;
    const result = await ask({
      title: step.title,
      step: t("tour.step", { i: i + 1, n: steps.length }),
      body: step.build(),
      primary: isLast ? t("btn.finish") : t("btn.next"),
      secondary: i === 0 ? t("btn.skip") : t("btn.back"),
    });

    if (result === "primary" && !isLast) {
      i++;
    } else if (result === "primary") {
      // Finish: apply what the user picked
      settings.auto_enabled = choice.auto !== "off";
      if (choice.auto !== "off") settings.auto_trigger = choice.auto;
      const real = await invoke("set_autostart", { enabled: choice.autostart });
      el.autostart.checked = real;
      break;
    } else if (result === "secondary" && i > 0) {
      i--;
    } else {
      break; // Skip button or Esc
    }
  }

  closeDialog();
  settings.onboarded = true; // never show again (also when skipped)
  await persistSettings();
}

// =====================================================================
// Polling (only while visible)
// =====================================================================

function startPolling() {
  stopPolling();
  pollTimers = [
    setInterval(refreshMemory, 3000),
    setInterval(refreshProcesses, 5000), // the process list is the heavy one
    setInterval(applyAccent, 15000),
    setInterval(refreshHistory, 10000), // does nothing unless the History page is open
  ];
}

function stopPolling() {
  pollTimers.forEach(clearInterval);
  pollTimers = [];
}

function setActive(next) {
  if (next === active) return;
  active = next;
  document.documentElement.classList.toggle("paused", !next);
  stopPolling();
  if (next) {
    refreshAll();
    applyAccent();
    startPolling();
    drainIcons();
    refreshHistory();
    loadPendingUpdate();
  }
}

// =====================================================================
// Dashboard / History switch
// =====================================================================

function showView(name) {
  for (const b of document.querySelectorAll("#view-nav .tab")) {
    const on = b.dataset.view === name;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", String(on));
  }
  $("#view-dashboard").hidden = name !== "dashboard";
  $("#view-history").hidden = name !== "history";
  setHistoryOpen(name === "history");
}

function setupNav() {
  for (const b of document.querySelectorAll("#view-nav .tab")) {
    b.addEventListener("click", () => showView(b.dataset.view));
  }
}

// =====================================================================
// Start
// =====================================================================

window.addEventListener("DOMContentLoaded", () => {
  el = {
    gauge: $("#gauge"),
    gaugeFill: $("#gauge-fill"),
    percent: $("#gauge-percent"),
    statUsed: $("#stat-used"),
    statFree: $("#stat-free"),
    statTotal: $("#stat-total"),
    cleanBtn: $("#clean-btn"),
    refreshBtn: $("#refresh-btn"),
    result: $("#clean-result"),
    filter: $("#filter-input"),
    appList: $("#app-list"),
    appsCount: $("#apps-count"),
    appsEmpty: $("#apps-empty"),
    listHint: $("#list-hint"),
    listInput: $("#list-input"),
    listAddBtn: $("#list-add-btn"),
    suggestions: $("#list-suggestions"),
    quickAdd: $("#quick-add"),
    quickChips: $("#quick-chips"),
    listItems: $("#list-items"),
    modeHint: $("#mode-hint"),
    autoEnabled: $("#auto-enabled"),
    autoBody: $("#auto-body"),
    intervalRow: $("#interval-row"),
    thresholdRow: $("#threshold-row"),
    intervalInput: $("#interval-minutes"),
    thresholdInput: $("#threshold-percent"),
    autostart: $("#autostart-enabled"),
    tourBtn: $("#tour-btn"),
    themeBtn: $("#theme-btn"),
    checkUpdates: $("#check-updates"),
    languageSelect: $("#language-select"),
  };

  for (const l of LANGUAGES) {
    const option = document.createElement("option");
    option.value = l.code;
    option.textContent = l.name;
    el.languageSelect.appendChild(option);
  }

  setupTheme();
  setupDialog();
  setupSorting();
  setupSettingsUi();
  setupHistory({ confirm: confirmDialog });
  setupUpdates({ ask, closeDialog });
  setupNav();

  // New language chosen: redraw everything that was built from text in JavaScript
  onLanguageChange(() => {
    applyTheme(currentTheme);
    refreshMemory(); // numbers use the new language's decimal style
    renderProcesses();
    if (settings) renderSettings();
    rerenderHistory();
    rerenderUpdates();
    el.result.textContent = "";
  });

  el.cleanBtn.addEventListener("click", cleanAll);
  el.refreshBtn.addEventListener("click", refreshAll);
  el.filter.addEventListener("input", renderProcesses);

  // Load settings first, then decide whether this is a first run
  loadSettings().then(async () => {
    // very first run: pick the language from Windows. After that the saved choice always wins.
    if (!settings.language) {
      settings.language = detectLanguage();
      await persistSettings();
    }
    setLanguage(settings.language);
    if (!settings.onboarded) runOnboarding();
  });

  // "Start with Windows" switch + welcome tour replay
  invoke("get_autostart").then((on) => (el.autostart.checked = on));
  el.autostart.addEventListener("change", async () => {
    el.autostart.checked = await invoke("set_autostart", { enabled: el.autostart.checked });
  });
  el.tourBtn.addEventListener("click", () => runOnboarding());

  // Rust's background thread (auto clean) sends events; we show them here
  listen("auto-cleaned", (e) => {
    setResult(t("clean.autoPrefix", { result: formatResult(e.payload) }));
    if (active) {
      pulseGauge();
      refreshAll();
    }
  });
  listen("auto-clean-blocked", (e) => {
    setResult(t("clean.autoBlocked", { name: displayName(e.payload) }));
  });

  // Poll only while the window is on screen. In the tray there are no timers,
  // no animations and no Win32 calls from this side at all.
  listen("window-visibility", (e) => setActive(e.payload));
  document.addEventListener("visibilitychange", async () => {
    setActive(!document.hidden && (await invoke("is_window_visible")));
  });
  invoke("is_window_visible").then(setActive, () => setActive(true));
});
