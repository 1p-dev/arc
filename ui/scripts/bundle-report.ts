/**
 * What a production build ships, chunk by chunk, and what each page's first load costs.
 *
 * Off unless `BUNDLE_REPORT=<dir>` is set for `vite build`; it then writes `<dir>/bundle-report.json` and
 * `<dir>/bundle-report.md`, outside `dist/`, so nothing it writes ships. With `BUNDLE_REPORT_BASE=<an earlier
 * bundle-report.json>` the summary sets the two builds side by side.
 *
 * It reads Rollup's own bundle (each chunk's static and dynamic imports, its CSS and the rendered size of every
 * module in it), so the numbers are the build's. A page's first load is the entry's static import closure plus the
 * page chunk's: what the browser fetches before that page can draw (index.html's modulepreload links, then the
 * route preload in lib/route-preload.ts). Gzip is level 9, as the build's .gz siblings are. Module sizes are
 * Rollup's rendered lengths before minification, so they rank what is in a chunk rather than weigh it.
 */
import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { Plugin } from "vite";
import { summary, type BundleReport, type ChunkRow, type FirstLoad, type Size } from "./bundle-report-summary";

function sizeOf(code: string | Uint8Array): Size {
  const bytes = typeof code === "string" ? Buffer.from(code, "utf8") : Buffer.from(code);
  return { raw: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length };
}

/** A module id as the report names it: `src/...` for the app's own files, the package name for a dependency. */
function sourceName(id: string, uiRoot: string): string {
  const clean = id.replace(/^\0/, "").split("?")[0];
  const marker = clean.lastIndexOf("/node_modules/");
  if (marker >= 0) {
    const parts = clean.slice(marker + "/node_modules/".length).split("/");
    return parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
  }
  return path.isAbsolute(clean) ? path.relative(uiRoot, clean).split(path.sep).join("/") : clean;
}

function staticClosure(start: string, rows: Map<string, ChunkRow>): string[] {
  const seen = new Set([start]);
  const stack = [start];
  while (stack.length > 0) {
    for (const next of rows.get(stack.pop() as string)?.imports ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        stack.push(next);
      }
    }
  }
  return [...seen];
}

function firstLoad(files: string[], rows: Map<string, ChunkRow>, cssSizes: Map<string, Size>): FirstLoad {
  const js = { raw: 0, gzip: 0 };
  const css = new Set<string>();
  for (const file of files) {
    const row = rows.get(file);
    if (!row) continue;
    js.raw += row.raw;
    js.gzip += row.gzip;
    for (const sheet of row.css) css.add(sheet);
  }
  const cssSize = { raw: 0, gzip: 0 };
  for (const sheet of css) {
    cssSize.raw += cssSizes.get(sheet)?.raw ?? 0;
    cssSize.gzip += cssSizes.get(sheet)?.gzip ?? 0;
  }
  return { js, css: cssSize, files: files.length };
}

/** Strongly connected groups of two or more chunks in the static import graph (Tarjan). */
function staticCycles(rows: Map<string, ChunkRow>): string[][] {
  let counter = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const groups: string[][] = [];
  const visit = (file: string) => {
    index.set(file, counter);
    low.set(file, counter);
    counter += 1;
    stack.push(file);
    onStack.add(file);
    for (const next of rows.get(file)?.imports ?? []) {
      if (!index.has(next)) {
        visit(next);
        low.set(file, Math.min(low.get(file) as number, low.get(next) as number));
      } else if (onStack.has(next)) {
        low.set(file, Math.min(low.get(file) as number, index.get(next) as number));
      }
    }
    if (low.get(file) === index.get(file)) {
      const group: string[] = [];
      let member: string;
      do {
        member = stack.pop() as string;
        onStack.delete(member);
        group.push(member);
      } while (member !== file);
      if (group.length > 1) groups.push(group.sort());
    }
  };
  for (const file of rows.keys()) if (!index.has(file)) visit(file);
  return groups;
}

export function bundleReport(outDir: string, basePath?: string): Plugin {
  const uiRoot = path.resolve(__dirname, "..");
  return {
    name: "bundle-report",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const moduleInfo = (id: string) => this.getModuleInfo(id);
      /** Shortest static import chain from `from` to the first module whose source name is `target`. */
      const chainTo = (from: string, target: string): string[] => {
        const parent = new Map<string, string | null>([[from, null]]);
        const queue = [from];
        while (queue.length > 0) {
          const id = queue.shift() as string;
          if (sourceName(id, uiRoot) === target) {
            const chain: string[] = [];
            for (let at: string | null = id; at; at = parent.get(at) ?? null) chain.unshift(sourceName(at, uiRoot));
            return chain.filter((name, i) => name !== chain[i - 1]);
          }
          for (const next of moduleInfo(id)?.importedIds ?? []) {
            if (!parent.has(next)) {
              parent.set(next, id);
              queue.push(next);
            }
          }
        }
        return [];
      };
      const rows = new Map<string, ChunkRow>();
      const cssSizes = new Map<string, Size>();
      const entryPackages = new Map<string, number>();
      let entryFile = "";
      let entryModule = "";
      const pageChunks = new Map<string, string>();
      const sourcesByChunk = new Map<string, Map<string, number>>();
      const modulesByChunk = new Map<string, string[]>();
      for (const output of Object.values(bundle)) {
        if (output.type === "asset") {
          if (output.fileName.endsWith(".css")) cssSizes.set(output.fileName, sizeOf(output.source));
          continue;
        }
        const bySource = new Map<string, number>();
        for (const [id, info] of Object.entries(output.modules)) {
          const name = sourceName(id, uiRoot);
          bySource.set(name, (bySource.get(name) ?? 0) + info.renderedLength);
        }
        sourcesByChunk.set(output.fileName, bySource);
        modulesByChunk.set(output.fileName, Object.keys(output.modules));
        const top = [...bySource.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
        // A lazily imported page whose chunk other chunks also import has no facade, so the page is found by the
        // module the app imports dynamically rather than by the chunk's facade.
        for (const id of Object.keys(output.modules)) {
          const name = sourceName(id, uiRoot);
          if (name.startsWith("src/pages/") && (moduleInfo(id)?.dynamicImporters.length ?? 0) > 0) pageChunks.set(name, output.fileName);
        }
        const css = [...((output as { viteMetadata?: { importedCss?: Set<string> } }).viteMetadata?.importedCss ?? [])];
        rows.set(output.fileName, {
          file: output.fileName,
          ...sizeOf(output.code),
          isEntry: output.isEntry,
          isDynamicEntry: output.isDynamicEntry,
          facade: output.facadeModuleId ? sourceName(output.facadeModuleId, uiRoot) : null,
          imports: output.imports,
          dynamicImports: output.dynamicImports,
          css,
          top,
        });
        if (output.isEntry) {
          entryFile = output.fileName;
          entryModule = output.facadeModuleId ?? "";
        }
      }
      const entryClosure = staticClosure(entryFile, rows);
      for (const file of entryClosure) {
        for (const [name, rendered] of sourcesByChunk.get(file) ?? []) entryPackages.set(name, (entryPackages.get(name) ?? 0) + rendered);
      }
      const entryRow = rows.get(entryFile) as ChunkRow;
      const pages: BundleReport["pages"] = {};
      for (const [page, chunk] of pageChunks) {
        const files = [...new Set([...entryClosure, ...staticClosure(chunk, rows)])];
        pages[page] = { chunk, firstLoad: firstLoad(files, rows, cssSizes) };
      }
      const packages = [...entryPackages.entries()].sort((a, b) => b[1] - a[1]);
      const entryModules = new Set(entryClosure.flatMap((file) => [...(modulesByChunk.get(file) ?? [])]));
      const why: Record<string, string[]> = {};
      const importers: Record<string, string[]> = {};
      for (const [name] of packages.slice(0, 30)) {
        why[name] = chainTo(entryModule, name);
        const from = new Set<string>();
        for (const id of entryModules) {
          if (sourceName(id, uiRoot) !== name) continue;
          for (const importer of moduleInfo(id)?.importers ?? []) {
            const importerName = sourceName(importer, uiRoot);
            if (entryModules.has(importer) && importerName !== name) from.add(importerName);
          }
        }
        importers[name] = [...from].sort();
      }
      const jsRows = [...rows.values()];
      const report: BundleReport = {
        totals: {
          js: jsRows.reduce((sum, row) => ({ raw: sum.raw + row.raw, gzip: sum.gzip + row.gzip }), { raw: 0, gzip: 0 }),
          css: [...cssSizes.values()].reduce((sum, s) => ({ raw: sum.raw + s.raw, gzip: sum.gzip + s.gzip }), { raw: 0, gzip: 0 }),
          jsChunks: jsRows.length,
          cssFiles: cssSizes.size,
        },
        entry: {
          file: entryFile,
          js: { raw: entryRow.raw, gzip: entryRow.gzip },
          firstLoad: firstLoad(entryClosure, rows, cssSizes),
          packages: packages.slice(0, 120),
          why,
          importers,
        },
        pages,
        cycles: staticCycles(rows),
        chunks: jsRows,
      };
      const base = basePath && fs.existsSync(basePath) ? (JSON.parse(fs.readFileSync(basePath, "utf8")) as BundleReport) : undefined;
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, "bundle-report.json"), JSON.stringify(report, null, 1));
      fs.writeFileSync(path.join(outDir, "bundle-report.md"), summary(report, base));
    },
  };
}
