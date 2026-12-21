import { t, translateBackendError } from "./i18n.js";
import { isLocalMode } from "./validation.js";

export async function apiFetch(cfg, path, options = {}) {
  const method = (options.method || "GET").toUpperCase();
  const fullUrl = `${cfg.apiUrl}${path}`;
  const body = options.body != null ? JSON.stringify(options.body) : undefined;
  let headers = {};

  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }

  if (isLocalMode(cfg)) {
    if (cfg.localToken) {
      headers["x-local-token"] = String(cfg.localToken).trim();
    }
  } else {
    const signed = await globalThis.SigV4.signRequest({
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

  if (response.status === 401) {
    const err = new Error(t("errors.unauthorizedLocal"));
    err.i18nKey = "errors.unauthorizedLocal";
    throw err;
  }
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
    err.payload =
      payload && payload.errorCode
        ? payload
        : { error: payload.error || t("errors.apiStatus", { status: response.status }) };
    throw err;
  }
  return payload;
}

export function sleep(ms, signal) {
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
