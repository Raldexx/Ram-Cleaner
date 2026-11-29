// Language support: a tiny "dictionary lookup". No library needed.
//
//   t("btn.clean")               -> "Clean now" / "Şimdi temizle" / "Limpiar ahora"
//   t("apps.processes", {n: 3})  -> picks apps.processes_one or apps.processes_other, fills in {n}
//
// Text that is written in index.html is translated by putting an attribute on the element:
//   data-i18n="key"              -> sets the text
//   data-i18n-placeholder="key"  -> sets the placeholder
//   data-i18n-title="key"        -> sets the tooltip
//   data-i18n-aria="key"         -> sets aria-label

import en from "./locales/en.js";
import tr from "./locales/tr.js";
import es from "./locales/es.js";

const LOCALES = { en, tr, es };

// Each language is shown in its own name, so a lost user can always find theirs.
export const LANGUAGES = [
  { code: "en", name: "English" },
  { code: "es", name: "Español" },
  { code: "tr", name: "Türkçe" },
];

let lang = "en";
let plural = new Intl.PluralRules("en");
const listeners = [];

try {
  const saved = localStorage.getItem("lang");
  if (LOCALES[saved]) lang = saved;
} catch (e) {}
plural = new Intl.PluralRules(lang);

export function getLanguage() {
  return lang;
}

/// First language in the Windows/browser list that we support, else English.
export function detectLanguage() {
  for (const l of navigator.languages || [navigator.language]) {
    const code = String(l || "").slice(0, 2).toLowerCase();
    if (LOCALES[code]) return code;
  }
  return "en";
}

export function onLanguageChange(callback) {
  listeners.push(callback);
}

export function setLanguage(code) {
  const next = LOCALES[code] ? code : "en";
  const changed = next !== lang;
  lang = next;
  plural = new Intl.PluralRules(lang);
  try {
    localStorage.setItem("lang", lang);
  } catch (e) {}
  document.documentElement.lang = lang;
  applyStatic();
  if (changed) listeners.forEach((cb) => cb(lang));
}

// Looks a key up in one dictionary. With a number "n" it tries key_one / key_other first.
function lookup(dict, key, n) {
  if (n !== undefined) {
    const specific = `${key}_${plural.select(n)}`;
    if (specific in dict) return dict[specific];
    if (`${key}_other` in dict) return dict[`${key}_other`];
  }
  return dict[key];
}

export function t(key, vars = {}) {
  // missing in the chosen language -> fall back to English -> fall back to the key itself
  const text = lookup(LOCALES[lang], key, vars.n) ?? lookup(en, key, vars.n) ?? key;
  return text.replace(/\{(\w+)\}/g, (_, name) => (name in vars ? String(vars[name]) : `{${name}}`));
}

const formatters = new Map();

/// Number in the local style: 1.8 -> "1.8" in English, "1,8" in Turkish and Spanish.
export function fmt(value, digits = 0) {
  const id = `${lang}:${digits}`;
  let f = formatters.get(id);
  if (!f) {
    f = new Intl.NumberFormat(lang, { minimumFractionDigits: digits, maximumFractionDigits: digits });
    formatters.set(id, f);
  }
  return f.format(value);
}

/// Translates everything with a data-i18n* attribute inside `root`.
export function applyStatic(root = document) {
  for (const node of root.querySelectorAll("[data-i18n]")) node.textContent = t(node.dataset.i18n);
  for (const node of root.querySelectorAll("[data-i18n-placeholder]")) node.placeholder = t(node.dataset.i18nPlaceholder);
  for (const node of root.querySelectorAll("[data-i18n-title]")) node.title = t(node.dataset.i18nTitle);
  for (const node of root.querySelectorAll("[data-i18n-aria]")) node.setAttribute("aria-label", t(node.dataset.i18nAria));
}

// Translate the page right away so a Turkish or Spanish user never sees a flash of English.
document.documentElement.lang = lang;
applyStatic();
