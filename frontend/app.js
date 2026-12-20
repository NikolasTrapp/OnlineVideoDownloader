(function () {
  "use strict";

  const STORAGE_KEY = "ovd_config_v1";
  const HISTORY_KEY = "ovd_history_v1";
  const THEME_KEY = "ovd_theme_v1";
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
  ]);

  const $ = (id) => document.getElementById(id);

  const els = {
    statusBadge: $("statusBadge"),
    statusText: $("statusText"),
    themeToggleBtn: $("themeToggleBtn"),
    openConfigBtn: $("openConfigBtn"),
    closeConfigBtn: $("closeConfigBtn"),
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
    pasteUrlBtn: $("pasteUrlBtn"),
    clearUrlBtn: $("clearUrlBtn"),
    platformPill: $("platformPill"),
    urlPreviewCard: $("urlPreviewCard"),
    previewThumb: $("previewThumb"),
    previewFallback: $("previewFallback"),
    previewType: $("previewType"),
    previewLabel: $("previewLabel"),
    previewHost: $("previewHost"),
    formatSegmented: $("formatSegmented"),
    qualityGroup: $("qualityGroup"),
    audioSpecBadge: $("audioSpecBadge"),
    submitBtn: $("submitBtn"),
    submitBtnText: $("submitBtnText"),
    resultArea: $("resultArea"),
    progressState: $("progressState"),
    progressTitle: $("progressTitle"),
    progressDetail: $("progressDetail"),
    elapsedTimer: $("elapsedTimer"),
    pipeQueue: $("pipeQueue"),
    pipeProcess: $("pipeProcess"),
    pipeReady: $("pipeReady"),
    pipeLine1: $("pipeLine1"),
    pipeLine2: $("pipeLine2"),
    errorState: $("errorState"),
    errorMessage: $("errorMessage"),
    doneState: $("doneState"),
    doneTitle: $("doneTitle"),
    doneMetaChips: $("doneMetaChips"),
    shareHint: $("shareHint"),
    shareBtn: $("shareBtn"),
    shareBtnText: $("shareBtnText"),
    downloadLink: $("downloadLink"),
    historySection: $("historySection"),
    historyList: $("historyList"),
    clearHistoryBtn: $("clearHistoryBtn"),
    fxCanvas: $("fxCanvas"),
    toast: $("toast"),
  };

  let selectedQuality = "720";
  let activePollAbort = null;
  let activePreloadAbort = null;
  let currentDoneJob = null;
  let cachedShareFile = null;
  let elapsedTimerId = null;
  let toastTimerId = null;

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

  function prefersReducedMotion() {
    return (
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  }

  function getShareLabel(job) {
    if (job && job.format === "mp3") {
      return "Compartilhar áudio";
    }
    return isIOS() ? "Salvar na Fototeca" : "Compartilhar vídeo";
  }

  function setShareHint(msg) {
    els.shareHint.textContent = msg || "";
    els.shareHint.hidden = !msg;
  }

  function showToast(msg) {
    if (toastTimerId) clearTimeout(toastTimerId);
    els.toast.textContent = msg;
    els.toast.hidden = false;
    toastTimerId = setTimeout(() => {
      els.toast.hidden = true;
    }, 2400);
  }

  // --- Theme ---
  function applyTheme(theme) {
    if (theme === "light" || theme === "dark") {
      document.documentElement.setAttribute("data-theme", theme);
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute("data-theme");
    const systemLight =
      window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: light)").matches;
    const isLightNow = current ? current === "light" : systemLight;
    const next = isLightNow ? "dark" : "light";
    localStorage.setItem(THEME_KEY, next);
    applyTheme(next);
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
    els.statusBadge.className = "badge";
    if (!isConfigReady(cfg)) {
      els.statusText.textContent = "Não configurado";
      els.statusBadge.classList.add("badge-unconfigured");
    } else if (isLocalMode(cfg)) {
      els.statusText.textContent = "Modo local";
      els.statusBadge.classList.add("badge-local");
    } else {
      els.statusText.textContent = "Conectado · AWS";
      els.statusBadge.classList.add("badge-aws");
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
      throw new Error("A API URL precisa começar com https:// ou http://.");
    }
    return trimmed;
  }

  function validateMediaUrl(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) {
      throw new Error("Cole um link do YouTube ou Instagram.");
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error("Link inválido. Verifique se copiou o endereço completo.");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("Apenas links http/https são suportados.");
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!ALLOWED_HOSTNAMES.has(hostname)) {
      throw new Error("Apenas links do YouTube e Instagram são suportados.");
    }
    if (!parsed.pathname || parsed.pathname === "/") {
      throw new Error("Informe o link direto de um vídeo, short ou reel.");
    }
    return trimmed;
  }

  function validateDownloadUrl(rawUrl, cfg) {
    let parsed;
    try {
      parsed = new URL(String(rawUrl || ""));
    } catch {
      throw new Error("Link de download inválido retornado pelo servidor.");
    }

    const hostname = parsed.hostname.toLowerCase();
    if (isLocalMode(cfg)) {
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        (hostname === "localhost" || hostname === "127.0.0.1")
      ) {
        return parsed.toString();
      }
      throw new Error("Link de download inválido no modo local.");
    }

    if (parsed.protocol === "https:" && hostname.endsWith(".amazonaws.com")) {
      return parsed.toString();
    }
    throw new Error("Link de download não confiável bloqueado por segurança.");
  }

  // --- Instant URL Preview ---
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
      let subtype = "YouTube · Vídeo";
      const parts = parsed.pathname.split("/").filter(Boolean);

      if (host.includes("youtu.be") && parts[0]) {
        videoId = parts[0];
      } else if (parsed.searchParams.get("v")) {
        videoId = parsed.searchParams.get("v");
      } else if (parts[0] === "shorts" && parts[1]) {
        videoId = parts[1];
        subtype = "YouTube · Shorts";
      } else if (parts[0] === "embed" && parts[1]) {
        videoId = parts[1];
      } else if (parts[0] === "live" && parts[1]) {
        videoId = parts[1];
        subtype = "YouTube · Live";
      }

      if (host === "music.youtube.com") {
        subtype = "YouTube · Music";
      }

      const validId = videoId && YT_ID_RE.test(videoId) ? videoId : null;
      return {
        platform: "youtube",
        pill: host === "music.youtube.com" ? "YouTube Music" : "YouTube",
        subtype,
        label: validId ? `ID: ${validId}` : "Link pronto para processar",
        host,
        thumbUrl: validId ? `https://i.ytimg.com/vi/${validId}/hqdefault.jpg` : null,
        videoId: validId,
      };
    }

    if (host.includes("instagram.com")) {
      const parts = parsed.pathname.split("/").filter(Boolean);
      let subtype = "Instagram · Mídia";
      let code = null;
      if ((parts[0] === "reel" || parts[0] === "reels") && parts[1]) {
        subtype = "Instagram · Reel";
        code = parts[1];
      } else if (parts[0] === "p" && parts[1]) {
        subtype = "Instagram · Post";
        code = parts[1];
      } else if (parts[0] === "stories" && parts[1]) {
        subtype = "Instagram · Story";
        code = parts[1];
      }
      return {
        platform: "instagram",
        pill: "Instagram",
        subtype,
        label: code ? `Código: ${code}` : "Link pronto para processar",
        host,
        thumbUrl: null,
        videoId: code,
      };
    }

    return null;
  }

  function updatePreview() {
    const raw = els.urlInput.value;
    els.clearUrlBtn.hidden = !raw;
    const preview = parseMediaPreview(raw);

    if (!preview) {
      document.body.dataset.platform = "default";
      els.platformPill.hidden = true;
      els.urlPreviewCard.hidden = true;
      els.previewThumb.hidden = true;
      return;
    }

    document.body.dataset.platform = preview.platform;
    els.platformPill.textContent = preview.pill;
    els.platformPill.hidden = false;
    els.previewType.textContent = preview.subtype;
    els.previewLabel.textContent = preview.label;
    els.previewHost.textContent = preview.host;

    if (preview.thumbUrl) {
      els.previewThumb.src = preview.thumbUrl;
      els.previewThumb.hidden = false;
      els.previewFallback.hidden = true;
    } else {
      els.previewThumb.removeAttribute("src");
      els.previewThumb.hidden = true;
      els.previewFallback.hidden = false;
    }

    els.urlPreviewCard.hidden = false;
  }

  // --- Formatting Helpers ---
  function formatBytes(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
      return "";
    }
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
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
      return "";
    }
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
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  // --- Live Pipeline & Timer ---
  function startElapsedTimer(startMs) {
    stopElapsedTimer();
    els.elapsedTimer.textContent = "00:00";
    elapsedTimerId = setInterval(() => {
      els.elapsedTimer.textContent = formatElapsed(Date.now() - startMs);
    }, 1000);
  }

  function stopElapsedTimer() {
    if (elapsedTimerId) {
      clearInterval(elapsedTimerId);
      elapsedTimerId = null;
    }
  }

  function setPipelineStage(stage) {
    const steps = [els.pipeQueue, els.pipeProcess, els.pipeReady];
    steps.forEach((s) => s.classList.remove("is-active", "is-done"));
    els.pipeLine1.classList.remove("is-filled");
    els.pipeLine2.classList.remove("is-filled");

    if (stage === "queued") {
      els.pipeQueue.classList.add("is-active");
    } else if (stage === "downloading") {
      els.pipeQueue.classList.add("is-done");
      els.pipeLine1.classList.add("is-filled");
      els.pipeProcess.classList.add("is-active");
    } else if (stage === "done") {
      els.pipeQueue.classList.add("is-done");
      els.pipeLine1.classList.add("is-filled");
      els.pipeProcess.classList.add("is-done");
      els.pipeLine2.classList.add("is-filled");
      els.pipeReady.classList.add("is-done");
    }
  }

  // --- Subtle Celebration Particles ---
  function launchCelebration() {
    if (prefersReducedMotion()) return;
    const canvas = els.fxCanvas;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = window.innerWidth;
    const height = window.innerHeight;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const originX = width / 2;
    const originY = Math.min(height * 0.56, 460);
    const colors = ["#22d38a", "#5b8cff", "#8b5cf6", "#ff7849", "#f5be4f"];
    const particles = [];

    for (let i = 0; i < 36; i += 1) {
      const angle = (Math.PI * 2 * i) / 36 + (Math.random() - 0.5) * 0.35;
      const speed = 2.6 + Math.random() * 4.8;
      particles.push({
        x: originX,
        y: originY,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 2.2,
        size: 3 + Math.random() * 4,
        color: colors[i % colors.length],
        alpha: 1,
        gravity: 0.14,
      });
    }

    const start = performance.now();
    function frame(now) {
      const elapsed = now - start;
      ctx.clearRect(0, 0, width, height);
      let alive = false;

      for (const p of particles) {
        p.x += p.vx;
        p.y += p.vy;
        p.vy += p.gravity;
        p.vx *= 0.98;
        p.alpha = Math.max(0, 1 - elapsed / 1200);
        if (p.alpha > 0.02) {
          alive = true;
          ctx.globalAlpha = p.alpha;
          ctx.fillStyle = p.color;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;

      if (alive && elapsed < 1250) {
        requestAnimationFrame(frame);
      } else {
        ctx.clearRect(0, 0, width, height);
      }
    }

    requestAnimationFrame(frame);
  }

  // --- History (localStorage, metadata only) ---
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
    const items = loadHistory().filter((item) => item.url !== entry.url || item.format !== entry.format);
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
      badge.className = "history-badge";
      badge.textContent = String(item.format || "mp4").toUpperCase();

      const copy = document.createElement("div");
      copy.className = "history-copy";

      const title = document.createElement("span");
      title.className = "history-title";
      title.textContent = item.title || item.url || "Mídia";

      const meta = document.createElement("span");
      meta.className = "history-meta";
      const parts = [];
      if (item.platform) parts.push(item.platform === "instagram" ? "Instagram" : "YouTube");
      if (item.format === "mp4" && item.quality) {
        parts.push(item.quality === "best" ? "Melhor" : `${item.quality}p`);
      }
      const sizeStr = formatBytes(item.filesize);
      if (sizeStr) parts.push(sizeStr);
      meta.textContent = parts.join(" · ");

      copy.appendChild(title);
      copy.appendChild(meta);

      const reuseBtn = document.createElement("button");
      reuseBtn.type = "button";
      reuseBtn.className = "btn-chip-inline";
      reuseBtn.textContent = "Usar";
      reuseBtn.addEventListener("click", () => {
        els.urlInput.value = item.url || "";
        const targetFmt = item.format === "mp3" ? "mp3" : "mp4";
        const radio = document.querySelector(`input[name="format"][value="${targetFmt}"]`);
        if (radio) {
          radio.checked = true;
          syncFormatUI();
        }
        if (targetFmt === "mp4" && item.quality) {
          setQuality(item.quality);
        }
        updatePreview();
        window.scrollTo({ top: 0, behavior: "smooth" });
        showToast("Link carregado no formulário");
      });

      row.appendChild(badge);
      row.appendChild(copy);
      row.appendChild(reuseBtn);
      els.historyList.appendChild(row);
    }

    els.historySection.hidden = false;
  }

  // --- Format & Quality UI ---
  function syncFormatUI() {
    const selected = document.querySelector('input[name="format"]:checked').value;
    els.formatSegmented.dataset.active = selected;
    const isMp4 = selected === "mp4";
    els.qualityGroup.hidden = !isMp4;
    els.audioSpecBadge.hidden = isMp4;
    els.submitBtnText.textContent = isMp4 ? "Baixar vídeo" : "Extrair MP3";
  }

  function setQuality(q) {
    selectedQuality = ["best", "1080", "720", "480"].includes(q) ? q : "720";
    document.querySelectorAll(".quality-chip").forEach((chip) => {
      const active = chip.dataset.quality === selectedQuality;
      chip.classList.toggle("is-active", active);
      chip.setAttribute("aria-pressed", String(active));
    });
  }

  // --- Share / Preload Helpers ---
  function cancelActivePreload() {
    if (activePreloadAbort) {
      activePreloadAbort.abort();
      activePreloadAbort = null;
    }
  }

  async function fetchShareFile(job, signal) {
    const resp = await fetch(job.downloadUrl, { signal });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const blob = await resp.blob();
    const filename =
      job.filename || (job.format === "mp3" ? "audio.mp3" : "video.mp4");
    const mime = job.format === "mp3" ? "audio/mpeg" : "video/mp4";
    const file = new File([blob], filename, { type: mime });

    if (!navigator.canShare({ files: [file] })) {
      throw new Error("UNSUPPORTED_SHARE");
    }
    return file;
  }

  // --- Result States ---
  function showProgress(title, detail, stage) {
    document.body.dataset.state = "working";
    els.resultArea.hidden = false;
    els.progressState.hidden = false;
    els.errorState.hidden = true;
    els.doneState.hidden = true;
    els.progressTitle.textContent = title;
    els.progressDetail.textContent = detail || "";
    if (stage) setPipelineStage(stage);
  }

  function showError(message) {
    stopElapsedTimer();
    document.body.dataset.state = "error";
    els.resultArea.hidden = false;
    els.progressState.hidden = true;
    els.errorState.hidden = false;
    els.doneState.hidden = true;
    els.errorMessage.textContent = message;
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
  }

  function showDone(job, cfg, sourceUrl, selectedFmt, chosenQuality) {
    let safeDownloadUrl;
    try {
      safeDownloadUrl = validateDownloadUrl(job.downloadUrl, cfg || loadConfig());
    } catch (err) {
      showError(err.message);
      return;
    }

    stopElapsedTimer();
    setPipelineStage("done");
    document.body.dataset.state = "done";

    const safeJob = { ...job, downloadUrl: safeDownloadUrl };

    els.resultArea.hidden = false;
    els.progressState.hidden = true;
    els.errorState.hidden = true;
    els.doneState.hidden = false;

    cancelActivePreload();
    currentDoneJob = safeJob;
    cachedShareFile = null;
    setShareHint("");

    els.doneTitle.textContent = safeJob.title || safeJob.filename || "Arquivo pronto";
    renderMetaChips(safeJob);

    els.downloadLink.href = safeJob.downloadUrl;
    els.downloadLink.setAttribute("download", safeJob.filename || "download");

    if (sourceUrl) {
      const preview = parseMediaPreview(sourceUrl);
      pushHistory({
        url: sourceUrl,
        title: safeJob.title || safeJob.filename || "Mídia",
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
          safeJob.format === "mp3"
            ? "Preparando áudio…"
            : "Preparando para Fototeca…";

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
              setShareHint(
                "Este navegador não permite compartilhar este arquivo. Use 'Salvar arquivo'."
              );
              return;
            }
            els.shareBtnText.textContent = getShareLabel(safeJob);
            els.shareBtn.disabled = false;
            setShareHint(
              "Não foi possível pré-carregar automaticamente. Toque no botão para tentar novamente ou use 'Salvar arquivo'."
            );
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
        setShareHint(
          "Arquivo acima de 150 MB: use 'Salvar arquivo' e compartilhe pelo app Arquivos."
        );
      }
    }

    launchCelebration();

    // On iOS, skip auto-download so Safari's native popup doesn't block 'Salvar na Fototeca'.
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
    if (!currentDoneJob || !currentDoneJob.downloadUrl) {
      return;
    }

    const job = currentDoneJob;
    const defaultLabel = getShareLabel(job);
    els.shareBtn.disabled = true;
    setShareHint("");

    try {
      let file = cachedShareFile;
      if (!file) {
        els.shareBtnText.textContent = "Preparando arquivo…";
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
          els.shareBtnText.textContent = "Toque novamente para compartilhar";
        } else {
          els.shareBtnText.textContent = isIOS()
            ? "Toque novamente para salvar na Fototeca"
            : "Toque novamente para compartilhar vídeo";
        }
        setShareHint(
          "Arquivo carregado! Toque mais uma vez para abrir o menu de compartilhamento."
        );
        return;
      }
      if (err && err.message === "UNSUPPORTED_SHARE") {
        els.shareBtn.hidden = true;
        setShareHint(
          "Este navegador não permite compartilhar este arquivo. Use 'Salvar arquivo'."
        );
        return;
      }
      els.shareBtnText.textContent = defaultLabel;
      setShareHint(
        "Não foi possível preparar o compartilhamento (verifique o CORS do S3 com 'make tf-apply') ou use 'Salvar arquivo'."
      );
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
      throw new Error(
        "Acesso negado (403). Verifique suas credenciais AWS em 'Configurar'."
      );
    }
    if (response.status === 429) {
      throw new Error(
        "Muitas requisições em pouco tempo (429). Aguarde alguns segundos e tente novamente."
      );
    }

    let payload = {};
    try {
      payload = await response.json();
    } catch {
      payload = {};
    }

    if (!response.ok) {
      throw new Error(payload.error || `Erro na API (${response.status}).`);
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
      showConfigFeedback(
        "Configure sua conexão AWS (ou modo local) para começar.",
        false
      );
      return;
    }

    let url;
    try {
      url = validateMediaUrl(els.urlInput.value);
    } catch (err) {
      showError(err.message);
      return;
    }

    const format = document.querySelector('input[name="format"]:checked').value;
    const quality = format === "mp4" ? selectedQuality : "best";

    if (activePollAbort) {
      activePollAbort.abort();
    }
    const controller = new AbortController();
    activePollAbort = controller;

    cancelActivePreload();
    currentDoneJob = null;
    cachedShareFile = null;
    setShareHint("");
    els.submitBtn.disabled = true;

    const startedAt = Date.now();
    startElapsedTimer(startedAt);
    showProgress(
      "Enviando solicitação…",
      "Aguardando servidor iniciar o processamento.",
      "queued"
    );

    try {
      const created = await apiFetch(cfg, "/jobs", {
        method: "POST",
        body: { url, format, quality },
        signal: controller.signal,
      });

      const jobId = created.jobId;
      if (!jobId) {
        throw new Error("Resposta inválida do servidor.");
      }

      while (Date.now() - startedAt < MAX_POLL_TIME_MS) {
        await sleep(POLL_INTERVAL_MS, controller.signal);

        const job = await apiFetch(cfg, `/jobs/${encodeURIComponent(jobId)}`, {
          method: "GET",
          signal: controller.signal,
        });

        if (job.status === "queued") {
          showProgress(
            "Na fila…",
            "Preparando ambiente para baixar.",
            "queued"
          );
        } else if (job.status === "downloading") {
          showProgress(
            "Baixando e convertendo…",
            format === "mp3"
              ? "Extraindo áudio em MP3 (192 kbps)."
              : "Processando vídeo em MP4 (H.264 + AAC).",
            "downloading"
          );
        } else if (job.status === "done") {
          showDone(job, cfg, url, format, quality);
          return;
        } else if (job.status === "error") {
          throw new Error(job.error || "Falha ao processar o vídeo.");
        }
      }

      throw new Error("Tempo limite excedido aguardando o processamento.");
    } catch (err) {
      if (err && err.name === "AbortError") {
        return;
      }
      showError(err && err.message ? err.message : "Erro inesperado.");
    } finally {
      if (activePollAbort === controller) {
        stopElapsedTimer();
        activePollAbort = null;
        els.submitBtn.disabled = false;
      }
    }
  }

  function applyBase64Config() {
    const raw = els.configCodeInput.value.trim();
    if (!raw) {
      showConfigFeedback("Cole o código base64 primeiro.", false);
      return;
    }
    try {
      const decoded = JSON.parse(atob(raw));
      els.apiUrlInput.value = normalizeApiUrl(decoded.apiUrl);
      els.regionInput.value = String(decoded.region || "").trim();
      els.accessKeyInput.value = String(decoded.accessKeyId || "").trim();
      els.secretKeyInput.value = String(decoded.secretAccessKey || "").trim();
      showConfigFeedback("Código aplicado! Clique em 'Salvar' para gravar.", true);
    } catch {
      showConfigFeedback("Código de configuração inválido.", false);
    }
  }

  async function pasteInto(inputEl, onDone) {
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
      showToast("Use Ctrl/Cmd + V para colar.");
      inputEl.focus();
      return;
    }
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        showToast("Área de transferência vazia.");
        return;
      }
      inputEl.value = text;
      if (typeof onDone === "function") onDone();
      showToast("Colado da área de transferência");
    } catch {
      showToast("Permissão negada — use Ctrl/Cmd + V.");
      inputEl.focus();
    }
  }

  // --- Wire Events ---
  els.themeToggleBtn.addEventListener("click", toggleTheme);
  els.openConfigBtn.addEventListener("click", openConfigModal);
  els.closeConfigBtn.addEventListener("click", closeConfigModal);
  els.configModal.addEventListener("click", (e) => {
    if (e.target === els.configModal) closeConfigModal();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !els.configModal.hidden) {
      closeConfigModal();
    }
  });

  els.pasteUrlBtn.addEventListener("click", () => pasteInto(els.urlInput, updatePreview));
  els.pasteCodeBtn.addEventListener("click", () => pasteInto(els.configCodeInput));
  els.applyCodeBtn.addEventListener("click", applyBase64Config);

  els.useLocalBtn.addEventListener("click", () => {
    els.apiUrlInput.value = "http://localhost:8080";
    els.regionInput.value = "";
    els.accessKeyInput.value = "";
    els.secretKeyInput.value = "";
    saveConfig({ apiUrl: "http://localhost:8080" });
    showConfigFeedback("Modo local salvo (http://localhost:8080).", true);
    setTimeout(closeConfigModal, 350);
  });

  els.clearConfigBtn.addEventListener("click", () => {
    clearConfig();
    els.apiUrlInput.value = "";
    els.regionInput.value = "";
    els.accessKeyInput.value = "";
    els.secretKeyInput.value = "";
    els.configCodeInput.value = "";
    showConfigFeedback("Credenciais removidas deste navegador.", true);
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
        showConfigFeedback(
          "Preencha API URL, Região, Access Key ID e Secret Access Key.",
          false
        );
        return;
      }
      saveConfig(cfg);
      closeConfigModal();
      showToast("Conexão salva neste navegador");
    } catch (err) {
      showConfigFeedback(err.message || "Configuração inválida.", false);
    }
  });

  document.querySelectorAll('input[name="format"]').forEach((radio) => {
    radio.addEventListener("change", syncFormatUI);
  });

  document.querySelectorAll(".quality-chip").forEach((chip) => {
    chip.addEventListener("click", () => setQuality(chip.dataset.quality));
  });

  els.urlInput.addEventListener("input", updatePreview);
  els.urlInput.addEventListener("paste", () => setTimeout(updatePreview, 0));

  els.clearUrlBtn.addEventListener("click", () => {
    els.urlInput.value = "";
    updatePreview();
    els.urlInput.focus();
  });

  els.clearHistoryBtn.addEventListener("click", () => {
    localStorage.removeItem(HISTORY_KEY);
    renderHistory();
    showToast("Histórico limpo");
  });

  els.downloadForm.addEventListener("submit", handleSubmit);
  els.shareBtn.addEventListener("click", handleShareClick);

  // Subtle cursor spotlight on fine-pointer desktops
  if (
    window.matchMedia &&
    window.matchMedia("(hover: hover) and (pointer: fine)").matches &&
    !prefersReducedMotion()
  ) {
    let rafId = null;
    document.addEventListener(
      "pointermove",
      (e) => {
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
          document.documentElement.style.setProperty("--mx", `${e.clientX}px`);
          document.documentElement.style.setProperty("--my", `${e.clientY}px`);
          rafId = null;
        });
      },
      { passive: true }
    );
  }

  // Global thumbnail error fallback
  els.previewThumb.addEventListener("error", () => {
    els.previewThumb.hidden = true;
    els.previewFallback.hidden = false;
  });

  // Init
  applyTheme(localStorage.getItem(THEME_KEY));
  updateBadge(loadConfig());
  syncFormatUI();
  setQuality("720");
  renderHistory();
})();
