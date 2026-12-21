import { ALLOWED_HOSTNAMES, YT_ID_RE } from "./constants.js";

const REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;
const EXECUTE_API_RE = /^[a-z0-9-]+\.execute-api\.([a-z0-9-]+)\.amazonaws\.com$/;
const S3_REGIONAL_HOST_RE = /^([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])\.s3\.([a-z0-9-]+)\.amazonaws\.com$/;

export function keyedError(i18nKey, message) {
  const err = new Error(message || i18nKey);
  err.i18nKey = i18nKey;
  return err;
}

export function isLocalMode(cfg) {
  if (!cfg || !cfg.apiUrl) return false;
  try {
    const parsed = new URL(cfg.apiUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

export function isLocalApiUrl(raw) {
  try {
    const parsed = new URL(String(raw || "").trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

export function validateRegion(region) {
  const clean = String(region || "").trim().toLowerCase();
  return REGION_RE.test(clean);
}

export function validateS3Host(s3Host, region) {
  const clean = String(s3Host || "").trim().toLowerCase().replace(/\.$/, "");
  const match = S3_REGIONAL_HOST_RE.exec(clean);
  if (!match) return false;
  if (clean.includes("..")) return false;
  if (region) {
    return match[2] === String(region).trim().toLowerCase();
  }
  return validateRegion(match[2]);
}

export function normalizeApiUrl(raw, expectedRegion) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw keyedError("errors.invalidApiHost", "Invalid API URL.");
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw keyedError("errors.invalidApiHost", "Invalid API URL.");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw keyedError("errors.apiProtocol", "API URL must start with https:// or http://.");
  }
  if (parsed.username || parsed.password) {
    throw keyedError("errors.invalidApiHost", "API URL cannot contain credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw keyedError("errors.invalidApiHost", "API URL cannot contain query parameters or hash.");
  }
  if (parsed.pathname && parsed.pathname !== "/") {
    throw keyedError("errors.invalidApiHost", "API URL must be a bare origin.");
  }

  const hostname = parsed.hostname.toLowerCase();
  if (hostname === "localhost" || hostname === "127.0.0.1") {
    return parsed.origin;
  }

  if (parsed.protocol !== "https:") {
    throw keyedError("errors.invalidApiHost", "AWS API URL must use https://.");
  }
  if (parsed.port) {
    throw keyedError("errors.invalidApiHost", "AWS API URL cannot specify a custom port.");
  }

  const match = EXECUTE_API_RE.exec(hostname);
  if (!match) {
    throw keyedError(
      "errors.invalidApiHost",
      "API URL must be an AWS API Gateway (*.execute-api.<region>.amazonaws.com) or localhost."
    );
  }

  const urlRegion = match[1].toLowerCase();
  const cleanExpectedRegion = String(expectedRegion || "").trim().toLowerCase();
  if (cleanExpectedRegion && urlRegion !== cleanExpectedRegion) {
    throw keyedError(
      "errors.regionMismatch",
      "API URL region does not match the configured AWS region."
    );
  }

  return parsed.origin;
}

export function isConfigReady(cfg) {
  if (!cfg || !cfg.apiUrl) return false;
  try {
    normalizeApiUrl(cfg.apiUrl, isLocalMode(cfg) ? "" : cfg.region);
  } catch {
    return false;
  }
  if (isLocalMode(cfg)) {
    return Boolean(String(cfg.localToken || "").trim());
  }
  if (!validateRegion(cfg.region) || !cfg.accessKeyId || !cfg.secretAccessKey) {
    return false;
  }
  if (cfg.s3Host && !validateS3Host(cfg.s3Host, cfg.region)) {
    return false;
  }
  return true;
}

export function validateMediaUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) {
    throw keyedError("errors.emptyUrl", "Paste a link from a supported platform.");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw keyedError("errors.invalidUrl", "Invalid link.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw keyedError("errors.scheme", "Only http/https links are supported.");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_HOSTNAMES.has(hostname)) {
    throw keyedError("errors.unsupportedHost", "Unsupported platform.");
  }
  if (!parsed.pathname || parsed.pathname === "/") {
    throw keyedError("errors.missingPath", "Missing media path.");
  }
  return trimmed;
}

export function validateDownloadUrl(rawUrl, cfg) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ""));
  } catch {
    throw keyedError("errors.badDownloadUrl", "Invalid download URL.");
  }

  if (parsed.username || parsed.password) {
    throw keyedError("errors.untrustedDownloadUrl", "Untrusted download URL.");
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (isLocalMode(cfg)) {
    let apiOrigin;
    try {
      apiOrigin = new URL(cfg.apiUrl).origin;
    } catch {
      throw keyedError("errors.badLocalDownloadUrl", "Invalid local download URL.");
    }
    if (parsed.origin === apiOrigin && parsed.pathname.startsWith("/files/")) {
      return parsed.toString();
    }
    throw keyedError("errors.badLocalDownloadUrl", "Invalid local download URL.");
  }

  if (parsed.protocol !== "https:" || parsed.port) {
    throw keyedError("errors.untrustedDownloadUrl", "Untrusted download URL.");
  }

  if (cfg && cfg.s3Host) {
    const expectedHost = String(cfg.s3Host).trim().toLowerCase().replace(/\.$/, "");
    if (validateS3Host(expectedHost, cfg.region) && hostname === expectedHost) {
      return parsed.toString();
    }
    throw keyedError("errors.untrustedDownloadUrl", "Untrusted download URL.");
  }

  // Legacy config fallback without s3Host: still require regional S3 bucket format
  // in the configured AWS region (never arbitrary AWS services or other regions).
  if (cfg && cfg.region && validateS3Host(hostname, cfg.region)) {
    return parsed.toString();
  }

  throw keyedError("errors.untrustedDownloadUrl", "Untrusted download URL.");
}

export function parseMediaPreview(raw) {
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
    return { platform: "instagram", monogram: "IG", artClass: "is-ig", typeKey, thumbUrl: null };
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

export function parseTimestampSec(raw) {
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

export function validateTrimRange(startRaw, endRaw) {
  const startText = String(startRaw || "").trim();
  const endText = String(endRaw || "").trim();
  const startSec = parseTimestampSec(startText);
  const endSec = parseTimestampSec(endText);
  if (Number.isNaN(startSec) || Number.isNaN(endSec)) {
    throw keyedError("errors.invalidTrim", "Invalid trim timestamp.");
  }
  if (startSec !== null && endSec !== null && endSec <= startSec) {
    throw keyedError("errors.invalidTrimOrder", "End time must be greater than start time.");
  }
  return {
    startTime: startText || undefined,
    endTime: endText || undefined,
  };
}

export function extractSharedUrlFromQuery(search) {
  const params = new URLSearchParams(search || "");
  const candidates = [params.get("url"), params.get("text")];
  for (const val of candidates) {
    if (!val) continue;
    const match = val.match(/https?:\/\/\S+/i);
    if (match) return match[0];
  }
  return "";
}

export function formatBytes(bytes) {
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

export function formatDuration(seconds) {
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

export function formatElapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}
