/**
 * The pass criteria, evaluated over the evidence a run produced.
 *
 * Usage:  node check.mjs <runDir> <shape> [<shape> ...]
 *
 * Every row names the file its verdict came from, so a FAIL is read from the
 * evidence rather than from this script's summary. Exit 1 if any row FAILs.
 *
 * The criteria are the operator's condition for the release -- "existing
 * tenants on 171 etc. will all update seamlessly" -- expressed as the three
 * container shapes described in scripts/boot-matrix/README.md.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [, , runDir, ...shapes] = process.argv;
if (!runDir || shapes.length === 0) {
  console.error("usage: check.mjs <runDir> <shape> [<shape> ...]");
  process.exit(2);
}

const rows = [];

/** A verdict row. `status` is PASS, FAIL or KNOWN (a recorded open defect). */
function record(shape, id, status, detail, evidence) {
  rows.push({ shape, id, status, detail, evidence });
}

function readText(shape, file) {
  const full = path.join(runDir, shape, file);
  try {
    return fs.readFileSync(full, "utf-8");
  } catch {
    return null;
  }
}

/**
 * The probe and snapshot files hold the container's RAW stdout, so a runtime
 * notice printed before the payload (the `[deprecated-env]` line, for one) is
 * kept as evidence rather than swallowed. Parse from the first line that is a
 * bare `{`; everything above it is the notice block.
 */
function readJson(shape, file) {
  const text = readText(shape, file);
  if (text === null) return null;
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trimEnd() === "{");
  const payload = start === -1 ? text : lines.slice(start).join("\n");
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

function countLines(text, needle) {
  if (!text) return 0;
  return text.split("\n").filter((line) => line.includes(needle)).length;
}

/** The config the resolver landed on after a boot, as text and as JSON. */
function convergedConfig(probe) {
  if (!probe?.resolvedStateDir) return { file: null, text: null, json: null };
  for (const name of ["1p.json", "1p.json"]) {
    const file = path.posix.join(probe.resolvedStateDir, name);
    const entry = probe.entries?.[file];
    if (!entry || entry.kind === "absent") continue;
    const text = probe.configText?.[file] ?? null;
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { file, text, json };
  }
  return { file: null, text: null, json: null };
}

/**
 * Rows the runtime legitimately rewrites on every boot. Anything OUTSIDE this
 * set that differs between boot 1 and boot 2 is reported verbatim; the no-op
 * criteria below never widen it silently.
 */
const VOLATILE = [
  /\.db(-wal|-shm)?$/,
  /(^|\/)resource-monitor(\/|$)/,
  /(^|\/)skill-catalog(\/|$)/,
  /(^|\/)logs(\/|$)/,
  /(^|\/)\.node-compile-cache(\/|$)/,
  /(^|\/)tools(\/|$)/,
  /\.log$/,
  /(^|\/)jobs(\/|$)/,
  /(^|\/)cache(\/|$)/,
  /(^|\/)\.player-one-volume-ownership-v\d+$/,
  /(^|\/)identity(\/|$)/,
  /(^|\/)sessions(\/|$)/,
  /(^|\/)media(\/|$)/,
  // The boot CPU profiler's record: every boot writes the one the next boot
  // reads (infra/boot-cpu-profiler.ts), stamped with its own time.
  /(^|\/)boot-cpu-record\.json$/,
];

function isVolatile(rel) {
  return VOLATILE.some((pattern) => pattern.test(rel));
}

/** Byte-level tree diff between two snapshots, volatile rows removed. */
function snapshotDiff(before, after) {
  const diff = [];
  // A missing snapshot is not an empty diff: it is a run that produced no
  // evidence, and it must read as a change rather than as a no-op.
  if (!before || !after) {
    return [{ root: "<missing snapshot>", rel: "<missing snapshot>", from: null, to: "link:missing" }];
  }
  for (const root of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[root] ?? {};
    const b = after[root] ?? {};
    for (const rel of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (isVolatile(rel)) continue;
      if (a[rel] !== b[rel]) diff.push({ root, rel, from: a[rel] ?? null, to: b[rel] ?? null });
    }
  }
  return diff.sort((x, y) => (`${x.root}/${x.rel}` < `${y.root}/${y.rel}` ? -1 : 1));
}

function newSymlinks(diff) {
  return diff.filter((row) => typeof row.to === "string" && row.to.startsWith("link:"));
}

/**
 * A Player One-named entry APPEARING. Only additions, and only where the final path
 * component is exactly `.1p` or `1p.json`: on a fresh install `.1p` IS
 * the home, so every row lives under it and a prefix match would flag the whole
 * tree. What matters is a new alias turning up on a later boot.
 */
function playerOneNamed(diff) {
  return diff.filter(
    (row) => row.from === null && /(^|\/)(\.1p|easy\.json)$/.test(row.rel),
  );
}

// ── Shared checks every shape gets ──────────────────────────────────
function checkBoot(shape, n) {
  const ready = readText(shape, `ready${n}.txt`) ?? "";
  const state = (readText(shape, `state${n}.txt`) ?? "").trim();
  const ok = /ready=ready/.test(ready) && /http=200/.test(ready);
  record(
    shape,
    `boot${n}.health-ready`,
    ok ? "PASS" : "FAIL",
    `${ready.trim()} | container state (exit running oom): ${state || "unknown"}`,
    `${shape}/ready${n}.txt`,
  );
  return ok;
}

function checkNoticeCounts(shape) {
  const logs = `${readText(shape, "boot1.log") ?? ""}\n${readText(shape, "boot2.log") ?? ""}`;
  const split = countLines(logs, "[player-one-name-split]");
  const loadPath = countLines(logs, "[player-one-load-path]");
  return { logs, split, loadPath };
}

/**
 * Writers whose FIRST settling boot is a recorded, pre-existing lag rather
 * than a defect: `tools-denied` builds its deny lists from the built-in agents
 * the same boot seeds, so a container needs one more boot before its config
 * stops changing (1.1 matrix, 2026-09-02, "tool-deny-boot1", pre-existing and
 * unrelated to naming). A lag is only ever KNOWN when the NEXT boot is a clean
 * byte-level no-op; a writer that never settles still FAILs.
 */
const KNOWN_LAG_WRITERS = ["tools-denied"];

function configWriters(shape, n) {
  const log = readText(shape, `boot${n}.log`) ?? "";
  return [...log.matchAll(/Config overwrite: \S+ \(writer=([^,]+),/g)].map((match) => match[1]);
}

function writeDiff(shape, from, to) {
  const diff = snapshotDiff(
    readJson(shape, `snapshot-after-boot${from}.json`),
    readJson(shape, `snapshot-after-boot${to}.json`),
  );
  fs.writeFileSync(
    path.join(runDir, shape, `diff-boot${from}-boot${to}.json`),
    `${JSON.stringify(diff, null, 2)}\n`,
    "utf-8",
  );
  return diff;
}

function configOf(probe) {
  const converged = convergedConfig(probe);
  return { file: converged.file, bytes: converged.file ? probe?.configBytes?.[converged.file] : null };
}

function checkConvergence(shape, probes, expectConfigFile) {
  const [probe1, probe2, probe3] = probes;
  const c1 = configOf(probe1);
  const c2 = configOf(probe2);
  const c3 = configOf(probe3);

  record(
    shape,
    "config.resolved-path",
    c3.file === expectConfigFile ? "PASS" : "FAIL",
    `expected ${expectConfigFile}, resolver landed on ${c3.file ?? "<none>"}`,
    `${shape}/probe-after-boot3.json`,
  );

  // The operator's criterion: the boot AFTER the converging one changes nothing.
  // `c.file`/`c.bytes` must be PRESENT, not merely equal: two missing probes
  // compare equal and would report a no-op for a run that produced no evidence
  // at all. That false pass is what check.test.sh's missing-evidence case pins.
  const writers2 = configWriters(shape, 2);
  const settledAtBoot2 =
    Boolean(c1.file) &&
    Boolean(c1.bytes) &&
    c1.file === c2.file &&
    c1.bytes === c2.bytes &&
    writers2.length === 0;
  const lagOnly = writers2.length > 0 && writers2.every((w) => KNOWN_LAG_WRITERS.includes(w));
  record(
    shape,
    "boot2.no-op",
    settledAtBoot2 ? "PASS" : lagOnly ? "KNOWN" : "FAIL",
    settledAtBoot2
      ? `config byte-identical (${c2.bytes}); no "Config overwrite" line`
      : `boot 2 wrote the config: writer=${JSON.stringify(writers2)}; ${c1.bytes} -> ${c2.bytes}`,
    `${shape}/boot2.log, ${shape}/probe-after-boot1.json, ${shape}/probe-after-boot2.json`,
  );

  // Convergence must actually be reached: whether it took two boots or three,
  // the LAST pair has to be a byte-level no-op.
  const writers3 = configWriters(shape, 3);
  const settled =
    Boolean(c2.file) &&
    Boolean(c2.bytes) &&
    c2.file === c3.file &&
    c2.bytes === c3.bytes &&
    writers3.length === 0;
  record(
    shape,
    "boot3.settled-no-op",
    settled ? "PASS" : "FAIL",
    settled
      ? `config byte-identical (${c3.bytes}); no "Config overwrite" line`
      : `boot 3 wrote the config: writer=${JSON.stringify(writers3)}; ${c2.bytes} -> ${c3.bytes}`,
    `${shape}/boot3.log, ${shape}/probe-after-boot2.json, ${shape}/probe-after-boot3.json`,
  );

  writeDiff(shape, 1, 2);
  const diff = writeDiff(shape, 2, 3);
  const links = newSymlinks(diff);
  const easy = playerOneNamed(diff);
  record(
    shape,
    "settled.no-new-links-or-player-one-names",
    links.length === 0 && player-one.length === 0 ? "PASS" : "FAIL",
    `boot 2 -> boot 3: new links ${links.length}, Player One-named entries ${player-one.length}, non-volatile rows changed ${diff.length}`,
    `${shape}/diff-boot2-boot3.json`,
  );
  return diff;
}

// ── tenant171 ───────────────────────────────────────────────────────
function checkTenant171() {
  const shape = "tenant171";
  checkBoot(shape, 1);
  checkBoot(shape, 2);
  checkBoot(shape, 3);

  const boot1 = readText(shape, "boot1.log") ?? "";
  const probeBefore = readJson(shape, "probe-before.json");
  const probe1 = readJson(shape, "probe-after-boot1.json");
  const probe2 = readJson(shape, "probe-after-boot2.json");
  const probe3 = readJson(shape, "probe-after-boot3.json");
  const converged = convergedConfig(probe1);

  // The config guard did not kill the boot on the source-less installs record
  // (the 1.1 matrix's F1). The positive control is the record being GONE, so a
  // green here cannot be a boot that never read the config.
  const fatal =
    countLines(boot1, "FATAL:") +
    countLines(boot1, "Gateway failed to start") +
    countLines(boot1, "refusing to start the gateway");
  record(
    shape,
    "boot1.config-guard-non-fatal",
    fatal === 0 ? "PASS" : "FAIL",
    `fatal lines in boot 1: ${fatal}`,
    `${shape}/boot1.log`,
  );

  const plugins = converged.json?.plugins ?? {};
  const paths = Array.isArray(plugins?.load?.paths) ? plugins.load.paths : [];
  const retiredPaths = paths.filter((entry) =>
    ["/app/team-orchestration", "/app/player-one-models", "/app/email"].includes(entry),
  );
  record(
    shape,
    "boot1.retired-load-paths-dropped",
    retiredPaths.length === 0 && paths.includes("/app/dist/extensions/whatsapp")
      ? "PASS"
      : "FAIL",
    `load.paths = ${JSON.stringify(paths)}`,
    `${shape}/probe-after-boot1.json`,
  );

  const scrubbed =
    plugins?.entries?.["team-orchestration"] === undefined &&
    plugins?.installs?.["team-orchestration"] === undefined &&
    !(Array.isArray(plugins?.allow) && plugins.allow.includes("team-orchestration"));
  record(
    shape,
    "boot1.retirement-scrub",
    scrubbed ? "PASS" : "FAIL",
    `entries/installs/allow for team-orchestration: ${JSON.stringify({
      entry: plugins?.entries?.["team-orchestration"],
      install: plugins?.installs?.["team-orchestration"],
      allow: plugins?.allow,
    })}`,
    `${shape}/probe-after-boot1.json`,
  );

  const snap1 = readJson(shape, "snapshot-after-boot1.json") ?? {};
  const stateRows = snap1["/data/state"] ?? {};
  const agentFiles = ["agents/main/agent.json", "agents/bay/agent.json"].filter(
    (rel) => typeof stateRows[rel] === "string" && stateRows[rel].startsWith("sha256:"),
  );
  const listGone = converged.json?.agents?.list === undefined;
  record(
    shape,
    "boot1.agent-files-migration",
    agentFiles.length === 2 && listGone ? "PASS" : "FAIL",
    `agent files present: ${JSON.stringify(agentFiles)}; agents.list still in config: ${!listGone}`,
    `${shape}/snapshot-after-boot1.json`,
  );

  // The Player One-name step is a STRUCTURAL NO-OP here: nothing moved, nothing
  // linked, no path in the persisted config learned a Player One spelling.
  const playerOneHome = probe1?.entries?.["/home/node/.1p"];
  const playerOneConfig = probe1?.entries?.["/data/state/1p.json"];
  const noPlayerOneEntries = playerOneHome?.kind === "absent" && playerOneConfig?.kind === "absent";
  const configMentionsPlayerOneName = /\.1p\b|easy\.json/.test(converged.text ?? "");
  const bootDiff = snapshotDiff(
    readJson(shape, "snapshot-before.json"),
    readJson(shape, "snapshot-after-boot1.json"),
  );
  // Other first-boot steps legitimately create links (the pre-flight's auth
  // centralisation does). What the Player One-name step must create is NOTHING, so
  // the criterion is Player One-named links, and every link boot 1 made is reported
  // beside it rather than left out.
  const allLinks = newSymlinks(bootDiff).map((row) => `${row.root}/${row.rel} ${row.to}`);
  const playerOneLinks = allLinks.filter((line) => /\.1p(\/| |$)|easy\.json/.test(line));
  record(
    shape,
    "player-one-step.structural-noop",
    noPlayerOneEntries && !configMentionsPlayerOneName && playerOneLinks.length === 0 ? "PASS" : "FAIL",
    `/home/node/.1p: ${playerOneHome?.kind}; /data/state/1p.json: ${playerOneConfig?.kind}; config mentions a Player One name: ${configMentionsPlayerOneName}; Player One-named links created by boot 1: ${JSON.stringify(playerOneLinks)}; all links created by boot 1 (other steps): ${JSON.stringify(allLinks)}`,
    `${shape}/probe-after-boot1.json`,
  );

  // Nothing the tenant owns moved: the indexer's own config tree and the
  // workspace artefacts (including the Fold-spelled row) are byte-identical.
  const snapBefore = readJson(shape, "snapshot-before.json") ?? {};
  const homeBefore = snapBefore["/home/node/.1p"] ?? {};
  const homeAfter = (readJson(shape, "snapshot-after-boot3.json") ?? {})["/home/node/.1p"] ?? {};
  const owned = [
    "1p.json",
    "workspaces/main/SOUL.md",
    "workspaces/main/notes/brief.md",
    "workspaces/bay/README.md",
    "workspaces/bay/fold-binding.json",
  ];
  const moved = owned.filter((rel) => homeBefore[rel] !== homeAfter[rel]);
  record(
    shape,
    "tenant-artefacts.byte-identical",
    moved.length === 0 ? "PASS" : "FAIL",
    moved.length === 0
      ? `${owned.length} tenant-owned paths unchanged through both boots (incl. the Fold-spelled row)`
      : `changed: ${JSON.stringify(moved)}`,
    `${shape}/snapshot-before.json, ${shape}/snapshot-after-boot3.json`,
  );

  const notices = checkNoticeCounts(shape);
  record(
    shape,
    "notices.zero-split-and-load-path",
    notices.split === 0 && notices.loadPath === 0 ? "PASS" : "FAIL",
    `[player-one-name-split]: ${notices.split}, [player-one-load-path]: ${notices.loadPath}`,
    `${shape}/boot1.log, ${shape}/boot2.log`,
  );

  checkConvergence(shape, [probe1, probe2, probe3], "/data/state/1p.json");
}

// ── fresh ───────────────────────────────────────────────────────────
/** Names a fresh install must never create. */
const LEGACY_NAME = /(^|\/)(\.1p|openclaw\.json|openclaw\.db(-wal|-shm)?|openclaw\.json\.bak.*)$/;
/**
 * The one recorded exception, open since the 1.1 matrix (F5, 2026-09-02): the
 * PER-WORKSPACE state directory is still named `.1p`
 * (`WORKSPACE_STATE_DIRNAME`, runtime/src/canon/paths.ts), so a fresh install
 * creates one inside its default workspace and one inside each named
 * workspace. Scoped to exactly those two roots -- a `.1p` anywhere else
 * in a fresh tree is a real failure, not this. It belongs to the
 * workspace-naming work, not to this harness: reported as KNOWN, never hidden.
 */
const F5_EXCEPTION = /(^|\/)(workspace|workspaces\/[^/]+)\/\.1p(\/|$)/;

function checkFresh() {
  const shape = "fresh";
  checkBoot(shape, 1);
  checkBoot(shape, 2);
  checkBoot(shape, 3);

  const probe1 = readJson(shape, "probe-after-boot1.json");
  const probe2 = readJson(shape, "probe-after-boot2.json");
  const probe3 = readJson(shape, "probe-after-boot3.json");
  const playerOneHome = probe1?.entries?.["/home/node/.1p"];
  const playerOneConfig = probe1?.entries?.["/home/node/.1p/1p.json"];
  const legacyHome = probe1?.entries?.["/home/node/.1p"];
  const legacyConfig = probe1?.entries?.["/home/node/.1p/1p.json"];
  record(
    shape,
    "born-on-the-player-one-name",
    playerOneHome?.kind === "dir" &&
      playerOneConfig?.kind === "file" &&
      legacyHome?.kind === "absent" &&
      legacyConfig?.kind === "absent"
      ? "PASS"
      : "FAIL",
    `~/.1p: ${playerOneHome?.kind ?? "?"} (real dir, not a link); ~/.1p/1p.json: ${playerOneConfig?.kind ?? "?"}; ~/.1p: ${legacyHome?.kind ?? "?"}; ~/.1p/1p.json: ${legacyConfig?.kind ?? "?"}`,
    `${shape}/probe-after-boot1.json`,
  );
  record(
    shape,
    "resolver.fresh-default-is-player-one",
    probe1?.resolvedStateDir === "/home/node/.1p" ? "PASS" : "FAIL",
    `resolveStateDir() after boot 1: ${probe1?.resolvedStateDir ?? "?"} (before any boot: ${readJson(shape, "probe-before.json")?.resolvedStateDir ?? "?"})`,
    `${shape}/probe-after-boot1.json`,
  );

  const snap = readJson(shape, "snapshot-after-boot3.json") ?? {};
  const strays = [];
  const knownF5 = [];
  for (const [root, entries] of Object.entries(snap)) {
    for (const rel of Object.keys(entries)) {
      if (!LEGACY_NAME.test(rel)) continue;
      if (F5_EXCEPTION.test(rel)) knownF5.push(`${root}/${rel}`);
      else strays.push(`${root}/${rel}`);
    }
  }
  record(
    shape,
    "zero-legacy-names-in-state",
    strays.length === 0 ? "PASS" : "FAIL",
    strays.length === 0
      ? `no legacy-named entry created (excluding the recorded F5 workspace exception: ${knownF5.length} path${knownF5.length === 1 ? "" : "s"})`
      : `legacy-named entries created: ${JSON.stringify(strays)}`,
    `${shape}/snapshot-after-boot3.json`,
  );
  if (knownF5.length > 0) {
    record(
      shape,
      "known.F5-workspace-dot-player-one",
      "KNOWN",
      `open since 2026-09-02, owned by the workspace-naming work: ${JSON.stringify(knownF5)}`,
      `${shape}/snapshot-after-boot3.json`,
    );
  }

  checkConvergence(shape, [probe1, probe2, probe3], "/home/node/.1p/1p.json");
}

// ── tenant-fresh ────────────────────────────────────────────────────
/**
 * A brand-new k8s tenant. The question this shape answers is not the resolver's
 * -- it is the container PRE-FLIGHT's, which seeds a config from the shipped
 * template before the gateway ever runs, and so decides the name the install
 * carries for life.
 *
 * The mounted home keeps whatever name the CHART gives it: a container cannot
 * rename a mountpoint, and the 1.1 ruling leaves that to infra. So the criteria
 * are about the CONFIG FILE in the state dir, plus "nothing new appeared beside
 * the mount".
 */
const COMPAT_CONFIG_LINK = "/home/node/.1p/1p.json";

/**
 * The backup census's view of a freshly booted tenant. `census.test.ts` gives
 * every name in runtime/src/backup/census-fresh-tree.json an owner (what a full
 * backup carries, rebuilds, keeps on the target or leaves); this check keeps
 * that listing true to a real boot, so a store a new release starts creating
 * cannot miss the census. `*` in a listed name matches any text.
 */
const CENSUS_FRESH_TREE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "runtime",
  "src",
  "backup",
  "census-fresh-tree.json",
);

function listedIn(patterns, name) {
  return (patterns ?? []).some((pattern) => {
    const source = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${source}$`).test(name);
  });
}

function checkCensusFreshTree(shape, file) {
  const snapshot = readJson(shape, file);
  let listing = null;
  try {
    listing = JSON.parse(fs.readFileSync(CENSUS_FRESH_TREE, "utf-8"));
  } catch {
    // Reported below.
  }
  if (!snapshot || !listing) {
    record(
      shape,
      "census.fresh-tree",
      "FAIL",
      `cannot read ${snapshot ? CENSUS_FRESH_TREE : file}`,
      `${shape}/${file}`,
    );
    return;
  }
  const lists = {
    "/data/state": {
      top: listing.state,
      agentsDir: listing.stateAgentsDir,
      agentEntries: listing.stateAgentEntries,
    },
    "/home/node/.1p": {
      top: listing.home,
      agentsDir: [],
      agentEntries: listing.homeAgentEntries,
    },
  };
  const unnamed = [];
  for (const [root, rows] of Object.entries(snapshot)) {
    const list = lists[root];
    if (!list) continue;
    for (const [rel, kind] of Object.entries(rows)) {
      if (rel.startsWith("<")) continue;
      const segments = rel.split("/");
      if (segments.length === 1 && !listedIn(list.top, segments[0])) {
        unnamed.push(`${root}/${rel}`);
      }
      if (segments[0] !== "agents") continue;
      if (segments.length === 2 && kind !== "dir" && !listedIn(list.agentsDir, segments[1])) {
        unnamed.push(`${root}/${rel}`);
      }
      if (segments.length === 3 && !listedIn(list.agentEntries, segments[2])) {
        unnamed.push(`${root}/agents/<id>/${segments[2]}`);
      }
    }
  }
  const missing = [...new Set(unnamed)];
  record(
    shape,
    "census.fresh-tree",
    missing.length === 0 ? "PASS" : "FAIL",
    missing.length === 0
      ? "every top-level entry of the booted tree is in runtime/src/backup/census-fresh-tree.json"
      : `not in runtime/src/backup/census-fresh-tree.json (add each there and give it an owner in census.ts): ${missing.join(", ")}`,
    `${shape}/${file}`,
  );
}

function checkTenantFresh() {
  const shape = "tenant-fresh";
  checkBoot(shape, 1);
  checkBoot(shape, 2);
  checkBoot(shape, 3);

  const probe1 = readJson(shape, "probe-after-boot1.json");
  const probe2 = readJson(shape, "probe-after-boot2.json");
  const probe3 = readJson(shape, "probe-after-boot3.json");

  checkCensusFreshTree(shape, "snapshot-after-boot2.json");

  const playerOneConfig = probe1?.entries?.["/data/state/1p.json"];
  const legacyConfig = probe1?.entries?.["/data/state/1p.json"];
  record(
    shape,
    "born-on-the-player-one-name",
    playerOneConfig?.kind === "file" && legacyConfig?.kind === "absent" ? "PASS" : "FAIL",
    `/data/state/1p.json: ${playerOneConfig?.kind ?? "?"}; /data/state/1p.json: ${legacyConfig?.kind ?? "?"}`,
    `${shape}/probe-after-boot1.json`,
  );

  // The seed was actually read and converged, so the file inspected above is
  // the LIVE config and not an untouched copy of the template. The retirement
  // scrub is the visible proof: the shipped seed still carries the retired
  // `/app/team-orchestration` load path, and boot 1 has to drop it.
  const converged = convergedConfig(probe1);
  const plugins = converged.json?.plugins ?? {};
  const paths = Array.isArray(plugins?.load?.paths) ? plugins.load.paths : [];
  const scrubbed =
    !paths.includes("/app/team-orchestration") &&
    plugins?.entries?.["team-orchestration"] === undefined &&
    plugins?.installs?.["team-orchestration"] === undefined &&
    !(Array.isArray(plugins?.allow) && plugins.allow.includes("team-orchestration"));
  record(
    shape,
    "boot1.seed-converged",
    scrubbed && converged.file === "/data/state/1p.json" ? "PASS" : "FAIL",
    `live config ${converged.file ?? "<none>"}; load.paths = ${JSON.stringify(paths)}; team-orchestration records: ${JSON.stringify(
      {
        entry: plugins?.entries?.["team-orchestration"],
        install: plugins?.installs?.["team-orchestration"],
        allow: plugins?.allow,
      },
    )}`,
    `${shape}/probe-after-boot1.json`,
  );

  // The chart's mountpoint is untouched and nothing Player One-named appeared beside
  // it: on a tenant the alias step is refused on both of its conditions, so a
  // `~/.1p` here would be a real regression.
  const chartHome = probe1?.entries?.["/home/node/.1p"];
  const playerOneHome = probe1?.entries?.["/home/node/.1p"];
  record(
    shape,
    "chart-mount.untouched",
    chartHome?.kind === "dir" && playerOneHome?.kind === "absent" ? "PASS" : "FAIL",
    `/home/node/.1p: ${chartHome?.kind ?? "?"} (the chart owns this name); /home/node/.1p: ${playerOneHome?.kind ?? "?"}`,
    `${shape}/probe-after-boot1.json`,
  );

  // The chart-owned compatibility path still resolves. `mergeStateTreesOnce`
  // links `~/.1p/1p.json` at the state config once the seed exists
  // (`decision=linked-missing-source`), which is the file-level form of the
  // compat the 1.1 ruling requires on k8s: the chart hardcodes that path for
  // the search-indexer, and it must keep opening the live config after the
  // rename. Asserted POSITIVELY -- a link onto the Player One-named file, same inode
  // -- so the exception carved out of the stray scan below is earned, not
  // assumed.
  const compatLink = probe1?.entries?.[COMPAT_CONFIG_LINK];
  const liveConfig = probe1?.entries?.["/data/state/1p.json"];
  const compatOk =
    compatLink?.kind === "symlink" &&
    compatLink?.realpath === "/data/state/1p.json" &&
    Boolean(liveConfig?.inode) &&
    compatLink?.inode === liveConfig?.inode;
  record(
    shape,
    "chart-compat-link.points-at-the-player-one-config",
    compatOk ? "PASS" : "FAIL",
    `${COMPAT_CONFIG_LINK}: ${compatLink?.kind ?? "?"} -> ${compatLink?.linkTarget ?? "-"} (realpath ${compatLink?.realpath ?? "-"}, inode ${compatLink?.inode ?? "-"} vs the live config's ${liveConfig?.inode ?? "-"})`,
    `${shape}/probe-after-boot1.json`,
  );

  // No legacy-named entry was CREATED anywhere in either root -- the same
  // criterion the home-default `fresh` shape applies, with the same recorded
  // F5 workspace exception plus the compatibility link above. The link is
  // excused only while it IS a link onto the Player One config: a REAL file there is
  // a tenant born on the legacy name in the home tree, and still fails.
  const snap = readJson(shape, "snapshot-after-boot3.json") ?? {};
  const strays = [];
  const knownF5 = [];
  for (const [root, entries] of Object.entries(snap)) {
    for (const [rel, value] of Object.entries(entries)) {
      if (!LEGACY_NAME.test(rel)) continue;
      if (`${root}/${rel}` === COMPAT_CONFIG_LINK && value === "link:/data/state/1p.json") {
        continue;
      }
      if (F5_EXCEPTION.test(rel)) knownF5.push(`${root}/${rel}`);
      else strays.push(`${root}/${rel}`);
    }
  }
  record(
    shape,
    "zero-legacy-names-in-state",
    strays.length === 0 ? "PASS" : "FAIL",
    strays.length === 0
      ? `no legacy-named entry created beyond the compatibility link checked above (and the recorded F5 workspace exception: ${knownF5.length} path${knownF5.length === 1 ? "" : "s"})`
      : `legacy-named entries created: ${JSON.stringify(strays)}`,
    `${shape}/snapshot-after-boot3.json`,
  );
  if (knownF5.length > 0) {
    record(
      shape,
      "known.F5-workspace-dot-player-one",
      "KNOWN",
      `open since 2026-09-02, owned by the workspace-naming work: ${JSON.stringify(knownF5)}`,
      `${shape}/snapshot-after-boot3.json`,
    );
  }

  const notices = checkNoticeCounts(shape);
  record(
    shape,
    "notices.zero-split-and-load-path",
    notices.split === 0 && notices.loadPath === 0 ? "PASS" : "FAIL",
    `[player-one-name-split]: ${notices.split}, [player-one-load-path]: ${notices.loadPath}`,
    `${shape}/boot1.log, ${shape}/boot2.log`,
  );

  checkConvergence(shape, [probe1, probe2, probe3], "/data/state/1p.json");
}

// ── baremetal ───────────────────────────────────────────────────────
function checkBaremetal() {
  const shape = "baremetal";
  checkBoot(shape, 1);
  checkBoot(shape, 2);
  checkBoot(shape, 3);

  const probeBefore = readJson(shape, "probe-before.json");
  const probe1 = readJson(shape, "probe-after-boot1.json");
  const probe2 = readJson(shape, "probe-after-boot2.json");
  const probe3 = readJson(shape, "probe-after-boot3.json");

  const homeLink = probe1?.entries?.["/home/node/.1p"];
  const fileLink = probe1?.entries?.["/home/node/.1p/1p.json"];
  const linksOk =
    homeLink?.kind === "symlink" &&
    homeLink?.linkTarget === ".1p" &&
    homeLink?.linkTargetIsRelative === true &&
    fileLink?.kind === "symlink" &&
    fileLink?.linkTarget === "1p.json" &&
    fileLink?.linkTargetIsRelative === true;
  record(
    shape,
    "alias-links.created-relative",
    linksOk ? "PASS" : "FAIL",
    `~/.1p -> ${homeLink?.linkTarget ?? homeLink?.kind}; ~/.1p/1p.json -> ${fileLink?.linkTarget ?? fileLink?.kind}`,
    `${shape}/probe-after-boot1.json`,
  );

  // The resolver's own answer, with the pre-boot answer as the control.
  record(
    shape,
    "resolver.answers-player-one-spelling",
    probe1?.resolvedStateDir === "/home/node/.1p" &&
      probeBefore?.resolvedStateDir === "/home/node/.1p"
      ? "PASS"
      : "FAIL",
    `resolveStateDir() before: ${probeBefore?.resolvedStateDir ?? "?"} -> after boot 1: ${probe1?.resolvedStateDir ?? "?"}`,
    `${shape}/probe-before.json, ${shape}/probe-after-boot1.json`,
  );

  const spellings = [
    "/home/node/.1p/1p.json",
    "/home/node/.1p/1p.json",
    "/home/node/.1p/1p.json",
    "/home/node/.1p/1p.json",
  ];
  const inodes = spellings.map((target) => probe1?.entries?.[target]?.inode ?? null);
  const sameInode = inodes.every((value) => value !== null && value === inodes[0]);
  record(
    shape,
    "spellings.same-inode",
    sameInode ? "PASS" : "FAIL",
    spellings.map((target, index) => `${target}=${inodes[index] ?? "absent"}`).join(" "),
    `${shape}/probe-after-boot1.json`,
  );

  const converged = convergedConfig(probe1);
  const plugins = converged.json?.plugins ?? {};
  const scrubbed =
    plugins?.entries?.["team-orchestration"] === undefined &&
    plugins?.installs?.["team-orchestration"] === undefined &&
    !(Array.isArray(plugins?.allow) && plugins.allow.includes("team-orchestration"));
  record(
    shape,
    "boot1.retirement-scrub",
    scrubbed ? "PASS" : "FAIL",
    `team-orchestration records after boot 1: ${JSON.stringify({
      entry: plugins?.entries?.["team-orchestration"],
      install: plugins?.installs?.["team-orchestration"],
      allow: plugins?.allow,
    })}`,
    `${shape}/probe-after-boot1.json`,
  );

  // After the alias, the canonical config path IS the Player One spelling: the
  // resolver prefers `<stateDir>/1p.json` once that name is present, and the
  // link makes it the same file as `1p.json` (proven by inode above).
  checkConvergence(shape, [probe1, probe2, probe3], "/home/node/.1p/1p.json");
}

const runners = {
  tenant171: checkTenant171,
  "tenant-fresh": checkTenantFresh,
  fresh: checkFresh,
  baremetal: checkBaremetal,
};
for (const shape of shapes) {
  const runner = runners[shape];
  if (!runner) {
    record(shape, "shape.known", "FAIL", `no checks defined for shape ${shape}`, "-");
    continue;
  }
  runner();
}

const width = Math.max(...rows.map((row) => `${row.shape}.${row.id}`.length));
console.log("");
console.log("BOOT MATRIX");
console.log("-".repeat(width + 60));
for (const row of rows) {
  const name = `${row.shape}.${row.id}`.padEnd(width);
  console.log(`${row.status.padEnd(5)} ${name}  ${row.detail}`);
  console.log(`${" ".repeat(6)}${" ".repeat(width)}  evidence: ${row.evidence}`);
}
console.log("-".repeat(width + 60));
const failures = rows.filter((row) => row.status === "FAIL");
const known = rows.filter((row) => row.status === "KNOWN");
for (const shape of shapes) {
  const shapeRows = rows.filter((row) => row.shape === shape);
  const shapeFail = shapeRows.some((row) => row.status === "FAIL");
  console.log(`${shapeFail ? "FAIL" : "PASS"}  ${shape}  (${shapeRows.length} checks)`);
}
console.log(`${failures.length} failing, ${known.length} known-open, ${rows.length} total`);
fs.writeFileSync(path.join(runDir, "checks.json"), `${JSON.stringify(rows, null, 2)}\n`, "utf-8");
process.exit(failures.length === 0 ? 0 : 1);
