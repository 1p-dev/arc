// Checks what models.1p.dev serves after a publish, read the way an instance
// reads it (src/catalog/catalogue-refresh.ts): from the public URL, through
// Cloudflare, with Node's own fetch and its default compression.
//
//   node scripts/models-catalogue/verify-published.mjs <index url> <signed site models dir>
//
// It fails unless:
//   - the served index.json is byte for byte the one this run signed;
//   - the served index.json.sig is the one this run signed, and it verifies
//     against src/catalog/public-key.pem (the key the runtime ships);
//   - every provider file the index names is served and matches its sha256;
//   - the single-file /models.json and its signature are the ones this run
//     built, and the landing page (/) shows this revision;
//   - the index carries an ETag, and a request sending it as If-None-Match gets
//     304, so an instance's 30-minute check costs a 304 and nothing more.
// The index is retried for up to three minutes, in case a cache in between
// still holds the old one. A minute was not enough on 2026-10-19: revision 188's
// run saw the old index for its whole minute, and the new one was served a few
// minutes later. Requests go one at a time, well inside nginx's rate limit.

import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [indexUrl, siteDir] = process.argv.slice(2);
if (!indexUrl || !siteDir) {
  console.error("usage: verify-published.mjs <index url> <signed site models dir>");
  process.exit(2);
}

const publicKey = createPublicKey(readFileSync(new URL("../../src/catalog/public-key.pem", import.meta.url)));
const signedIndex = readFileSync(join(siteDir, "index.json"));
const signedSignature = readFileSync(join(siteDir, "index.json.sig"));
const problems = [];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function get(url, headers = {}) {
  const response = await fetch(url, { headers });
  return { response, bytes: Buffer.from(await response.arrayBuffer()) };
}

let index;
for (let attempt = 1; ; attempt++) {
  index = await get(indexUrl);
  if (index.response.status === 200 && index.bytes.equals(signedIndex)) {
    break;
  }
  if (attempt === 36) {
    console.error(
      `::error::${indexUrl} is not the index this run published (HTTP ${index.response.status}, ${index.bytes.length} bytes served, ${signedIndex.length} signed)`,
    );
    process.exit(1);
  }
  await pause(5000);
}

const signature = await get(`${indexUrl}.sig`);
if (signature.response.status !== 200 || !signature.bytes.equals(signedSignature)) {
  problems.push(`${indexUrl}.sig is not the signature this run published (HTTP ${signature.response.status})`);
} else if (!verify(null, index.bytes, publicKey, Buffer.from(signature.bytes.toString("utf8").trim(), "base64"))) {
  problems.push(`${indexUrl}.sig does not verify against src/catalog/public-key.pem`);
}

const { revision, providers } = JSON.parse(index.bytes.toString("utf8"));
for (const provider of providers) {
  const url = new URL(provider.url, indexUrl).toString();
  const file = await get(url);
  const sha256 = createHash("sha256").update(file.bytes).digest("hex");
  if (file.response.status !== 200) {
    problems.push(`${url} returned HTTP ${file.response.status}`);
  } else if (sha256 !== provider.sha256) {
    problems.push(`${url} does not match its sha256 in the index`);
  }
  await pause(100);
}

// The single-file catalogue and the landing page, from the site root this run
// built. Cloudflare adds a script to HTML, so the page is checked for its
// revision line, not byte for byte.
const siteRoot = join(siteDir, "..");
for (const name of ["models.json", "models.json.sig"]) {
  const url = new URL(`/${name}`, indexUrl).toString();
  const file = await get(url);
  if (file.response.status !== 200 || !file.bytes.equals(readFileSync(join(siteRoot, name)))) {
    problems.push(`${url} is not the ${name} this run published (HTTP ${file.response.status})`);
  }
}
const landing = await get(new URL("/", indexUrl).toString());
if (landing.response.status !== 200 || !landing.bytes.toString("utf8").includes(`<p>Revision ${revision}:`)) {
  problems.push(`${new URL("/", indexUrl)} does not show revision ${revision} (HTTP ${landing.response.status})`);
}

const etag = index.response.headers.get("etag");
if (!etag) {
  problems.push(`${indexUrl} has no ETag, so every instance check downloads the whole index`);
} else {
  const conditional = await get(indexUrl, { "if-none-match": etag });
  if (conditional.response.status !== 304) {
    problems.push(`${indexUrl} with If-None-Match ${etag} returned HTTP ${conditional.response.status}, not 304`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) {
    console.error(`::error::${problem}`);
  }
  process.exit(1);
}
console.log(
  `models.1p.dev serves revision ${revision}: index and signature verified, ${providers.length} provider files match, ` +
    `ETag ${etag} answers 304 (cf-cache-status ${index.response.headers.get("cf-cache-status") ?? "none"})`,
);
