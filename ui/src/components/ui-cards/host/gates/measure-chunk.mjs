// Gates 1 and 2 of the cards build, measured on a finished `vite build`:
//
//   node ui/src/components/ui-cards/host/gates/measure-chunk.mjs [ui/dist] [limitKB]
//
// Gate 1: the lazy chunk holding the engine adapter, the binding, the registry
// and the views is at most 75 KB gzip with every view in (it was 55 KB with
// the renderer's five placeholders; pass another limit as the second
// argument). The chunk is the one Vite names after the dynamic import
// boundary (`cards-chunk-<hash>.js`, from host/cards-chunk.ts); a chunk that
// only this chunk imports is counted with it, since it exists for the cards
// alone. Sizes are gzip level 9 and brotli quality 11, the same settings the
// build's compression plugin uses, and the `.gz`/`.br` siblings the build
// wrote are reported beside them. The module-by-module composition comes
// from chunk-breakdown.mjs, which runs the build itself.
//
// Gate 2: no Lit and no unsafe code in the chunk. The chunk text is searched
// for Lit's version-registry globals (bundling erases package names, these
// survive minification), `lit-html`/`lit-element`/`@lit/`, `eval(`,
// `new Function(`, `.innerHTML =` and `document.write(`. A positive control
// runs the Lit patterns over lit-html itself, so a zero here means something.
// Gate 2 reads further than gate 1 weighs: it also searches every chunk the
// cards load lazily (`import("./x.js")`: the long vault field's own chunk,
// which holds a secret, the lightbox's zoom, the gates page), what those load
// lazily in turn, and the static imports nothing outside the cards brings in.
// Those stay out of the size, since a card that never draws them never loads
// them, but they are card code. A lazily named chunk the build did not write
// fails the gate: what the scan cannot read it cannot vouch for.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import zlib from "node:zlib";

const dist = path.resolve(process.argv[2] ?? "ui/dist");
const limitKB = Number(process.argv[3] ?? 75);
const assets = path.join(dist, "assets");
const files = fs.readdirSync(assets).filter((f) => f.endsWith(".js"));

const staticImports = (source) =>
  [...source.matchAll(/(?:from\s*|import\s*)"\.\/([^"]+\.js)"/g)].map((m) => m[1]);
const dynamicImports = (source) =>
  [...source.matchAll(/\bimport\(\s*["']\.\/([^"']+\.js)["']\s*\)/g)].map((m) => m[1]);
const sources = new Map(files.map((f) => [f, fs.readFileSync(path.join(assets, f), "utf8")]));
const importsOf = new Map([...sources].map(([f, s]) => [f, staticImports(s)]));
const lazyOf = new Map([...sources].map(([f, s]) => [f, dynamicImports(s)]));

const chunk = files.find((f) => /^cards-chunk-[^.]+\.js$/.test(f));
if (!chunk) throw new Error(`no cards-chunk-*.js in ${assets}; build first`);

// Chunks reachable from the cards chunk that nothing else imports.
const exclusive = [];
const queue = [...importsOf.get(chunk)];
while (queue.length) {
  const dep = queue.shift();
  if (exclusive.includes(dep) || dep === chunk) continue;
  const others = files.filter((f) => f !== chunk && !exclusive.includes(f) && importsOf.get(f).includes(dep));
  if (others.length === 0) {
    exclusive.push(dep);
    queue.push(...importsOf.get(dep));
  }
}
const measured = [chunk, ...exclusive];

// Gate 2's further reach: the chunks the cards load lazily, with their own lazy and exclusive static imports.
const scanned = [...measured];
const lazy = [];
const unreadable = [];
const pending = measured.flatMap((f) => lazyOf.get(f));
while (pending.length) {
  const dep = pending.shift();
  if (scanned.includes(dep) || unreadable.includes(dep)) continue;
  if (!sources.has(dep)) {
    unreadable.push(dep);
    continue;
  }
  scanned.push(dep);
  lazy.push(dep);
  pending.push(...lazyOf.get(dep));
  for (const own of importsOf.get(dep)) {
    const outside = files.some((f) => !scanned.includes(f) && f !== own && (importsOf.get(f).includes(own) || lazyOf.get(f).includes(own)));
    if (!outside) pending.push(own);
  }
}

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
const findings = Object.fromEntries(scanned.map((f) => [f, grep(sources.get(f))]));

const require = createRequire(import.meta.url);
let control = null;
try {
  const litHtml = fs.readFileSync(require.resolve("lit-html"), "utf8");
  control = { file: "lit-html (installed as a web_core dependency, never imported)", lit: grep(litHtml).lit };
} catch {
  control = { file: "lit-html not resolvable", lit: null };
}

const sharedImports = importsOf.get(chunk).filter((d) => !exclusive.includes(d));
const limit = limitKB * 1024;
const report = {
  dist,
  chunk,
  exclusiveChunks: exclusive,
  lazyChunks: lazy,
  sharedChunksImported: sharedImports,
  sizes,
  total,
  gate1: { limitGzipBytes: limit, measuredGzipBytes: total.gzip, pass: total.gzip <= limit },
  gate2: {
    findings,
    unreadable,
    pass: unreadable.length === 0 && Object.values(findings).every((f) => Object.values(f).every((n) => n === 0)),
    control,
  },
};
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.gate1.pass && report.gate2.pass ? 0 : 1;
