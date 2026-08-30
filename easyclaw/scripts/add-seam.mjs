#!/usr/bin/env node
/**
 * add-seam -- register a migration seam everywhere it has to be registered.
 *
 *   node easyclaw/scripts/add-seam.mjs <name> --exports <file>
 *   node easyclaw/scripts/add-seam.mjs --check <name>
 *   node easyclaw/scripts/add-seam.mjs --check-all
 *
 * A seam (`easy/plugin-sdk/<name>`) is one module and SIX registrations, and a
 * lane that lands five of them gets a green type-check and a red plugin bundle,
 * or a green bundle and a harness suite that cannot mock the host boundary. The
 * round's log has both: 18 seams behind on the sdk-mock generator (lane-03), a
 * seam the type-check and the subpath check both passed but the bundler could
 * not resolve (easy-paths), two lanes adding the same SEAM_BUDGETS row within an
 * hour. This walks the list once, in order, and prints what it changed.
 *
 * The registrations, and who owns each:
 *   1. the module            easyclaw/src/plugin-sdk/<name>.ts    -- YOURS, must exist first
 *   2. the entrypoint        easyclaw/scripts/lib/plugin-sdk-entrypoints/<name>.json
 *   3. the package export    easyclaw/package.json  "./plugin-sdk/<name>"
 *   4. the ambient block     plugin/src/types/openclaw-plugin-sdk[-<name>].d.ts
 *   5. the tests alias       tests/vitest.config.ts (before the last-resort catch-all)
 *   6. the harness mock      plugin/test/sdk-mocks/<name>.ts, via the generator
 *   7. the budget row        easyclaw/src/plugin-sdk/plugin-graph-budget.test.ts
 *
 * `--exports <file>` is the BODY of the ambient block: the hand-written type
 * mirror, exactly as it would sit inside `declare module "easy/plugin-sdk/<name>"`.
 * This tool does not infer types from the seam module and should not: the
 * mirror is deliberate work, the seam-parity test is what keeps it honest, and
 * a generated mirror would agree with the source by construction and prove
 * nothing.
 *
 * The budget row is MEASURED, with the guard's own method (esbuild metafile,
 * BFS from the seam entry, count the reachable inputs) so the row and the test
 * cannot disagree. If the seam's graph reaches a channel extension the row is
 * NOT written: that is the defect the guard exists to catch, and writing the
 * `reachesChannelExtension` exception for you would bury it. The shortest
 * import chain is printed instead.
 *
 * What it deliberately does NOT do: touch plugin/test/real-seams.json (routing a
 * suite at the real gateway module is a judgement about that suite, not about
 * the seam), delete anything, or commit.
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
import { execFileSync } from "node:child_process";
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
  seamModule: (name) => path.join(ROOT, "easyclaw/src/plugin-sdk", `${name}.ts`),
  entrypointsDir: path.join(ROOT, "easyclaw/scripts/lib/plugin-sdk-entrypoints"),
  entrypointFile: (name) =>
    path.join(ROOT, "easyclaw/scripts/lib/plugin-sdk-entrypoints", `${name}.json`),
  packageJson: path.join(ROOT, "easyclaw/package.json"),
  typesDir: path.join(ROOT, "plugin/src/types"),
  testsVitest: path.join(ROOT, "tests/vitest.config.ts"),
  budgetDir: path.join(ROOT, "easyclaw/src/plugin-sdk/budgets"),
  budgetFile: (name) => path.join(ROOT, "easyclaw/src/plugin-sdk/budgets", `${name}.json`),
  pluginSrc: path.join(ROOT, "plugin/src"),
  sdkMocks: path.join(ROOT, "plugin/test/sdk-mocks"),
  realSeams: path.join(ROOT, "plugin/test/real-seams.json"),
  mockGenerator: path.join(ROOT, "plugin/scripts/generate-sdk-mocks.mjs"),
};

const read = (file) => fs.readFileSync(file, "utf8");
const readJson = (file) => JSON.parse(read(file));
// Always LF: this repository commits LF and a script that writes CRLF on one
// developer's box shows up as a whole-file diff on everybody else's.
const write = (file, text) => fs.writeFileSync(file, text.replace(/\r\n/g, "\n"), "utf8");

const isMigrationSeam = (name) => name.startsWith("easy-");

// ---------------------------------------------------------------- reads ----

/**
 * Subpaths the PLUGIN imports, so we know which registrations are mandatory.
 *
 * `.d.ts` files are skipped and the match is anchored on an import form. A bare
 * string search counts `declare module "easy/plugin-sdk/plugin-entry"` as an
 * import of itself, and the check then demands a harness mock for a subpath the
 * plugin only declares -- which is how this tool first reported four gaps that
 * were its own.
 *
 * `plugin/index.ts` and `plugin/scripts` are scanned as well as `plugin/src`,
 * for the reason recorded over `generate-sdk-mocks.mjs`: a seam whose only
 * consumer is the plugin ROOT file read as "not imported", so `--check` asked
 * for no harness mock and `--check-all` answered zero gaps while
 * `easy-agent-management` and `easy-llm-capture-hooks` had no mock at all.
 * A tool that cannot see a consumer reports the absence of a requirement, not
 * a gap, which is the quietest way for this check to be wrong.
 */
function pluginImportedSubpaths() {
  const found = new Set();
  const spec = /(?:from|import|require)\s*\(?\s*["'](?:easy|openclaw)\/plugin-sdk\/([\w-]+)["']/g;
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
        for (const match of read(full).matchAll(spec)) found.add(match[1]);
      }
    }
  };
  walk(paths.pluginSrc);
  walk(path.join(ROOT, "plugin/scripts"));
  const rootEntry = path.join(ROOT, "plugin/index.ts");
  if (fs.existsSync(rootEntry)) {
    for (const match of read(rootEntry).matchAll(spec)) found.add(match[1]);
  }
  return found;
}

/**
 * The file holding `declare module "easy/plugin-sdk/<name>"`, if any.
 *
 * The whole of plugin/src is searched, not just src/types: `sandbox` and
 * `temp-path` declare themselves in plugin/src directly. New blocks go in
 * src/types, where the other forty-odd live.
 */
function ambientDeclarationFiles() {
  const files = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".d.ts")) files.push(full);
    }
  };
  walk(paths.pluginSrc);
  return files;
}

function findAmbientBlock(name) {
  const needle = `declare module "easy/plugin-sdk/${name}" {`;
  for (const full of ambientDeclarationFiles()) {
    const text = read(full);
    const start = text.indexOf(needle);
    if (start === -1) continue;
    // The convention in these files is a top-level closing brace in column 0.
    const end = text.indexOf("\n}", start);
    if (end === -1) throw new Error(`${path.relative(ROOT, full)}: unterminated block for ${name}`);
    return { file: full, start, end: end + 2, text };
  }
  return null;
}

function budgetRow(name) {
  const file = paths.budgetFile(name);
  if (!fs.existsSync(file)) return null;
  return readJson(file);
}

// ------------------------------------------------------------ the writes ---

function readEntrypoints() {
  if (!fs.existsSync(paths.entrypointsDir)) return [];
  return fs
    .readdirSync(paths.entrypointsDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .sort();
}

// ONE FILE PER SUBPATH, named for the subpath. The list used to be a single
// JSON array this appended to, so every lane's entry landed on the same line --
// the last one before the closing bracket -- and two lanes registering two
// unrelated seams on the same afternoon rebased into a conflict in a file
// neither had read (three times on 2026-08-29). Two new files cannot conflict:
// git has nothing to reconcile.
function addEntrypoint(name, changed) {
  const file = paths.entrypointFile(name);
  if (fs.existsSync(file)) return;
  fs.mkdirSync(paths.entrypointsDir, { recursive: true });
  write(file, `${JSON.stringify({ subpath: name }, null, 2)}\n`);
  changed.push(
    `entrypoint: wrote ${path.relative(ROOT, file)} (${readEntrypoints().length} entries)`,
  );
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
  if (JSON.stringify(existing) === JSON.stringify(next)) return;
  pkg.exports = next;
  write(paths.packageJson, `${JSON.stringify(pkg, null, 2)}\n`);
  const key = name === "index" ? "./plugin-sdk" : `./plugin-sdk/${name}`;
  changed.push(`package.json: exports "${key}" (block re-derived in sorted order)`);
}

function addAmbientBlock(name, exportsFile, changed) {
  if (!exportsFile) {
    throw new Error("--exports <file> is required: the body of the ambient declaration");
  }
  const raw = read(path.resolve(exportsFile)).replace(/\r\n/g, "\n").replace(/\s+$/, "");
  const firstReal = raw.split("\n").find((line) => line.trim().length > 0) ?? "";
  const body = firstReal.startsWith("  ")
    ? raw
    : raw
        .split("\n")
        .map((line) => (line.trim() ? `  ${line}` : line))
        .join("\n");
  const block = `declare module "easy/plugin-sdk/${name}" {\n${body}\n}`;

  const existing = findAmbientBlock(name);
  if (existing) {
    const current = existing.text.slice(existing.start, existing.end);
    if (current === block) return;
    write(existing.file, existing.text.slice(0, existing.start) + block + existing.text.slice(existing.end));
    changed.push(`ambient d.ts: updated the block in ${path.relative(ROOT, existing.file)}`);
    return;
  }
  fs.mkdirSync(paths.typesDir, { recursive: true });
  const file = path.join(paths.typesDir, `openclaw-plugin-sdk-${name}.d.ts`);
  write(file, `${block}\n`);
  changed.push(`ambient d.ts: wrote ${path.relative(ROOT, file)}`);
}

/**
 * The tests alias is NOT a registration any more -- see the header. What is
 * still worth checking is that the catch-all every seam now relies on is there,
 * and that nobody has re-added an entry that merely restates it.
 */
function aliasCoverage(name) {
  if (!fs.existsSync(paths.testsVitest)) return { covered: true, redundant: false };
  const text = read(paths.testsVitest);
  const covered = /find:\s*\/\^\(\?:easy\|openclaw\)\\\/plugin-sdk\\\/\(\.\+\)\$\//.test(text);
  const explicit = new RegExp(
    `find:\\s*/\\^\\(\\?:easy\\|openclaw\\)\\\\/plugin-sdk\\\\/${name}\\$/,\\s*\\n\\s*replacement:[^\\n]*src/plugin-sdk/${name}\\.ts`,
  );
  return { covered, redundant: explicit.test(text) };
}

function runMockGenerator(changed) {
  if (!fs.existsSync(paths.mockGenerator)) return;
  const output = execFileSync(process.execPath, [paths.mockGenerator], {
    cwd: path.dirname(path.dirname(paths.mockGenerator)),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Report the generator only when it wrote something. It runs on every
  // invocation -- it has to, the mocks are derived from plugin/src's imports --
  // but a line saying "ran" on a no-op run would make this tool look like it
  // changes the tree every time, and then nobody would trust "nothing to do".
  const counts = output.match(/(\d+) generated, (\d+) extended/);
  const touched = counts ? Number(counts[1]) + Number(counts[2]) : 1;
  if (touched > 0) changed.push(`sdk-mock generator: ${output.trim().replace(/^sdk-mocks: /, "")}`);
}

// --------------------------------------------------------- measurement -----

/**
 * The guard's own method, copied from plugin-graph-budget.test.ts so the number
 * this writes and the number that test measures are produced the same way.
 */
const CHANNEL_EXTENSION =
  /^extensions\/(whatsapp|discord|slack|telegram|signal|matrix|irc|line|msteams|email)\//;

async function measure(name) {
  const { build } = await import("esbuild");
  const easyclaw = path.join(ROOT, "easyclaw");
  const entry = `src/plugin-sdk/${name}.ts`;
  const result = await build({
    entryPoints: [path.join(easyclaw, entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    metafile: true,
    write: false,
    outdir: path.join(easyclaw, "node_modules/.cache/add-seam"),
    logLevel: "silent",
    absWorkingDir: easyclaw,
    loader: { ".node": "copy" },
    external: ["@node-llama-cpp/*", "chromium-bidi/*"],
  });
  const inputs = result.metafile.inputs;
  const entryKey =
    Object.keys(inputs).find((n) => n === entry) ??
    Object.keys(inputs).find((n) => n.endsWith(entry));
  if (!entryKey) throw new Error(`entry ${entry} missing from metafile`);
  const edges = new Map(
    Object.entries(inputs).map(([n, info]) => [n, info.imports.map((i) => i.path).filter((p) => inputs[p])]),
  );
  const parent = new Map([[entryKey, null]]);
  const queue = [entryKey];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const next of edges.get(current) ?? []) {
      if (parent.has(next)) continue;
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
    chain = parts.reverse().join("\n    -> ");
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
    if (existing.modules === modules) return;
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
  const imported = context.imported.has(name);

  if (!fs.existsSync(paths.seamModule(name))) gaps.push(`module easyclaw/src/plugin-sdk/${name}.ts missing`);
  if (!context.entrypoints.includes(name))
    gaps.push(`no entrypoint file scripts/lib/plugin-sdk-entrypoints/${name}.json`);

  const exportKey = `./plugin-sdk/${name}`;
  const exported = context.pkgExports[exportKey];
  if (!exported) gaps.push(`package.json has no "${exportKey}" export`);
  else if (exported.default !== `./dist/plugin-sdk/${name}.js`) gaps.push(`package.json export for ${name} points at ${exported.default}`);

  const ambient = findAmbientBlock(name);
  if (!ambient && imported) gaps.push("no ambient declare block in plugin/src/types");
  else if (!ambient) notes.push("no ambient block (plugin/src does not import it)");

  const hasMock = fs.existsSync(path.join(paths.sdkMocks, `${name}.ts`));
  const isReal = Object.prototype.hasOwnProperty.call(context.realSeams, name);
  if (imported && !hasMock && !isReal) gaps.push("no harness mock and not in real-seams.json (run generate-sdk-mocks.mjs)");
  if (hasMock && isReal) gaps.push("both a harness mock AND a real-seams.json entry -- the mock is inert");

  if (isMigrationSeam(name)) {
    const alias = aliasCoverage(name);
    if (!alias.covered)
      gaps.push("tests/vitest.config.ts has no last-resort catch-all -- nothing resolves the seam");
    if (alias.redundant)
      gaps.push("an explicit tests/vitest.config.ts alias that only restates the catch-all");
    if (!budgetRow(name)) gaps.push(`no budget file src/plugin-sdk/budgets/${name}.json`);
  }
  return { name, gaps, notes, imported };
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
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir)) {
      const match = pattern.exec(entry);
      if (match && !known.has(match[1])) found.add(match[1]);
    }
  };
  add(paths.sdkMocks, /^([\w-]+)\.ts$/);
  add(paths.budgetDir, /^([\w-]+)\.json$/);
  // The ambient files are read for the subpaths they DECLARE, never for their
  // own names: they are named for a topic and one file can declare several
  // subpaths (`openclaw-plugin-sdk-media.d.ts` declares `agent-runtime` and
  // `media-understanding-runtime`, and no subpath called `media` exists). The
  // filename heuristic reported three such names as gaps on its first run,
  // which is how this came to read the contents instead.
  if (fs.existsSync(paths.typesDir)) {
    for (const entry of fs.readdirSync(paths.typesDir)) {
      if (!entry.endsWith(".d.ts")) continue;
      const text = read(path.join(paths.typesDir, entry));
      for (const match of text.matchAll(/declare module "(?:easy|openclaw)\/plugin-sdk\/([\w-]+)"/g)) {
        if (!known.has(match[1])) found.add(match[1]);
      }
    }
  }
  return [...found].sort();
}

function checkContext() {
  return {
    entrypoints: readEntrypoints(),
    pkgExports: readJson(paths.packageJson).exports ?? {},
    realSeams: fs.existsSync(paths.realSeams)
      ? Object.fromEntries(Object.entries(readJson(paths.realSeams)).filter(([k]) => !k.startsWith("_")))
      : {},
    imported: pluginImportedSubpaths(),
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
      console.log(`${result.name}${result.imported ? " (imported by plugin/src)" : ""}`);
      for (const gap of result.gaps) console.log(`  - ${gap}`);
    }
    console.log(`\n${results.length} seams checked, ${bad.length} with gaps.`);
    process.exit(bad.length > 0 ? 1 : 0);
  }

  if (args.flags.check) {
    const name = args.flags.check;
    const result = checkSeam(name, checkContext());
    for (const note of result.notes) console.log(`note: ${note}`);
    if (result.gaps.length === 0) {
      console.log(`${name}: all registrations consistent.`);
      process.exit(0);
    }
    console.log(`${name}: ${result.gaps.length} missing`);
    for (const gap of result.gaps) console.log(`  - ${gap}`);
    process.exit(1);
  }

  const name = args.positional[0];
  if (!name) {
    console.error("usage: add-seam.mjs <name> --exports <file> | --check <name> | --check-all");
    process.exit(2);
  }
  if (!/^[\w-]+$/.test(name)) {
    console.error(`add-seam: "${name}" is not a subpath name`);
    process.exit(2);
  }
  if (!fs.existsSync(paths.seamModule(name))) {
    console.error(`add-seam: write easyclaw/src/plugin-sdk/${name}.ts first -- this registers a seam, it does not invent one`);
    process.exit(2);
  }

  const changed = [];
  addEntrypoint(name, changed);
  addPackageExport(name, changed);
  addAmbientBlock(name, args.flags.exports, changed);
  runMockGenerator(changed);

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
  if (changed.length === 0) console.log("  (nothing to do -- already registered)");
  for (const line of changed) console.log(`  * ${line}`);
  console.log("\nstill yours:");
  console.log("  - a seam-parity test beside the seam, and a deletion condition naming consumers by chunk");
  console.log("  - node plugin/scripts/build.mjs (the bundler is the only thing that proves resolution)");
  console.log("  - pnpm plugin-sdk:api:check, and the budget file's note saying what the modules ARE");
}

main().catch((error) => {
  console.error(`add-seam: ${error.message}`);
  process.exit(1);
});
