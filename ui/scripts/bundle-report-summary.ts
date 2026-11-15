/**
 * The bundle report's shape, and the Markdown summary written beside its JSON (bundle-report.ts makes both).
 */

/** The pages the summary names, by the source module their route renders. */
const NAMED_PAGES: Array<[label: string, module: string]> = [
  ["/ and /chat/... (Index)", "src/pages/Index.tsx"],
  ["/admin (AdminOverview)", "src/pages/admin/AdminOverview.tsx"],
  ["/admin/models (AdminModels)", "src/pages/admin/AdminModels.tsx"],
  ["/admin/usage (Usage)", "src/pages/Usage.tsx"],
];

export type Size = { raw: number; gzip: number };
export type ChunkRow = Size & {
  file: string;
  isEntry: boolean;
  isDynamicEntry: boolean;
  facade: string | null;
  imports: string[];
  dynamicImports: string[];
  css: string[];
  /** Largest sources in the chunk, by rendered length. */
  top: Array<[source: string, rendered: number]>;
};
export type FirstLoad = { js: Size; css: Size; files: number };
export type BundleReport = {
  totals: { js: Size; css: Size; jsChunks: number; cssFiles: number };
  entry: {
    file: string;
    js: Size;
    firstLoad: FirstLoad;
    packages: Array<[name: string, rendered: number]>;
    /** For each of the entry's largest sources, the static import chain that brings it in from the entry module. */
    why: Record<string, string[]>;
    /** For each of the entry's largest sources, every source in the entry's closure that imports it statically. */
    importers: Record<string, string[]>;
  };
  pages: Record<string, { chunk: string; firstLoad: FirstLoad }>;
  /** Chunks that statically import each other, directly or through others: evaluation order is then Rollup's guess. */
  cycles: string[][];
  chunks: ChunkRow[];
};

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;
const delta = (now: number, before: number | undefined) =>
  before === undefined ? "" : ` (${now - before >= 0 ? "+" : ""}${kb(now - before)})`;

export function summary(report: BundleReport, base: BundleReport | undefined): string {
  const lines: string[] = ["# Bundle report", ""];
  const t = report.totals;
  const b = base?.totals;
  lines.push("| | now | before |", "| --- | --- | --- |");
  lines.push(`| entry JS gzip | ${kb(report.entry.js.gzip)} | ${base ? kb(base.entry.js.gzip) : ""} |`);
  lines.push(`| entry first load JS gzip (entry and its static imports) | ${kb(report.entry.firstLoad.js.gzip)} | ${base ? kb(base.entry.firstLoad.js.gzip) : ""} |`);
  lines.push(`| total JS raw / gzip | ${kb(t.js.raw)} / ${kb(t.js.gzip)} | ${b ? `${kb(b.js.raw)} / ${kb(b.js.gzip)}` : ""} |`);
  lines.push(`| total CSS raw / gzip | ${kb(t.css.raw)} / ${kb(t.css.gzip)} | ${b ? `${kb(b.css.raw)} / ${kb(b.css.gzip)}` : ""} |`);
  lines.push(`| JS chunks | ${t.jsChunks} | ${b ? b.jsChunks : ""} |`);
  lines.push(`| JS chunks under 2 KB gzip | ${report.chunks.filter((c) => c.gzip < 2048).length} | ${base ? base.chunks.filter((c) => c.gzip < 2048).length : ""} |`);
  lines.push(`| static chunk cycles | ${report.cycles.length} | ${base ? base.cycles.length : ""} |`);
  lines.push("", "## First load per page (JS gzip, CSS gzip, files)", "", "| page | now | before |", "| --- | --- | --- |");
  for (const [label, module] of NAMED_PAGES) {
    const page = report.pages[module];
    const old = base?.pages[module];
    const cell = (p: BundleReport["pages"][string] | undefined) => (p ? `${kb(p.firstLoad.js.gzip)} JS, ${kb(p.firstLoad.css.gzip)} CSS, ${p.firstLoad.files} files` : "missing");
    lines.push(`| ${label} | ${cell(page)}${page && old ? delta(page.firstLoad.js.gzip, old.firstLoad.js.gzip) : ""} | ${base ? cell(old) : ""} |`);
  }
  lines.push("", "## Heaviest first loads", "", "| page | JS gzip | files |", "| --- | --- | --- |");
  const heaviest = Object.entries(report.pages).sort((a, b2) => b2[1].firstLoad.js.gzip - a[1].firstLoad.js.gzip).slice(0, 12);
  for (const [module, page] of heaviest) lines.push(`| ${module} | ${kb(page.firstLoad.js.gzip)} | ${page.firstLoad.files} |`);
  lines.push("", "## What the entry chunk carries (rendered, before minification)", "", "| source | rendered |", "| --- | --- |");
  for (const [name, rendered] of report.entry.packages.slice(0, 40)) lines.push(`| ${name} | ${kb(rendered)} |`);
  lines.push("", "## Why the entry's largest sources are in it (static import chain)", "");
  for (const [name, chain] of Object.entries(report.entry.why)) {
    lines.push(`- ${name}: ${chain.join(" > ")}`, `  - imported by: ${report.entry.importers[name]?.join(", ") ?? ""}`);
  }
  lines.push("", "## Largest chunks", "", "| chunk | raw | gzip | largest sources |", "| --- | --- | --- | --- |");
  for (const chunk of [...report.chunks].sort((a, b2) => b2.gzip - a.gzip).slice(0, 30)) {
    lines.push(`| ${chunk.file}${chunk.isEntry ? " (entry)" : ""} | ${kb(chunk.raw)} | ${kb(chunk.gzip)} | ${chunk.top.slice(0, 4).map(([s]) => s).join(", ")} |`);
  }
  if (report.cycles.length > 0) {
    lines.push("", "## Static chunk cycles", "");
    for (const group of report.cycles) lines.push(`- ${group.join(" <-> ")}`);
  }
  return `${lines.join("\n")}\n`;
}
