(function () {
  "use strict";

  const STORAGE_KEY = "ovd_config_v1";
  const HISTORY_KEY = "ovd_history_v1";
  const LANG_KEY = "ovd_lang_v1";
  const SUPPORTED_LANGS = ["en", "pt-BR"];
  const DEFAULT_LANG = "en";
  const MAX_HISTORY_ITEMS = 5;
  const POLL_INTERVAL_MS = 2000;
  const MAX_POLL_TIME_MS = 6 * 60 * 1000;
  const MAX_SHARE_FILE_BYTES = 150 * 1024 * 1024;
  const MAX_PRELOAD_SHARE_BYTES = 100 * 1024 * 1024;
  const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;

  const ALLOWED_HOSTNAMES = new Set([
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtu.be",
    "instagram.com",
    "www.instagram.com",
    "m.instagram.com",
    "tiktok.com",
    "www.tiktok.com",
    "m.tiktok.com",
    "vm.tiktok.com",
    "vt.tiktok.com",
    "x.com",
    "www.x.com",
    "mobile.x.com",
    "twitter.com",
    "www.twitter.com",
    "mobile.twitter.com",
    "reddit.com",
    "www.reddit.com",
    "old.reddit.com",
    "m.reddit.com",
    "v.redd.it",
    "redd.it",
    "vimeo.com",
    "www.vimeo.com",
    "player.vimeo.com",
    "soundcloud.com",
    "www.soundcloud.com",
    "m.soundcloud.com",
    "on.soundcloud.com",
  ]);

  const $ = (id) => document.getElementById(id);

  const els = {
    openConfigBtn: $("openConfigBtn"),
    closeConfigBtn: $("closeConfigBtn"),
    guideLink: $("guideLink"),
    statusText: $("statusText"),
    configModal: $("configModal"),
    configCodeInput: $("configCodeInput"),
    pasteCodeBtn: $("pasteCodeBtn"),
    applyCodeBtn: $("applyCodeBtn"),
    configForm: $("configForm"),
    apiUrlInput: $("apiUrlInput"),
    regionInput: $("regionInput"),
    accessKeyInput: $("accessKeyInput"),
    secretKeyInput: $("secretKeyInput"),
    configFeedback: $("configFeedback"),
    useLocalBtn: $("useLocalBtn"),
    clearConfigBtn: $("clearConfigBtn"),
    downloadForm: $("downloadForm"),
    urlInput: $("urlInput"),
    clearUrlBtn: $("clearUrlBtn"),
    pasteUrlBtn: $("pasteUrlBtn"),
    folio: $("folio"),
    previewThumb: $("previewThumb"),
    frameArt: $("frameArt"),
    frameType: $("frameType"),
    frameTitle: $("frameTitle"),
    frameSub: $("frameSub"),
    doneMetaChips: $("doneMetaChips"),
    controlsRow: $("controlsRow"),
    qualityGroup: $("qualityGroup"),
    trimToggleBtn: $("trimToggleBtn"),
    trimFields: $("trimFields"),
    trimStartInput: $("trimStartInput"),
    trimEndInput: $("trimEndInput"),
    errorBanner: $("errorBanner"),
    shareHint: $("shareHint"),
    submitBtn: $("submitBtn"),
    liquidFill: $("liquidFill"),
    submitLabel: $("submitLabel"),
    shareBtn: $("shareBtn"),
    shareBtnText: $("shareBtnText"),
    downloadLink: $("downloadLink"),
    historySection: $("historySection"),
    historyList: $("historyList"),
    clearHistoryBtn: $("clearHistoryBtn"),
    toast: $("toast"),
  };

  let currentLang = DEFAULT_LANG;
  let dict = {};
  let selectedQuality = "720";
  let activePollAbort = null;
  let activePreloadAbort = null;
  let currentDoneJob = null;
  let cachedShareFile = null;
  let progressTimerId = null;
  let toastTimerId = null;
  let lastErrorState = null; // { payload?, key?, vars? }
  let uiState = "idle"; // idle | working | done | error

  // --- Minimal Fallback (used only if locale JSON cannot load, e.g. file://) ---
  const FALLBACK_EN = {
    "meta.title": "Downloader.",
    "header.status.unconfigured": "Configure",
    "header.status.local": "Local",
    "header.status.aws": "Connected · AWS",
    "cta.downloadVideo": "Prepare video",
    "cta.extractMp3": "Extract audio",
    "cta.savePhotos": "Save to Photos",
    "cta.shareVideo": "Share video",
    "cta.shareAudio": "Share audio",
    "cta.saveFile": "Save file",
  };

  // --- i18n ---
  function lookupKey(obj, path) {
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

  function t(key, vars) {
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

  function applyTranslations() {
    document.documentElement.lang = currentLang;
    document.title = t("meta.title");

    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.dataset.i18n;
      el.textContent = t(key);
    });
    document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
      el.placeholder = t(el.dataset.i18nPlaceholder);
    });
    els.clearUrlBtn.setAttribute("aria-label", t("input.clear"));
    els.closeConfigBtn.setAttribute("aria-label", t("modal.close"));
    if (els.guideLink) {
      els.guideLink.href =
        currentLang === "pt-BR"
          ? "https://github.com/NikolasTrapp/OnlineVideoDownloader/blob/main/README.pt-BR.md#get-your-own-token"
          : "https://github.com/NikolasTrapp/OnlineVideoDownloader#get-your-own-token";
    }

    document.querySelectorAll(".lang-btn").forEach((btn) => {
      const active = btn.dataset.lang === currentLang;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    });

    const trimExpanded = els.trimToggleBtn.getAttribute("aria-expanded") === "true";
    els.trimToggleBtn.querySelector("span").textContent = trimExpanded
      ? t("trim.hide")
      : t("trim.toggle");

    updateBadge(loadConfig());
    syncFormatUI();
    if (uiState === "done" && currentDoneJob) {
      els.frameType.textContent = t("done.eyebrow");
      els.shareBtnText.textContent = getShareLabel(currentDoneJob);
    } else if (uiState === "error" && lastErrorState) {
      setError(resolveErrorMessage(lastErrorState));
    } else {
      updatePreview();
    }
    renderHistory();
  }

  function translateBackendError(payload, fallbackKey) {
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

  function resolveErrorMessage(errObj) {
    if (!errObj) return "";
    if (errObj.payload) {
      return translateBackendError(errObj.payload, errObj.key);
    }
    if (errObj.key) {
      return t(errObj.key, errObj.vars);
    }
    return String(errObj.message || t("errors.unexpected"));
  }

  async function loadLanguage(lang) {
    const safeLang = SUPPORTED_LANGS.includes(lang) ? lang : DEFAULT_LANG;
    currentLang = safeLang;
    localStorage.setItem(LANG_KEY, safeLang);

    try {
      const resp = await fetch(`locales/${safeLang}.json?v=9`);
      if (!resp.ok) throw new Error("locale load failed");
      dict = await resp.json();
    } catch {
      dict = {};
    }
    applyTranslations();
  }

  // --- Environment Helpers ---
  function isIOS() {
    const ua = navigator.userAgent || "";
    return (
      /iPad|iPhone|iPod/.test(ua) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
    );
  }

  function supportsFileShare() {
    return (
      typeof navigator.share === "function" &&
      typeof navigator.canShare === "function"
    );
  }

  function getSelectedFormat() {
    const checked = document.querySelector('input[name="format"]:checked');
    return checked ? checked.value : "mp4";
  }

  function getShareLabel(job) {
    if (job && job.format === "mp3") {
      return t("cta.shareAudio");
    }
    return isIOS() ? t("cta.savePhotos") : t("cta.shareVideo");
  }

  function showToast(msg) {
    if (toastTimerId) clearTimeout(toastTimerId);
    els.toast.textContent = msg;
    els.toast.hidden = false;
    toastTimerId = setTimeout(() => {
      els.toast.hidden = true;
    }, 2400);
  }

  function setError(msg) {
    els.errorBanner.textContent = msg || "";
    els.errorBanner.hidden = !msg;
  }

  function setShareHint(msg) {
    els.shareHint.textContent = msg || "";
    els.shareHint.hidden = !msg;
  }

  // --- Config Storage ---
  function loadConfig() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.apiUrl) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function saveConfig(cfg) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
    updateBadge(cfg);
  }

  function clearConfig() {
    localStorage.removeItem(STORAGE_KEY);
    updateBadge(null);
  }

  function isLocalMode(cfg) {
    if (!cfg || !cfg.apiUrl) return false;
    try {
      const host = new URL(cfg.apiUrl).hostname;
      return host === "localhost" || host === "127.0.0.1";
    } catch {
      return false;
    }
  }

  function isConfigReady(cfg) {
    if (!cfg || !cfg.apiUrl) return false;
    if (isLocalMode(cfg)) return true;
    return Boolean(cfg.region && cfg.accessKeyId && cfg.secretAccessKey);
  }

  function updateBadge(cfg) {
    els.openConfigBtn.classList.remove("is-aws", "is-local");
    if (!isConfigReady(cfg)) {
      els.statusText.textContent = t("header.status.unconfigured");
    } else if (isLocalMode(cfg)) {
      els.statusText.textContent = t("header.status.local");
      els.openConfigBtn.classList.add("is-local");
    } else {
      els.statusText.textContent = t("header.status.aws");
      els.openConfigBtn.classList.add("is-aws");
    }
  }

  function showConfigFeedback(msg, ok) {
    els.configFeedback.textContent = msg;
    els.configFeedback.className = ok ? "config-feedback ok" : "config-feedback";
    els.configFeedback.hidden = !msg;
  }

  function openConfigModal() {
    const cfg = loadConfig();
    els.apiUrlInput.value = (cfg && cfg.apiUrl) || "";
    els.regionInput.value = (cfg && cfg.region) || "us-east-1";
    els.accessKeyInput.value = (cfg && cfg.accessKeyId) || "";
    els.secretKeyInput.value = (cfg && cfg.secretAccessKey) || "";
    els.configCodeInput.value = "";
    showConfigFeedback("", false);
    els.configModal.hidden = false;
  }

  function closeConfigModal() {
    els.configModal.hidden = true;
  }

  // --- Validation ---
  function normalizeApiUrl(raw) {
    const trimmed = String(raw || "").trim().replace(/\/+$/, "");
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(t("errors.apiProtocol"));
    }
    return trimmed;
  }

  function validateMediaUrl(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) {
      throw new Error(t("errors.emptyUrl"));
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(t("errors.invalidUrl"));
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(t("errors.scheme"));
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!ALLOWED_HOSTNAMES.has(hostname)) {
      throw new Error(t("errors.unsupportedHost"));
    }
    if (!parsed.pathname || parsed.pathname === "/") {
      throw new Error(t("errors.missingPath"));
    }
    return trimmed;
  }

  function validateDownloadUrl(rawUrl, cfg) {
    let parsed;
    try {
      parsed = new URL(String(rawUrl || ""));
    } catch {
      throw new Error(t("errors.badDownloadUrl"));
    }

    const hostname = parsed.hostname.toLowerCase();
    if (isLocalMode(cfg)) {
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        (hostname === "localhost" || hostname === "127.0.0.1")
      ) {
        return parsed.toString();
      }
      throw new Error(t("errors.badLocalDownloadUrl"));
    }

    if (parsed.protocol === "https:" && hostname.endsWith(".amazonaws.com")) {
      return parsed.toString();
    }
    throw new Error(t("errors.untrustedDownloadUrl"));
  }

  // --- Preview ---
  function parseMediaPreview(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return null;

    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }

    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_HOSTNAMES.has(host) || !parsed.pathname || parsed.pathname === "/") {
      return null;
    }

    if (host.includes("youtu")) {
      let videoId = null;
      let typeKey = "preview.ytVideo";
      const parts = parsed.pathname.split("/").filter(Boolean);

      if (host.includes("youtu.be") && parts[0]) {
        videoId = parts[0];
      } else if (parsed.searchParams.get("v")) {
        videoId = parsed.searchParams.get("v");
      } else if (parts[0] === "shorts" && parts[1]) {
        videoId = parts[1];
        typeKey = "preview.ytShorts";
      } else if (parts[0] === "embed" && parts[1]) {
        videoId = parts[1];
      } else if (parts[0] === "live" && parts[1]) {
        videoId = parts[1];
        typeKey = "preview.ytLive";
      }
      if (host === "music.youtube.com") {
        typeKey = "preview.ytMusic";
      }

      const validId = videoId && YT_ID_RE.test(videoId) ? videoId : null;
      return {
        platform: "youtube",
        monogram: "YT",
        typeKey,
        thumbUrl: validId ? `https://i.ytimg.com/vi/${validId}/hqdefault.jpg` : null,
      };
    }

    if (host.includes("instagram.com")) {
      const parts = parsed.pathname.split("/").filter(Boolean);
      let typeKey = "preview.igMedia";
      if ((parts[0] === "reel" || parts[0] === "reels") && parts[1]) {
        typeKey = "preview.igReel";
      } else if (parts[0] === "p" && parts[1]) {
        typeKey = "preview.igPost";
      } else if (parts[0] === "stories" && parts[1]) {
        typeKey = "preview.igStory";
      }
      return {
        platform: "instagram",
        monogram: "IG",
        artClass: "is-ig",
        typeKey,
        thumbUrl: null,
      };
    }

    if (host.includes("tiktok.com")) {
      return { platform: "tiktok", monogram: "TT", artClass: "is-tt", typeKey: "preview.ttVideo", thumbUrl: null };
    }
    if (host === "x.com" || host.endsWith(".x.com") || host.includes("twitter.com")) {
      return { platform: "x", monogram: "X", artClass: "is-x", typeKey: "preview.xPost", thumbUrl: null };
    }
    if (host.includes("reddit.com") || host.includes("redd.it")) {
      return { platform: "reddit", monogram: "RD", artClass: "is-rd", typeKey: "preview.rdPost", thumbUrl: null };
    }
    if (host.includes("vimeo.com")) {
      return { platform: "vimeo", monogram: "VM", artClass: "is-vm", typeKey: "preview.vmVideo", thumbUrl: null };
    }
    if (host.includes("soundcloud.com")) {
      return { platform: "soundcloud", monogram: "SC", artClass: "is-sc", typeKey: "preview.scTrack", thumbUrl: null };
    }

    return null;
  }

  function parseTimestampSec(raw) {
    const text = String(raw || "").trim();
    if (!text) return null;
    if (/^\d+(?:\.\d+)?$/.test(text)) {
      const v = Number(text);
      return Number.isFinite(v) && v >= 0 && v <= 86400 ? v : NaN;
    }
    const parts = text.split(":");
    if (parts.length === 2 && /^\d{1,3}$/.test(parts[0]) && /^[0-5]\d$/.test(parts[1])) {
      return Number(parts[0]) * 60 + Number(parts[1]);
    }
    if (
      parts.length === 3 &&
      /^\d{1,2}$/.test(parts[0]) &&
      /^[0-5]\d$/.test(parts[1]) &&
      /^[0-5]\d$/.test(parts[2])
    ) {
      return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
    }
    return NaN;
  }

  function getValidatedTrim() {
    const startRaw = els.trimStartInput.value.trim();
    const endRaw = els.trimEndInput.value.trim();
    const startSec = parseTimestampSec(startRaw);
    const endSec = parseTimestampSec(endRaw);
    if (Number.isNaN(startSec) || Number.isNaN(endSec)) {
      throw new Error(t("errors.invalidTrim"));
    }
    if (startSec !== null && endSec !== null && endSec <= startSec) {
      throw new Error(t("errors.invalidTrimOrder"));
    }
    return {
      startTime: startRaw || undefined,
      endTime: endRaw || undefined,
    };
  }

  function extractSharedUrlFromQuery() {
    const params = new URLSearchParams(window.location.search);
    const candidates = [params.get("url"), params.get("text")];
    for (const val of candidates) {
      if (!val) continue;
      const match = val.match(/https?:\/\/\S+/i);
      if (match) return match[0];
    }
    return "";
  }

  function resetToIdleButtons() {
    uiState = "idle";
    els.submitBtn.hidden = false;
    els.submitBtn.disabled = false;
    els.submitBtn.classList.remove("is-done");
    els.liquidFill.style.width = "0%";
    els.shareBtn.hidden = true;
    els.downloadLink.hidden = true;
    els.doneMetaChips.hidden = true;
    els.frameType.classList.remove("is-done");
    els.controlsRow.hidden = false;
    lastErrorState = null;
    setError("");
    setShareHint("");
    syncFormatUI();
  }

  function updatePreview() {
    const raw = els.urlInput.value;
    els.clearUrlBtn.hidden = !raw;
    const preview = parseMediaPreview(raw);

    if (!preview) {
      if (uiState === "idle") {
        els.folio.hidden = true;
      }
      return;
    }

    els.folio.hidden = false;
    const fmt = getSelectedFormat();
    els.frameType.textContent = t(preview.typeKey);
    els.frameType.classList.remove("is-done");
    els.frameTitle.textContent = fmt === "mp3" ? t("preview.readyAudio") : t("preview.readyVideo");
    els.frameSub.hidden = false;
    els.frameSub.textContent =
      fmt === "mp3"
        ? t("preview.audioSub")
        : t("preview.videoSub", { quality: t(`quality.${selectedQuality}`) });

    if (preview.thumbUrl) {
      els.previewThumb.src = preview.thumbUrl;
      els.previewThumb.hidden = false;
      els.frameArt.hidden = true;
    } else {
      els.previewThumb.removeAttribute("src");
      els.previewThumb.hidden = true;
      els.frameArt.hidden = false;
      els.frameArt.textContent = preview.monogram;
      els.frameArt.className = "frame-art" + (preview.artClass ? ` ${preview.artClass}` : "");
    }
  }

  // --- Formatting Helpers ---
  function formatBytes(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
    const units = ["B", "KB", "MB", "GB"];
    let value = bytes;
    let idx = 0;
    while (value >= 1024 && idx < units.length - 1) {
      value /= 1024;
      idx += 1;
    }
    return `${value.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
  }

  function formatDuration(seconds) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "";
    const s = Math.floor(seconds);
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    if (hrs > 0) {
      return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
    }
    return `${mins}:${String(secs).padStart(2, "0")}`;
  }

  function formatElapsed(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
  }

  function startLiquidTimer(startMs, getStageKey) {
    stopLiquidTimer();
    let pct = 12;
    els.liquidFill.style.width = `${pct}%`;
    els.submitLabel.textContent = t(getStageKey(), { time: "00:00" });

    progressTimerId = setInterval(() => {
      pct = Math.min(90, pct + (pct < 55 ? 6 : 2));
      els.liquidFill.style.width = `${pct}%`;
      els.submitLabel.textContent = t(getStageKey(), {
        time: formatElapsed(Date.now() - startMs),
      });
    }, 1000);
  }

  function stopLiquidTimer() {
    if (progressTimerId) {
      clearInterval(progressTimerId);
      progressTimerId = null;
    }
  }

  // --- Format & Quality ---
  function syncFormatUI() {
    const isMp4 = getSelectedFormat() === "mp4";
    els.qualityGroup.hidden = !isMp4;
    if (uiState === "idle") {
      els.submitLabel.textContent = isMp4 ? t("cta.downloadVideo") : t("cta.extractMp3");
    }
  }

  function setQuality(q) {
    selectedQuality = ["best", "1080", "720", "480"].includes(q) ? q : "720";
    document.querySelectorAll(".soft-chip").forEach((chip) => {
      const active = chip.dataset.quality === selectedQuality;
      chip.classList.toggle("is-active", active);
      chip.setAttribute("aria-pressed", String(active));
    });
  }

  // --- History ---
  function loadHistory() {
    try {
      const raw = localStorage.getItem(HISTORY_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.slice(0, MAX_HISTORY_ITEMS) : [];
    } catch {
      return [];
    }
  }

  function pushHistory(entry) {
    const items = loadHistory().filter(
      (item) => item.url !== entry.url || item.format !== entry.format
    );
    items.unshift(entry);
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(0, MAX_HISTORY_ITEMS)));
    } catch {
      // Ignore quota errors
    }
    renderHistory();
  }

  function renderHistory() {
    const items = loadHistory();
    while (els.historyList.firstChild) {
      els.historyList.removeChild(els.historyList.firstChild);
    }
    if (!items.length) {
      els.historySection.hidden = true;
      return;
    }

    for (const item of items) {
      const row = document.createElement("div");
      row.className = "history-item";

      const badge = document.createElement("span");
      badge.className = "history-fmt";
      badge.textContent = String(item.format || "mp4").toUpperCase();

      const copy = document.createElement("div");
      copy.className = "history-copy";

      const title = document.createElement("span");
      title.className = "history-title";
      title.textContent = item.title || item.url || "Media";

      const meta = document.createElement("span");
      meta.className = "history-meta";
      const platformNames = {
        youtube: "YouTube",
        instagram: "Instagram",
        tiktok: "TikTok",
        x: "X",
        reddit: "Reddit",
        vimeo: "Vimeo",
        soundcloud: "SoundCloud",
      };
      const parts = [];
      if (item.platform) parts.push(platformNames[item.platform] || item.platform);
      if (item.format === "mp4" && item.quality) {
        parts.push(t(`quality.${item.quality}`));
      }
      const sizeStr = formatBytes(item.filesize);
      if (sizeStr) parts.push(sizeStr);
      meta.textContent = parts.join(" · ");

      copy.appendChild(title);
      copy.appendChild(meta);

      const useBtn = document.createElement("button");
      useBtn.type = "button";
      useBtn.className = "mini-btn";
      useBtn.textContent = t("history.use");
      useBtn.addEventListener("click", () => {
        cancelActivePreload();
        clearTrimFields();
        els.urlInput.value = item.url || "";
        const targetFmt = item.format === "mp3" ? "mp3" : "mp4";
        const radio = document.querySelector(`input[name="format"][value="${targetFmt}"]`);
        if (radio) radio.checked = true;
        if (targetFmt === "mp4" && item.quality) setQuality(item.quality);
        resetToIdleButtons();
        updatePreview();
        window.scrollTo({ top: 0, behavior: "smooth" });
        showToast(t("toast.loaded"));
      });

      row.appendChild(badge);
      row.appendChild(copy);
      row.appendChild(useBtn);
      els.historyList.appendChild(row);
    }

    els.historySection.hidden = false;
  }

  // --- Share / Preload ---
  function cancelActivePreload() {
    if (activePreloadAbort) {
      activePreloadAbort.abort();
      activePreloadAbort = null;
    }
  }

  async function fetchShareFile(job, signal) {
    const resp = await fetch(job.downloadUrl, { signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const blob = await resp.blob();
    const filename = job.filename || (job.format === "mp3" ? "audio.mp3" : "video.mp4");
    const mime = job.format === "mp3" ? "audio/mpeg" : "video/mp4";
    const file = new File([blob], filename, { type: mime });
    if (!navigator.canShare({ files: [file] })) {
      throw new Error("UNSUPPORTED_SHARE");
    }
    return file;
  }

  function renderMetaChips(job) {
    while (els.doneMetaChips.firstChild) {
      els.doneMetaChips.removeChild(els.doneMetaChips.firstChild);
    }
    const parts = [];
    if (job.format) parts.push(job.format.toUpperCase());
    if (job.format === "mp4") parts.push("H.264");
    const sizeStr = formatBytes(job.filesize);
    if (sizeStr) parts.push(sizeStr);
    const durStr = formatDuration(job.duration);
    if (durStr) parts.push(durStr);

    for (const label of parts) {
      const chip = document.createElement("span");
      chip.className = "meta-chip";
      chip.textContent = label;
      els.doneMetaChips.appendChild(chip);
    }
    els.doneMetaChips.hidden = parts.length === 0;
  }

  function showError(msgOrObj) {
    stopLiquidTimer();
    uiState = "error";
    if (typeof msgOrObj === "string") {
      lastErrorState = { message: msgOrObj };
    } else {
      lastErrorState = msgOrObj;
    }
    els.folio.hidden = false;
    els.submitBtn.hidden = false;
    els.submitBtn.disabled = false;
    els.liquidFill.style.width = "0%";
    els.submitLabel.textContent =
      getSelectedFormat() === "mp4" ? t("cta.downloadVideo") : t("cta.extractMp3");
    els.shareBtn.hidden = true;
    els.downloadLink.hidden = true;
    setError(resolveErrorMessage(lastErrorState));
  }

  function showDone(job, cfg, sourceUrl, selectedFmt, chosenQuality) {
    let safeDownloadUrl;
    try {
      safeDownloadUrl = validateDownloadUrl(job.downloadUrl, cfg || loadConfig());
    } catch (err) {
      showError(err.message);
      return;
    }

    stopLiquidTimer();
    uiState = "done";
    const safeJob = { ...job, downloadUrl: safeDownloadUrl };

    cancelActivePreload();
    currentDoneJob = safeJob;
    cachedShareFile = null;
    setError("");
    setShareHint("");

    els.folio.hidden = false;
    els.frameType.textContent = t("done.eyebrow");
    els.frameType.classList.add("is-done");
    els.frameTitle.textContent = safeJob.title || safeJob.filename || "Media";
    els.frameSub.hidden = true;
    renderMetaChips(safeJob);

    els.submitBtn.hidden = true;
    els.downloadLink.href = safeJob.downloadUrl;
    els.downloadLink.setAttribute("download", safeJob.filename || "download");
    els.downloadLink.hidden = false;

    if (sourceUrl) {
      const preview = parseMediaPreview(sourceUrl);
      pushHistory({
        url: sourceUrl,
        title: safeJob.title || safeJob.filename || "Media",
        format: safeJob.format || selectedFmt || "mp4",
        quality: chosenQuality || "720",
        filesize: safeJob.filesize || null,
        platform: preview ? preview.platform : null,
        ts: Date.now(),
      });
    }

    const tooLargeForShare =
      typeof safeJob.filesize === "number" && safeJob.filesize > MAX_SHARE_FILE_BYTES;
    const canPreloadIOS =
      isIOS() &&
      !(typeof safeJob.filesize === "number" && safeJob.filesize > MAX_PRELOAD_SHARE_BYTES);

    if (supportsFileShare() && !tooLargeForShare) {
      els.shareBtn.hidden = false;
      if (canPreloadIOS) {
        const controller = new AbortController();
        activePreloadAbort = controller;
        els.shareBtn.disabled = true;
        els.shareBtnText.textContent =
          safeJob.format === "mp3" ? t("cta.preparingAudio") : t("cta.preparingPhotos");

        fetchShareFile(safeJob, controller.signal)
          .then((file) => {
            if (currentDoneJob !== safeJob || controller.signal.aborted) return;
            cachedShareFile = file;
            els.shareBtnText.textContent = getShareLabel(safeJob);
            els.shareBtn.disabled = false;
          })
          .catch((err) => {
            if (err && err.name === "AbortError") return;
            if (currentDoneJob !== safeJob) return;
            if (err && err.message === "UNSUPPORTED_SHARE") {
              els.shareBtn.hidden = true;
              setShareHint(t("hints.unsupportedShare"));
              return;
            }
            els.shareBtnText.textContent = getShareLabel(safeJob);
            els.shareBtn.disabled = false;
            setShareHint(t("hints.preloadFailed"));
          })
          .finally(() => {
            if (activePreloadAbort === controller) {
              activePreloadAbort = null;
            }
          });
      } else {
        els.shareBtn.disabled = false;
        els.shareBtnText.textContent = getShareLabel(safeJob);
      }
    } else {
      els.shareBtn.hidden = true;
      if (supportsFileShare() && tooLargeForShare) {
        setShareHint(t("hints.tooLarge"));
      }
    }

    if (!isIOS()) {
      const autoLink = document.createElement("a");
      autoLink.href = safeJob.downloadUrl;
      autoLink.setAttribute("download", safeJob.filename || "download");
      autoLink.rel = "noopener";
      document.body.appendChild(autoLink);
      autoLink.click();
      autoLink.remove();
    }
  }

  async function handleShareClick() {
    if (!currentDoneJob || !currentDoneJob.downloadUrl) return;
    const job = currentDoneJob;
    const defaultLabel = getShareLabel(job);
    els.shareBtn.disabled = true;
    setShareHint("");

    try {
      let file = cachedShareFile;
      if (!file) {
        els.shareBtnText.textContent = t("cta.preparingFile");
        file = await fetchShareFile(job);
        cachedShareFile = file;
      }
      els.shareBtnText.textContent = defaultLabel;
      await navigator.share({
        files: [file],
        title: job.title || file.name,
      });
    } catch (err) {
      if (err && err.name === "AbortError") {
        els.shareBtnText.textContent = defaultLabel;
        return;
      }
      if (err && err.name === "NotAllowedError" && cachedShareFile) {
        if (job.format === "mp3") {
          els.shareBtnText.textContent = t("cta.retryAudio");
        } else {
          els.shareBtnText.textContent = isIOS()
            ? t("cta.retryPhotos")
            : t("cta.retryVideo");
        }
        setShareHint(t("hints.retryTap"));
        return;
      }
      if (err && err.message === "UNSUPPORTED_SHARE") {
        els.shareBtn.hidden = true;
        setShareHint(t("hints.unsupportedShare"));
        return;
      }
      els.shareBtnText.textContent = defaultLabel;
      setShareHint(t("hints.shareError"));
    } finally {
      els.shareBtn.disabled = false;
    }
  }

  // --- API ---
  async function apiFetch(cfg, path, options = {}) {
    const method = (options.method || "GET").toUpperCase();
    const fullUrl = `${cfg.apiUrl}${path}`;
    const body = options.body != null ? JSON.stringify(options.body) : undefined;
    let headers = {};

    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }

    if (!isLocalMode(cfg)) {
      const signed = await window.SigV4.signRequest({
        method,
        url: fullUrl,
        region: cfg.region,
        service: "execute-api",
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
        headers,
        body: body || "",
      });
      headers = signed.headers;
    }

    const response = await fetch(fullUrl, {
      method,
      headers,
      body,
      signal: options.signal,
    });

    if (response.status === 403) {
      const err = new Error(t("errors.forbidden"));
      err.i18nKey = "errors.forbidden";
      throw err;
    }
    if (response.status === 429) {
      const err = new Error(t("errors.throttled"));
      err.i18nKey = "errors.throttled";
      throw err;
    }

    let payload = {};
    try {
      payload = await response.json();
    } catch {
      payload = {};
    }

    if (!response.ok) {
      const msg = translateBackendError(payload, "errors.apiStatus");
      const err = new Error(msg);
      err.payload = payload && payload.errorCode ? payload : { error: payload.error || t("errors.apiStatus", { status: response.status }) };
      throw err;
    }
    return payload;
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      if (signal) {
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true }
        );
      }
    });
  }

  async function handleSubmit(event) {
    event.preventDefault();

    const cfg = loadConfig();
    if (!isConfigReady(cfg)) {
      openConfigModal();
      showConfigFeedback(t("errors.configRequired"), false);
      return;
    }

    let url;
    let trim;
    try {
      url = validateMediaUrl(els.urlInput.value);
      trim = getValidatedTrim();
    } catch (err) {
      showError(err.message);
      return;
    }

    const format = getSelectedFormat();
    const quality = format === "mp4" ? selectedQuality : "best";

    if (activePollAbort) activePollAbort.abort();
    const controller = new AbortController();
    activePollAbort = controller;

    cancelActivePreload();
    currentDoneJob = null;
    cachedShareFile = null;
    setError("");
    setShareHint("");
    els.shareBtn.hidden = true;
    els.downloadLink.hidden = true;
    els.submitBtn.hidden = false;
    els.submitBtn.disabled = true;
    uiState = "working";

    let stageKey = "cta.sending";
    const startedAt = Date.now();
    startLiquidTimer(startedAt, () => stageKey);

    try {
      const reqBody = { url, format, quality };
      if (trim.startTime) reqBody.startTime = trim.startTime;
      if (trim.endTime) reqBody.endTime = trim.endTime;

      const created = await apiFetch(cfg, "/jobs", {
        method: "POST",
        body: reqBody,
        signal: controller.signal,
      });

      const jobId = created.jobId;
      if (!jobId) throw new Error(t("errors.invalidResponse"));

      stageKey = "cta.queued";

      while (Date.now() - startedAt < MAX_POLL_TIME_MS) {
        await sleep(POLL_INTERVAL_MS, controller.signal);

        const job = await apiFetch(cfg, `/jobs/${encodeURIComponent(jobId)}`, {
          method: "GET",
          signal: controller.signal,
        });

        if (job.status === "queued") {
          stageKey = "cta.queued";
        } else if (job.status === "downloading") {
          stageKey = "cta.downloading";
        } else if (job.status === "done") {
          showDone(job, cfg, url, format, quality);
          return;
        } else if (job.status === "error") {
          const err = new Error(translateBackendError(job, "errors.jobFailed"));
          err.payload = job;
          throw err;
        }
      }

      throw new Error(t("errors.timeout"));
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (err && err.payload) {
        showError({ payload: err.payload, key: "errors.jobFailed" });
      } else if (err && err.i18nKey) {
        showError({ key: err.i18nKey });
      } else {
        showError(err && err.message ? err.message : t("errors.unexpected"));
      }
    } finally {
      if (activePollAbort === controller) {
        stopLiquidTimer();
        activePollAbort = null;
        if (uiState !== "done") {
          els.submitBtn.disabled = false;
        }
      }
    }
  }

  function applyBase64Config() {
    const raw = els.configCodeInput.value.trim();
    if (!raw) {
      showConfigFeedback(t("errors.emptyCode"), false);
      return;
    }
    try {
      const decoded = JSON.parse(atob(raw));
      els.apiUrlInput.value = normalizeApiUrl(decoded.apiUrl);
      els.regionInput.value = String(decoded.region || "").trim();
      els.accessKeyInput.value = String(decoded.accessKeyId || "").trim();
      els.secretKeyInput.value = String(decoded.secretAccessKey || "").trim();
      showConfigFeedback(t("modal.codeApplied"), true);
    } catch {
      showConfigFeedback(t("errors.invalidCode"), false);
    }
  }

  async function pasteInto(inputEl, onDone) {
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
      showToast(t("toast.useShortcut"));
      inputEl.focus();
      return;
    }
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        showToast(t("toast.emptyClipboard"));
        return;
      }
      inputEl.value = text;
      if (typeof onDone === "function") onDone();
      showToast(t("toast.pasted"));
    } catch {
      showToast(t("toast.useShortcut"));
      inputEl.focus();
    }
  }

  // --- Wire Events ---
  document.querySelectorAll(".lang-btn").forEach((btn) => {
    btn.addEventListener("click", () => loadLanguage(btn.dataset.lang));
  });

  els.openConfigBtn.addEventListener("click", openConfigModal);
  els.closeConfigBtn.addEventListener("click", closeConfigModal);
  els.configModal.addEventListener("click", (e) => {
    if (e.target === els.configModal) closeConfigModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !els.configModal.hidden) closeConfigModal();
  });

  function clearTrimFields() {
    els.trimStartInput.value = "";
    els.trimEndInput.value = "";
  }

  function maybeAutoSelectSoundCloud(url) {
    const preview = parseMediaPreview(url);
    if (preview && preview.platform === "soundcloud") {
      const mp3Radio = document.querySelector('input[name="format"][value="mp3"]');
      if (mp3Radio) mp3Radio.checked = true;
      syncFormatUI();
    }
  }

  els.pasteUrlBtn.addEventListener("click", () =>
    pasteInto(els.urlInput, () => {
      cancelActivePreload();
      clearTrimFields();
      resetToIdleButtons();
      maybeAutoSelectSoundCloud(els.urlInput.value);
      updatePreview();
    })
  );
  els.pasteCodeBtn.addEventListener("click", () => pasteInto(els.configCodeInput));
  els.applyCodeBtn.addEventListener("click", applyBase64Config);

  els.useLocalBtn.addEventListener("click", () => {
    els.apiUrlInput.value = "http://localhost:8080";
    els.regionInput.value = "";
    els.accessKeyInput.value = "";
    els.secretKeyInput.value = "";
    saveConfig({ apiUrl: "http://localhost:8080" });
    showConfigFeedback(t("modal.localSaved"), true);
    setTimeout(closeConfigModal, 350);
  });

  els.clearConfigBtn.addEventListener("click", () => {
    clearConfig();
    els.apiUrlInput.value = "";
    els.regionInput.value = "";
    els.accessKeyInput.value = "";
    els.secretKeyInput.value = "";
    els.configCodeInput.value = "";
    showConfigFeedback(t("modal.cleared"), true);
  });

  els.configForm.addEventListener("submit", (e) => {
    e.preventDefault();
    try {
      const apiUrl = normalizeApiUrl(els.apiUrlInput.value);
      const cfg = {
        apiUrl,
        region: els.regionInput.value.trim(),
        accessKeyId: els.accessKeyInput.value.trim(),
        secretAccessKey: els.secretKeyInput.value.trim(),
      };
      if (!isConfigReady(cfg)) {
        showConfigFeedback(t("errors.missingFields"), false);
        return;
      }
      saveConfig(cfg);
      closeConfigModal();
      showToast(t("toast.saved"));
    } catch (err) {
      showConfigFeedback(err.message || t("errors.invalidConfig"), false);
    }
  });

  document.querySelectorAll('input[name="format"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      cancelActivePreload();
      resetToIdleButtons();
      syncFormatUI();
      updatePreview();
    });
  });

  document.querySelectorAll(".soft-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      cancelActivePreload();
      setQuality(chip.dataset.quality);
      resetToIdleButtons();
      updatePreview();
    });
  });

  els.trimToggleBtn.addEventListener("click", () => {
    const expanded = els.trimToggleBtn.getAttribute("aria-expanded") === "true";
    els.trimToggleBtn.setAttribute("aria-expanded", String(!expanded));
    els.trimFields.hidden = expanded;
    els.trimToggleBtn.querySelector("span").textContent = expanded
      ? t("trim.toggle")
      : t("trim.hide");
  });

  els.urlInput.addEventListener("input", () => {
    cancelActivePreload();
    resetToIdleButtons();
    maybeAutoSelectSoundCloud(els.urlInput.value);
    updatePreview();
  });

  els.urlInput.addEventListener("paste", () =>
    setTimeout(() => {
      cancelActivePreload();
      clearTrimFields();
      resetToIdleButtons();
      maybeAutoSelectSoundCloud(els.urlInput.value);
      updatePreview();
    }, 0)
  );

  els.clearUrlBtn.addEventListener("click", () => {
    cancelActivePreload();
    clearTrimFields();
    els.urlInput.value = "";
    resetToIdleButtons();
    updatePreview();
    els.urlInput.focus();
  });

  els.clearHistoryBtn.addEventListener("click", () => {
    localStorage.removeItem(HISTORY_KEY);
    renderHistory();
    showToast(t("toast.historyCleared"));
  });

  els.previewThumb.addEventListener("error", () => {
    els.previewThumb.hidden = true;
    els.frameArt.hidden = false;
  });

  els.downloadForm.addEventListener("submit", handleSubmit);
  els.shareBtn.addEventListener("click", handleShareClick);

  // Init
  const savedLang = localStorage.getItem(LANG_KEY);
  loadLanguage(SUPPORTED_LANGS.includes(savedLang) ? savedLang : DEFAULT_LANG).then(() => {
    const sharedUrl = extractSharedUrlFromQuery();
    if (sharedUrl) {
      els.urlInput.value = sharedUrl;
      maybeAutoSelectSoundCloud(sharedUrl);
      updatePreview();
      if (window.history && window.history.replaceState) {
        window.history.replaceState({}, document.title, window.location.pathname);
      }
    }
  });

  if ("serviceWorker" in navigator && window.location.protocol !== "file:") {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
})();
