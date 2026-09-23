// Builds the Pages site for https://models.host.example.com/ from the catalogue:
//
//   MODELS_CATALOGUE_SIGNING_KEY=<Ed25519 private key, PEM> \
//     node scripts/models-catalogue/sign.mjs src/catalog/models.jsonc <site dir>
//
// Writes models.json (comments stripped), models.json.sig (base64 Ed25519
// signature over the exact bytes of models.json) and a small index page. The
// signature is checked against public-key.pem before anything is written, so a
// signing secret that does not match the key the runtime ships fails here, not
// on every instance.

import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "./jsonc.mjs";

const [sourcePath, siteDir] = process.argv.slice(2);
const pem = process.env.MODELS_CATALOGUE_SIGNING_KEY;
if (!sourcePath || !siteDir) {
  console.error("usage: sign.mjs <catalogue.jsonc> <site dir>");
  process.exit(2);
}
if (!pem) {
  console.error("MODELS_CATALOGUE_SIGNING_KEY is not set");
  process.exit(2);
}

const doc = parseJsonc(readFileSync(sourcePath, "utf8"));
const body = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, "utf8");
const signature = sign(null, body, createPrivateKey(pem));
const publicKey = createPublicKey(readFileSync(fileURLToPath(new URL("./public-key.pem", import.meta.url))));
if (!verify(null, body, publicKey, signature)) {
  console.error("the signing key does not match scripts/models-catalogue/public-key.pem");
  process.exit(1);
}

const count = Object.values(doc.models).reduce((n, rows) => n + rows.length, 0);
mkdirSync(siteDir, { recursive: true });
writeFileSync(join(siteDir, "models.json"), body);
writeFileSync(join(siteDir, "models.json.sig"), `${signature.toString("base64")}\n`);
writeFileSync(join(siteDir, ".nojekyll"), "");
writeFileSync(
  join(siteDir, "index.html"),
  `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Easy model catalogue</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem}code{font-size:.95em}</style>
<h1>Easy model catalogue</h1>
<p>Revision ${doc.revision}: ${count} models across ${Object.keys(doc.models).length} providers.</p>
<ul>
<li><a href="models.json"><code>models.json</code></a>: the catalogue</li>
<li><a href="models.json.sig"><code>models.json.sig</code></a>: Ed25519 signature over the exact bytes of <code>models.json</code>, base64</li>
</ul>
</html>
`,
);
console.log(`signed revision ${doc.revision} (${body.length} bytes, ${count} models) into ${siteDir}`);
