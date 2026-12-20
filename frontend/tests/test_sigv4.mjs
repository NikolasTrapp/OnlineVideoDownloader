import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sigv4Source = fs.readFileSync(path.join(__dirname, "..", "sigv4.js"), "utf8");

vm.runInThisContext(sigv4Source, { filename: "sigv4.js" });

function referenceSign({ method, url, region, service, accessKeyId, secretAccessKey, body, date, headers = {} }) {
  const u = new URL(url);
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");
  const hmac = (k, v) => crypto.createHmac("sha256", k).update(v).digest();

  const enc = (s) =>
    encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

  const canonicalUri = (u.pathname || "/").split("/").map(enc).join("/");
  const qp = [...u.searchParams.entries()]
    .map(([k, v]) => [enc(k), enc(v)])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const payloadHash = sha(body || "");
  const h = {};
  for (const [k, v] of Object.entries(headers)) {
    h[k.toLowerCase()] = String(v).trim().replace(/\s+/g, " ");
  }
  h.host = u.host;
  h["x-amz-date"] = amzDate;
  h["x-amz-content-sha256"] = payloadHash;

  const keys = Object.keys(h).sort();
  const canonicalHeaders = keys.map((k) => `${k}:${h[k]}`).join("\n") + "\n";
  const signedHeaders = keys.join(";");
  const canonicalRequest = [method.toUpperCase(), canonicalUri, qp, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha(canonicalRequest)].join("\n");

  const kDate = hmac("AWS4" + secretAccessKey, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  return { canonicalRequest, stringToSign, signature, payloadHash, amzDate };
}

const fixedDate = new Date("2026-12-20T15:00:00Z");

// Test 1: POST /jobs with JSON body
{
  const body = JSON.stringify({
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    format: "mp4",
    quality: "720",
  });
  const params = {
    method: "POST",
    url: "https://abc123.execute-api.us-east-1.amazonaws.com/jobs",
    region: "us-east-1",
    service: "execute-api",
    accessKeyId: "AKIAEXAMPLE123456",
    secretAccessKey: "SECRETEXAMPLEKEY/1234567890",
    headers: { "content-type": "application/json" },
    body,
    date: fixedDate,
  };

  const actual = await globalThis.SigV4.signRequest(params);
  const expected = referenceSign(params);

  assert.equal(actual.canonicalRequest, expected.canonicalRequest);
  assert.equal(actual.stringToSign, expected.stringToSign);
  assert.equal(actual.signature, expected.signature);
  assert.equal(actual.headers.host, undefined, "host header must be omitted for fetch()");
  assert.equal(actual.headers["x-amz-date"], expected.amzDate);
  assert.equal(actual.headers["x-amz-content-sha256"], expected.payloadHash);
  assert.ok(actual.headers.authorization.includes(`Signature=${expected.signature}`));
  assert.ok(actual.headers.authorization.includes("SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date"));
}

// Test 2: GET /jobs/{id} with query parameters
{
  const params = {
    method: "GET",
    url: "https://abc123.execute-api.sa-east-1.amazonaws.com/jobs/550e8400-e29b-41d4-a716-446655440000?b=2&a=hello%20world",
    region: "sa-east-1",
    service: "execute-api",
    accessKeyId: "AKIAEXAMPLE654321",
    secretAccessKey: "ANOTHERSECRETKEY+0987654321",
    body: "",
    date: fixedDate,
  };

  const actual = await globalThis.SigV4.signRequest(params);
  const expected = referenceSign(params);

  assert.equal(actual.canonicalRequest, expected.canonicalRequest);
  assert.equal(actual.stringToSign, expected.stringToSign);
  assert.equal(actual.signature, expected.signature);
  assert.equal(actual.headers.host, undefined);
  assert.ok(actual.headers.authorization.includes("SignedHeaders=host;x-amz-content-sha256;x-amz-date"));
}

// Test 3: Verify empty hash matches official AWS SigV4 constant
assert.equal(
  await globalThis.SigV4.sha256Hex(""),
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
);

console.log("All SigV4 tests passed.");
