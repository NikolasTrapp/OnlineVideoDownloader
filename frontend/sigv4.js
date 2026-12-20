/**
 * Minimal, dependency-free AWS Signature Version 4 signer using WebCrypto.
 * Works both in browsers (window.SigV4) and Node.js (globalThis.SigV4 / export).
 */
(function (root) {
  "use strict";

  const encoder = new TextEncoder();

  function getSubtle() {
    if (root.crypto && root.crypto.subtle) {
      return root.crypto.subtle;
    }
    throw new Error("WebCrypto API (crypto.subtle) não está disponível neste navegador.");
  }

  function toHex(buffer) {
    const bytes = new Uint8Array(buffer);
    let hex = "";
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i].toString(16).padStart(2, "0");
    }
    return hex;
  }

  async function sha256Hex(message) {
    const data = typeof message === "string" ? encoder.encode(message) : message;
    const digest = await getSubtle().digest("SHA-256", data);
    return toHex(digest);
  }

  async function hmac(key, message) {
    const rawKey = typeof key === "string" ? encoder.encode(key) : key;
    const cryptoKey = await getSubtle().importKey(
      "raw",
      rawKey,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const data = typeof message === "string" ? encoder.encode(message) : message;
    const signature = await getSubtle().sign("HMAC", cryptoKey, data);
    return new Uint8Array(signature);
  }

  function formatAmzDate(date) {
    const pad = (n) => String(n).padStart(2, "0");
    const y = date.getUTCFullYear();
    const m = pad(date.getUTCMonth() + 1);
    const d = pad(date.getUTCDate());
    const hh = pad(date.getUTCHours());
    const mm = pad(date.getUTCMinutes());
    const ss = pad(date.getUTCSeconds());
    const amzDate = `${y}${m}${d}T${hh}${mm}${ss}Z`;
    return { amzDate, dateStamp: `${y}${m}${d}` };
  }

  function encodeRfc3986(value) {
    return encodeURIComponent(value).replace(
      /[!'()*]/g,
      (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase()
    );
  }

  function buildCanonicalUri(pathname) {
    const raw = pathname || "/";
    return raw
      .split("/")
      .map((segment) => encodeRfc3986(segment))
      .join("/");
  }

  function buildCanonicalQueryString(searchParams) {
    const pairs = [];
    for (const [k, v] of searchParams.entries()) {
      pairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
    }
    pairs.sort((a, b) => {
      if (a[0] === b[0]) {
        return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
      }
      return a[0] < b[0] ? -1 : 1;
    });
    return pairs.map(([k, v]) => `${k}=${v}`).join("&");
  }

  async function deriveSigningKey(secretKey, dateStamp, region, service) {
    const kDate = await hmac("AWS4" + secretKey, dateStamp);
    const kRegion = await hmac(kDate, region);
    const kService = await hmac(kRegion, service);
    return hmac(kService, "aws4_request");
  }

  /**
   * Sign an HTTP request with AWS SigV4.
   * Returns headers suitable for browser fetch() — intentionally omitting the
   * forbidden `host` header while still signing it in the canonical request.
   */
  async function signRequest(options) {
    const method = String(options.method || "GET").toUpperCase();
    const url = options.url instanceof URL ? options.url : new URL(options.url);
    const region = String(options.region || "").trim();
    const service = String(options.service || "execute-api").trim();
    const accessKeyId = String(options.accessKeyId || "").trim();
    const secretAccessKey = String(options.secretAccessKey || "").trim();
    const sessionToken = options.sessionToken ? String(options.sessionToken).trim() : "";
    const body = options.body != null ? String(options.body) : "";
    const now = options.date instanceof Date ? options.date : new Date();

    if (!region || !accessKeyId || !secretAccessKey) {
      throw new Error("Credenciais AWS incompletas para assinar a requisição.");
    }

    const { amzDate, dateStamp } = formatAmzDate(now);
    const payloadHash = await sha256Hex(body);

    // Lowercased map of headers participating in the canonical signature.
    const headersToSign = {};
    const inputHeaders = options.headers || {};
    for (const [k, v] of Object.entries(inputHeaders)) {
      const lower = k.toLowerCase();
      if (lower === "authorization") continue;
      headersToSign[lower] = String(v).trim().replace(/\s+/g, " ");
    }

    headersToSign.host = url.host;
    headersToSign["x-amz-date"] = amzDate;
    headersToSign["x-amz-content-sha256"] = payloadHash;
    if (sessionToken) {
      headersToSign["x-amz-security-token"] = sessionToken;
    }

    const sortedKeys = Object.keys(headersToSign).sort();
    const canonicalHeaders =
      sortedKeys.map((k) => `${k}:${headersToSign[k]}`).join("\n") + "\n";
    const signedHeaders = sortedKeys.join(";");

    const canonicalRequest = [
      method,
      buildCanonicalUri(url.pathname),
      buildCanonicalQueryString(url.searchParams),
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const canonicalRequestHash = await sha256Hex(canonicalRequest);
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      canonicalRequestHash,
    ].join("\n");

    const signingKey = await deriveSigningKey(
      secretAccessKey,
      dateStamp,
      region,
      service
    );
    const signature = toHex(await hmac(signingKey, stringToSign));

    const authorization =
      `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const fetchHeaders = {};
    for (const [k, v] of Object.entries(headersToSign)) {
      if (k === "host") continue; // Browsers forbid setting Host header manually.
      fetchHeaders[k] = v;
    }
    fetchHeaders.authorization = authorization;

    return {
      headers: fetchHeaders,
      canonicalRequest,
      stringToSign,
      signature,
    };
  }

  root.SigV4 = {
    signRequest,
    sha256Hex,
    formatAmzDate,
    buildCanonicalUri,
    buildCanonicalQueryString,
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
