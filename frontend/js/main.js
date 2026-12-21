import {
  DEFAULT_LANG,
  LANG_KEY,
  MAX_POLL_TIME_MS,
  MAX_PRELOAD_SHARE_BYTES,
  MAX_SHARE_FILE_BYTES,
  MIN_PASSPHRASE_LENGTH,
  PLATFORM_NAMES,
  POLL_INTERVAL_MS,
  SUPPORTED_LANGS,
} from "./constants.js";
import {
  getCurrentLang,
  loadLanguage as loadLocale,
  resolveErrorMessage,
  t,
  translateBackendError,
} from "./i18n.js";
import {
  extractSharedUrlFromQuery,
  formatBytes,
  formatDuration,
  formatElapsed,
  isConfigReady,
  isLocalApiUrl,
  isLocalMode,
  normalizeApiUrl,
  parseMediaPreview,
  validateDownloadUrl,
  validateMediaUrl,
  validateRegion,
  validateS3Host,
  validateTrimRange,
} from "./validation.js";
import {
  clearConfig,
  clearHistory,
  consumeMigratedLegacyFlag,
  getStorageMode,
  hasLockedVault,
  initStorage,
  isVaultUnlocked,
  loadConfig,
  loadHistory,
  lockVault,
  pushHistory,
  saveEncryptedVault,
  saveSessionConfig,
  unlockVault,
} from "./storage.js";
import { apiFetch, sleep } from "./api.js";
import { fetchShareFile, isIOS, supportsFileShare } from "./share.js";

const $ = (id) => document.getElementById(id);

const els = {
  openConfigBtn: $("openConfigBtn"),
  closeConfigBtn: $("closeConfigBtn"),
  guideLink: $("guideLink"),
  statusText: $("statusText"),
  configModal: $("configModal"),
  unlockBox: $("unlockBox"),
  unlockForm: $("unlockForm"),
  unlockPassphraseInput: $("unlockPassphraseInput"),
  unlockFeedback: $("unlockFeedback"),
  configCodeInput: $("configCodeInput"),
  pasteCodeBtn: $("pasteCodeBtn"),
  applyCodeBtn: $("applyCodeBtn"),
  configForm: $("configForm"),
  apiUrlInput: $("apiUrlInput"),
  awsFields: $("awsFields"),
  localFields: $("localFields"),
  regionInput: $("regionInput"),
  s3HostInput: $("s3HostInput"),
  accessKeyInput: $("accessKeyInput"),
  secretKeyInput: $("secretKeyInput"),
  localTokenInput: $("localTokenInput"),
  vaultPassphraseField: $("vaultPassphraseField"),
  vaultPassphraseInput: $("vaultPassphraseInput"),
  configFeedback: $("configFeedback"),
  useLocalBtn: $("useLocalBtn"),
  lockVaultBtn: $("lockVaultBtn"),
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

let selectedQuality = "720";
let activePollAbort = null;
let activePreloadAbort = null;
let currentDoneJob = null;
let cachedShareFile = null;
let progressTimerId = null;
let toastTimerId = null;
let lastErrorState = null;
let uiState = "idle"; // idle | working | done | error

function getSelectedFormat() {
  const checked = document.querySelector('input[name="format"]:checked');
  return checked ? checked.value : "mp4";
}

function getSelectedStorageMode() {
  const checked = document.querySelector('input[name="storageMode"]:checked');
  return checked ? checked.value : "session";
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
  }, 2600);
}

function setError(msg) {
  els.errorBanner.textContent = msg || "";
  els.errorBanner.hidden = !msg;
}

function setShareHint(msg) {
  els.shareHint.textContent = msg || "";
  els.shareHint.hidden = !msg;
}

function showConfigFeedback(msg, ok) {
  els.configFeedback.textContent = msg;
  els.configFeedback.className = ok ? "config-feedback ok" : "config-feedback";
  els.configFeedback.hidden = !msg;
}

function showUnlockFeedback(msg, ok) {
  els.unlockFeedback.textContent = msg;
  els.unlockFeedback.className = ok ? "config-feedback ok" : "config-feedback";
  els.unlockFeedback.hidden = !msg;
}

function updateBadge() {
  els.openConfigBtn.classList.remove("is-aws", "is-local", "is-locked");
  if (hasLockedVault()) {
    els.statusText.textContent = t("header.status.locked");
    els.openConfigBtn.classList.add("is-locked");
    return;
  }
  const cfg = loadConfig();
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

function syncConfigModeFields() {
  const local = isLocalApiUrl(els.apiUrlInput.value);
  els.awsFields.hidden = local;
  els.localFields.hidden = !local;
}

function syncStorageModeFields() {
  const mode = getSelectedStorageMode();
  els.vaultPassphraseField.hidden = mode !== "vault";
}

function openConfigModal() {
  const cfg = loadConfig();
  const locked = hasLockedVault();

  els.unlockBox.hidden = !locked;
  els.unlockPassphraseInput.value = "";
  showUnlockFeedback("", false);

  els.lockVaultBtn.hidden = !isVaultUnlocked();

  els.apiUrlInput.value = (cfg && cfg.apiUrl) || "";
  els.regionInput.value = (cfg && cfg.region) || "";
  els.s3HostInput.value = (cfg && cfg.s3Host) || "";
  els.accessKeyInput.value = (cfg && cfg.accessKeyId) || "";
  els.secretKeyInput.value = (cfg && cfg.secretAccessKey) || "";
  els.localTokenInput.value = (cfg && cfg.localToken) || "";
  els.configCodeInput.value = "";
  els.vaultPassphraseInput.value = "";

  const desiredMode = getStorageMode();
  const radio = document.querySelector(`input[name="storageMode"][value="${desiredMode}"]`);
  if (radio) radio.checked = true;

  syncConfigModeFields();
  syncStorageModeFields();
  showConfigFeedback("", false);
  els.configModal.hidden = false;

  if (locked) {
    setTimeout(() => els.unlockPassphraseInput.focus(), 0);
  }
}

function closeConfigModal() {
  els.configModal.hidden = true;
}

function applyTranslations() {
  const lang = getCurrentLang();
  document.documentElement.lang = lang;
  document.title = t("meta.title");

  document.querySelectorAll("[data-i18n]").forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  });
  els.clearUrlBtn.setAttribute("aria-label", t("input.clear"));
  els.closeConfigBtn.setAttribute("aria-label", t("modal.close"));
  if (els.guideLink) {
    els.guideLink.href =
      lang === "pt-BR"
        ? "https://github.com/NikolasTrapp/OnlineVideoDownloader/blob/main/README.pt-BR.md#get-your-own-token"
        : "https://github.com/NikolasTrapp/OnlineVideoDownloader#get-your-own-token";
  }

  document.querySelectorAll(".lang-btn").forEach((btn) => {
    const active = btn.dataset.lang === lang;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", String(active));
  });

  const trimExpanded = els.trimToggleBtn.getAttribute("aria-expanded") === "true";
  els.trimToggleBtn.querySelector("span").textContent = trimExpanded
    ? t("trim.hide")
    : t("trim.toggle");

  updateBadge();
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

async function switchLanguage(lang) {
  await loadLocale(lang);
  applyTranslations();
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
    const parts = [];
    if (item.platform) parts.push(PLATFORM_NAMES[item.platform] || item.platform);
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

function cancelActivePreload() {
  if (activePreloadAbort) {
    activePreloadAbort.abort();
    activePreloadAbort = null;
  }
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
    showError(err.i18nKey ? { key: err.i18nKey } : err.message);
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
    renderHistory();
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
        els.shareBtnText.textContent = isIOS() ? t("cta.retryPhotos") : t("cta.retryVideo");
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

async function handleSubmit(event) {
  event.preventDefault();

  if (hasLockedVault()) {
    openConfigModal();
    showUnlockFeedback(t("errors.vaultLocked"), false);
    return;
  }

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
    trim = validateTrimRange(els.trimStartInput.value, els.trimEndInput.value);
  } catch (err) {
    showError(err.i18nKey ? { key: err.i18nKey } : err.message);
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
    const region = String(decoded.region || "").trim();
    const apiUrl = normalizeApiUrl(decoded.apiUrl, region);
    const s3Host = String(decoded.s3Host || "").trim();
    if (s3Host && !validateS3Host(s3Host, region)) {
      throw new Error("Invalid s3Host");
    }
    els.apiUrlInput.value = apiUrl;
    els.regionInput.value = region;
    els.s3HostInput.value = s3Host;
    els.accessKeyInput.value = String(decoded.accessKeyId || "").trim();
    els.secretKeyInput.value = String(decoded.secretAccessKey || "").trim();
    els.localTokenInput.value = String(decoded.localToken || "").trim();
    syncConfigModeFields();
    showConfigFeedback(t("modal.codeApplied"), true);
  } catch (err) {
    const msg = err && err.i18nKey ? t(err.i18nKey) : t("errors.invalidCode");
    showConfigFeedback(msg, false);
  }
}

async function handleUnlockSubmit(event) {
  event.preventDefault();
  const passphrase = els.unlockPassphraseInput.value;
  if (!passphrase) {
    showUnlockFeedback(t("errors.wrongPassphrase"), false);
    return;
  }
  try {
    await unlockVault(passphrase);
    updateBadge();
    closeConfigModal();
    showToast(t("toast.unlocked"));
  } catch (err) {
    showUnlockFeedback(err && err.i18nKey ? t(err.i18nKey) : t("errors.wrongPassphrase"), false);
  }
}

async function handleConfigSave(event) {
  event.preventDefault();
  try {
    const local = isLocalApiUrl(els.apiUrlInput.value);
    const region = local ? "" : els.regionInput.value.trim().toLowerCase();
    const s3Host = local ? "" : els.s3HostInput.value.trim().toLowerCase();

    if (!local && !validateRegion(region)) {
      showConfigFeedback(t("errors.invalidRegion"), false);
      return;
    }
    if (!local && s3Host && !validateS3Host(s3Host, region)) {
      showConfigFeedback(t("errors.invalidS3Host"), false);
      return;
    }

    const apiUrl = normalizeApiUrl(els.apiUrlInput.value, region);
    const cfg = local
      ? { apiUrl, localToken: els.localTokenInput.value.trim() }
      : {
          apiUrl,
          region,
          accessKeyId: els.accessKeyInput.value.trim(),
          secretAccessKey: els.secretKeyInput.value.trim(),
        };
    if (!local && s3Host) {
      cfg.s3Host = s3Host;
    }

    if (!isConfigReady(cfg)) {
      showConfigFeedback(
        local ? t("errors.missingLocalToken") : t("errors.missingFields"),
        false
      );
      return;
    }

    const storageMode = getSelectedStorageMode();
    if (storageMode === "vault") {
      const passphrase = els.vaultPassphraseInput.value;
      if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
        showConfigFeedback(t("errors.shortPassphrase", { min: MIN_PASSPHRASE_LENGTH }), false);
        return;
      }
      await saveEncryptedVault(cfg, passphrase);
    } else {
      saveSessionConfig(cfg);
    }

    updateBadge();
    closeConfigModal();
    showToast(t("toast.saved"));
  } catch (err) {
    const msg =
      err && err.i18nKey
        ? t(err.i18nKey, { min: MIN_PASSPHRASE_LENGTH })
        : err.message || t("errors.invalidConfig");
    showConfigFeedback(msg, false);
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
  btn.addEventListener("click", () => switchLanguage(btn.dataset.lang));
});

els.openConfigBtn.addEventListener("click", openConfigModal);
els.closeConfigBtn.addEventListener("click", closeConfigModal);
els.configModal.addEventListener("click", (e) => {
  if (e.target === els.configModal) closeConfigModal();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !els.configModal.hidden) closeConfigModal();
});

els.apiUrlInput.addEventListener("input", syncConfigModeFields);
document.querySelectorAll('input[name="storageMode"]').forEach((radio) => {
  radio.addEventListener("change", syncStorageModeFields);
});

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
  els.s3HostInput.value = "";
  els.accessKeyInput.value = "";
  els.secretKeyInput.value = "";
  syncConfigModeFields();
  showConfigFeedback(t("modal.localReady"), true);
  els.localTokenInput.focus();
});

els.lockVaultBtn.addEventListener("click", () => {
  lockVault();
  updateBadge();
  closeConfigModal();
  showToast(t("toast.locked"));
});

els.clearConfigBtn.addEventListener("click", () => {
  clearConfig();
  els.apiUrlInput.value = "";
  els.regionInput.value = "";
  els.s3HostInput.value = "";
  els.accessKeyInput.value = "";
  els.secretKeyInput.value = "";
  els.localTokenInput.value = "";
  els.configCodeInput.value = "";
  els.vaultPassphraseInput.value = "";
  els.unlockBox.hidden = true;
  els.lockVaultBtn.hidden = true;
  syncConfigModeFields();
  updateBadge();
  showConfigFeedback(t("modal.cleared"), true);
});

els.unlockForm.addEventListener("submit", handleUnlockSubmit);
els.configForm.addEventListener("submit", handleConfigSave);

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
  clearHistory();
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
initStorage();
const savedLang = (() => {
  try {
    return localStorage.getItem(LANG_KEY);
  } catch {
    return null;
  }
})();
switchLanguage(SUPPORTED_LANGS.includes(savedLang) ? savedLang : DEFAULT_LANG).then(() => {
  if (consumeMigratedLegacyFlag()) {
    showToast(t("toast.migratedLegacy"));
  }
  const sharedUrl = extractSharedUrlFromQuery(window.location.search);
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
