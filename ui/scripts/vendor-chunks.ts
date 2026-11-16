/**
 * The long-lived vendor chunks: the third-party code every page loads first, kept apart from the app's own code so a
 * deploy that changes only the app leaves their hashed files, and the browser's year-long cache of them, as they were.
 *
 * Only a module the entry imports statically joins one of these chunks. A library that only a lazy page or feature
 * uses stays where Rollup puts it, beside that page, so a vendor chunk can never drag a lazy library into the first
 * load. Three chunks rather than one: React and the router change least, the UI kit next, and everything else the
 * shell needs (data, validation, toasts) most, so a version bump in one leaves the other two cached.
 *
 * The groups are ordered, and a module a vendor chunk imports joins that chunk's group or an earlier one: Rollup's
 * CommonJS helpers go with React, `tslib` with the UI kit that imports it, the app's package shims (vite.config.ts
 * `resolve.alias`) with the package that needs them. A vendor chunk therefore never imports a later one or the
 * entry, and no two chunks import each other, which would leave their evaluation order to Rollup's guess (the bundle
 * report, scripts/bundle-report.ts, lists any static cycle between chunks).
 *
 * A module the build keeps no code of, such as `lucide-react`'s entry file, which only re-exports every icon, is
 * neither walked through nor named: its re-exports are whatever its importers use, which Rollup traces binding by
 * binding, while a module named here takes all its static imports into the same chunk with it. Naming it put every
 * icon any lazy page draws into `vendor-ui` (83 KB before minification, 2026-11-15); the icons the entry uses now
 * stay in the entry's own chunk, and the rest with the pages that draw them.
 */
import type { Rollup } from "vite";

/** The named groups in order; a package matches the first whose pattern takes its name. */
const VENDOR_GROUPS: Array<[chunk: string, packages: RegExp]> = [
  ["vendor-react", /^(react|react-dom|scheduler|react-router|react-router-dom|@remix-run\/router|use-sync-external-store)$/],
  [
    "vendor-ui",
    /^(@radix-ui\/.+|@floating-ui\/.+|react-remove-scroll|react-remove-scroll-bar|react-style-singleton|use-callback-ref|use-sidecar|aria-hidden|get-nonce|detect-node-es|class-variance-authority|clsx|tailwind-merge|lucide-react)$/,
  ],
];
/** Every other package the entry imports. */
const OTHER_VENDOR = "vendor";
const CHUNK_NAMES = [...VENDOR_GROUPS.map(([chunk]) => chunk), OTHER_VENDOR];

/** The package a module id belongs to, or null for the app's own code and the bundler's helpers. */
export function packageOf(id: string): string | null {
  const clean = id.replace(/^\0/, "").split("?")[0];
  const marker = clean.lastIndexOf("/node_modules/");
  if (marker < 0) return null;
  const parts = clean.slice(marker + "/node_modules/".length).split("/");
  return parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
}

/** The rank of a package's group in CHUNK_NAMES. */
export function groupRank(packageName: string): number {
  const rank = VENDOR_GROUPS.findIndex(([, packages]) => packages.test(packageName));
  return rank < 0 ? VENDOR_GROUPS.length : rank;
}

/** What the grouping reads of the module graph. */
export type ModuleGraph = {
  entryIds: string[];
  importedIds: (id: string) => readonly string[];
  /** Whether the build keeps any of the module's own code (Rollup's `isIncluded`); a re-export barrel has none. */
  hasCode: (id: string) => boolean;
};

/**
 * Each module's vendor group, by rank: packages by their name, then every module a grouped module imports, the app's
 * own included, pulled down to the lowest rank among its importers. Only the entry's static graph is grouped, walked
 * through modules with code of their own, and only modules with code are named.
 */
export function assignVendorGroups({ entryIds, importedIds, hasCode }: ModuleGraph): Map<string, number> {
  const entries = new Set(entryIds);
  const eager = new Set<string>();
  const stack = [...entryIds];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (eager.has(id)) continue;
    eager.add(id);
    if (entries.has(id) || hasCode(id)) stack.push(...importedIds(id));
  }
  const ranks = new Map<string, number>();
  for (const id of eager) {
    const name = packageOf(id);
    if (name && hasCode(id)) ranks.set(id, groupRank(name));
  }
  const queue = [...ranks.keys()];
  while (queue.length > 0) {
    const id = queue.pop() as string;
    const rank = ranks.get(id) as number;
    for (const next of importedIds(id)) {
      if (!eager.has(next) || !hasCode(next)) continue;
      const current = ranks.get(next);
      if (current === undefined || current > rank) {
        ranks.set(next, rank);
        queue.push(next);
      }
    }
  }
  return ranks;
}

/** `build.rollupOptions.output.manualChunks`: the vendor chunks above, for modules in the entry's static graph. */
export function vendorChunks(): Rollup.GetManualChunk {
  let ranks: Map<string, number> | undefined;
  return (id, meta) => {
    ranks ??= assignVendorGroups({
      entryIds: [...meta.getModuleIds()].filter((moduleId) => meta.getModuleInfo(moduleId)?.isEntry),
      importedIds: (moduleId) => meta.getModuleInfo(moduleId)?.importedIds ?? [],
      hasCode: (moduleId) => meta.getModuleInfo(moduleId)?.isIncluded !== false,
    });
    const rank = ranks.get(id);
    return rank === undefined ? undefined : CHUNK_NAMES[rank];
  };
}
