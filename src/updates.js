// Updates: the "Check now" button, the banner and the install dialog.
// The real work (asking GitHub, checking the signature, running the installer) is done in Rust,
// see check_for_update and install_update in lib.rs. This file only talks to the person.

import { t } from "./i18n.js";

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

let pending = null; // { version, notes } of a new version we know about
let version = "";
let statusKey = null; // which message the small status line shows (so it can be re-translated)
let statusClass = "";
let ask = null;
let closeDialog = null;
let el = {};

function renderVersion() {
  el.version.textContent = version ? t("upd.version", { version }) : "";
}

function renderStatus() {
  el.status.textContent = statusKey ? t(statusKey) : "";
  el.status.className = statusClass;
}

function setStatus(key, cls = "") {
  statusKey = key;
  statusClass = cls;
  renderStatus();
}

function renderBanner() {
  el.banner.hidden = !pending;
  if (pending) el.bannerText.textContent = t("upd.banner", { version: pending.version });
}

function paragraph(text) {
  const p = document.createElement("p");
  p.textContent = text;
  return p;
}

async function showUpdateDialog(info) {
  const body = document.createElement("div");
  body.appendChild(paragraph(t("upd.dialogBody", { version: info.version, current: version })));
  if (info.notes) {
    const title = document.createElement("div");
    title.className = "notes-title";
    title.textContent = t("upd.notes");
    const notes = document.createElement("div");
    notes.className = "notes";
    notes.textContent = info.notes; // textContent: release notes are never treated as HTML
    body.append(title, notes);
  }

  const answer = await ask({
    title: t("upd.dialogTitle"),
    body,
    primary: t("upd.install"),
    secondary: t("upd.later"),
  });
  if (answer === "primary") await install();
  else closeDialog();
}

async function install() {
  const label = paragraph(t("upd.downloading"));
  const track = document.createElement("div");
  track.className = "progress";
  const fill = document.createElement("i");
  track.appendChild(fill);
  const note = paragraph(t("upd.restartNote"));
  note.className = "note";
  const body = document.createElement("div");
  body.append(label, track, note);

  // both buttons are switched off while downloading ("busy")
  ask({ title: t("upd.dialogTitle"), body, primary: t("upd.install"), busy: true });

  const stopListening = await listen("update-progress", (e) => {
    const [done, total] = e.payload;
    if (!total) return;
    const pct = Math.min(100, Math.round((done / total) * 100));
    fill.style.width = `${pct}%`;
    label.textContent = t("upd.downloadingPct", { pct });
  });

  try {
    // On Windows the app closes by itself once the installer starts, so this may never return.
    await invoke("install_update");
    stopListening();
    closeDialog();
  } catch (err) {
    console.error("update failed", err);
    stopListening();
    await ask({ title: t("upd.dialogTitle"), body: t("upd.installFailed"), primary: t("upd.close") });
    closeDialog();
  }
}

async function checkNow() {
  el.checkBtn.disabled = true;
  setStatus("upd.checking");
  try {
    const info = await invoke("check_for_update");
    if (info) {
      pending = info;
      renderBanner();
      setStatus(null);
      await showUpdateDialog(info);
    } else {
      pending = null;
      renderBanner();
      setStatus("upd.upToDate", "ok");
    }
  } catch (err) {
    console.error("update check failed", err);
    setStatus("upd.checkFailed", "err");
  } finally {
    el.checkBtn.disabled = false;
  }
}

/// Asks Rust whether its background check already found something (it may have finished
/// while the window was hidden in the tray).
export async function loadPendingUpdate() {
  try {
    const info = await invoke("get_pending_update");
    if (info) {
      pending = info;
      renderBanner();
    }
  } catch (e) {}
}

/// Re-translate the texts that were built from a language (used when the language changes).
export function rerenderUpdates() {
  renderVersion();
  renderStatus();
  renderBanner();
}

export async function setupUpdates(dialog) {
  ask = dialog.ask;
  closeDialog = dialog.closeDialog;
  el = {
    banner: document.querySelector("#update-banner"),
    bannerText: document.querySelector("#update-banner-text"),
    bannerBtn: document.querySelector("#update-banner-btn"),
    version: document.querySelector("#app-version"),
    status: document.querySelector("#update-status"),
    checkBtn: document.querySelector("#update-check-btn"),
  };

  el.checkBtn.addEventListener("click", checkNow);
  el.bannerBtn.addEventListener("click", () => pending && showUpdateDialog(pending));

  // the background check in Rust found something
  listen("update-available", (e) => {
    pending = e.payload;
    renderBanner();
  });

  try {
    version = await invoke("get_app_version");
  } catch (e) {}
  renderVersion();
  loadPendingUpdate();
}
