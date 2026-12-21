import {
  HISTORY_KEY,
  LEGACY_STORAGE_KEY,
  MAX_HISTORY_ITEMS,
  MIN_PASSPHRASE_LENGTH,
  PBKDF2_ITERATIONS,
  SESSION_STORAGE_KEY,
  VAULT_STORAGE_KEY,
} from "./constants.js";
import { isLocalMode, keyedError } from "./validation.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let inMemoryConfig = null;
let inMemorySource = null; // "vault" | null
let migratedLegacy = false;

function getCrypto() {
  if (globalThis.crypto && globalThis.crypto.subtle) {
    return globalThis.crypto;
  }
  throw new Error("WebCrypto API (crypto.subtle) is not available in this browser.");
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(String(b64 || ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveAesKey(passphrase, saltBytes, iterations) {
  const cryptoApi = getCrypto();
  const baseKey = await cryptoApi.subtle.importKey(
    "raw",
    encoder.encode(String(passphrase || "")),
    { name: "PBKDF2" },
    false,
    ["deriveKey"]
  );
  return cryptoApi.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: saltBytes,
      iterations,
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptVault(cfg, passphrase) {
  const cleanPass = String(passphrase || "");
  if (cleanPass.length < MIN_PASSPHRASE_LENGTH) {
    throw keyedError("errors.shortPassphrase", "Passphrase is too short.");
  }

  const cryptoApi = getCrypto();
  const salt = cryptoApi.getRandomValues(new Uint8Array(16));
  const iv = cryptoApi.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(cleanPass, salt, PBKDF2_ITERATIONS);
  const plaintext = encoder.encode(JSON.stringify(cfg));
  const ciphertext = new Uint8Array(
    await cryptoApi.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext)
  );

  return {
    v: 2,
    encrypted: true,
    mode: isLocalMode(cfg) ? "local" : "aws",
    iterations: PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(ciphertext),
  };
}

export async function decryptVault(vaultObj, passphrase) {
  if (
    !vaultObj ||
    vaultObj.encrypted !== true ||
    !vaultObj.salt ||
    !vaultObj.iv ||
    !vaultObj.ciphertext
  ) {
    throw keyedError("errors.wrongPassphrase", "Invalid encrypted vault.");
  }

  const cryptoApi = getCrypto();
  const salt = base64ToBytes(vaultObj.salt);
  const iv = base64ToBytes(vaultObj.iv);
  const ciphertext = base64ToBytes(vaultObj.ciphertext);
  const iterations =
    Number.isInteger(vaultObj.iterations) && vaultObj.iterations >= 100000
      ? vaultObj.iterations
      : PBKDF2_ITERATIONS;

  const key = await deriveAesKey(String(passphrase || ""), salt, iterations);
  try {
    const plaintext = await cryptoApi.subtle.decrypt(
      { name: "AES-GCM", iv },
      key,
      ciphertext
    );
    const parsed = JSON.parse(decoder.decode(plaintext));
    if (!parsed || typeof parsed !== "object" || !parsed.apiUrl) {
      throw new Error("Invalid vault payload");
    }
    return parsed;
  } catch {
    throw keyedError("errors.wrongPassphrase", "Incorrect passphrase or corrupted vault.");
  }
}

export function initStorage() {
  migratedLegacy = false;
  try {
    const legacyRaw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (legacyRaw) {
      try {
        const parsed = JSON.parse(legacyRaw);
        if (parsed && parsed.apiUrl && !sessionStorage.getItem(SESSION_STORAGE_KEY)) {
          sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(parsed));
          migratedLegacy = true;
        }
      } catch {
        // Invalid legacy entry — simply remove it.
      }
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors.
  }
  return { migratedLegacy };
}

export function consumeMigratedLegacyFlag() {
  const val = migratedLegacy;
  migratedLegacy = false;
  return val;
}

export function hasStoredVault() {
  try {
    return Boolean(localStorage.getItem(VAULT_STORAGE_KEY));
  } catch {
    return false;
  }
}

export function isVaultUnlocked() {
  return Boolean(inMemoryConfig && inMemorySource === "vault");
}

export function hasLockedVault() {
  return hasStoredVault() && !inMemoryConfig;
}

export function loadConfig() {
  if (inMemoryConfig) return inMemoryConfig;
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.apiUrl) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveSessionConfig(cfg) {
  inMemoryConfig = null;
  inMemorySource = null;
  try {
    sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(cfg));
    localStorage.removeItem(VAULT_STORAGE_KEY);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // Fall back to memory if sessionStorage is unavailable.
    inMemoryConfig = cfg;
  }
}

export async function saveEncryptedVault(cfg, passphrase) {
  const vault = await encryptVault(cfg, passphrase);
  localStorage.setItem(VAULT_STORAGE_KEY, JSON.stringify(vault));
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // Ignore
  }
  inMemoryConfig = cfg;
  inMemorySource = "vault";
  return vault;
}

export async function unlockVault(passphrase) {
  let vaultObj;
  try {
    const raw = localStorage.getItem(VAULT_STORAGE_KEY);
    vaultObj = raw ? JSON.parse(raw) : null;
  } catch {
    throw keyedError("errors.wrongPassphrase", "Could not read encrypted vault.");
  }
  const cfg = await decryptVault(vaultObj, passphrase);
  inMemoryConfig = cfg;
  inMemorySource = "vault";
  return cfg;
}

export function lockVault() {
  inMemoryConfig = null;
  inMemorySource = null;
}

export function clearConfig() {
  inMemoryConfig = null;
  inMemorySource = null;
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
    localStorage.removeItem(VAULT_STORAGE_KEY);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

export function getStorageMode() {
  if (isVaultUnlocked() || hasLockedVault()) return "vault";
  return "session";
}

// --- History ---
export function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.slice(0, MAX_HISTORY_ITEMS) : [];
  } catch {
    return [];
  }
}

export function pushHistory(entry) {
  const items = loadHistory().filter(
    (item) => item.url !== entry.url || item.format !== entry.format
  );
  items.unshift(entry);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(0, MAX_HISTORY_ITEMS)));
  } catch {
    // Ignore quota errors
  }
}

export function clearHistory() {
  try {
    localStorage.removeItem(HISTORY_KEY);
  } catch {
    // Ignore
  }
}
