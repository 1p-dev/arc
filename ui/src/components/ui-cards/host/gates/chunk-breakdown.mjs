// What the cards chunks are made of, module by module, from the real build.
//
//   cd ui && node src/components/ui-cards/host/gates/chunk-breakdown.mjs [out.json]
//
// Runs `vite build` through Vite's API with the project's own config plus one
// reporting plugin, so `ui/dist` is the same build `npx vite build` writes and
// measure-chunk.mjs can be run on it afterwards. For every chunk whose name
// starts with `cards-` (the chunk of host/cards-chunk.ts and any lazy chunk it
// opens), the plugin takes Rollup's own module list, the modules Rollup put in
// that chunk after tree-shaking, minifies each module's rendered code alone
// with esbuild and attributes the chunk's gzip size to the groups below in
// proportion to their minified bytes. The per-module numbers are estimates
// (one module minified alone loses a little cross-module renaming); the
// chunk totals are measured.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { transform } from "esbuild";
import { build } from "vite";

const out = process.argv[2] ?? null;
const report = {};

/** A readable group for a module id: the web_core area, the package, or the ui-cards folder. */
function groupOf(id) {
  const clean = id.replace(/\?.*$/, "").replace(/\\/g, "/");
  const core = clean.match(/node_modules\/@a2ui\/web_core\/src\/([^/]+)(?:\/([^/]+))?/);
  if (core) {
    const [, area, sub] = core;
    if (area === "v0_9" || area === "v1_0" || area === "v0_8") return `@a2ui/web_core ${area}${sub && !sub.includes(".") ? `/${sub}` : ""}`;
    return `@a2ui/web_core ${area.replace(/\.js$/, "")}`;
  }
  const pkg = clean.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/);
  if (pkg) return pkg[1];
  const cards = clean.match(/src\/components\/ui-cards\/(.+)$/);
  if (cards) {
    const rel = cards[1];
    if (rel.startsWith("components/")) return `ui-cards ${rel.replace(/\.(tsx?|css)$/, "")}`;
    return `ui-cards ${rel.split("/")[0].replace(/\.(tsx?|css)$/, "")}`;
  }
  const canon = clean.match(/runtime\/src\/canon\/(.+)$/);
  if (canon) return `canon ${canon[1]}`;
  const src = clean.match(/ui\/src\/(.+)$/);
  return src ? `ui/src ${src[1]}` : clean;
}

const breakdownPlugin = {
  name: "ui-cards-chunk-breakdown",
  apply: "build",
  async generateBundle(_options, bundle) {
    for (const chunk of Object.values(bundle)) {
      if (chunk.type !== "chunk" || !/^assets\/cards-/.test(chunk.fileName)) continue;
      const modules = [];
      for (const [id, info] of Object.entries(chunk.modules)) {
        if (!info.code || info.renderedLength === 0) continue;
        let minified = info.code.length;
        try {
          minified = (await transform(info.code, { minify: true, loader: "js", format: "esm" })).code.length;
        } catch {
          // Not parseable alone (a fragment): keep its rendered length.
        }
        modules.push({ id: path.relative(process.cwd(), id.replace(/\?.*$/, "")), group: groupOf(id), rendered: info.renderedLength, minified });
      }
      report[chunk.fileName] = { imports: chunk.imports, dynamicImports: chunk.dynamicImports, modules };
    }
  },
  writeBundle(options) {
    const dir = options.dir;
    for (const [fileName, entry] of Object.entries(report)) {
      const buf = fs.readFileSync(path.join(dir, fileName));
      const gzip = zlib.gzipSync(buf, { level: 9 }).length;
      const brotli = zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
      const minifiedSum = entry.modules.reduce((n, m) => n + m.minified, 0);
      const groups = new Map();
      for (const m of entry.modules) {
        const g = groups.get(m.group) ?? { group: m.group, modules: 0, minified: 0 };
        g.modules += 1;
        g.minified += m.minified;
        groups.set(m.group, g);
      }
      entry.size = { raw: buf.length, gzip, brotli };
      entry.groups = [...groups.values()]
        .map((g) => ({ ...g, share: +(g.minified / minifiedSum).toFixed(4), gzipEstimate: Math.round((g.minified / minifiedSum) * gzip) }))
        .sort((a, b) => b.minified - a.minified);
      entry.modules.sort((a, b) => b.minified - a.minified);
    }
  },
};

await build({ configFile: path.resolve("vite.config.ts"), plugins: [breakdownPlugin], logLevel: "warn" });

const summary = Object.fromEntries(
  Object.entries(report).map(([file, entry]) => [file, { size: entry.size, groups: entry.groups.map((g) => `${g.group}: ${g.minified} B min, ~${g.gzipEstimate} B gz (${(g.share * 100).toFixed(1)} %)`) }]),
);
console.log(JSON.stringify(summary, null, 2));
if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2));
