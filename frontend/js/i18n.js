import { ASSET_VERSION, DEFAULT_LANG, LANG_KEY, SUPPORTED_LANGS } from "./constants.js";

const FALLBACK_EN = {
  "meta.title": "Downloader.",
  "header.status.unconfigured": "Configure",
  "header.status.locked": "Locked",
  "header.status.local": "Local",
  "header.status.aws": "Connected · AWS",
  "cta.downloadVideo": "Prepare video",
  "cta.extractMp3": "Extract audio",
  "cta.savePhotos": "Save to Photos",
  "cta.shareVideo": "Share video",
  "cta.shareAudio": "Share audio",
  "cta.saveFile": "Save file",
};

let currentLang = DEFAULT_LANG;
let dict = {};

export function getCurrentLang() {
  return currentLang;
}

export function lookupKey(obj, path) {
  const parts = path.split(".");
  let cur = obj;
  for (const p of parts) {
    if (cur && Object.prototype.hasOwnProperty.call(cur, p)) {
      cur = cur[p];
    } else {
      return undefined;
    }
  }
  return typeof cur === "string" ? cur : undefined;
}

export function t(key, vars) {
  let text = lookupKey(dict, key);
  if (text === undefined) {
    text = FALLBACK_EN[key] || key;
  }
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}

export function translateBackendError(payload, fallbackKey) {
  if (payload && payload.errorCode) {
    const key = `backendErrors.${payload.errorCode}`;
    if (lookupKey(dict, key) !== undefined) {
      return t(key, payload.errorParams);
    }
  }
  if (payload && payload.error) {
    return String(payload.error);
  }
  return t(fallbackKey || "errors.unexpected");
}

export function resolveErrorMessage(errObj) {
  if (!errObj) return "";
  if (errObj.payload) {
    return translateBackendError(errObj.payload, errObj.key);
  }
  if (errObj.key) {
    return t(errObj.key, errObj.vars);
  }
  return String(errObj.message || t("errors.unexpected"));
}

export async function loadLanguage(lang) {
  const safeLang = SUPPORTED_LANGS.includes(lang) ? lang : DEFAULT_LANG;
  currentLang = safeLang;
  try {
    localStorage.setItem(LANG_KEY, safeLang);
  } catch {
    // Ignore storage errors
  }

  try {
    const resp = await fetch(`locales/${safeLang}.json?v=${ASSET_VERSION}`);
    if (!resp.ok) throw new Error("locale load failed");
    dict = await resp.json();
  } catch {
    dict = {};
  }
  return safeLang;
}
