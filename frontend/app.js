(function () {
  "use strict";

  const STORAGE_KEY = "ovd_config_v1";
  const POLL_INTERVAL_MS = 2000;
  const MAX_POLL_TIME_MS = 6 * 60 * 1000;
  const MAX_SHARE_FILE_BYTES = 150 * 1024 * 1024;
  const MAX_PRELOAD_SHARE_BYTES = 100 * 1024 * 1024;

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
    openConfigBtn: $("openConfigBtn"),
    closeConfigBtn: $("closeConfigBtn"),
    configModal: $("configModal"),
    configCodeInput: $("configCodeInput"),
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
    qualityGroup: $("qualityGroup"),
    qualitySelect: $("qualitySelect"),
    submitBtn: $("submitBtn"),
    resultArea: $("resultArea"),
    progressState: $("progressState"),
    progressTitle: $("progressTitle"),
    progressDetail: $("progressDetail"),
    errorState: $("errorState"),
    errorMessage: $("errorMessage"),
    doneState: $("doneState"),
    doneTitle: $("doneTitle"),
    doneMeta: $("doneMeta"),
    shareHint: $("shareHint"),
    shareBtn: $("shareBtn"),
    downloadLink: $("downloadLink"),
  };

  let activePollAbort = null;
  let activePreloadAbort = null;
  let currentDoneJob = null;
  let cachedShareFile = null;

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

  function getShareLabel(job) {
    if (job && job.format === "mp3") {
      return "Compartilhar áudio";
    }
    return isIOS() ? "Salvar na Fototeca" : "Compartilhar vídeo";
  }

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

  function setShareHint(msg) {
    els.shareHint.textContent = msg || "";
    els.shareHint.hidden = !msg;
  }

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
      els.statusBadge.textContent = "Não configurado";
      els.statusBadge.classList.add("badge-unconfigured");
    } else if (isLocalMode(cfg)) {
      els.statusBadge.textContent = "Modo local";
      els.statusBadge.classList.add("badge-local");
    } else {
      els.statusBadge.textContent = "Conectado (AWS)";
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

  function showProgress(title, detail) {
    els.resultArea.hidden = false;
    els.progressState.hidden = false;
    els.errorState.hidden = true;
    els.doneState.hidden = true;
    els.progressTitle.textContent = title;
    els.progressDetail.textContent = detail || "";
  }

  function showError(message) {
    els.resultArea.hidden = false;
    els.progressState.hidden = true;
    els.errorState.hidden = false;
    els.doneState.hidden = true;
    els.errorMessage.textContent = message;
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

  function showDone(job, cfg) {
    let safeDownloadUrl;
    try {
      safeDownloadUrl = validateDownloadUrl(job.downloadUrl, cfg || loadConfig());
    } catch (err) {
      showError(err.message);
      return;
    }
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
    const metaParts = [];
    if (safeJob.format) metaParts.push(safeJob.format.toUpperCase());
    const sizeStr = formatBytes(safeJob.filesize);
    if (sizeStr) metaParts.push(sizeStr);
    const durStr = formatDuration(safeJob.duration);
    if (durStr) metaParts.push(durStr);
    els.doneMeta.textContent = metaParts.join(" · ");

    els.downloadLink.href = safeJob.downloadUrl;
    els.downloadLink.setAttribute("download", safeJob.filename || "download");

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
        els.shareBtn.textContent =
          safeJob.format === "mp3"
            ? "Preparando áudio…"
            : "Preparando para Fototeca…";

        fetchShareFile(safeJob, controller.signal)
          .then((file) => {
            if (currentDoneJob !== safeJob || controller.signal.aborted) return;
            cachedShareFile = file;
            els.shareBtn.textContent = getShareLabel(safeJob);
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
            els.shareBtn.textContent = getShareLabel(safeJob);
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
        els.shareBtn.textContent = getShareLabel(safeJob);
      }
    } else {
      els.shareBtn.hidden = true;
      if (supportsFileShare() && tooLargeForShare) {
        setShareHint(
          "Arquivo acima de 150 MB: use 'Salvar arquivo' e compartilhe pelo app Arquivos."
        );
      }
    }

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
        els.shareBtn.textContent = "Preparando arquivo…";
        file = await fetchShareFile(job);
        cachedShareFile = file;
      }

      els.shareBtn.textContent = defaultLabel;
      await navigator.share({
        files: [file],
        title: job.title || file.name,
      });
    } catch (err) {
      if (err && err.name === "AbortError") {
        // User dismissed the share sheet.
        els.shareBtn.textContent = defaultLabel;
        return;
      }
      if (err && err.name === "NotAllowedError" && cachedShareFile) {
        // Safari expired the user gesture while downloading; second tap shares instantly.
        if (job.format === "mp3") {
          els.shareBtn.textContent = "Toque novamente para compartilhar";
        } else {
          els.shareBtn.textContent = isIOS()
            ? "Toque novamente para salvar na Fototeca"
            : "Toque novamente para compartilhar vídeo";
        }
        setShareHint("Arquivo carregado! Toque mais uma vez para abrir o menu de compartilhamento.");
        return;
      }
      if (err && err.message === "UNSUPPORTED_SHARE") {
        els.shareBtn.hidden = true;
        setShareHint(
          "Este navegador não permite compartilhar este arquivo. Use 'Salvar arquivo'."
        );
        return;
      }
      els.shareBtn.textContent = defaultLabel;
      setShareHint(
        "Não foi possível preparar o compartilhamento (verifique o CORS do S3 com 'make tf-apply') ou use 'Salvar arquivo'."
      );
    } finally {
      els.shareBtn.disabled = false;
    }
  }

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
      showConfigFeedback("Configure sua conexão AWS (ou modo local) para começar.", false);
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
    const quality = format === "mp4" ? els.qualitySelect.value : "best";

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
    showProgress("Enviando solicitação…", "Aguardando servidor iniciar o download.");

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

      const startedAt = Date.now();
      while (Date.now() - startedAt < MAX_POLL_TIME_MS) {
        await sleep(POLL_INTERVAL_MS, controller.signal);

        const job = await apiFetch(cfg, `/jobs/${encodeURIComponent(jobId)}`, {
          method: "GET",
          signal: controller.signal,
        });

        if (job.status === "queued") {
          showProgress("Na fila…", "Preparando ambiente para baixar.");
        } else if (job.status === "downloading") {
          showProgress(
            "Baixando e convertendo…",
            format === "mp3"
              ? "Extraindo áudio em MP3."
              : "Processando vídeo em MP4 (pode levar alguns segundos)."
          );
        } else if (job.status === "done") {
          showDone(job, cfg);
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

  // Wire events
  els.openConfigBtn.addEventListener("click", openConfigModal);
  els.closeConfigBtn.addEventListener("click", closeConfigModal);
  els.configModal.addEventListener("click", (e) => {
    if (e.target === els.configModal) closeConfigModal();
  });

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
    } catch (err) {
      showConfigFeedback(err.message || "Configuração inválida.", false);
    }
  });

  document.querySelectorAll('input[name="format"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      els.qualityGroup.hidden = radio.value !== "mp4";
    });
  });

  els.urlInput.addEventListener("input", () => {
    els.clearUrlBtn.hidden = !els.urlInput.value;
  });

  els.clearUrlBtn.addEventListener("click", () => {
    els.urlInput.value = "";
    els.clearUrlBtn.hidden = true;
    els.urlInput.focus();
  });

  els.downloadForm.addEventListener("submit", handleSubmit);
  els.shareBtn.addEventListener("click", handleShareClick);

  // Initialize state on load
  updateBadge(loadConfig());
})();
