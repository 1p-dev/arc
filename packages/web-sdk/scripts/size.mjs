// What a browser app pays for importing only `connectAgent`: bundled with
// esbuild as an app's bundler would (ESM, minified, tree-shaken, browser
// conditions), then gzipped. Prints bytes and the largest inputs.
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const result = await build({
  stdin: {
    contents: 'import { connectAgent } from "./src/index.ts"; globalThis.connectAgent = connectAgent;',
    resolveDir: root,
    loader: "ts",
  },
  bundle: true,
  minify: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  write: false,
  metafile: true,
});
const code = result.outputFiles[0].contents;
const kb = (n) => `${(n / 1024).toFixed(1)} KiB`;
console.log(`connectAgent only: ${kb(code.length)} minified, ${kb(gzipSync(code, { level: 9 }).length)} gzipped`);
const inputs = Object.values(result.metafile.outputs)[0].inputs;
const top = Object.entries(inputs)
  .sort((a, b) => b[1].bytesInOutput - a[1].bytesInOutput)
  .slice(0, 6);
for (const [file, { bytesInOutput }] of top) console.log(`  ${kb(bytesInOutput).padStart(10)}  ${file}`);
