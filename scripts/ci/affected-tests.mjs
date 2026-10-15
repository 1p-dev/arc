#!/usr/bin/env node
/**
 * Which of a lane's tests a set of changed files can affect: the GRAPH STAGE.
 *
 *   node scripts/ci/affected-tests.mjs --root <repo> --lane <lane> --dir <lane dir>
 *     --command "<the lane's command>" [--shard <i>/<n>] --changed <list>
 *     --reach <glob,...> --hits <lane-scope hits json> --out <selection.json>
 *     --select-out <file for test-parallel's PLAYER_ONE_TEST_SELECT_FILE>
 *
 * scripts/test-all.sh runs this for a lane scripts/lane-scope.py called a
 * `candidate` (a graph lane with a changed module in its reach, or a test that
 * names or walks a changed path). It answers on stdout, one key=value a line:
 *
 *   scope=affected|all|none|full   run the selection | every test is affected,
 *                                  run the lane as it is | nothing is affected |
 *                                  a change import tracing cannot see: run whole
 *   reason=<token>                 why, for full
 *   affected=<N> total=<M>         N of the M tests this lane (or slice) runs
 *   breakdown=<g>/<r>/<o>          selected by import, by name, as opaque
 *   command=<shell>                for affected: what to run, in the lane's dir
 *
 * and writes the evidence to --out. It exits 3 when it cannot model the lane
 * (a command it cannot parse, a vitest without the walker it needs); any
 * non-zero exit makes test-all.sh run the lane whole. A selection failure is
 * never a skip.
 *
 * VITEST'S OWN GRAPH. The selection is vitest's: the lane's own vitest is
 * loaded from the lane's package, its own config is resolved by createVitest,
 * its own glob and its own sequencer's `shard()` give the M tests this slice
 * runs, and the walker `vitest related` uses
 * (`vitest.specifications.getTestDependencies`, present in 3.2 and 4.1) gives
 * each test's static and dynamic imports. Nothing here is a hand-written table
 * from paths to tests. What this adds runs the other way: every rule below
 * ADDS tests or makes the lane full, because the graph only shows what is
 * imported.
 *
 *   FULL when a changed file is a dependency of the config itself (vite's
 *   configFileDependencies: the alias tables, the timeout helper) or of
 *   anything a test runs without importing it (setupFiles, globalSetup, a
 *   custom runner): those run for every test and no test's graph holds them.
 *
 *   FULL when a test's graph leaves the lane's declared reach: the path stage
 *   decided "no change in reach" against that list, so a test outside it means
 *   the list is wrong, and a warning names the path.
 *
 *   BY NAME: tests and helpers whose text names a changed file, walks a
 *   directory holding one, or builds a path to it from their own location
 *   (lane-scope.py's reference, walker and rooted rules), and the tests a
 *   changed snapshot belongs to -- with every test that imports such a
 *   helper.
 *
 *   OPAQUE: a test whose graph reaches runtime/dist (the eight plugin-sdk
 *   aliases platform-tests resolves through the build) is selected on any
 *   runtime change; one that reaches a loader in scripts/ci/opaque-edges.json
 *   on any change under what that loader loads; one that spawns a process,
 *   loads through jiti or starts a worker (or imports a helper that does) on
 *   any change in reach; and one that imports a module by a computed path
 *   (or imports a helper that does) on any change in reach, or under a
 *   read-only root it builds a path into (the runtime's *.ui-parity tests
 *   load ui/src modules), since nothing the loaded module imports is in its
 *   graph.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXIT_CANNOT_MODEL = 3;

class CannotModel extends Error {}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      throw new CannotModel(`unexpected argument ${arg}`);
    }
    const eq = arg.indexOf("=");
    if (eq > 0) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      out[arg.slice(2)] = argv[i + 1] ?? "";
      i += 1;
    }
  }
  return out;
}

// ── Globs, the same dialect as scripts/lane-scope.py ─────────────────────────

const globCache = new Map();
export function globToRegExp(pattern) {
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (pattern.startsWith("**/", i)) {
      out += "(?:.*/)?";
      i += 2;
    } else if (pattern.startsWith("**", i)) {
      out += ".*";
      i += 1;
    } else if (c === "*") {
      out += "[^/]*";
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}
function matchesAny(rel, patterns) {
  return patterns.some((p) => {
    if (!globCache.has(p)) {
      globCache.set(p, globToRegExp(p));
    }
    return globCache.get(p).test(rel);
  });
}

// ── The lane's command, resolved to what actually runs ───────────────────────

/** Shell words for the simple commands test-all.sh declares (no pipes, no &&). */
export function shellWords(command) {
  const words = [];
  let cur = "";
  let quote = null;
  let started = false;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started || cur) {
        words.push(cur);
      }
      cur = "";
      started = false;
      continue;
    }
    if ("|&;<>()$`\\".includes(ch)) {
      throw new CannotModel(`the command uses shell syntax this cannot model: ${command}`);
    }
    cur += ch;
    started = true;
  }
  if (quote) {
    throw new CannotModel(`unbalanced quote in ${command}`);
  }
  if (started || cur) {
    words.push(cur);
  }
  return words;
}

function splitEnv(words) {
  const env = {};
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) {
    const eq = words[i].indexOf("=");
    env[words[i].slice(0, eq)] = words[i].slice(eq + 1);
    i += 1;
  }
  return { env, rest: words.slice(i) };
}

/**
 * Follows `pnpm <script>`, `npm test`, `npm run <script> -- ...` through the
 * package's own scripts to the vitest (or test-parallel) invocation they run.
 */
export function resolveLaneCommand(dir, command) {
  let { env, rest } = splitEnv(shellWords(command));
  const scripts = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).scripts ?? {};
  for (let depth = 0; depth < 6; depth += 1) {
    if (rest[0] === "node" && rest[1] === "scripts/test-parallel.mjs") {
      return { kind: "test-parallel", env, passthrough: rest.slice(2) };
    }
    if (rest[0] === "vitest") {
      return { kind: "vitest", env, argv: rest.slice(1) };
    }
    if ((rest[0] === "pnpm" || rest[0] === "npx") && rest[1] === "vitest") {
      return { kind: "vitest", env, argv: rest.slice(2) };
    }
    if (rest[0] === "pnpm" && rest[1] === "exec" && rest[2] === "vitest") {
      return { kind: "vitest", env, argv: rest.slice(3) };
    }
    let script = null;
    let extra = [];
    if (rest[0] === "pnpm" && rest.length > 1) {
      const runIdx = rest[1] === "run" ? 2 : 1;
      script = rest[runIdx];
      extra = rest.slice(runIdx + 1);
      if (extra[0] === "--") {
        extra = extra.slice(1);
      }
    } else if (rest[0] === "npm" && (rest[1] === "test" || rest[1] === "t" || rest[1] === "run")) {
      script = rest[1] === "run" ? rest[2] : "test";
      const after = rest.slice(rest[1] === "run" ? 3 : 2);
      if (after.length > 0 && after[0] !== "--") {
        throw new CannotModel(`npm options before -- are not modelled: ${command}`);
      }
      extra = after.slice(1);
    }
    if (!script || typeof scripts[script] !== "string") {
      throw new CannotModel(`cannot resolve ${rest.join(" ")} through ${dir}/package.json`);
    }
    const resolved = splitEnv(shellWords(scripts[script]));
    env = { ...env, ...resolved.env };
    rest = [...resolved.rest, ...extra];
  }
  throw new CannotModel(`the command resolves too deep: ${command}`);
}

// vitest flags that take a value as the next word (vitest's own CLI table).
const VALUE_FLAGS = new Set([
  "-c", "--config", "-r", "--root", "--dir", "--reporter", "--outputFile", "--pool", "--project",
  "--environment", "--shard", "--exclude", "-t", "--testNamePattern", "--maxWorkers", "--minWorkers",
  "--testTimeout", "--hookTimeout", "--bail", "--retry", "--sequence", "--mode", "--changed",
  "--execArgv", "--vmMemoryLimit", "--slowTestThreshold", "--teardownTimeout", "--maxConcurrency",
  "--inspect", "--inspectBrk", "--diff", "--configLoader", "--api", "--browser", "--attachmentsDir",
]);

/** The argv split into options (kept, minus --shard) and positional filters. */
export function splitVitestArgv(argv) {
  const words = argv[0] === "run" ? argv.slice(1) : argv;
  const options = [];
  const positionals = [];
  let shard = null;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (w === "--shard") {
      shard = words[i + 1] ?? null;
      i += 1;
      continue;
    }
    if (w.startsWith("--shard=")) {
      shard = w.slice("--shard=".length);
      continue;
    }
    if (w.startsWith("-")) {
      options.push(w);
      if (!w.includes("=") && VALUE_FLAGS.has(w)) {
        options.push(words[i + 1]);
        i += 1;
      }
      continue;
    }
    positionals.push(w);
  }
  return { options, positionals, shard };
}

function shellQuote(word) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

// ── vitest, the lane's own ───────────────────────────────────────────────────

async function loadVitest(dir) {
  const req = createRequire(path.join(dir, "package.json"));
  let pkgPath;
  try {
    pkgPath = req.resolve("vitest/package.json");
  } catch {
    throw new CannotModel(`no vitest installed for ${dir}`);
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const exp = pkg.exports?.["./node"];
  const rel = typeof exp === "string" ? exp : (exp?.import?.default ?? exp?.import ?? exp?.default ?? "./dist/node.js");
  const mod = await import(pathToFileURL(path.join(path.dirname(pkgPath), rel)).href);
  if (typeof mod.createVitest !== "function" || typeof mod.parseCLI !== "function") {
    throw new CannotModel(`vitest ${pkg.version} exports no createVitest/parseCLI`);
  }
  return { mod, version: pkg.version };
}

async function createInstance(vt, options) {
  const vitest = await vt.mod.createVitest("test", {
    ...options,
    watch: false,
    run: true,
    passWithNoTests: true,
    // Our rules are the only source of full triggers, and they are computed
    // from the instance rather than from a glob list relative to its root.
    forceRerunTriggers: [],
  });
  const s = vitest.specifications;
  if (typeof s?.getTestDependencies !== "function" || typeof s?.globTestSpecifications !== "function") {
    await vitest.close();
    throw new CannotModel(`vitest ${vt.version} has no specification walker (getTestDependencies)`);
  }
  return vitest;
}

/** The slice of `specs` vitest's own sequencer gives shard i of n. */
async function shardSpecs(vitest, specs, shard) {
  if (!shard) {
    return specs;
  }
  const [index, count] = shard.split("/").map((n) => Number.parseInt(n, 10));
  if (!(index >= 1 && count >= 1 && index <= count)) {
    throw new CannotModel(`bad shard ${shard}`);
  }
  if (count === 1) {
    return specs;
  }
  const Sequencer = vitest.config.sequence?.sequencer;
  if (typeof Sequencer !== "function") {
    throw new CannotModel("the config names no sequencer class");
  }
  // The instance itself, with only the shard swapped: the sequencer reads
  // ctx.config.shard and ctx.config.root, exactly as it does in a real run.
  const ctx = Object.create(vitest, { config: { value: { ...vitest.config, shard: { index, count } } } });
  return await new Sequencer(ctx).shard(specs);
}

/** Every file the config itself, or anything run outside a test's graph, depends on. */
async function laneTriggers(vitest) {
  const configDeps = new Set();
  const add = (list) => {
    for (const f of list ?? []) {
      configDeps.add(path.resolve(f));
    }
  };
  add(vitest.vite?.config?.configFileDependencies);
  if (vitest.vite?.config?.configFile) {
    configDeps.add(path.resolve(vitest.vite.config.configFile));
  }
  const setup = new Set();
  for (const project of vitest.projects) {
    add(project.vite?.config?.configFileDependencies);
    const roots = [
      ...(project.config.setupFiles ?? []),
      ...(project.config.globalSetup ?? []),
      ...(project.config.snapshotSerializers ?? []),
      project.config.runner,
    ].filter((f) => typeof f === "string" && f.length > 0);
    for (const file of roots) {
      const abs = path.resolve(project.config.root, file);
      if (!fs.existsSync(abs)) {
        continue;
      }
      setup.add(abs);
      const deps = await vitest.specifications.getTestDependencies(project.createSpecification(abs));
      for (const d of deps) {
        setup.add(d);
      }
    }
  }
  return { configDeps, setup };
}

// ── The selection ────────────────────────────────────────────────────────────

function readChanged(file) {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

const DOC_GLOBS = ["engram/**", "planning/**", "build-chat/**", "TODO.md", "*.md", "dev-skills/**"];
const NOT_DOC_GLOBS = ["planning/a2a-agent-sharing/sdk-proof/**"];
const isDoc = (rel) => matchesAny(rel, DOC_GLOBS) && !matchesAny(rel, NOT_DOC_GLOBS);

export function selectTests({ root, specsWithDeps, changed, reach, hits, edges }) {
  const abs = (rel) => path.join(root, rel);
  const changedAbs = new Set(changed.map(abs));
  const reference = new Set(
    [...(hits.reference ?? []), ...(hits.walker ?? []), ...(hits.rooted ?? []), ...(hits.snapshotTests ?? [])].map(abs),
  );
  const opaqueSupport = new Set((hits.opaqueSupport ?? []).map(abs));
  // lane-scope.py lists these only when something a computed import() may
  // load changed: anything in the reach, or anything under a read-only root
  // the file builds a path into.
  const dynamicImport = new Set((hits.dynamicImport ?? []).map(abs));
  const nonDoc = changed.filter((rel) => !isDoc(rel));
  const inReachChange = nonDoc.some((rel) => matchesAny(rel, reach));
  const built = edges.built.map((b) => ({
    dist: abs(b.dist),
    changed: nonDoc.some((rel) => rel.startsWith(b.from) && !rel.startsWith(b.dist)),
  }));
  const inBuilt = (f) => built.find((b) => f.startsWith(b.dist));
  const loaders = edges.loaders
    .filter((site) => site.loads.length > 0 && changed.some((rel) => site.loads.some((p) => rel.startsWith(p))))
    .map((site) => abs(site.file));

  const selected = [];
  const counts = { graph: 0, reference: 0, opaque: 0 };
  const violations = new Set();
  const rootPrefix = root + path.sep;
  const reachCache = new Map();
  for (const { spec, deps } of specsWithDeps) {
    for (const d of deps) {
      if (reachCache.has(d)) {
        continue;
      }
      let ok;
      if (inBuilt(d)) {
        ok = true; // a build output: the built edge below
      } else if (!d.startsWith(rootPrefix)) {
        ok = false;
      } else {
        ok = matchesAny(path.relative(root, d).split(path.sep).join("/"), reach);
      }
      reachCache.set(d, ok);
      if (!ok) {
        violations.add(d);
      }
    }
    const all = [spec.moduleId, ...deps];
    let why = null;
    if (all.some((f) => changedAbs.has(f))) {
      why = "graph";
    } else if (all.some((f) => reference.has(f))) {
      why = "reference";
    } else if (inReachChange && all.some((f) => opaqueSupport.has(f))) {
      why = "opaque";
    } else if (all.some((f) => dynamicImport.has(f))) {
      why = "opaque";
    } else if (deps.some((f) => inBuilt(f)?.changed)) {
      why = "opaque";
    } else if (loaders.length > 0 && deps.some((f) => loaders.includes(f))) {
      why = "opaque";
    }
    if (why) {
      counts[why] += 1;
      selected.push(spec);
    }
  }
  return { selected, counts, violations: [...violations].sort() };
}

async function walkAll(vitest, specs) {
  const out = [];
  // Bounded, so a large slice does not hold every transform in flight at once.
  for (let i = 0; i < specs.length; i += 64) {
    const batch = specs.slice(i, i + 64);
    // eslint-disable-next-line no-await-in-loop
    const walked = await Promise.all(
      batch.map(async (spec) => ({ spec, deps: [...(await vitest.specifications.getTestDependencies(spec))] })),
    );
    out.push(...walked);
  }
  return out;
}

function relOf(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  for (const key of ["root", "lane", "dir", "command", "changed", "reach", "out"]) {
    if (!a[key]) {
      throw new CannotModel(`--${key} is required`);
    }
  }
  const root = fs.realpathSync(path.resolve(a.root));
  const dir = fs.realpathSync(path.resolve(root, a.dir));
  const reach = a.reach.split(",").filter(Boolean);
  const changed = readChanged(a.changed);
  const allHits = a.hits && fs.existsSync(a.hits) ? JSON.parse(fs.readFileSync(a.hits, "utf8")) : {};
  const hits = allHits[a.lane] ?? {};
  const edges = JSON.parse(fs.readFileSync(path.join(HERE, "opaque-edges.json"), "utf8"));
  const shard = a.shard && a.shard !== "1/1" ? a.shard : null;
  const started = Date.now();
  // LOCAL VERIFICATION ONLY: a worktree whose node_modules are symlinks into
  // another checkout resolves linked packages (platform-tests' file:
  // dependency, runtime's workspace extensions) to that checkout's paths.
  // AFFECTED_TESTS_ALIAS_ROOT names it, and its paths are read as this root's.
  // A CI checkout has real node_modules and never sets it.
  const aliasRoot = process.env.AFFECTED_TESTS_ALIAS_ROOT
    ? fs.realpathSync(process.env.AFFECTED_TESTS_ALIAS_ROOT) + path.sep
    : null;
  const unalias = (f) =>
    aliasRoot && f.startsWith(aliasRoot) && !f.startsWith(root + path.sep)
      ? path.join(root, f.slice(aliasRoot.length))
      : f;

  const resolved = resolveLaneCommand(dir, a.command);
  Object.assign(process.env, resolved.env);
  delete process.env.PLAYER_ONE_TEST_SELECT_FILE;
  process.chdir(dir);
  const vt = await loadVitest(dir);

  const report = {
    lane: a.lane,
    shard: shard ?? "whole",
    vitest: vt.version,
    kind: resolved.kind,
    changed: changed.length,
    scope: null,
    reason: null,
    total: 0,
    affected: 0,
    byGraph: 0,
    byReference: 0,
    byOpaque: 0,
    triggers: {},
    reachViolations: [],
    selected: [],
  };
  const finish = (fields) => {
    Object.assign(report, fields, { graphMs: Date.now() - started });
    fs.writeFileSync(a.out, `${JSON.stringify(report, null, 1)}\n`);
    const lines = [
      `scope=${report.scope}`,
      `reason=${report.reason ?? ""}`,
      `affected=${report.affected}`,
      `total=${report.total}`,
      `breakdown=${report.byGraph}/${report.byReference}/${report.byOpaque}`,
    ];
    if (fields.command) {
      lines.push(`command=${fields.command}`);
    }
    process.stdout.write(`${lines.join("\n")}\n`);
  };

  // units: { key, vitest, specs } -- one per test-parallel sub-lane, or one.
  const instances = new Map();
  const instanceFor = async (options) => {
    const key = JSON.stringify(options);
    if (!instances.has(key)) {
      instances.set(key, await createInstance(vt, options));
    }
    return instances.get(key);
  };
  const units = [];
  const globbedByInstance = new Map();
  let rebuild = null;
  try {
    if (resolved.kind === "vitest") {
      const split = splitVitestArgv(resolved.argv);
      const parsed = vt.mod.parseCLI(["vitest", "run", ...split.options, ...split.positionals]);
      const filters = parsed.filter ?? [];
      if (JSON.stringify([...filters].sort()) !== JSON.stringify([...split.positionals].sort())) {
        throw new CannotModel(
          `vitest read the filters as ${JSON.stringify(filters)}, this read ${JSON.stringify(split.positionals)}`,
        );
      }
      const options = { ...parsed.options };
      delete options.shard;
      delete options.run;
      delete options.watch;
      const vitest = await instanceFor(options);
      const globbed = await vitest.specifications.globTestSpecifications(filters);
      const sliceShard = shard ?? split.shard;
      units.push({ key: null, vitest, specs: await shardSpecs(vitest, globbed, sliceShard) });
      const bin = path.join(dir, "node_modules", ".bin", "vitest");
      if (!fs.existsSync(bin)) {
        throw new CannotModel(`no ${bin} to run the selection with`);
      }
      rebuild = (files) =>
        [
          ...Object.entries(resolved.env).map(([k, v]) => `${k}=${shellQuote(v)}`),
          "./node_modules/.bin/vitest",
          "run",
          ...split.options.map(shellQuote),
          ...files.map(shellQuote),
        ].join(" ");
    } else {
      const listEnv = { ...process.env, PLAYER_ONE_TEST_LIST_LANES: "json" };
      delete listEnv.PLAYER_ONE_TEST_SELECT_FILE;
      delete listEnv.PLAYER_ONE_TEST_SHARDS;
      delete listEnv.PLAYER_ONE_TEST_SHARD_INDEX;
      if (shard) {
        const [i, n] = shard.split("/");
        listEnv.PLAYER_ONE_TEST_SHARDS = n;
        listEnv.PLAYER_ONE_TEST_SHARD_INDEX = i;
      }
      const plan = JSON.parse(
        execFileSync(process.execPath, ["scripts/test-parallel.mjs", ...resolved.passthrough], {
          cwd: dir,
          env: listEnv,
          encoding: "utf8",
          maxBuffer: 256 * 1024 * 1024,
          stdio: ["ignore", "pipe", "inherit"],
        }),
      );
      for (const entry of plan) {
        if (entry.skip) {
          continue;
        }
        const split = splitVitestArgv(entry.configArgs.slice(1));
        const parsed = vt.mod.parseCLI(["vitest", "run", ...split.options]);
        const options = { config: parsed.options.config, root: parsed.options.root, dir: parsed.options.dir };
        for (const k of Object.keys(options)) {
          if (options[k] === undefined) {
            delete options[k];
          }
        }
        const vitest = await instanceFor(options);
        let specs;
        if (entry.includeFiles) {
          if (!globbedByInstance.has(vitest)) {
            const all = await vitest.specifications.globTestSpecifications([]);
            globbedByInstance.set(vitest, new Map(all.map((s) => [s.moduleId, s])));
          }
          const byId = globbedByInstance.get(vitest);
          specs = [];
          for (const f of entry.includeFiles) {
            const s = byId.get(path.resolve(dir, f));
            if (!s) {
              throw new CannotModel(
                `sub-lane ${entry.id} includes ${f}, which its config does not collect without the include list`,
              );
            }
            specs.push(s);
          }
        } else {
          specs = await vitest.specifications.globTestSpecifications(entry.filters);
        }
        const runs = entry.shardArgs ?? [[]];
        let slice = specs;
        if (runs.length === 1 && runs[0][0] === "--shard") {
          slice = await shardSpecs(vitest, specs, runs[0][1]);
        }
        units.push({ key: entry.id, vitest, specs: slice });
      }
      if (!a["select-out"]) {
        throw new CannotModel("--select-out is required for a test-parallel lane");
      }
      rebuild = () => `PLAYER_ONE_TEST_SELECT_FILE=${shellQuote(path.resolve(a["select-out"]))} ${a.command}`;
    }

    const total = units.reduce((n, u) => n + u.specs.length, 0);
    report.total = total;

    // Full triggers, from each instance.
    const changedAbs = new Set(changed.map((rel) => path.join(root, rel)));
    const allConfigDeps = new Set();
    const allSetup = new Set();
    for (const vitest of instances.values()) {
      // eslint-disable-next-line no-await-in-loop
      const { configDeps, setup } = await laneTriggers(vitest);
      for (const f of configDeps) {
        allConfigDeps.add(relOf(root, f));
      }
      for (const f of setup) {
        allSetup.add(relOf(root, f));
      }
      report.triggers.configDependencies = [...allConfigDeps].sort();
      report.triggers.setupClosure = [...allSetup].sort();
      const hitConfig = [...configDeps].find((f) => changedAbs.has(f));
      if (hitConfig) {
        return finish({ scope: "full", reason: `config-dependency=${relOf(root, hitConfig)}` });
      }
      const hitSetup = [...setup].find((f) => changedAbs.has(f));
      if (hitSetup) {
        return finish({ scope: "full", reason: `setup-closure=${relOf(root, hitSetup)}` });
      }
      for (const f of setup) {
        if (!f.startsWith(root + path.sep) || !matchesAny(relOf(root, f), reach)) {
          if (!f.includes(`${path.sep}node_modules${path.sep}`)) {
            report.reachViolations.push(relOf(root, f));
          }
        }
      }
    }

    const selectedByUnit = new Map();
    let byGraph = 0;
    let byReference = 0;
    let byOpaque = 0;
    for (const unit of units) {
      // eslint-disable-next-line no-await-in-loop
      const walked = (await walkAll(unit.vitest, unit.specs)).map(({ spec, deps }) => ({
        spec,
        deps: deps.map(unalias),
      }));
      const { selected, counts, violations } = selectTests({
        root,
        specsWithDeps: walked,
        changed,
        reach,
        hits,
        edges,
      });
      report.reachViolations.push(...violations.map((f) => relOf(root, f)));
      byGraph += counts.graph;
      byReference += counts.reference;
      byOpaque += counts.opaque;
      selectedByUnit.set(unit, selected);
    }
    report.reachViolations = [...new Set(report.reachViolations)].sort();
    if (report.reachViolations.length > 0) {
      const first = report.reachViolations[0];
      process.stderr.write(
        `::warning title=Affected-test selection::${a.lane}: a test imports ${first} (and ${report.reachViolations.length - 1} more), outside the lane's declared reach in scripts/test-all.sh, so it runs whole. Widen the reach.\n`,
      );
      return finish({ scope: "full", reason: `reach-violation=${first}` });
    }
    const affected = [...selectedByUnit.values()].reduce((n, s) => n + s.length, 0);
    const selectedFiles = [...selectedByUnit.entries()].flatMap(([, specs]) => specs.map((s) => relOf(root, s.moduleId)));
    const base = { total, affected, byGraph, byReference, byOpaque, selected: selectedFiles.sort() };
    if (affected === 0) {
      return finish({ ...base, scope: "none", reason: "no-affected" });
    }
    if (affected === total) {
      return finish({ ...base, scope: "all", reason: "all-affected" });
    }
    if (resolved.kind === "test-parallel") {
      const entries = {};
      for (const [unit, specs] of selectedByUnit) {
        entries[unit.key] = specs.map((s) => path.relative(dir, s.moduleId).split(path.sep).join("/"));
      }
      fs.writeFileSync(a["select-out"], `${JSON.stringify({ lane: a.lane, shard: shard ?? "whole", entries }, null, 1)}\n`);
      return finish({ ...base, scope: "affected", command: rebuild() });
    }
    const files = [...selectedByUnit.values()].flat().map((s) => s.moduleId);
    return finish({ ...base, scope: "affected", command: rebuild(files) });
  } finally {
    for (const vitest of instances.values()) {
      // eslint-disable-next-line no-await-in-loop
      await vitest.close().catch(() => {});
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      const cannot = error instanceof CannotModel;
      process.stderr.write(`affected-tests: ${cannot ? "cannot model this lane" : "failed"}: ${error?.stack ?? error}\n`);
      process.exit(cannot ? EXIT_CANNOT_MODEL : 1);
    });
}
