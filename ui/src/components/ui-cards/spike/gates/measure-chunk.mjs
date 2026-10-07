// Gates 1 and 2 of the slice-0 spike, measured on a finished `vite build`:
//
//   node ui/src/components/ui-cards/spike/gates/measure-chunk.mjs [ui/dist]
//
// Gate 1: the lazy chunk holding the engine adapter and the binding is at most
// 55 KB gzip. The chunk is the one Vite names after the dynamic import boundary
// (`SpikePage-<hash>.js`); a chunk that only the spike chunk imports is counted
// with it, since it exists for the spike alone. Sizes are gzip level 9 and
// brotli quality 11, the same settings the build's compression plugin uses, and
// the `.gz`/`.br` siblings the build wrote are reported beside them.
//
// Gate 2: no Lit and no unsafe code in the chunk. The chunk text is searched
// for Lit's version-registry globals (bundling erases package names, these
// survive minification), `lit-html`/`lit-element`/`@lit/`, `eval(`,
// `new Function(`, `.innerHTML =` and `document.write(`. A positive control
// runs the Lit patterns over lit-html itself, so a zero here means something.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import zlib from "node:zlib";

const dist = path.resolve(process.argv[2] ?? "ui/dist");
const assets = path.join(dist, "assets");
const files = fs.readdirSync(assets).filter((f) => f.endsWith(".js"));

const staticImports = (source) =>
  [...source.matchAll(/(?:from\s*|import\s*)"\.\/([^"]+\.js)"/g)].map((m) => m[1]);
const sources = new Map(files.map((f) => [f, fs.readFileSync(path.join(assets, f), "utf8")]));
const importsOf = new Map([...sources].map(([f, s]) => [f, staticImports(s)]));

const spike = files.find((f) => /^SpikePage-[^.]+\.js$/.test(f));
if (!spike) throw new Error(`no SpikePage-*.js in ${assets}; build first`);

// Chunks reachable from the spike chunk that nothing else imports.
const exclusive = [];
const queue = [...importsOf.get(spike)];
while (queue.length) {
  const dep = queue.shift();
  if (exclusive.includes(dep) || dep === spike) continue;
  const others = files.filter((f) => f !== spike && !exclusive.includes(f) && importsOf.get(f).includes(dep));
  if (others.length === 0) {
    exclusive.push(dep);
    queue.push(...importsOf.get(dep));
  }
}
const measured = [spike, ...exclusive];

const gzip = (buf) => zlib.gzipSync(buf, { level: 9 }).length;
const brotli = (buf) => zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
const sibling = (f, ext) => {
  const p = path.join(assets, f + ext);
  return fs.existsSync(p) ? fs.statSync(p).size : null;
};
const sizes = measured.map((f) => {
  const buf = fs.readFileSync(path.join(assets, f));
  return { file: f, raw: buf.length, gzip: gzip(buf), brotli: brotli(buf), gzSibling: sibling(f, ".gz"), brSibling: sibling(f, ".br") };
});
const total = sizes.reduce((acc, s) => ({ raw: acc.raw + s.raw, gzip: acc.gzip + s.gzip, brotli: acc.brotli + s.brotli }), { raw: 0, gzip: 0, brotli: 0 });

const patterns = {
  lit: /litHtmlVersions|litElementVersions|reactiveElementVersions|lit-html|lit-element|@lit\//g,
  eval: /\beval\s*\(/g,
  newFunction: /new\s+Function\s*\(/g,
  innerHTML: /\.innerHTML\s*=[^=]/g,
  documentWrite: /document\.write\s*\(/g,
  unsafeHTML: /unsafeHTML|unsafeSVG/g,
};
const grep = (text) => Object.fromEntries(Object.entries(patterns).map(([k, re]) => [k, (text.match(re) ?? []).length]));
const findings = Object.fromEntries(measured.map((f) => [f, grep(sources.get(f))]));

const require = createRequire(import.meta.url);
let control = null;
try {
  const litHtml = fs.readFileSync(require.resolve("lit-html"), "utf8");
  control = { file: "lit-html (installed as a web_core dependency, never imported)", lit: grep(litHtml).lit };
} catch {
  control = { file: "lit-html not resolvable", lit: null };
}

const sharedImports = importsOf.get(spike).filter((d) => !exclusive.includes(d));
const report = {
  dist,
  chunk: spike,
  exclusiveChunks: exclusive,
  sharedChunksImported: sharedImports,
  sizes,
  total,
  gate1: { limitGzipBytes: 55 * 1024, measuredGzipBytes: total.gzip, pass: total.gzip <= 55 * 1024 },
  gate2: { findings, pass: Object.values(findings).every((f) => Object.values(f).every((n) => n === 0)), control },
};
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.gate1.pass && report.gate2.pass ? 0 : 1;
