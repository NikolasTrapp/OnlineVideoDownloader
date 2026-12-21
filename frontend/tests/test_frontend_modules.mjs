import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  isConfigReady,
  normalizeApiUrl,
  validateDownloadUrl,
  validateRegion,
  validateS3Host,
} from "../js/validation.js";
import { decryptVault, encryptVault } from "../js/storage.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localesDir = path.join(__dirname, "..", "locales");

function flattenKeys(obj, prefix = "") {
  const keys = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      keys.push(...flattenKeys(v, full));
    } else {
      keys.push(full);
    }
  }
  return keys.sort();
}

// 1. normalizeApiUrl tests
assert.equal(
  normalizeApiUrl("https://abc123.execute-api.sa-east-1.amazonaws.com/", "sa-east-1"),
  "https://abc123.execute-api.sa-east-1.amazonaws.com"
);
assert.equal(normalizeApiUrl("http://localhost:8080/"), "http://localhost:8080");
assert.equal(normalizeApiUrl("http://127.0.0.1:9000"), "http://127.0.0.1:9000");

for (const bad of [
  "https://evil.example.com",
  "http://abc123.execute-api.sa-east-1.amazonaws.com",
  "https://abc123.execute-api.sa-east-1.amazonaws.com/prod",
  "https://abc123.execute-api.sa-east-1.amazonaws.com?foo=bar",
  "https://user:pass@abc123.execute-api.sa-east-1.amazonaws.com",
  "https://abc123.execute-api.sa-east-1.amazonaws.com:8443",
  "ftp://localhost:8080",
]) {
  assert.throws(() => normalizeApiUrl(bad, "sa-east-1"), `Should reject API URL: ${bad}`);
}
assert.throws(
  () => normalizeApiUrl("https://abc123.execute-api.us-east-1.amazonaws.com", "sa-east-1"),
  "Should reject region mismatch"
);

// 2. validateRegion & validateS3Host
assert.equal(validateRegion("sa-east-1"), true);
assert.equal(validateRegion("us-west-2"), true);
assert.equal(validateRegion("invalid-region"), false);

assert.equal(
  validateS3Host("my-bucket-123.s3.sa-east-1.amazonaws.com", "sa-east-1"),
  true
);
assert.equal(
  validateS3Host("my-bucket-123.s3.us-east-1.amazonaws.com", "sa-east-1"),
  false
);
assert.equal(validateS3Host("evil.amazonaws.com", "sa-east-1"), false);

// 3. validateDownloadUrl tests
const awsCfg = {
  apiUrl: "https://abc123.execute-api.sa-east-1.amazonaws.com",
  region: "sa-east-1",
  s3Host: "ovd-bucket-123.s3.sa-east-1.amazonaws.com",
  accessKeyId: "AKIAEXAMPLE",
  secretAccessKey: "SECRETEXAMPLE",
};
assert.equal(
  validateDownloadUrl(
    "https://ovd-bucket-123.s3.sa-east-1.amazonaws.com/downloads/job/video.mp4?X-Amz-Signature=abc",
    awsCfg
  ),
  "https://ovd-bucket-123.s3.sa-east-1.amazonaws.com/downloads/job/video.mp4?X-Amz-Signature=abc"
);
assert.throws(
  () =>
    validateDownloadUrl(
      "https://attacker-bucket.s3.sa-east-1.amazonaws.com/downloads/job/video.mp4",
      awsCfg
    ),
  "Must block third-party S3 bucket when s3Host is set"
);
assert.throws(
  () => validateDownloadUrl("https://evil.amazonaws.com/file.mp4", awsCfg),
  "Must block arbitrary *.amazonaws.com host"
);

// Legacy config without s3Host still requires regional S3 bucket format
const legacyAwsCfg = {
  apiUrl: "https://abc123.execute-api.sa-east-1.amazonaws.com",
  region: "sa-east-1",
  accessKeyId: "AKIAEXAMPLE",
  secretAccessKey: "SECRETEXAMPLE",
};
assert.ok(
  validateDownloadUrl(
    "https://any-bucket.s3.sa-east-1.amazonaws.com/downloads/job/video.mp4",
    legacyAwsCfg
  )
);
assert.throws(
  () =>
    validateDownloadUrl(
      "https://other-region.s3.us-east-1.amazonaws.com/downloads/job/video.mp4",
      legacyAwsCfg
    ),
  "Must block S3 host in wrong region"
);
assert.throws(
  () => validateDownloadUrl("https://evil.amazonaws.com/file.mp4", legacyAwsCfg),
  "Must block non-S3 AWS host"
);

// Local mode download URL
const localCfg = { apiUrl: "http://localhost:8080", localToken: "tok123" };
assert.ok(
  validateDownloadUrl("http://localhost:8080/files/550e8400-e29b-41d4-a716-446655440000?token=x", localCfg)
);
assert.throws(
  () => validateDownloadUrl("http://localhost:9999/files/x", localCfg),
  "Must match exact local origin"
);
assert.throws(
  () => validateDownloadUrl("http://localhost:8080/jobs/x", localCfg),
  "Must require /files/ path in local mode"
);

// 4. isConfigReady
assert.equal(isConfigReady({ apiUrl: "http://localhost:8080" }), false, "Local mode requires token");
assert.equal(isConfigReady(localCfg), true);
assert.equal(isConfigReady(awsCfg), true);
assert.equal(isConfigReady({ ...awsCfg, secretAccessKey: "" }), false);

// 5. Encrypted vault WebCrypto round-trip
const vault = await encryptVault(awsCfg, "correct-horse-battery");
assert.equal(vault.encrypted, true);
assert.equal(vault.v, 2);
const serialized = JSON.stringify(vault);
assert.equal(serialized.includes("SECRETEXAMPLE"), false, "Ciphertext must not leak secret key");
assert.equal(serialized.includes("AKIAEXAMPLE"), false, "Ciphertext must not leak access key");

const decrypted = await decryptVault(vault, "correct-horse-battery");
assert.deepEqual(decrypted, awsCfg);

await assert.rejects(
  () => decryptVault(vault, "wrong-passphrase"),
  "Wrong passphrase must fail decryption"
);

const tamperedBytes = Buffer.from(vault.ciphertext, "base64");
tamperedBytes[0] ^= 0xff;
await assert.rejects(
  () =>
    decryptVault(
      { ...vault, ciphertext: tamperedBytes.toString("base64") },
      "correct-horse-battery"
    ),
  "Tampered ciphertext must fail decryption"
);

// 6. Locale JSON parity check
const en = JSON.parse(fs.readFileSync(path.join(localesDir, "en.json"), "utf8"));
const pt = JSON.parse(fs.readFileSync(path.join(localesDir, "pt-BR.json"), "utf8"));
const enKeys = flattenKeys(en);
const ptKeys = flattenKeys(pt);
const missingInPt = enKeys.filter((k) => !ptKeys.includes(k));
const missingInEn = ptKeys.filter((k) => !enKeys.includes(k));
assert.deepEqual(missingInPt, [], `Keys missing in pt-BR.json: ${missingInPt.join(", ")}`);
assert.deepEqual(missingInEn, [], `Keys missing in en.json: ${missingInEn.join(", ")}`);

console.log(`All frontend module tests passed (${enKeys.length} locale keys in parity).`);
