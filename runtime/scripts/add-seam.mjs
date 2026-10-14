#!/usr/bin/env node
/**
 * add-seam -- register a migration seam everywhere it has to be registered.
 *
 *   node runtime/scripts/add-seam.mjs <name>
 *   node runtime/scripts/add-seam.mjs --check <name>
 *   node runtime/scripts/add-seam.mjs --check-all
 *
 * A seam (`player-one/plugin-sdk/<name>`) is one module and FOUR registrations, and
 * a lane that lands three of them gets a green type-check and a subpath the
 * package cannot serve, or a budget guard that has never heard of the graph
 * it should be bounding. This walks the list once, in order, and prints what
 * it changed.
 *
 * The registrations, and who owns each:
 *   1. the module            runtime/src/plugin-sdk/<name>.ts    -- YOURS, must exist first
 *   2. the entrypoint        runtime/scripts/lib/plugin-sdk-entrypoints/<name>.json
 *   3. the package export    runtime/package.json  "./plugin-sdk/<name>"
 *   4. the budget row        runtime/src/plugin-sdk/budgets/<name>.json
 *
 * THE PLUGIN-FACING HALF IS RETIRED (THE FLIP, chunk 23, f895662a9): the
 * ambient d.ts mirror, the harness sdk-mocks, real-seams.json and the
 * plugin-import census all served the plugin's own type-check and test
 * harness, and died with plugin/src and plugin/test. What a seam still IS
 * after the flip: a package subpath the surviving consumers (the container
 * pre-flight scripts, and any test that has not yet moved off the specifier)
 * resolve, bounded by the graph budget. The check also guards the tests
 * catch-all alias hygiene and discovers a seam whose entrypoint was lost in
 * a rebase from its budget artefact.
 *
 * The budget row is MEASURED, with the guard's own method (esbuild metafile,
 * BFS from the seam entry, count the reachable inputs) so the row and the test
 * cannot disagree. If the seam's graph reaches a channel extension the row is
 * NOT written: that is the defect the guard exists to catch, and writing the
 * `reachesChannelExtension` exception for you would bury it. The shortest
 * import chain is printed instead.
 *
 * What it deliberately does NOT do: delete anything, or commit.
 *
 * Options:
 *   --root <dir>     repository root (default: two levels above this file). The
 *                    test drives a temp fixture through this.
 *   --skip-measure   register without measuring; the budget row is left alone.
 *                    For a fixture, or when esbuild cannot resolve the graph yet.
 *   --check <name>   verify one seam's registrations; exit 1 listing the gaps.
 *   --check-all      the same over every entrypoint.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withSortedPluginSdkExports } from "./lib/plugin-sdk-entries.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = { positional: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const takesValue = ["exports", "root", "check"].includes(key);
      out.flags[key] = takesValue ? argv[++i] : true;
    } else {
      out.positional.push(arg);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const ROOT = path.resolve(args.flags.root ?? path.resolve(HERE, "..", ".."));

const paths = {
  seamModule: (name) => path.join(ROOT, "runtime/src/plugin-sdk", `${name}.ts`),
  entrypointsDir: path.join(ROOT, "runtime/scripts/lib/plugin-sdk-entrypoints"),
  entrypointFile: (name) => path.join(ROOT, "runtime/scripts/lib/plugin-sdk-entrypoints", `${name}.json`),
  packageJson: path.join(ROOT, "runtime/package.json"),
  testsVitest: path.join(ROOT, "platform-tests/vitest.config.ts"),
  budgetDir: path.join(ROOT, "runtime/src/plugin-sdk/budgets"),
  budgetFile: (name) => path.join(ROOT, "runtime/src/plugin-sdk/budgets", `${name}.json`),
};

const read = (file) => fs.readFileSync(file, "utf8");
const readJson = (file) => JSON.parse(read(file));
// Always LF: this repository commits LF and a script that writes CRLF on one
// developer's box shows up as a whole-file diff on everybody else's.
const write = (file, text) => fs.writeFileSync(file, text.replace(/\r\n/g, "\n"), "utf8");

const isMigrationSeam = (name) => name.startsWith("player-one-");

// ---------------------------------------------------------------- reads ----

function budgetRow(name) {
  const file = paths.budgetFile(name);
  if (!fs.existsSync(file)) {
    return null;
  }
  return readJson(file);
}

// ------------------------------------------------------------ the writes ---

function readEntrypoints() {
  if (!fs.existsSync(paths.entrypointsDir)) {
    return [];
  }
  return fs
    .readdirSync(paths.entrypointsDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .toSorted();
}

// ONE FILE PER SUBPATH, named for the subpath. The list used to be a single
// JSON array this appended to, so every lane's entry landed on the same line --
// the last one before the closing bracket -- and two lanes registering two
// unrelated seams on the same afternoon rebased into a conflict in a file
// neither had read (three times on 2026-08-29). Two new files cannot conflict:
// git has nothing to reconcile.
function addEntrypoint(name, changed) {
  const file = paths.entrypointFile(name);
  if (fs.existsSync(file)) {
    return;
  }
  fs.mkdirSync(paths.entrypointsDir, { recursive: true });
  write(file, `${JSON.stringify({ subpath: name }, null, 2)}\n`);
  changed.push(`entrypoint: wrote ${path.relative(ROOT, file)} (${readEntrypoints().length} entries)`);
}

// DERIVED, sorted, from the entrypoint files -- never appended to.
//
// This used to add one key after the last `./plugin-sdk` entry, which put every
// lane's export on the same line and is one of the four points that conflicted
// on 2026-08-29. Before that it rebuilt the block from the entrypoint list in
// THAT list's order, which silently re-sorted entries and put four other lanes'
// keys in one lane's diff (lane-10, same day). Sorting by name fixes both: the
// block is rebuilt every time, so it is stable, and each name lands at the
// position its own spelling dictates, which no other lane shares.
//
// The derivation is shared with sync-plugin-sdk-exports.mjs, so the tool a lane
// runs and the check CI runs cannot disagree.
function addPackageExport(name, changed) {
  const pkg = readJson(paths.packageJson);
  const existing = pkg.exports ?? {};
  const next = withSortedPluginSdkExports(existing, readEntrypoints());
  if (JSON.stringify(existing) === JSON.stringify(next)) {
    return;
  }
  pkg.exports = next;
  write(paths.packageJson, `${JSON.stringify(pkg, null, 2)}\n`);
  const key = name === "index" ? "./plugin-sdk" : `./plugin-sdk/${name}`;
  changed.push(`package.json: exports "${key}" (block re-derived in sorted order)`);
}

/**
 * The tests alias is NOT a registration any more -- see the header. What is
 * still worth checking is that the catch-all every seam now relies on is there,
 * and that nobody has re-added an entry that merely restates it.
 */
function aliasCoverage(name) {
  if (!fs.existsSync(paths.testsVitest)) {
    return { covered: true, redundant: false };
  }
  const text = read(paths.testsVitest);
  const covered = /find:\s*\/\^\(\?:easy\|openclaw\)\\\/plugin-sdk\\\/\(\.\+\)\$\//.test(text);
  const explicit = new RegExp(
    `find:\\s*/\\^\\(\\?:easy\\|openclaw\\)\\\\/plugin-sdk\\\\/${name}\\$/,\\s*\\n\\s*replacement:[^\\n]*src/plugin-sdk/${name}\\.ts`,
  );
  return { covered, redundant: explicit.test(text) };
}

// --------------------------------------------------------- measurement -----

/**
 * The guard's own method, copied from plugin-graph-budget.test.ts so the number
 * this writes and the number that test measures are produced the same way.
 */
const CHANNEL_EXTENSION = /^extensions\/(whatsapp|discord|slack|telegram|signal|matrix|irc|line|msteams|email)\//;

async function measure(name) {
  const { build } = await import("esbuild");
  const runtime = path.join(ROOT, "runtime");
  const entry = `src/plugin-sdk/${name}.ts`;
  const result = await build({
    entryPoints: [path.join(runtime, entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    metafile: true,
    write: false,
    outdir: path.join(runtime, "node_modules/.cache/add-seam"),
    logLevel: "silent",
    absWorkingDir: runtime,
    loader: { ".node": "copy" },
    external: ["@node-llama-cpp/*", "chromium-bidi/*"],
  });
  const inputs = result.metafile.inputs;
  const entryKey = Object.keys(inputs).find((n) => n === entry) ?? Object.keys(inputs).find((n) => n.endsWith(entry));
  if (!entryKey) {
    throw new Error(`entry ${entry} missing from metafile`);
  }
  const edges = new Map(
    Object.entries(inputs).map(([n, info]) => [n, info.imports.map((i) => i.path).filter((p) => inputs[p])]),
  );
  const parent = new Map([[entryKey, null]]);
  const queue = [entryKey];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const next of edges.get(current) ?? []) {
      if (parent.has(next)) {
        continue;
      }
      parent.set(next, current);
      queue.push(next);
    }
  }
  const reachable = [...parent.keys()];
  const hit = reachable.find((n) => CHANNEL_EXTENSION.test(n));
  let chain = null;
  if (hit) {
    const parts = [];
    let cursor = hit;
    while (cursor) {
      parts.push(cursor);
      cursor = parent.get(cursor) ?? null;
    }
    chain = parts.toReversed().join("\n    -> ");
  }
  return { modules: reachable.length, channelExtension: hit ?? null, chain };
}

// ONE FILE PER SEAM, named for the seam, carrying the ceiling and the note that
// says what the modules ARE. This used to append a row to the SEAM_BUDGETS array
// literal, which put every lane's row on the same line and is one of the four
// registration points that conflicted three times on 2026-08-29.
//
// An existing note is PRESERVED across a re-measure: the number is the tool's,
// the justification is the lane's, and silently dropping it would lose the only
// record of what a 3,500-module graph is made of.
function writeBudgetRow(name, modules, changed) {
  const file = paths.budgetFile(name);
  const existing = budgetRow(name);
  if (existing) {
    if (existing.modules === modules) {
      return;
    }
    const next = { ...existing, modules };
    write(file, `${JSON.stringify(next, null, 2)}\n`);
    changed.push(
      `budget: ${name} ${existing.modules} -> ${modules}` +
        (modules > existing.modules ? "  <-- RAISED, justify it in the note" : ""),
    );
    return;
  }
  fs.mkdirSync(paths.budgetDir, { recursive: true });
  write(
    file,
    `${JSON.stringify(
      {
        subpath: name,
        modules,
        note: [
          "Measured by scripts/add-seam.mjs with the guard's metafile method; reaches",
          "no channel extension. Replace this note with what the modules ARE.",
        ],
      },
      null,
      2,
    )}\n`,
  );
  changed.push(`budget: new file src/plugin-sdk/budgets/${name}.json at ${modules} modules`);
}

// ------------------------------------------------------------- the check ---

function checkSeam(name, context) {
  const gaps = [];
  const notes = [];

  if (!fs.existsSync(paths.seamModule(name))) {
    gaps.push(`module runtime/src/plugin-sdk/${name}.ts missing`);
  }
  if (!context.entrypoints.includes(name)) {
    gaps.push(`no entrypoint file scripts/lib/plugin-sdk-entrypoints/${name}.json`);
  }

  const exportKey = `./plugin-sdk/${name}`;
  const exported = context.pkgExports[exportKey];
  if (!exported) {
    gaps.push(`package.json has no "${exportKey}" export`);
  } else if (exported.default !== `./dist/plugin-sdk/${name}.js`) {
    gaps.push(`package.json export for ${name} points at ${exported.default}`);
  }

  // The ambient-mirror and harness-mock gaps retired with the plugin (THE
  // FLIP): there is no plugin type-check to mirror for and no harness to mock.

  if (isMigrationSeam(name)) {
    const alias = aliasCoverage(name);
    if (!alias.covered) {
      gaps.push("platform-tests/vitest.config.ts has no last-resort catch-all -- nothing resolves the seam");
    }
    if (alias.redundant) {
      gaps.push("an explicit platform-tests/vitest.config.ts alias that only restates the catch-all");
    }
    if (!budgetRow(name)) {
      gaps.push(`no budget file src/plugin-sdk/budgets/${name}.json`);
    }
  }
  return { name, gaps, notes };
}

/**
 * Seam names with an artefact on disk but no entrypoint file.
 *
 * `--check-all` iterates the REGISTERED entrypoints, so a seam that lost its
 * registration is not a gap in that list -- it is absent from it, and the run
 * reports "0 with gaps" while the seam sits there with a module, a mock and a
 * parity test. That happened on 2026-08-29: a rebase onto the per-file
 * registration dropped two seams' entrypoints, the check stayed green, and the
 * only thing that noticed was looking for the four files by name.
 *
 * The three directories below hold artefacts that exist ONLY for a seam, so a
 * name appearing in one without an entrypoint is unambiguous. `plugin-sdk/*.ts`
 * is deliberately NOT one of them: that directory also holds modules that are
 * not seams, and treating every file there as one would invent gaps.
 */
function orphanedSeamNames(entrypoints) {
  const known = new Set(entrypoints);
  const found = new Set();
  const add = (dir, pattern) => {
    if (!fs.existsSync(dir)) {
      return;
    }
    for (const entry of fs.readdirSync(dir)) {
      const match = pattern.exec(entry);
      if (match && !known.has(match[1])) {
        found.add(match[1]);
      }
    }
  };
  // Budget files are the one seam-only artefact left (the sdk-mocks and the
  // ambient d.ts directories retired with the plugin).
  add(paths.budgetDir, /^([\w-]+)\.json$/);
  // The default string order, spelled out because the rule wants a comparator.
  return [...found].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function checkContext() {
  return {
    entrypoints: readEntrypoints(),
    pkgExports: readJson(paths.packageJson).exports ?? {},
  };
}

// ------------------------------------------------------------------ main ---

async function main() {
  if (args.flags["check-all"]) {
    const context = checkContext();
    const orphans = orphanedSeamNames(context.entrypoints);
    const results = [...context.entrypoints, ...orphans]
      .filter((entry) => entry !== "index")
      .map((entry) => checkSeam(entry, context));
    const bad = results.filter((r) => r.gaps.length > 0);
    for (const result of bad) {
      console.log(result.name);
      for (const gap of result.gaps) {
        console.log(`  - ${gap}`);
      }
    }
    console.log(`\n${results.length} seams checked, ${bad.length} with gaps.`);
    process.exit(bad.length > 0 ? 1 : 0);
  }

  if (args.flags.check) {
    const name = args.flags.check;
    const result = checkSeam(name, checkContext());
    for (const note of result.notes) {
      console.log(`note: ${note}`);
    }
    if (result.gaps.length === 0) {
      console.log(`${name}: all registrations consistent.`);
      process.exit(0);
    }
    console.log(`${name}: ${result.gaps.length} missing`);
    for (const gap of result.gaps) {
      console.log(`  - ${gap}`);
    }
    process.exit(1);
  }

  const name = args.positional[0];
  if (!name) {
    console.error("usage: add-seam.mjs <name> | --check <name> | --check-all");
    process.exit(2);
  }
  if (!/^[\w-]+$/.test(name)) {
    console.error(`add-seam: "${name}" is not a subpath name`);
    process.exit(2);
  }
  if (!fs.existsSync(paths.seamModule(name))) {
    console.error(
      `add-seam: write runtime/src/plugin-sdk/${name}.ts first -- this registers a seam, it does not invent one`,
    );
    process.exit(2);
  }

  const changed = [];
  addEntrypoint(name, changed);
  addPackageExport(name, changed);

  if (args.flags["skip-measure"]) {
    changed.push("SEAM_BUDGETS: not measured (--skip-measure)");
  } else {
    const measured = await measure(name);
    if (measured.channelExtension) {
      console.error(
        `add-seam: ${name} reaches a channel extension (${measured.channelExtension}).\n` +
          `  ${measured.chain}\n` +
          "No budget row written. Cut that edge; the seam is not ready.",
      );
      changed.push("SEAM_BUDGETS: REFUSED, the seam reaches a channel extension");
      report(name, changed);
      process.exit(1);
    }
    writeBudgetRow(name, measured.modules, changed);
  }
  report(name, changed);
}

function report(name, changed) {
  console.log(`add-seam ${name}`);
  if (changed.length === 0) {
    console.log("  (nothing to do -- already registered)");
  }
  for (const line of changed) {
    console.log(`  * ${line}`);
  }
  console.log("\nstill yours:");
  console.log("  - a deletion condition naming the seam's surviving consumers");
  console.log("  - pnpm plugin-sdk:api:check, and the budget file's note saying what the modules ARE");
}

main().catch((error) => {
  console.error(`add-seam: ${error.message}`);
  process.exit(1);
});
