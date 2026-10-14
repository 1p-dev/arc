// Builds the Pages site for https://models.1p.dev/ from the catalogue:
//
//   MODELS_CATALOGUE_SIGNING_KEY=<Ed25519 private key, PEM> \
//     node scripts/models-catalogue/sign.mjs src/catalog/models <site dir>
//
// Writes the per-provider catalogue the runtime reads:
//
//   models/index.json           the index: schema version, revision, news, and per provider its sha256 and file name
//   models/index.json.sig       base64 Ed25519 signature over the exact bytes of models/index.json (the ONLY signed file)
//   models/<id>.<16 hex>.json   each provider file, named by the first 16 hex of its sha256, so it never changes in place
//
// and, until nothing reads it, the single-file form revision 1 was published in
// (models.json and models.json.sig), assembled from the same source. The bytes
// come from src/catalog/catalogue-format.ts, the same code the runtime builds its
// bundled copy with, so an unchanged provider has the same hash in both places.
//
// Every signature is checked against src/catalog/public-key.pem (the key the
// runtime ships) before anything is written, so a signing secret that does not
// match fails here, not on every instance. MODELS_CATALOGUE_PUBLIC_KEY names
// another public key file; it exists for tests that sign with a throwaway key.
// Run check.mjs first: this does not re-validate.

import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPublishedCatalogue,
  canonicalJson,
  compileRemovedPattern,
  parseJsonc,
} from "../../src/catalog/catalogue-format.ts";

const [sourceDir, siteDir] = process.argv.slice(2);
const pem = process.env.MODELS_CATALOGUE_SIGNING_KEY;
if (!sourceDir || !siteDir) {
  console.error("usage: sign.mjs <catalogue source dir> <site dir>");
  process.exit(2);
}
if (!pem) {
  console.error("MODELS_CATALOGUE_SIGNING_KEY is not set");
  process.exit(2);
}

const publicKeyPath =
  process.env.MODELS_CATALOGUE_PUBLIC_KEY ||
  fileURLToPath(new URL("../../src/catalog/public-key.pem", import.meta.url));
const privateKey = createPrivateKey(pem);
const publicKey = createPublicKey(readFileSync(publicKeyPath, "utf8"));

/** Signs `bytes`, and refuses to go on when the runtime's key would not accept it. */
function signed(bytes, label) {
  const body = Buffer.from(bytes, "utf8");
  const signature = sign(null, body, privateKey);
  if (!verify(null, body, publicKey, signature)) {
    console.error(`the signing key does not match ${publicKeyPath} (signing ${label})`);
    process.exit(1);
  }
  return `${signature.toString("base64")}\n`;
}

const index = parseJsonc(readFileSync(join(sourceDir, "index.jsonc"), "utf8"));
const files = new Map(
  index.providers.map((provider) => [provider, parseJsonc(readFileSync(join(sourceDir, `${provider}.jsonc`), "utf8"))]),
);
const published = buildPublishedCatalogue(index, files);

// The single-file form: rows keyed by provider (each row naming it), superseded
// keyed `provider/id`, removed as full-ref patterns, disabled as refs.
const sources = [...files.values()];
const legacy = {
  schemaVersion: index.schemaVersion,
  revision: index.revision,
  models: Object.fromEntries(
    sources.map((file) => [file.provider, file.models.map((row) => ({ ...row, provider: file.provider }))]),
  ),
  superseded: Object.fromEntries(
    sources.flatMap((file) => Object.entries(file.superseded).map(([id, to]) => [`${file.provider}/${id}`, to])),
  ),
  removed: sources.flatMap((file) =>
    file.removed.map((entry) => {
      const pattern = compileRemovedPattern(file.provider, entry);
      return { pattern: pattern.source, flags: pattern.flags };
    }),
  ),
  disabled: sources.flatMap((file) => file.disabled.map((row) => `${file.provider}/${row.id}`)),
  news: index.news,
};
const legacyBytes = canonicalJson(legacy);

const indexSignature = signed(published.indexBytes, "models/index.json");
const legacySignature = signed(legacyBytes, "models.json");

const modelsDir = join(siteDir, "models");
mkdirSync(modelsDir, { recursive: true });
for (const provider of published.providers) {
  writeFileSync(join(modelsDir, provider.url), provider.bytes);
}
writeFileSync(join(modelsDir, "index.json"), published.indexBytes);
writeFileSync(join(modelsDir, "index.json.sig"), indexSignature);
writeFileSync(join(siteDir, "models.json"), legacyBytes);
writeFileSync(join(siteDir, "models.json.sig"), legacySignature);
writeFileSync(join(siteDir, ".nojekyll"), "");

const count = Number(sources.reduce((n, file) => n + file.models.length, 0));
const rows = published.providers
  .map((provider) => `<li><a href="models/${provider.url}"><code>${provider.url}</code></a></li>`)
  .join("\n");
writeFileSync(
  join(siteDir, "index.html"),
  `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Player One model catalogue</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem}code{font-size:.95em}</style>
<h1>Player One model catalogue</h1>
<p>Revision ${String(index.revision)}: ${count} models across ${published.providers.length} providers.</p>
<ul>
<li><a href="models/index.json"><code>models/index.json</code></a>: the index, naming each provider file by its hash</li>
<li><a href="models/index.json.sig"><code>models/index.json.sig</code></a>: Ed25519 signature over the exact bytes of <code>models/index.json</code>, base64</li>
${rows}
<li><a href="models.json"><code>models.json</code></a> and <a href="models.json.sig"><code>models.json.sig</code></a>: the same catalogue as one file, as revision 1 was published</li>
</ul>
</html>
`,
);
console.log(
  `signed revision ${String(index.revision)}: models/index.json (${published.indexBytes.length} bytes) and ` +
    `${published.providers.length} provider files, ${count} models, plus models.json, into ${siteDir}`,
);
