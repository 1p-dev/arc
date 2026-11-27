/**
 * The CI battery must stay the SAME battery as the local one.
 *
 * `.github/workflows/battery.yml` runs scripts/test-all.sh's lanes on one
 * runner each. The danger is not that a lane fails -- it is that CI and the
 * dev box quietly stop running the same set, and a green CI battery is read as
 * evidence about lanes it never spawned. Two shapes of that:
 *
 *   1. A LANE TABLE COPIED INTO YAML. test-all.sh gains a lane, the workflow
 *      does not, and the run summary shows seventeen green rows with nothing
 *      saying the eighteenth was never there. The workflow therefore keeps no
 *      lane list at all: `scripts/ci/battery-matrix.sh` derives the matrix from
 *      `test-all.sh --list`. This suite proves the derivation, end to end, by
 *      running both and comparing the sets.
 *
 *   2. A LANE RUN WITHOUT ITS BUILD ARTEFACTS. Two build outputs are
 *      gitignored, so a fresh checkout has neither, and neither absence says
 *      "you forgot to build me" -- tc-tests reads ~20 type errors it would not
 *      otherwise have (a false regression against its baseline, which was 23
 *      when this was written and is 0 now) and legacy-memory-style-skills
 *      reads as a code failure (TODO.md, 2026-09-03). So the two lanes that
 *      need them build them AND verify them, and this suite drives that
 *      verifier from both sides: a tree without them must REFUSE, naming each
 *      one and its recipe.
 *
 * Every assertion here runs the real scripts rather than reading them as text.
 * A text pin on a shell script breaks the day a formatter reflows it and
 * passes the day the script's behaviour changes without its wording; the few
 * literal reads below are of `battery.yml`'s WIRING (which step calls what,
 * and what gates it), where the text is the fact.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { batteryFreeEnv } from "../helpers/battery-env.js";

// vitest runs this suite with platform-tests/ as the working directory, the
// same way legacy-memory-style-skills.test.ts reaches runtime/assets.
const ROOT = resolve(process.cwd(), "..");
const WORKFLOW = join(ROOT, ".github/workflows/battery.yml");

const temps: string[] = [];
const tempTree = () => {
  const dir = mkdtempSync(join(tmpdir(), "battery-pin-"));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/**
 * test-all.sh's summariser, lifted out of the script and written to a temp file
 * so a test can run THE SAME code the battery runs. Reading it out of the shell
 * script keeps them from drifting: if the block moves or is renamed, this throws
 * rather than silently pinning a stale copy.
 */
let summariserCache: string | undefined;
const summariserPath = (): string => {
  if (summariserCache) return summariserCache;
  const script = readFileSync(join(ROOT, "scripts/test-all.sh"), "utf8");
  const start = script.indexOf('python3 - "$OUT/$name.log"');
  const end = script.indexOf("\nPY\n", start);
  if (start === -1 || end === -1) {
    throw new Error("test-all.sh's summariser block was not found -- it moved, and this pin must follow it");
  }
  const body = script.slice(script.indexOf("\n", start) + 1, end);
  const file = join(tempTree(), "summariser.py");
  writeFileSync(file, body);
  summariserCache = file;
  return file;
};

const sh = (script: string, args: string[], cwd = ROOT, env?: Record<string, string>) =>
  execFileSync("bash", [script, ...args], {
    cwd,
    encoding: "utf8",
    env: batteryFreeEnv(env),
  });

/**
 * Runs a script and returns BOTH its status and its output, whichever way it
 * exits. Needed because the two siblings each lose half the answer: sh() throws
 * on a non-zero exit, and shFails() returns an empty string on a zero one. A pin
 * that asserts on what a script PRINTED must not also depend on how it exited --
 * that coupling is what broke the colour pin in CI run 33784096559, where a real
 * lane was unhealthy, the runner threw, and a pin about parsing failed for a
 * reason it never meant to assert.
 */
const shAny = (script: string, args: string[], cwd = ROOT, env?: Record<string, string>) => {
  const opts = {
    cwd,
    encoding: "utf8" as const,
    stdio: "pipe" as const,
    env: batteryFreeEnv(env),
  };
  try {
    return { status: 0, out: execFileSync("bash", [script, ...args], opts) };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? -1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
};

/** Runs a script expected to FAIL, and returns what it said while failing. */
const shFails = (script: string, args: string[], cwd = ROOT, env?: Record<string, string>) => {
  try {
    execFileSync("bash", [script, ...args], {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
      env: batteryFreeEnv(env),
    });
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? -1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
  return { status: 0, out: "" };
};

/** The lane names scripts/test-all.sh itself declares. Column 1 of --list. */
const declaredLanes = (): string[] =>
  sh(join(ROOT, "scripts/test-all.sh"), ["--list"])
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((cols) => cols.length >= 2 && cols[0] !== "" && cols[1] !== "(SKIPPED)")
    .map((cols) => cols[0]!);

type MatrixEntry = {
  lane: string;
  timeout: number;
  scale: number;
  shard: number;
  shards: number;
  id: string;
  name: string;
  pool: "hosted" | "nas";
};
const matrixEntries =(filter?: string, env?: Record<string, string>): MatrixEntry[] =>
  JSON.parse(sh(join(ROOT, "scripts/ci/battery-matrix.sh"), filter ? [filter] : [], ROOT, env)) as MatrixEntry[];
/** The matrix's lanes once each, in order: what the summary's rows are. */
const matrixLanes = (entries: MatrixEntry[]) => [...new Set(entries.map((e) => e.lane))];

describe("the CI battery is scripts/test-all.sh's battery", () => {
  it("the fixtures this suite measures against are where it thinks they are", () => {
    // The control for every other case: a wrong ROOT would make the set
    // comparisons below compare two empty lists and pass.
    for (const rel of [
      "scripts/test-all.sh",
      "scripts/ci/battery-matrix.sh",
      "scripts/ci/battery-run-lane.sh",
      "scripts/ci/battery-plan.sh",
      "scripts/ci/battery-artefacts.sh",
      "scripts/ci/battery-summary.sh",
      ".github/workflows/battery.yml",
    ]) {
      expect(existsSync(join(ROOT, rel)), rel).toBe(true);
    }
  });

  it("declares the lanes the battery is made of", () => {
    const lanes = declaredLanes();
    // Not a pin on the count -- a lane may legitimately be added. A pin that
    // the extractor WORKS: these four have been lanes since the script existed
    // and cover all three kinds (vitest, build, typecheck).
    expect(lanes).toContain("runtime-unit");
    expect(lanes).toContain("tests-unit");
    expect(lanes).toContain("ui-dev-boot");
    expect(lanes).toContain("tc-tests");
    // The fifth is a pin on a HOLE that was open: `oxlint --type-aware` ran in
    // no lane and in no workflow, so the battery went green at fca91c87f with
    // 27 lint errors standing on main. It is named here so it cannot leave the
    // table quietly again.
    expect(lanes).toContain("runtime-lint");
    // The sixth is the REST of that hole. `runtime-lint` was the ninth step of
    // `pnpm check`; the other twenty-seven -- the generator pins, the formatter
    // and twenty bespoke boundary guards -- ran in no lane either, and three of
    // them were red on main when the lane that added this measured them.
    expect(lanes).toContain("runtime-boundaries");
    // The seventh is a pin on the other hole the 0.3.193 and 0.3.194 shakedowns
    // opened: the event-loop blocks that took a readiness probe with them were
    // reproducible only by driving concurrent turns at a live tenant, so both
    // shipped through a green battery. runtime-concurrency is that shape, and
    // it is named here so it cannot leave the table quietly either.
    expect(lanes).toContain("runtime-concurrency");
    // The eighth is the other half of that same hole. Four per-turn whole reads
    // shipped between 0.3.193 and 0.3.204 and load at a tenant found every one:
    // the concurrency lane above seeds the chat catalogue rather than the
    // session store and runs its turns on fresh sessions, so a whole-store walk
    // and a whole-transcript parse both ran inside it, green, for four
    // releases. runtime-turn-path is the lane that has both ingredients at
    // once, and it is named here for the same reason as its neighbour.
    expect(lanes).toContain("runtime-turn-path");
    expect(lanes.length).toBeGreaterThanOrEqual(15);
    expect(new Set(lanes).size).toBe(lanes.length);
  });

  it("keeps the two timing files out of the e2e lane and in their own lanes", () => {
    // Run 35783009423: collected by the shared e2e lane as well, the turn-path
    // budget failed on the load of fifty other files (300 > 130) while its own
    // lane passed. The exclusion is in the e2e lane's COMMAND, so the config the
    // two dedicated lanes run through still collects them.
    const rows = sh(join(ROOT, "scripts/test-all.sh"), ["--list", "--with-e2e"]).split("\n");
    const command = (lane: string) => rows.find((line) => line.startsWith(`${lane} `));
    const timing = {
      "runtime-turn-path": "src/gateway/turn-path-scan-budget.e2e.test.ts",
      "runtime-concurrency": "src/gateway/concurrency-readiness.e2e.test.ts",
    };
    for (const [lane, file] of Object.entries(timing)) {
      expect(command(lane), lane).toContain(file);
      expect(command("runtime-e2e")).toContain(`--exclude ${file}`);
    }
    const config = readFileSync(join(ROOT, "runtime/vitest.e2e.config.ts"), "utf8");
    for (const file of Object.values(timing)) expect(config).not.toContain(file);
  });

  it("breaks the files that kept failing on load out into lanes of their own", () => {
    // The compaction window's event-loop gap and the search deadlines turned a
    // whole runtime-agents slice red on the NAS runners' load, and the two
    // three-instance share journeys did the same to runtime-e2e slices (runs
    // 40180290260 to 40581617702). The deck's motion test went red in the ui
    // lane on the runners' load in the batteries of 2026-11-16 and 2026-11-22
    // and passed alone each time. Each now runs in a lane of its own, so a red
    // names it and a re-run costs that lane only, and its source lane's command
    // leaves it out so it does not run twice.
    const rows = sh(join(ROOT, "scripts/test-all.sh"), ["--list", "--with-e2e"]).split("\n");
    const command = (lane: string) => rows.find((line) => line.startsWith(`${lane} `)) ?? "";
    const brokenOut = {
      "runtime-agents-timing": {
        from: "runtime-agents",
        dir: "runtime",
        files: [
          "src/agents/pi-extensions/compaction-window.event-loop.test.ts",
          "src/agents/pi-tools.search.test.ts",
        ],
      },
      "runtime-e2e-mesh": {
        from: "runtime-e2e",
        dir: "runtime",
        files: ["test/a2a/share-mesh.e2e.test.ts", "test/a2a/share-mesh-restart.e2e.test.ts"],
      },
      "ui-motion": {
        from: "ui",
        dir: "ui",
        files: ["src/components/ui-cards/components/CardStack.motion.test.tsx"],
      },
    };
    for (const [lane, { from, dir, files }] of Object.entries(brokenOut)) {
      for (const file of files) {
        expect(existsSync(join(ROOT, dir, file)), file).toBe(true);
        expect(command(lane), lane).toContain(file);
        expect(command(from), from).toContain(`--exclude ${file}`);
      }
    }
    // One mesh journey per runner: side by side on one 2-CPU runner they would
    // be the load that turned them red.
    const mesh = matrixEntries("runtime-e2e-mesh", { BATTERY_WITH_E2E: "1" });
    expect(mesh.map((e) => e.shards)).toEqual([2, 2]);
  });

  it("runs the heavy lanes on the NAS and the light ones on GitHub, the boot matrix in a guest of their Ubuntu", () => {
    // Operator, 2026-10-31: "use the NAS for 3 heavy lanes, and run the light
    // stuff on gh". Each lane's pool is the matrix's call, not an input.
    // Which FLEET runs it is one dispatch input, `runners` (Frank, 27 Nov:
    // "as much CI as possible should run on the build server"): box, the
    // default since 27 Nov, where every job goes to the build box's labels, or
    // nas, the NAS's slots and hosted light lanes this test describes. A lane's pool is still the matrix's call.
    const yaml = readFileSync(WORKFLOW, "utf8");
    expect(yaml).toMatch(/\n {6}runners:\n(?: {8}.*\n)*? {8}type: choice\n {8}default: 'box'\n {8}options: \['nas', 'box'\]\n/);
    const box = (label: string) => `inputs.runners == 'box' && fromJSON('["self-hosted", "${label}"]')`;
    const runsOn = [...yaml.matchAll(/^  (\w+):\n(?:    .*\n)*?    runs-on: (.+)$/gm)].map((m) => [m[1], m[2]]);
    expect(Object.fromEntries(runsOn)).toEqual({
      lanes: `\${{ ${box("runner-host")} || fromJSON('["self-hosted", "mai-battery"]') }}`,
      lane: `\${{ ${box("runner-host")} || matrix.entry.pool == 'hosted' && 'ubuntu-24.04' || fromJSON('["self-hosted", "mai-battery"]') }}`,
      boot_matrix: `\${{ ${box("runner-host")} || fromJSON('["self-hosted", "mai-battery-docker"]') }}`,
      summary: `\${{ ${box("runner-host")} || fromJSON('["self-hosted", "mai-battery"]') }}`,
    });
    // The box's labels are the minter's config, the NAS's the NAS service's.
    const boxConf = readFileSync(join(ROOT, "ops/ci-runner/box.conf.example"), "utf8");
    expect(boxConf).toMatch(/^1409502364 \S+ runner-host +lane /m);
    expect(boxConf).toMatch(/^1409502364 \S+ runner-host +vm /m);
    // Every entry names its pool. The light lanes are a named list, so a lane
    // added later runs on the NAS until someone decides otherwise, and the
    // lanes that boot gateways or type-check the runtime never leave it.
    const entries = matrixEntries(undefined, { BATTERY_WITH_E2E: "1" });
    const poolOf = (lane: string) => [...new Set(entries.filter((e) => e.lane === lane).map((e) => e.pool))];
    expect(new Set(entries.map((e) => e.pool))).toEqual(new Set(["hosted", "nas"]));
    // runtime-lint is hosted for now (Frank, 2026-11-16, "yes for now"): the
    // type-aware lint ran the NAS out of memory and was SIGKILLed.
    for (const lane of ["ui", "ui-motion", "web-sdk", "tc-ui", "runtime-boundaries", "runtime-agents-timing", "runtime-lint"]) {
      expect(poolOf(lane), lane).toEqual(["hosted"]);
    }
    for (const lane of ["runtime-unit", "runtime-e2e", "runtime-e2e-mesh", "tests-unit", "tc-runtime"]) {
      expect(poolOf(lane), lane).toEqual(["nas"]);
    }
    // GitHub's cache serves the hosted lanes only: from the NAS it cost 4 to
    // 10 minutes a job, and its own volume keeps the stores warm there.
    expect(yaml).toContain("if: steps.plan.outputs.runtime == '1' && runner.environment == 'github-hosted'");
    expect(yaml).toMatch(/- name: Cache the npm cache\n\s+if: \$\{\{ .*a2a_peer == '1'\) && runner\.environment == 'github-hosted' \}\}/);
    // The boot matrix needs Docker, and mai's own would make the job root on
    // mai, so it runs in the VM slot's KVM guest (ops/ci-runner/vm/), the one
    // slot that carries its label. The guest is baked from the cloud image of
    // the release the lane runners' image is built on, so the two halves of a
    // battery do not drift apart.
    const service = readFileSync(join(ROOT, "ops/ci-runner/ci-runners.sh"), "utf8");
    expect(service).toContain(`LABELS='["self-hosted","Linux","X64","mai-battery"]'`);
    expect(service).toContain(`VM_LABELS='["self-hosted","Linux","X64","mai-battery-docker"]'`);
    const dockerfile = readFileSync(join(ROOT, "ops/ci-runner/Dockerfile"), "utf8");
    const base = /^FROM ubuntu:(\d{2}\.\d{2})\b/m.exec(dockerfile)?.[1];
    expect(base).toBeDefined();
    const bake = readFileSync(join(ROOT, "ops/ci-runner/vm/bake.sh"), "utf8");
    expect(/^IMG=ubuntu-(\d{2}\.\d{2})-server-cloudimg-amd64\.img$/m.exec(bake)?.[1]).toBe(base);
  });

  it("names its runner image's release in every workflow, never a -latest label", () => {
    // Operator, 2026-10-30: "pin the correct ubuntu also". A -latest label
    // moves to a new release when GitHub decides, so a job's image changes
    // under it with no commit to point at.
    const dir = join(ROOT, ".github/workflows");
    for (const name of readdirSync(dir).filter((file) => /\.ya?ml$/.test(file))) {
      const code = readFileSync(join(dir, name), "utf8")
        .split("\n")
        .filter((line) => !/^\s*#/.test(line));
      expect(code.filter((line) => /\b(ubuntu|windows|macos)-latest\b/.test(line)), name).toEqual([]);
    }
  });

  it("the workflow matrix IS that lane list, lane for lane", () => {
    const lanes = declaredLanes();
    const entries = matrixEntries();
    expect(matrixLanes(entries)).toEqual(lanes);
    for (const entry of entries) {
      expect(Number.isInteger(entry.timeout), `${entry.lane} timeout`).toBe(true);
      expect(entry.timeout).toBeGreaterThan(0);
    }
    // One job per id, or two slices would upload over each other's evidence.
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
  });

  it("spreads the long lanes over several runners, one entry per slice", () => {
    // Operator, 2026-09-23: "can we not break the ci lanes up into smaller
    // chunks". Each slice is `test-all.sh --shard=<i>/<n>` on its own runner.
    const entries = matrixEntries(undefined, { BATTERY_WITH_E2E: "1" });
    const slicesOf = (lane: string) => entries.filter((e) => e.lane === lane);
    const expected: Record<string, number> = {
      "runtime-unit": 4,
      "tests-unit": 4,
      "runtime-agents": 3,
      "runtime-channels": 2,
      "runtime-e2e": 6,
      "runtime-e2e-mesh": 2,
    };
    for (const [lane, n] of Object.entries(expected)) {
      const slices = slicesOf(lane);
      expect(slices.map((e) => [e.shard, e.shards, e.id, e.name]), lane).toEqual(
        Array.from({ length: n }, (_, k) => [k + 1, n, `${lane}-${k + 1}of${n}`, `${lane} ${k + 1}/${n}`]),
      );
    }
    // Every other lane stays whole, and keeps its bare name as its id, so its
    // artifacts are called what they always were.
    for (const entry of entries.filter((e) => !(e.lane in expected))) {
      expect([entry.shard, entry.shards, entry.id, entry.name], entry.lane).toEqual([1, 1, entry.lane, entry.lane]);
    }
    // A slice gets the lane's timeout divided by the count plus fifteen minutes
    // for what does not divide (install, cold transform, the tests-unit build),
    // and never more than the whole lane had.
    const whole = Object.fromEntries(
      entries.filter((e) => e.shards === 1).map((e) => [e.lane, e.timeout]),
    );
    expect(slicesOf("runtime-unit")[0]!.timeout).toBe(45);
    expect(slicesOf("runtime-channels")[0]!.timeout).toBe(60);
    expect(whole["runtime-commands"]).toBe(30);
  });

  it("refuses to shard a lane test-all.sh cannot slice, before any job starts", () => {
    // A copy of the matrix script whose table names a lane with no shard
    // mechanism. It must refuse by name at matrix time, not produce n jobs that
    // each fail an hour later.
    const dir = tempTree();
    mkdirSync(join(dir, "scripts/ci"), { recursive: true });
    writeFileSync(join(dir, "scripts/test-all.sh"), readFileSync(join(ROOT, "scripts/test-all.sh")));
    const matrixScript = readFileSync(join(ROOT, "scripts/ci/battery-matrix.sh"), "utf8");
    expect(matrixScript).toContain("    runtime-channels) echo 2 ;;");
    writeFileSync(
      join(dir, "scripts/ci/battery-matrix.sh"),
      matrixScript.replace("    runtime-channels) echo 2 ;;", "    runtime-commands) echo 2 ;;"),
    );
    const refused = shFails(join(dir, "scripts/ci/battery-matrix.sh"), ["runtime-commands"], dir);
    expect(refused.status).toBe(1);
    expect(refused.out).toContain("declares no shard mechanism");
    expect(refused.out).toContain("refused to shard 'runtime-commands' 2 ways");
  });

  it("slices a lane the way its own runner shards, and says so in the dry run", () => {
    // The dry run prints the command the run will EVAL, so this reads the real
    // thing rather than a description of it.
    const listed = (lane: string, shard: string, ...extra: string[]) =>
      sh(join(ROOT, "scripts/test-all.sh"), ["--list", ...extra, `--lanes=${lane}`, `--shard=${shard}`])
        .split("\n")
        .find((line) => line.startsWith(`${lane} `));
    // test-parallel shards each sub-lane itself, from its env.
    expect(listed("runtime-unit", "2/4")).toContain(
      "PLAYER_ONE_TEST_SHARDS=4 PLAYER_ONE_TEST_SHARD_INDEX=2 pnpm test -- --reporter=verbose",
    );
    expect(listed("runtime-channels", "1/2")).toContain(
      "PLAYER_ONE_TEST_SHARDS=2 PLAYER_ONE_TEST_SHARD_INDEX=1 pnpm test:channels",
    );
    // A plain vitest run takes the flag; behind `npm run` it needs a `--`.
    expect(listed("runtime-agents", "3/3")).toMatch(/src\/agents( --exclude \S+)* --shard=3\/3$/);
    expect(listed("tests-unit", "4/4")).toMatch(/npm run test:unit -- --shard=4\/4$/);
    expect(listed("runtime-e2e", "1/3", "--with-e2e")).toMatch(/--shard=1\/3$/);
    // 1/1 is the whole lane, unchanged: a local run is exactly what it was.
    expect(listed("runtime-unit", "1/1")).toMatch(/runtime\s+pnpm test -- --reporter=verbose$/);
  });

  it("refuses a shard it cannot honour, by name", () => {
    const testAll = join(ROOT, "scripts/test-all.sh");
    const cases: Array<[string[], string]> = [
      [["--shard=2/4"], "needs --lanes=<that lane>"],
      [["--lanes=runtime-unit,tests-unit", "--shard=2/4"], "needs --lanes=<that lane>"],
      [["--lanes=runtime-commands", "--shard=1/2"], "declares no shard mechanism"],
      [["--lanes=tc-runtime", "--shard=1/2"], "a typecheck cannot be sharded"],
      [["--lanes=runtime-unit", "--shard=5/4"], "1 <= i <= n"],
      [["--lanes=runtime-unit", "--shard=0/4"], "1 <= i <= n"],
    ];
    for (const [args, message] of cases) {
      const refused = shFails(testAll, ["--list", ...args]);
      expect(refused.status, args.join(" ")).toBe(2);
      expect(refused.out, args.join(" ")).toContain(message);
    }
  });

  it("carries a per-lane test timeout scale, and never one that tightens a budget", () => {
    // #692. The job timeout is how long the lane may take; the scale is how
    // long ONE TEST may take before vitest kills it. A lane can finish inside
    // its job timeout and still be full of `Test timed out in 120000ms`, which
    // is what made the battery NOT CLEAN on every run.
    const entries = matrixEntries();
    for (const entry of entries) {
      expect(entry.scale, `${entry.lane} scale`).toBeGreaterThanOrEqual(1);
    }
    const byLane = new Map(entries.map((e) => [e.lane, e.scale]));
    // The runtime lanes measured 2.5x the dev box per test at the same sha.
    expect(byLane.get("runtime-unit")).toBe(3);
    expect(byLane.get("runtime-auto-reply")).toBe(3);
    // The other packages' vitest configs do not read the dial, so a number for
    // them would be coverage that is not there.
    expect(byLane.get("ui")).toBe(1);
    expect(byLane.get("tests-unit")).toBe(1);
  });

  it("hands that scale to the lane as the env the vitest config reads", () => {
    const yaml = readFileSync(WORKFLOW, "utf8");
    expect(yaml).toContain("PLAYER_ONE_TEST_TIMEOUT_SCALE: ${{ matrix.entry.scale }}");
    // The name is one fact with one owner: the config and the timing probe
    // both take it from runtime/test/helpers/timeout-scale.ts, so a rename
    // that missed the workflow would leave the dial silently unread.
    const helper = readFileSync(join(ROOT, "runtime/test/helpers/timeout-scale.ts"), "utf8");
    expect(helper).toContain('TEST_TIMEOUT_SCALE_ENV = "PLAYER_ONE_TEST_TIMEOUT_SCALE"');
  });

  it("the lane filter is test-all.sh's own selection, not a second implementation", () => {
    expect(matrixEntries("runtime-commands,tc-tests").map((e) => e.lane)).toEqual([
      "runtime-commands",
      "tc-tests",
    ]);
    // A filter naming nothing must REFUSE. An empty matrix spawns no jobs and
    // reports a green battery having run nothing at all.
    const refused = shFails(join(ROOT, "scripts/ci/battery-matrix.sh"), ["no-such-lane"]);
    expect(refused.status).toBe(1);
    expect(refused.out).toContain("'no-such-lane' names no lane scripts/test-all.sh declares");
  });

  it("takes its matrix from that script and keeps no lane list of its own", () => {
    const yaml = readFileSync(WORKFLOW, "utf8");
    expect(yaml).toContain("name: Release battery");
    expect(yaml).toContain("bash scripts/ci/battery-matrix.sh");
    expect(yaml).toContain("entry: ${{ fromJSON(needs.lanes.outputs.matrix) }}");
    // Each job runs the lane THROUGH test-all.sh, so the command, the counts
    // and the verdict are the script's and never restated here.
    expect(yaml).toContain('bash scripts/ci/battery-run-lane.sh "$LANE"');
  });

  it("names each slice's job and artifacts by its matrix id, and hands it its slice", () => {
    const yaml = readFileSync(WORKFLOW, "utf8");
    expect(yaml).toContain("name: ${{ matrix.entry.name || matrix.entry.lane }}");
    expect(yaml).toContain("name: battery-log-${{ matrix.entry.id || matrix.entry.lane }}");
    expect(yaml).toContain("name: battery-row-${{ matrix.entry.id || matrix.entry.lane }}");
    expect(yaml).toContain("SHARD: ${{ matrix.entry.shard || 1 }}/${{ matrix.entry.shards || 1 }}");
    expect(yaml).toContain('bash scripts/ci/battery-run-lane.sh "$LANE" "$SHARD"');
    // Two slices of one lane uploading under the lane's name would collide.
    expect(yaml).not.toContain("battery-log-${{ matrix.entry.lane }}");
    expect(yaml).not.toContain("battery-row-${{ matrix.entry.lane }}");
  });

  // The workflow comes from the default branch but the matrix from the ref under
  // test, and a ref cut before the sharded matrix gives entries with only a
  // `lane`. Every job and artifact then read `lane` and `battery-row-`, the
  // uploads collided, and a green hotfix battery read NO RESULT for five of its
  // six lanes (run 35991494532, #800). So every expression that reads an
  // entry's id, name or slice must fall back to what such an entry carries.
  it("names a lane from a ref older than the sharded matrix by its lane (#800)", () => {
    const yaml = readFileSync(WORKFLOW, "utf8");
    const expressions = [...yaml.matchAll(/\$\{\{([^}]*)\}\}/g)].map((m) => m[1]!.trim());
    const reads = (field: string) =>
      expressions.filter((e) => new RegExp(`matrix\\.entry\\.${field}\\b`).test(e));
    for (const field of ["id", "name"]) {
      expect(reads(field).length, field).toBeGreaterThan(0);
      for (const expression of reads(field)) {
        expect(expression).toBe(`matrix.entry.${field} || matrix.entry.lane`);
      }
    }
    for (const field of ["shard", "shards"]) {
      expect(reads(field).length, field).toBeGreaterThan(0);
      for (const expression of reads(field)) {
        expect(expression).toBe(`matrix.entry.${field} || 1`);
      }
    }
  });

  it("uploads the lane log from a path upload-artifact can actually see", () => {
    const yaml = readFileSync(WORKFLOW, "utf8");
    // Run 33751029440 finished with ZERO artifacts while every upload step
    // reported success: actions/upload-artifact@v4 excludes hidden paths
    // unless told otherwise, and the directories were `.battery-logs/` and
    // `.battery-rows/`. The lane log is the only evidence of why a lane
    // failed, so a hidden path threw the whole run's evidence away.
    expect(yaml).toContain("path: battery-logs/");
    expect(yaml).toContain("path: battery-rows/");
    expect(yaml).not.toMatch(/path: \.battery-(logs|rows)\//);
    // And an upload that finds nothing must be an ERROR: warn is what let the
    // loss go unnoticed.
    expect(yaml).not.toContain("if-no-files-found: warn");
    // Uploads still run when the lane failed -- the failing case is the one
    // whose log anybody wants.
    const uploads = yaml.match(/- name: Upload lane (log|row)\n\s+if: always\(\)/g);
    expect(uploads?.length).toBe(2);
  });

  it("reads a lane's counts even when the lane writes them in colour", () => {
    // Asserts the ANSI strip (a71617e60) against a CAPTURED fixture rather than
    // a live lane. The previous version invoked search-indexer through
    // test-all.sh, which coupled it twice: once to that lane's exit code (fixed
    // in 77e73f431) and once to whether the JOB running this suite happens to
    // have search-indexer's dependencies -- in CI run 33784096559 it did not,
    // and 5 of its 8 files were red for want of better-sqlite3, zod and yaml.
    // A pin about parsing must not depend on a foreign package being installed.
    //
    // The fixture is the real thing: bytes copied from the CI job log that
    // exposed the bug, where vitest wrote its summary through a TTY-detecting
    // reporter. Keeping the escapes literal is the point -- a fixture with the
    // colour stripped out would pass against the very parser that could not
    // read the original.
    const coloured = [
      "\u001b[2m Test Files \u001b[22m \u001b[1m\u001b[32m13 passed\u001b[39m\u001b[22m (13)",
      "\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[32m107 passed\u001b[39m\u001b[22m (107)",
    ].join("\n");
    const log = join(tempTree(), "coloured-lane.log");
    writeFileSync(log, `${coloured}\n`);

    const summary = execFileSync("python3", [summariserPath(), log], {
      encoding: "utf8",
    }).trim();
    expect(summary).toBe("files 13/0f tests 107/0f");
  });

  it("counts a killed-on-the-clock test apart from one that asserted", () => {
    // Run 33784096559's auto-reply lane: FOUR failing tests, three of them
    // `Test timed out in 120000ms` on a 4-vCPU runner and one a real assertion
    // (#693). A table that renders those identically loses the fourth.
    //
    // The GitHub reporter echoes each failure as a `::error ...::` annotation,
    // so the phrase appears twice per test in a CI log. This fixture carries
    // both forms, because counting them naively is how the number doubles.
    const timedOut = [
      "Error: Test timed out in 120000ms.",
      "::error file=/home/runner/work/x/runtime/src/auto-reply/status.test.ts," +
        "title=status > prefers cached prompt tokens,line=916,column=3::Error: Test timed out in 120000ms.",
    ].join("\n");
    const log = join(tempTree(), "timeouts.log");
    writeFileSync(
      log,
      `${timedOut}\n Test Files  3 failed | 113 passed (116)\n      Tests  4 failed | 1428 passed (1432)\n`,
    );
    expect(execFileSync("python3", [summariserPath(), log], { encoding: "utf8" }).trim()).toBe(
      "files 113/3f tests 1428/4f TIMEOUTS:1",
    );

    // The control: a lane with failures and no timeouts carries no flag, so
    // the flag cannot be a constant that always fires.
    const clean = join(tempTree(), "no-timeouts.log");
    writeFileSync(
      clean,
      " Test Files  3 failed | 113 passed (116)\n      Tests  4 failed | 1428 passed (1432)\n",
    );
    expect(execFileSync("python3", [summariserPath(), clean], { encoding: "utf8" }).trim()).toBe(
      "files 113/3f tests 1428/4f",
    );
  });

  it("refuses to call a lane green when a must-run file SKIPPED", () => {
    // The exact bytes run 33784096559's runtime-unit lane wrote, colour and
    // all: three tests proving a credential never reaches a world-readable
    // /proc/<pid>/cmdline, skipped because nothing had installed the OS helper
    // (#690). The lane reported `files 1505/1f` and read as an ordinary red;
    // nothing anywhere said those three had not run.
    const skipLine =
      " \u001b[2m\u001b[90m↓\u001b[39m\u001b[22m src/infra/exec-runtime.identity-argv.test.ts" +
      "\u001b[2m > \u001b[22misolated exec argv (skipped: runtime helper is not installed at" +
      " /usr/local/bin/runtime-principal)\u001b[2m > \u001b[22mdoes not publish credential values" +
      " to a running process's world-readable cmdline";
    const counts = " Test Files  13 passed (13)\n      Tests  107 passed (107)";
    const list = join(tempTree(), "must-run.txt");
    writeFileSync(list, "# a comment\n\nruntime/src/infra/exec-runtime.identity-argv.test.ts\n");

    const skipped = join(tempTree(), "skipped-lane.log");
    writeFileSync(skipped, `${skipLine}\n${counts}\n`);
    expect(
      execFileSync("python3", [summariserPath(), skipped, list], { encoding: "utf8" }).trim(),
    ).toBe("files 13/0f tests 107/0f MUST-RUN-SKIPPED:exec-runtime.identity-argv.test.ts");

    // THE CONTROL, and it is the one that matters: the same lane with the file
    // RUNNING carries no flag. Without it the check could be matching the file
    // name alone and would fire for ever.
    const ran = join(tempTree(), "ran-lane.log");
    const passLine =
      " \u001b[32m✓\u001b[39m src/infra/exec-runtime.identity-argv.test.ts\u001b[2m > \u001b[22m" +
      "isolated exec argv\u001b[2m > \u001b[22mdoes not publish credential values to a running" +
      " process's world-readable cmdline\u001b[33m 1502\u001b[2mms\u001b[22m\u001b[39m";
    writeFileSync(ran, `${passLine}\n${counts}\n`);
    expect(
      execFileSync("python3", [summariserPath(), ran, list], { encoding: "utf8" }).trim(),
    ).toBe("files 13/0f tests 107/0f");

    // And a lane that never mentions the file at all is not flagged either:
    // absence is not a skip.
    const elsewhere = join(tempTree(), "other-lane.log");
    writeFileSync(elsewhere, `${counts}\n`);
    expect(
      execFileSync("python3", [summariserPath(), elsewhere, list], { encoding: "utf8" }).trim(),
    ).toBe("files 13/0f tests 107/0f");
  });

  it("fails the job on the lane's own classification, not on a rederived verdict", () => {
    const yaml = readFileSync(WORKFLOW, "utf8");
    // `unaffected` is the one other status that is not a failure: a
    // changed-files lane that ran nothing, which the summary shows as skipped.
    expect(yaml).toContain(
      "if: ${{ steps.lane.outputs.lane_status != 'pass' && steps.lane.outputs.lane_status != 'unaffected' }}",
    );
    expect(yaml).toContain("Battery harness fault");
    expect(yaml).toContain("Battery lane failed");
  });
});

// Operator, 2026-10-15: "can you not selectively run lanes, or break the lanes
// into smaller chunks". A dispatch can name ONE slice of a sliced lane
// (lanes=runtime-unit:2/4), so a red slice is re-run alone rather than with
// its three green siblings.
describe("a battery can run one slice of a lane", () => {
  const MATRIX = join(ROOT, "scripts/ci/battery-matrix.sh");

  it("gives a slice exactly the entry the full matrix gives it", () => {
    // Deep equality, not a field check: the id names the artifacts and the row
    // file, the name the job, the timeout the budget. An entry that differs in
    // any of them would upload or fold differently from every other battery.
    const full = matrixEntries();
    for (const [lane, i] of [
      ["runtime-unit", 2],
      ["tests-unit", 4],
      ["runtime-channels", 1],
    ] as const) {
      const whole = full.find((e) => e.lane === lane && e.shard === i);
      expect(whole, `${lane} ${i}`).toBeDefined();
      expect(matrixEntries(`${lane}:${i}/${whole!.shards}`)).toEqual([whole]);
    }
    const e2e = matrixEntries(undefined, { BATTERY_WITH_E2E: "1" }).find(
      (e) => e.lane === "runtime-e2e" && e.shard === 5,
    );
    expect(matrixEntries("runtime-e2e:5/6", { BATTERY_WITH_E2E: "1" })).toEqual([e2e]);
  });

  it("takes several slices of one lane beside whole lanes, once each, in the full matrix's order", () => {
    const full = matrixEntries();
    const pick = (lane: string, i: number) => full.find((e) => e.lane === lane && e.shard === i)!;
    expect(matrixEntries("tc-tests,runtime-unit:4/4,runtime-unit:1/4,runtime-unit:4/4")).toEqual([
      pick("runtime-unit", 1),
      pick("runtime-unit", 4),
      pick("tc-tests", 1),
    ]);
  });

  it("refuses every token it cannot honour, by name, before any job starts", () => {
    // Each of these used to be dropped in silence (an unknown lane, the e2e
    // lane without with_e2e) or did not exist; a dropped token is a battery
    // that reports green for something it never ran.
    const cases: Array<[string, string]> = [
      ["runtime-unti,tc-tests", "'runtime-unti' names no lane scripts/test-all.sh declares"],
      ["runtime-e2e,tc-tests", "exists only with with_e2e=yes"],
      ["runtime-e2e:2/6", "exists only with with_e2e=yes"],
      ["runtime-unit:2", "is not a lane or a slice"],
      ["runtime-unit:a/4", "is not a lane or a slice"],
      ["runtime-unit:2/3", "is cut into 4 slices at this ref, not 3"],
      ["runtime-unit:5/4", "slice 5 is outside 1..4"],
      ["runtime-unit:0/4", "plain numbers from 1, no leading zero"],
      // Matched as text by the emit loop: a leading zero or an index too
      // large for `[` passed the numeric check and then made no entry, so
      // the slice vanished (alone: an empty matrix and exit 0).
      ["runtime-unit:02/4", "plain numbers from 1, no leading zero"],
      ["runtime-unit:02/4,tc-tests", "plain numbers from 1, no leading zero"],
      ["runtime-unit:2/04", "plain numbers from 1, no leading zero"],
      ["runtime-unit:99999999999999999999/4", "plain numbers from 1, no leading zero"],
      ["tc-ui:1/1", "is not sliced at this ref, so it runs whole. Name it whole: tc-ui"],
      ["runtime-unit,runtime-unit:1/4", "named both whole and as a slice"],
      [" , ", "names nothing"],
    ];
    for (const [filter, message] of cases) {
      const refused = shFails(MATRIX, [filter]);
      expect(refused.status, filter).toBe(1);
      expect(refused.out, filter).toContain(`battery-matrix: `);
      expect(refused.out, filter).toContain(message);
    }
  });

  it("spells a slice the same way locally: --lanes=<lane>:<i>/<n> is --lanes=<lane> --shard=<i>/<n>", () => {
    const testAll = join(ROOT, "scripts/test-all.sh");
    expect(sh(testAll, ["--list", "--lanes=runtime-unit:2/4"])).toBe(
      sh(testAll, ["--list", "--lanes=runtime-unit", "--shard=2/4"]),
    );
    expect(shFails(testAll, ["--list", "--lanes=runtime-unit:2/4", "--shard=1/4"]).out).toContain(
      "already names a slice",
    );
    expect(shFails(testAll, ["--list", "--lanes=runtime-unit:2/4,tc-ui"]).out).toContain(
      "must name a single <lane>:<i>/<n>",
    );
    // The shorthand is turned into the two flags while the arguments are
    // parsed, so the lock forward -- which lists every flag it carries --
    // forwards it as those two.
    const forwarded = lockForward(["--lanes=runtime-unit:2/4"]);
    expect(forwarded).toContain("--lanes=runtime-unit");
    expect(forwarded).toContain("--shard=2/4");
  });

  it("says in its own header that it takes slices, which is what the workflow probes", () => {
    expect(readFileSync(MATRIX, "utf8")).toMatch(/^# battery-capabilities: .*\bslices\b/m);
  });

  it("refuses a slice against a ref whose matrix script predates slices", () => {
    // The workflow comes from the default branch and the matrix script from
    // the ref under test. The old script took `runtime-unit:2/4,tc-tests` to
    // test-all.sh's `--lanes=`, which only filters, and ran tc-tests alone.
    const probe = (matrixScript: string, filter: string) => {
      const dir = tempTree();
      mkdirSync(join(dir, "scripts/ci"), { recursive: true });
      writeFileSync(join(dir, "scripts/ci/battery-matrix.sh"), matrixScript);
      // That ref's own lane list, as its test-all.sh --list prints it.
      writeFileSync(
        join(dir, "scripts/test-all.sh"),
        'printf "LANE DIR COMMAND\\nruntime-unit runtime x\\ntc-tests platform-tests y\\n"\n',
      );
      const step = join(dir, "step.sh");
      writeFileSync(step, `set -eo pipefail\n${workflowStep("Check the tested ref supports what was asked")}\n`);
      return shAny(step, [], dir, { LANE_FILTER: filter, SHA: "0123abc", BATTERY_CHANGED_SINCE: "" });
    };
    const old = readFileSync(MATRIX, "utf8").replace(/^# battery-capabilities:.*$/m, "#");
    const refused = probe(old, "runtime-unit:2/4,tc-tests");
    expect(refused.status).toBe(1);
    expect(refused.out).toContain("::error title=Battery input not supported at this ref::0123abc predates 'slices'");
    // Whole lanes need nothing new, so the same old ref still runs them.
    expect(probe(old, "runtime-unit,tc-tests").status).toBe(0);
    // ...but its script would drop a misspelt one and run the rest, so the
    // workflow checks each against that ref's own list (the lanes input
    // promises an unknown lane refuses, at every ref).
    const typo = probe(old, "runtime-unti,tc-tests");
    expect(typo.status).toBe(1);
    expect(typo.out).toContain("::error title=Unknown lane::'runtime-unti' names no lane scripts/test-all.sh declares at 0123abc");
    // And the current script passes its own probe.
    expect(probe(readFileSync(MATRIX, "utf8"), "runtime-unit:2/4").status).toBe(0);
    const yaml = readFileSync(WORKFLOW, "utf8");
    expect(yaml.indexOf("- name: Check the tested ref supports what was asked")).toBeLessThan(
      yaml.indexOf("- name: Derive the matrix from scripts/test-all.sh"),
    );
  });
});

/**
 * What test-all.sh hands the lock helper when it re-executes itself under the
 * lock: a stand-in helper that prints its arguments, so the forward is read
 * from the real script's behaviour rather than from its text.
 */
function lockForward(args: string[], env?: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "battery-lock-"));
  try {
    const fake = join(dir, "lock.sh");
    writeFileSync(fake, 'printf "%s\\n" "$@"\n');
    return execFileSync("bash", [join(ROOT, "scripts/test-all.sh"), ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: batteryFreeEnv({ ...env, TEST_ALL_LOCK: fake, TEST_ALL_OUT: join(dir, "out") }),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("a lane's row is test-all.sh's answer, carried out unaltered", () => {
  /**
   * A tree holding only the lane runner and a STUB test-all.sh, so the runner
   * can be driven through outcomes a real battery would take an hour to
   * produce -- including the one that matters most, a lane that says nothing.
   */
  const stubTree = (transcript: string, exitCode = 0, laneLog?: string) => {
    const dir = tempTree();
    mkdirSync(join(dir, "scripts/ci"), { recursive: true });
    writeFileSync(
      join(dir, "scripts/ci/battery-run-lane.sh"),
      readFileSync(join(ROOT, "scripts/ci/battery-run-lane.sh")),
    );
    // The stub stands in for test-all.sh: it records its argv, prints a
    // transcript on stdout, and optionally writes the per-lane log file the
    // real script writes into $TEST_ALL_OUT.
    const writeLog = laneLog
      ? `printf '%s\\n' ${JSON.stringify(laneLog)} > "$TEST_ALL_OUT/runtime-commands.log"\n`
      : "";
    writeFileSync(
      join(dir, "scripts/test-all.sh"),
      `#!/usr/bin/env bash\nprintf '%s ' "$@" > "$(dirname "$0")/argv.txt"\n${writeLog}cat <<'TRANSCRIPT'\n${transcript}\nTRANSCRIPT\nexit ${exitCode}\n`,
    );
    return dir;
  };
  const laneEnv = (dir: string) =>
    batteryFreeEnv({
      TEST_ALL_OUT: join(dir, "logs"),
      BATTERY_ROWS: join(dir, "rows"),
    });
  const runLane = (dir: string, lane: string) =>
    execFileSync("bash", [join(dir, "scripts/ci/battery-run-lane.sh"), lane], {
      cwd: dir,
      encoding: "utf8",
      env: laneEnv(dir),
    });
  const runLaneFails = (dir: string, lane: string) => {
    try {
      execFileSync("bash", [join(dir, "scripts/ci/battery-run-lane.sh"), lane], {
        cwd: dir,
        encoding: "utf8",
        env: laneEnv(dir),
        stdio: "pipe",
      });
    } catch (error) {
      const e = error as { status?: number; stdout?: string; stderr?: string };
      return { status: e.status ?? -1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
    }
    return { status: 0, out: "" };
  };
  const rowOf = (dir: string, lane: string) =>
    readFileSync(join(dir, "rows", `${lane}.tsv`), "utf8").trim().split("\t");
  /** lane, exit, line, verdict, status */
  const statusOf = (dir: string, lane: string) => rowOf(dir, lane)[4];

  it("drives the lane through test-all.sh's own lane selection", () => {
    const dir = stubTree(
      "=== runtime-commands START ===\n=== runtime-commands exit=0 files 122/0f tests 987/0f ===\nRESULT: all lanes clean",
    );
    const out = runLane(dir, "runtime-commands");
    expect(out).toContain("files 122/0f tests 987/0f");
    expect(readFileSync(join(dir, "scripts/argv.txt"), "utf8")).toBe(
      "--no-lock --lanes=runtime-commands ",
    );
    expect(rowOf(dir, "runtime-commands")).toEqual([
      "runtime-commands",
      "0",
      "=== runtime-commands exit=0 files 122/0f tests 987/0f ===",
      "RESULT: all lanes clean",
      "pass",
    ]);
  });

  it("runs one slice as test-all.sh --shard and writes its row under the matrix id", () => {
    const dir = stubTree("=== runtime-unit exit=0 files 400/0f tests 3500/0f ===\nRESULT: all lanes clean");
    execFileSync("bash", [join(dir, "scripts/ci/battery-run-lane.sh"), "runtime-unit", "2/4"], {
      cwd: dir,
      encoding: "utf8",
      env: laneEnv(dir),
    });
    expect(readFileSync(join(dir, "scripts/argv.txt"), "utf8")).toBe(
      "--no-lock --lanes=runtime-unit --shard=2/4 ",
    );
    // The file is named by the id battery-matrix.sh gives that job, and the row
    // still names the LANE, which is what the summary folds on.
    const id = matrixEntries("runtime-unit").find((e) => e.shard === 2)!.id;
    expect(id).toBe("runtime-unit-2of4");
    const row = readFileSync(join(dir, "rows", `${id}.tsv`), "utf8").trim().split("\t");
    expect(row[0]).toBe("runtime-unit");
    expect(row[4]).toBe("pass");
    expect(existsSync(join(dir, "rows", "runtime-unit.tsv"))).toBe(false);
  });

  it("fails the lane when test-all.sh's verdict is not clean", () => {
    const dir = stubTree(
      "=== runtime-unit exit=1 files 1505/1f tests 13807/3f ===\nRESULT: NOT CLEAN -- see the lanes above",
      1,
    );
    const failed = runLaneFails(dir, "runtime-unit");
    expect(failed.status).toBe(1);
    expect(rowOf(dir, "runtime-unit")[1]).toBe("1");
    expect(statusOf(dir, "runtime-unit")).toBe("fail");
  });

  it("passes a known-red typecheck whose VERDICT is clean", () => {
    // A typecheck lane with a non-zero baseline exits 1 every run. Only
    // crossing that baseline is a failure, and test-all.sh is what decides --
    // so its exit code, not the tsc line, is the row's. tc-tests was the lane
    // this was written for, at 23; it is at 0 now, and the stub keeps the
    // known-red path exercised for the next lane that needs it.
    const dir = stubTree(
      "=== tc-tests exit=1 known-red, unchanged (23 pre-existing) ===\nRESULT: all lanes clean",
      0,
    );
    runLane(dir, "tc-tests");
    const row = rowOf(dir, "tc-tests");
    expect(row[1]).toBe("0");
    expect(row[2]).toContain("known-red, unchanged (23 pre-existing)");
    expect(statusOf(dir, "tc-tests")).toBe("pass");
  });

  it("REFUSES to call a silent lane green", () => {
    // The failure this whole design exists for: the lane produced no line of
    // its own, so nothing measurable happened -- whatever the exit code says.
    const dir = stubTree("something went wrong before any lane started", 0);
    const failed = runLaneFails(dir, "runtime-browser");
    // 2, not 1: no lane line at all is a harness fault, not a test failure.
    expect(failed.status).toBe(2);
    const row = rowOf(dir, "runtime-browser");
    expect(row[2]).toContain("NO-LANE-LINE");
    expect(statusOf(dir, "runtime-browser")).toBe("harness");
  });

  it("calls NO-SUMMARY a harness fault, separately from a test failure", () => {
    // This is what run 33751029440 produced for every vitest lane, including
    // ones that had exited 0: test-all.sh could not parse the counts, so it
    // said NO-SUMMARY and exited 1. Reported as a test failure it sends the
    // reader to look for a broken test that does not exist.
    const dir = stubTree(
      "=== search-indexer exit=0 NO-SUMMARY ===\nRESULT: NOT CLEAN -- see the lanes above",
      1,
    );
    const failed = runLaneFails(dir, "search-indexer");
    expect(failed.status).toBe(2);
    expect(statusOf(dir, "search-indexer")).toBe("harness");
    expect(failed.out).toContain("status=harness");
    // The lane's own exit code is kept, and it is NOT the failure's cause.
    expect(failed.out).toContain("lane_exit=0");
  });

  it("measures memory only when the plan asks, and leaves a reading either way the lane ends", () => {
    const transcript = "=== tc-runtime exit=0 clean ===\nRESULT: all lanes clean";
    const probed = stubTree(transcript);
    execFileSync("bash", [join(probed, "scripts/ci/battery-run-lane.sh"), "tc-runtime"], {
      cwd: probed,
      encoding: "utf8",
      env: { ...laneEnv(probed), BATTERY_MEM_PROBE: "1" },
    });
    const memLog = readFileSync(join(probed, "logs", "tc-runtime.memory.log"), "utf8");
    // A sample before the lane starts and one after it ends, so a lane killed in
    // its first seconds still leaves the baseline it started from.
    expect(memLog.match(/^memory \S+: MemAvailable \d+ MB, largest process /gm)?.length).toBeGreaterThanOrEqual(2);
    if (existsSync("/usr/bin/time")) {
      expect(memLog).toMatch(/peak resident set of the largest process in tc-runtime: \d+ MB/);
    } else {
      expect(memLog).toContain("no /usr/bin/time on this runner");
    }

    // The control: without the flag there is no probe at all.
    const plain = stubTree(transcript);
    runLane(plain, "tc-runtime");
    expect(existsSync(join(plain, "logs", "tc-runtime.memory.log"))).toBe(false);
  });

  it("takes the summary-line reading every run, and says when there is none", () => {
    const dir = stubTree(
      "=== runtime-commands exit=0 files 1/0f tests 2/0f ===\nRESULT: all lanes clean",
    );
    // The stub writes no lane log, which is itself the reading worth printing.
    expect(runLane(dir, "runtime-commands")).toContain("NO LANE LOG");

    const withLog = stubTree(
      "=== runtime-commands exit=0 files 1/0f tests 2/0f ===\nRESULT: all lanes clean",
      0,
      " Test Files  1 passed (1)\n      Tests  2 passed (2)",
    );
    const out = runLane(withLog, "runtime-commands");
    // The single fact that decides whether test-all.sh's `^ +Test Files` can
    // match: where the line starts.
    expect(out).toContain("first character: [ ]");
    expect(out).toContain('column of "Test Files": 2');

    const atColumnZero = stubTree(
      "=== runtime-commands exit=0 files 1/0f tests 2/0f ===\nRESULT: all lanes clean",
      0,
      "Test Files  1 passed (1)",
    );
    expect(runLane(atColumnZero, "runtime-commands")).toContain('column of "Test Files": 1');
  });
});

describe("the battery runs all of runtime's `pnpm check`, not part of it", () => {
  /** The `check` chain as script names, read from the package that owns it. */
  const checkChain = (): string[] => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "runtime/package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    return pkg.scripts.check!.split("&&").map((step) => step.trim().replace(/^pnpm /, ""));
  };

  it("gives runtime-boundaries the whole chain minus the steps other lanes own", () => {
    // Derived, never copied. If someone adds a guard to `check` and this list
    // does not grow, the derivation has broken and the guard is outside the
    // battery -- which is the hole this lane closed, arriving a second time.
    const derived = execFileSync("node", ["scripts/run-check-boundaries.mjs", "--list"], {
      cwd: join(ROOT, "runtime"),
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean);
    const chain = checkChain();
    expect(derived).toEqual(chain.filter((step) => step !== "typecheck" && step !== "lint"));
    // The control that the comparison is not two empty lists agreeing, and that
    // the chain really is much more than the two steps with their own lanes.
    expect(derived.length).toBeGreaterThanOrEqual(25);
    expect(derived).toContain("lint:paths:comparison-centralised");
    expect(derived).toContain("check:pi-patch-pins");
    expect(derived).toContain("format:check");
  });

  it("skips exactly the two steps whose own lanes run them, and those lanes exist", () => {
    const chain = checkChain();
    const derived = new Set(
      execFileSync("node", ["scripts/run-check-boundaries.mjs", "--list"], {
        cwd: join(ROOT, "runtime"),
        encoding: "utf8",
      })
        .split("\n")
        .filter(Boolean),
    );
    const skipped = chain.filter((step) => !derived.has(step));
    expect(skipped.sort()).toEqual(["lint", "typecheck"]);
    // A skip is only safe while the lane named as the owner is in the table.
    // Drop tc-runtime or runtime-lint without noticing this and `pnpm check`'s
    // type-check or linter leaves the battery silently.
    const lanes = declaredLanes();
    expect(lanes).toContain("tc-runtime");
    expect(lanes).toContain("runtime-lint");
  });

  it("declares the lane with that command, and needs no build to run it", () => {
    const row = sh(join(ROOT, "scripts/test-all.sh"), ["--list"])
      .split("\n")
      .find((line) => line.startsWith("runtime-boundaries "));
    expect(row).toBeDefined();
    expect(row).toContain("runtime");
    expect(row).toContain("pnpm check:boundaries");
    // Every step reads source, package.json and the extension trees. Asserted
    // because a lane given runtime_build it does not need costs the battery a
    // full build on every run.
    const needs = Object.fromEntries(
      sh(join(ROOT, "scripts/ci/battery-plan.sh"), ["runtime-boundaries"])
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("=") as [string, string]),
    );
    expect(needs.runtime).toBe("1");
    expect(needs.runtime_build).toBe("0");
  });
});

describe("every lane has a setup rule, and an unknown lane refuses", () => {
  const plan = (lane: string): Record<string, string> =>
    Object.fromEntries(
      sh(join(ROOT, "scripts/ci/battery-plan.sh"), [lane])
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [key, value] = line.split("=");
          return [key!, value!];
        }),
    );

  it("resolves needs for every lane the matrix declares", () => {
    for (const lane of declaredLanes()) {
      const needs = plan(lane);
      expect(Object.keys(needs).sort(), lane).toEqual([
        "a2a_peer",
        "artefacts",
        "go_mem_limit",
        "mem_probe",
        "platform_tests",
        "runtime",
        "runtime_build",
        "search_indexer",
        "tsgo_checkers",
        "ui",
        "web_sdk",
      ]);
      // A lane that installs nothing would run its command against an empty
      // node_modules and report "cannot find module" as though it were a code
      // failure. Every lane needs at least one tree.
      expect(
        ["runtime", "ui", "platform_tests", "search_indexer", "web_sdk"].some((key) => needs[key] === "1"),
        `${lane} installs nothing`,
      ).toBe(true);
    }
  });

  it("refuses a lane it has no rule for, by name", () => {
    const refused = shFails(join(ROOT, "scripts/ci/battery-plan.sh"), ["invented-lane"]);
    expect(refused.status).toBe(1);
    expect(refused.out).toContain("no setup rule for lane 'invented-lane'");
    expect(refused.out).toContain("scripts/ci/battery-plan.sh");
  });

  it("builds the two fresh-checkout artefacts for exactly tests-unit and tc-tests", () => {
    const withArtefacts = declaredLanes().filter((lane) => plan(lane).artefacts === "1");
    expect(withArtefacts.sort()).toEqual(["tc-tests", "tests-unit"]);
  });

  it("installs no OS identity boundary: the runtime principals are retired", () => {
    // The identity step installed the runtime-principal helper and a loopback
    // sshd for two lanes. Since the single-user model (2026-09-07) no suite
    // needs it, and the helper itself is gone, so neither the step nor its
    // installer may come back.
    const yaml = readFileSync(WORKFLOW, "utf8");
    expect(yaml).not.toContain("steps.plan.outputs.identity");
    expect(yaml).not.toContain("install-runtime-principal");
    expect(existsSync(join(ROOT, "scripts/ci/install-runtime-principal.sh"))).toBe(false);
    expect(existsSync(join(ROOT, "runtime/scripts/runtime-principal.sh"))).toBe(false);
  });

  it("installs the A2A peer fixture for the e2e lane and for nothing else", () => {
    // Run 35783009423: four tests in test/a2a refused with "@a2a-js/sdk is not
    // installed for the peer fixture", because the peer keeps its own lockfile
    // in fixtures/a2a-peer and no other install reaches it.
    expect(plan("runtime-e2e").a2a_peer).toBe("1");
    expect(plan("runtime-e2e-mesh").a2a_peer).toBe("1");
    for (const lane of declaredLanes()) {
      expect(plan(lane).a2a_peer, lane).toBe("0");
    }
    const yaml = readFileSync(WORKFLOW, "utf8");
    expect(yaml).toMatch(
      /if: steps\.plan\.outputs\.a2a_peer == '1'\s*\n\s+run: npm --prefix fixtures\/a2a-peer ci /,
    );
    // `npm ci` installs from this lockfile, so it must exist.
    expect(existsSync(join(ROOT, "fixtures/a2a-peer/package-lock.json"))).toBe(true);
  });

  it("installs the web SDK for its own two lanes and the e2e lane, and for nothing else", () => {
    // packages/web-sdk keeps its own lockfile, and the e2e journey imports it
    // from source, so without the install that file cannot resolve @a2a-js/sdk.
    const withWebSdk = declaredLanes().filter((lane) => plan(lane).web_sdk === "1");
    expect(withWebSdk.sort()).toEqual(["tc-web-sdk", "web-sdk"]);
    expect(plan("runtime-e2e").web_sdk).toBe("1");
    const yaml = readFileSync(WORKFLOW, "utf8");
    expect(yaml).toMatch(/if: steps\.plan\.outputs\.web_sdk == '1'\s*\n\s+run: npm --prefix packages\/web-sdk ci /);
    expect(existsSync(join(ROOT, "packages/web-sdk/package-lock.json"))).toBe(true);
  });

  it("installs the UI for runtime-unit, whose card catalogue test reads lucide-react from it", () => {
    // canon/a2ui-chat-catalogue.test.ts checks every icon name against
    // ui/node_modules/lucide-react. Without the UI install the lane reported
    // every allowed and reserved icon missing (run 38660741372).
    expect(plan("runtime-unit").ui).toBe("1");
    const yaml = readFileSync(WORKFLOW, "utf8");
    expect(yaml).toMatch(/if: steps\.plan\.outputs\.ui == '1'\s*\n\s+run: npm --prefix ui ci/);
  });

  it("gives tc-runtime, and only tc-runtime, its memory dials on a runner", () => {
    // tc-runtime (`pnpm tsgo`, a Go binary) was killed on hosted runners with
    // exit 143 after 4-9 minutes and nothing in its log. NODE_OPTIONS never
    // reaches a Go binary; GOMEMLIMIT and tsgo's --checkers do.
    const tc = plan("tc-runtime");
    expect(tc.go_mem_limit).toBe("11GiB");
    expect(tc.tsgo_checkers).toBe("2");
    expect(tc.mem_probe).toBe("1");
    for (const lane of declaredLanes().filter((l) => l !== "tc-runtime")) {
      const needs = plan(lane);
      // EMPTY, not absent: the workflow passes the output to every lane's step,
      // and an empty GOMEMLIMIT is unset to the Go runtime.
      expect(needs.go_mem_limit, lane).toBe("");
      expect(needs.tsgo_checkers, lane).toBe("");
      expect(needs.mem_probe, lane).toBe("0");
    }
    const yaml = readFileSync(WORKFLOW, "utf8");
    expect(yaml).toContain("GOMEMLIMIT: ${{ steps.plan.outputs.go_mem_limit }}");
    expect(yaml).toContain("PLAYER_ONE_TSGO_CHECKERS: ${{ steps.plan.outputs.tsgo_checkers }}");
    expect(yaml).toContain("BATTERY_MEM_PROBE: ${{ steps.plan.outputs.mem_probe }}");
  });

  it("keeps the tc-runtime command exactly `pnpm tsgo`, whatever the dial", () => {
    // The dial is read from the environment when the lane runs, so the pin
    // expands the lane's REAL declaration the way test-all.sh's eval does.
    const row = sh(join(ROOT, "scripts/test-all.sh"), ["--list"])
      .split("\n")
      .find((line) => line.startsWith("tc-runtime "));
    const command = row!.replace(/^tc-runtime\s+runtime\s+/, "").replace(/ \(baseline [0-9]+\)$/, "");
    const words = (env: Record<string, string>) => {
      const { PLAYER_ONE_TSGO_CHECKERS: _unset, ...rest } = process.env;
      return execFileSync("bash", ["-c", 'eval "set -- $1"; printf "%s\\n" "$@"', "_", command], {
        encoding: "utf8",
        env: { ...rest, ...env },
      })
        .split("\n")
        .filter(Boolean);
    };
    expect(words({})).toEqual(["pnpm", "tsgo"]);
    expect(words({ PLAYER_ONE_TSGO_CHECKERS: "2" })).toEqual(["pnpm", "tsgo"]);
  });

  // The checker pool is read by the tsgo script itself, so every caller (the
  // lane, checks.yml, an agent typing `pnpm tsgo`) gets the same default: one
  // checker unless the environment asks for more. A default run with several
  // peaked at 7.5 GB on the dev box (operator, 2026-10-18).
  it("runs tsgo with one checker unless PLAYER_ONE_TSGO_CHECKERS asks for more", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "runtime/package.json"), "utf8")) as { scripts: Record<string, string> };
    const script = pkg.scripts.tsgo!;
    const words = (env: Record<string, string>) => {
      const { PLAYER_ONE_TSGO_CHECKERS: _unset, ...rest } = process.env;
      return execFileSync("sh", ["-c", `printf "%s\\n" ${script}`], { encoding: "utf8", env: { ...rest, ...env } })
        .split("\n")
        .filter(Boolean);
    };
    expect(words({}).slice(-2)).toEqual(["--checkers", "1"]);
    expect(words({ PLAYER_ONE_TSGO_CHECKERS: "2" }).slice(-2)).toEqual(["--checkers", "2"]);
  });

  it("the must-run list names files that exist and are test files", () => {
    // A stale entry can never fire, and an entry that fires for a file no lane
    // runs is unfalsifiable. This is the cheap half: the paths are real.
    const entries = readFileSync(join(ROOT, "scripts/ci/must-run-tests.txt"), "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.endsWith(".test.ts"), entry).toBe(true);
      expect(existsSync(join(ROOT, entry)), entry).toBe(true);
    }
  });

  it("gates the artefact steps on that same flag", () => {
    const yaml = readFileSync(WORKFLOW, "utf8");
    for (const mode of ["build", "verify"]) {
      expect(yaml).toContain(`bash scripts/ci/battery-artefacts.sh ${mode}`);
    }
    // Two steps, both gated on the plan's answer. Read as pairs so a build
    // without its verify cannot slip through: building and not checking leaves
    // the same false number one failed step away.
    const gated = yaml.match(
      /if: steps\.plan\.outputs\.artefacts == '1'\s*\n\s+run: bash scripts\/ci\/battery-artefacts\.sh (build|verify)/g,
    );
    expect(gated?.length).toBe(2);
  });
});

describe("the artefact verifier refuses a tree that would report false numbers", () => {
  const verifierIn = (dir: string) => {
    mkdirSync(join(dir, "scripts/ci"), { recursive: true });
    writeFileSync(
      join(dir, "scripts/ci/battery-artefacts.sh"),
      readFileSync(join(ROOT, "scripts/ci/battery-artefacts.sh")),
    );
    return join(dir, "scripts/ci/battery-artefacts.sh");
  };

  it("names each missing artefact and its recipe", () => {
    const dir = tempTree();
    const refused = shFails(verifierIn(dir), ["verify"], dir);
    expect(refused.status).toBe(1);
    expect(refused.out).toContain("MISSING runtime/assets/skills-index.json");
    expect(refused.out).toContain("build-skills-index.mjs");
    expect(refused.out).toContain("MISSING platform-tests/player-one-test/dist");
    expect(refused.out).toContain("player-one-test run build");
    // The two consequences, in the message, because a silent refusal teaches
    // nothing: this is the TODO.md item the verifier exists to close.
    expect(refused.out).toContain("a false regression against its baseline");
  });

  it("passes once both are present -- the control that it can pass at all", () => {
    const dir = tempTree();
    const script = verifierIn(dir);
    mkdirSync(join(dir, "runtime/assets"), { recursive: true });
    mkdirSync(join(dir, "platform-tests/player-one-test/dist"), { recursive: true });
    writeFileSync(join(dir, "runtime/assets/skills-index.json"), "{}");
    writeFileSync(join(dir, "platform-tests/player-one-test/dist/index.js"), "");
    expect(sh(script, ["verify"], dir)).toContain("both present");
  });

  it("refuses only one of them when only one is missing", () => {
    const dir = tempTree();
    const script = verifierIn(dir);
    mkdirSync(join(dir, "runtime/assets"), { recursive: true });
    writeFileSync(join(dir, "runtime/assets/skills-index.json"), "{}");
    const refused = shFails(script, ["verify"], dir);
    expect(refused.status).toBe(1);
    expect(refused.out).not.toContain("MISSING runtime/assets/skills-index.json");
    expect(refused.out).toContain("MISSING platform-tests/player-one-test/dist");
  });
});

describe("the summary table cannot report a lane it never heard from", () => {
  const summary = join(ROOT, "scripts/ci/battery-summary.sh");
  const rowsDir = (rows: Record<string, string>) => {
    const dir = join(tempTree(), "rows");
    mkdirSync(dir, { recursive: true });
    for (const [lane, line] of Object.entries(rows)) writeFileSync(join(dir, `${lane}.tsv`), line);
    return dir;
  };
  const matrix = (...lanes: string[]) =>
    JSON.stringify(lanes.map((lane) => ({ lane, timeout: 10 })));

  it("prints the counts in test-all.sh's own shape", () => {
    const dir = rowsDir({
      "runtime-gateway": "runtime-gateway\t0\t=== runtime-gateway exit=0 files 291/0f tests 3131/0f ===\tRESULT: all lanes clean\tpass\n",
    });
    const table = sh(summary, [dir, matrix("runtime-gateway"), "skipped", "abc1234"]);
    expect(table).toContain("| `runtime-gateway` | 0 | 291/0f | 3131/0f | files 0, tests 0 |");
    expect(table).toContain("**RESULT: every lane clean.**");
  });

  it("NAMES a lane whose job wrote no row, and fails the battery for it", () => {
    const dir = rowsDir({
      "runtime-gateway": "runtime-gateway\t0\t=== runtime-gateway exit=0 files 291/0f tests 3131/0f ===\tRESULT: all lanes clean\tpass\n",
    });
    const failed = shFails(summary, [dir, matrix("runtime-gateway", "tests-unit"), "skipped", "abc1234"]);
    expect(failed.status).toBe(1);
    expect(failed.out).toContain("| `tests-unit` |");
    expect(failed.out).toContain("**NO RESULT**");
    expect(failed.out).toContain("NOT CLEAN");
  });

  it("names a known-red typecheck with the baseline test-all.sh judged it against", () => {
    const dir = rowsDir({
      "tc-tests": "tc-tests\t0\t=== tc-tests exit=1 known-red, unchanged (23 pre-existing) ===\tRESULT: all lanes clean\tpass\n",
    });
    const table = sh(summary, [dir, matrix("tc-tests"), "skipped", "abc1234"]);
    // The number is read from scripts/typecheck-baseline.txt the way
    // test-all.sh's baseline_for reads it, so the row states what it was
    // judged against instead of hiding an expected non-zero exit.
    const expected = readFileSync(join(ROOT, "scripts/typecheck-baseline.txt"), "utf8")
      .split("\n")
      .filter((line) => line.startsWith("tc-tests="))
      .at(-1)
      ?.split("=")[1];
    expect(expected).toBeTruthy();
    expect(table).toContain(`(baseline ${expected})`);
    expect(table).toContain("known-red, unchanged");
    expect(table).toContain("**RESULT: every lane clean.**");
  });

  it("carries test-all.sh's honesty flags into the table rather than dropping them", () => {
    const dir = rowsDir({
      "runtime-line": "runtime-line\t0\t=== runtime-line exit=0 ZERO-COLLECTION ===\tRESULT: lanes clean, but COLLECTED NOTHING\tpass\n",
      "runtime-unit":
        "runtime-unit\t1\t=== runtime-unit exit=1 files 1505/1f tests 13807/3f SUB-LANES:1 MAYBE-TRUNCATED ===\tRESULT: NOT CLEAN\tfail\n",
    });
    const failed = shFails(summary, [dir, matrix("runtime-line", "runtime-unit"), "skipped", "abc1234"]);
    expect(failed.out).toContain("ZERO-COLLECTION");
    expect(failed.out).toContain("MAYBE-TRUNCATED");
  });

  it("renders a timeout row as TIMEOUT, and says when a real red is among them", () => {
    // #692's ask, and the reason for it: the battery was NOT CLEAN on every run
    // because of rows nothing in the code caused, and a genuine failure sat
    // inside one of them looking exactly the same.
    const allClock = rowsDir({
      "runtime-gateway":
        "runtime-gateway\t1\t=== runtime-gateway exit=1 files 290/1f tests 3128/3f TIMEOUTS:3 ===\tRESULT: NOT CLEAN\tfail\n",
    });
    const clock = shFails(summary, [allClock, matrix("runtime-gateway"), "skipped", "abc1234"]);
    expect(clock.status).toBe(1);
    expect(clock.out).toContain("**TIMEOUT**");
    expect(clock.out).toContain("none asserted");

    // Three of four: the fourth is #693 and must stay visible.
    const mixed = rowsDir({
      "runtime-auto-reply":
        "runtime-auto-reply\t1\t=== runtime-auto-reply exit=1 files 113/3f tests 1428/4f TIMEOUTS:3 ===\tRESULT: NOT CLEAN\tfail\n",
    });
    const both = shFails(summary, [mixed, matrix("runtime-auto-reply"), "skipped", "abc1234"]);
    expect(both.out).toContain("**TIMEOUT x3 + 1 real**");
    expect(both.out).toContain("the rest asserted");

    // A failing lane with no timeouts is untouched: no TIMEOUT wording at all.
    const asserted = rowsDir({
      "runtime-browser":
        "runtime-browser\t1\t=== runtime-browser exit=1 files 10/1f tests 90/2f ===\tRESULT: NOT CLEAN\tfail\n",
    });
    const plain = shFails(summary, [asserted, matrix("runtime-browser"), "skipped", "abc1234"]);
    expect(plain.out).not.toContain("TIMEOUT");
  });

  it("renders a must-run skip as NO RESULT, not as a green lane", () => {
    // #690: the lane's counts were green and its three identity tests had not
    // run at all. NO RESULT is the honest rendering -- not a pass, and not a
    // failing suite either, because nothing failed: nothing ran.
    const dir = rowsDir({
      "runtime-unit":
        "runtime-unit\t1\t=== runtime-unit exit=1 files 1505/0f tests 13807/0f/3s SUB-LANES:15 MUST-RUN-SKIPPED:exec-runtime.identity-argv.test.ts ===\tRESULT: NOT CLEAN\tfail\n",
    });
    const failed = shFails(summary, [dir, matrix("runtime-unit"), "skipped", "abc1234"]);
    expect(failed.status).toBe(1);
    expect(failed.out).toContain("**NO RESULT**");
    expect(failed.out).toContain("exec-runtime.identity-argv.test.ts");
    expect(failed.out).toContain("scripts/ci/must-run-tests.txt");
    expect(failed.out).toContain("**RESULT: NO RESULT -- runtime-unit.**");
    // The other honesty flags on the same row survive it.
    expect(failed.out).toContain("SUB-LANES:15");
  });

  it("expects a boot-matrix row only when that job actually ran", () => {
    const dir = rowsDir({
      "tc-ui": "tc-ui\t0\t=== tc-ui exit=0 clean ===\tRESULT: all lanes clean\tpass\n",
    });
    // Skipped by input: not expected, not named, battery still clean.
    expect(sh(summary, [dir, matrix("tc-ui"), "skipped", "abc1234"])).not.toContain("boot-matrix");
    // It ran and wrote nothing: named, and the battery is not clean.
    const failed = shFails(summary, [dir, matrix("tc-ui"), "success", "abc1234"]);
    expect(failed.status).toBe(1);
    expect(failed.out).toContain("| `boot-matrix` |");
    expect(failed.out).toContain("**NO RESULT**");
  });

  it("reads a boot matrix that skipped itself as NO RESULT, never clean (#857)", () => {
    const lane = "tc-ui\t0\t=== tc-ui exit=0 clean ===\tRESULT: all lanes clean\tpass\n";
    const reason = "harness base image unreachable: node:24-bookworm@sha256:3a09aa63";
    // The row the job writes now, and the row it wrote from 2026-09-03 to
    // 2026-09-25 (exit 0): both are NO RESULT, whatever exit they carry.
    for (const rc of ["-", "0"]) {
      const dir = rowsDir({
        "tc-ui": lane,
        "boot-matrix": `boot-matrix\t${rc}\t=== boot-matrix SKIPPED (${reason}) ===\tRESULT: NO RESULT\tskipped\n`,
      });
      const failed = shFails(summary, [dir, matrix("tc-ui"), "failure", "abc1234"]);
      expect(failed.status, `exit ${rc}`).toBe(1);
      expect(failed.out).toContain("**NO RESULT** -- this job SKIPPED itself and ran nothing");
      expect(failed.out).toContain(reason);
      expect(failed.out).toContain("**RESULT: NO RESULT -- boot-matrix did not run.**");
      expect(failed.out).not.toContain("every lane clean");
    }
  });

  it("renders a harness fault as one, not as a failing test suite", () => {
    // The row run 33751029440 produced for every vitest lane. A table that
    // renders it like a red suite is telling the reader something it does not
    // know: those lanes' tests may have passed.
    const dir = rowsDir({
      "search-indexer":
        "search-indexer\t2\t=== search-indexer exit=0 NO-SUMMARY ===\tRESULT: NOT CLEAN\tharness\n",
    });
    const failed = shFails(summary, [dir, matrix("search-indexer"), "skipped", "abc1234"]);
    expect(failed.status).toBe(1);
    expect(failed.out).toContain("**HARNESS FAULT**");
    expect(failed.out).toContain("says nothing about whether its tests passed");
    expect(failed.out).toContain("**RESULT: HARNESS FAULT -- search-indexer.**");
    // and it must NOT claim the battery is merely "not clean"
    expect(failed.out).not.toContain("**RESULT: NOT CLEAN");
  });

  describe("folds a sharded lane's slices back into one row", () => {
    const sliced = (lane: string, n: number) =>
      JSON.stringify(
        Array.from({ length: n }, (_, k) => ({
          lane,
          timeout: 45,
          scale: 3,
          shard: k + 1,
          shards: n,
          id: `${lane}-${k + 1}of${n}`,
          name: `${lane} ${k + 1}/${n}`,
        })),
      );
    const row = (lane: string, rc: number, summary: string, status: string) =>
      `${lane}\t${rc}\t=== ${lane} exit=${rc} ${summary} ===\tRESULT: x\t${status}\n`;

    it("sums the counts and the flags, and the worst slice sets the exit", () => {
      const dir = rowsDir({
        "runtime-unit-1of2": row("runtime-unit", 0, "files 700/0f tests 7000/0f/2s SUB-LANES:12", "pass"),
        "runtime-unit-2of2": row(
          "runtime-unit",
          1,
          "files 699/1f tests 6990/3f SUB-LANES:5 MAYBE-TRUNCATED TIMEOUTS:2",
          "fail",
        ),
      });
      const failed = shFails(summary, [dir, sliced("runtime-unit", 2), "skipped", "abc1234"]);
      expect(failed.status).toBe(1);
      // ONE row for the lane, with the slices' totals.
      expect(failed.out.match(/\| `runtime-unit` \|/g)?.length).toBe(1);
      expect(failed.out).toContain("| `runtime-unit` | 1 | 1399/1f | 13990/3f/2s | files 1, tests 3 |");
      expect(failed.out).toContain("SUB-LANES:17");
      expect(failed.out).toContain("MAYBE-TRUNCATED");
      expect(failed.out).toContain("**TIMEOUT x2 + 1 real**");
      expect(failed.out).toContain("SHARDS:2");
    });

    it("is clean only when every slice is", () => {
      const dir = rowsDir({
        "runtime-agents-1of2": row("runtime-agents", 0, "files 300/0f tests 3000/0f", "pass"),
        "runtime-agents-2of2": row("runtime-agents", 0, "files 301/0f tests 3001/0f", "pass"),
      });
      const table = sh(summary, [dir, sliced("runtime-agents", 2), "skipped", "abc1234"]);
      expect(table).toContain("| `runtime-agents` | 0 | 601/0f | 6001/0f |");
      expect(table).toContain("**RESULT: every lane clean.**");
    });

    it("names a slice whose job wrote no row as NO RESULT", () => {
      const dir = rowsDir({
        "tests-unit-1of4": row("tests-unit", 0, "files 50/0f tests 500/0f", "pass"),
        "tests-unit-2of4": row("tests-unit", 0, "files 50/0f tests 500/0f", "pass"),
        "tests-unit-4of4": row("tests-unit", 0, "files 50/0f tests 500/0f", "pass"),
      });
      const failed = shFails(summary, [dir, sliced("tests-unit", 4), "skipped", "abc1234"]);
      // Three green slices say nothing about the fourth.
      expect(failed.status).toBe(1);
      expect(failed.out).toContain("**NO RESULT** for shard(s) 3/4");
      expect(failed.out).toContain("NOT CLEAN");
      // And with no slice reporting at all, the lane is NO RESULT as a whole.
      const none = shFails(summary, [rowsDir({}), sliced("tests-unit", 4), "skipped", "abc1234"]);
      expect(none.out).toContain("| `tests-unit` | - | - | - | - | **NO RESULT**");
    });

    it("calls a battery that ran only some slices PARTIAL, never every lane clean", () => {
      // Measured before the fix: a matrix holding only runtime-unit-2of4, its
      // one row green, printed `SHARDS:4` and "every lane clean", exit 0 -- a
      // quarter of the lane reported as the lane.
      const entry = JSON.parse(sliced("runtime-unit", 4))[1];
      const dir = rowsDir({
        "runtime-unit-2of4": row("runtime-unit", 0, "files 400/0f tests 3500/0f", "pass"),
      });
      const table = sh(summary, [dir, JSON.stringify([entry]), "skipped", "abc1234"]);
      expect(table).toContain("**slice 2/4 only**: slices 1,3,4 were not run by this battery.");
      expect(table).toContain("**RESULT: clean for what ran; PARTIAL lanes: runtime-unit (2/4 only).**");
      expect(table).not.toContain("every lane clean");

      // Two of four, and a red one among them: the failure leads, the partial
      // is still said.
      const two = JSON.parse(sliced("tests-unit", 4)).filter((e: { shard: number }) => e.shard !== 2 && e.shard !== 3);
      const red = rowsDir({
        "tests-unit-1of4": row("tests-unit", 0, "files 50/0f tests 500/0f", "pass"),
        "tests-unit-4of4": row("tests-unit", 1, "files 49/1f tests 499/1f", "fail"),
      });
      const failed = shFails(summary, [red, JSON.stringify(two), "skipped", "abc1234"]);
      expect(failed.status).toBe(1);
      expect(failed.out).toContain("**slices 1,4/4 only**: slices 2,3 were not run by this battery.");
      expect(failed.out).toContain("**RESULT: NOT CLEAN");
      expect(failed.out).toContain("Also PARTIAL by request: tests-unit (1,4/4 only).");

      // The full set of slices is no partial at all.
      const all = rowsDir(
        Object.fromEntries(
          [1, 2, 3, 4].map((i) => [`runtime-unit-${i}of4`, row("runtime-unit", 0, "files 1/0f tests 1/0f", "pass")]),
        ),
      );
      expect(sh(summary, [all, sliced("runtime-unit", 4), "skipped", "abc1234"])).toContain(
        "**RESULT: every lane clean.**",
      );
    });

    it("never sums around a slice it could not count", () => {
      // A NO-SUMMARY slice (an empty slice arrives as exactly that) makes the
      // lane's total unknowable: a harness fault, with no partial count in the
      // files column to be read as the lane's.
      const dir = rowsDir({
        "runtime-e2e-1of3": row("runtime-e2e", 0, "files 16/0f tests 120/0f", "pass"),
        "runtime-e2e-2of3": row("runtime-e2e", 1, "NO-SUMMARY", "harness"),
        "runtime-e2e-3of3": row("runtime-e2e", 0, "files 17/0f tests 130/0f", "pass"),
      });
      const failed = shFails(summary, [dir, sliced("runtime-e2e", 3), "skipped", "abc1234"]);
      expect(failed.status).toBe(1);
      expect(failed.out).toContain("| `runtime-e2e` | 1 | - | - | - |");
      expect(failed.out).toContain("shard 2/3: NO-SUMMARY");
      expect(failed.out).toContain("**RESULT: HARNESS FAULT -- runtime-e2e.**");
    });
  });

  it("refuses a matrix that names no lanes at all", () => {
    const refused = shFails(summary, [rowsDir({}), "[]", "skipped", "abc1234"]);
    expect(refused.status).toBe(1);
    expect(refused.out).toContain("names no lanes");
  });
});

describe("the battery never runs on a tag, a push, a pull request or a schedule", () => {
  // OPERATOR RULING (2026-11-17): release batteries run on our own machines, never on a tag. A pushed tag
  // used to start the whole battery, light lanes included. It is dispatched by hand now, so its
  // `on:` block holds workflow_dispatch and nothing else.
  it("has workflow_dispatch as its only trigger", () => {
    const lines = readFileSync(WORKFLOW, "utf8").split("\n");
    const start = lines.findIndex((l) => l === "on:");
    expect(start).toBeGreaterThan(-1);
    const end = lines.findIndex((l, i) => i > start && /^\S/.test(l) && !l.startsWith("#"));
    expect(end).toBeGreaterThan(start);
    const triggers = lines
      .slice(start + 1, end)
      .filter((l) => /^ {2}\S/.test(l) && !l.trimStart().startsWith("#"))
      .map((l) => l.trim());
    expect(triggers).toEqual(["workflow_dispatch:"]);
  });
});

describe("a boot-only dispatch starts no GitHub-hosted job", () => {
  // Frank, 2026-11-17: before each release tag the release lane dispatches the
  // boot rehearsal ALONE, on mai-battery-docker, so it spends no GitHub-hosted
  // minutes. The runner gate has no Docker, so this is where the rehearsal
  // runs. `only=boot` derives an empty matrix, and the lane job, the one job
  // that can land on a hosted runner, is gated on a matrix with entries.
  const runStep = (name: string, env: Record<string, string>) => {
    const dir = tempTree();
    const script = join(dir, "step.sh");
    writeFileSync(script, `set -eo pipefail\n${workflowStep(name)}\n`);
    const output = join(dir, "github-output");
    writeFileSync(output, "");
    const r = shAny(script, [], ROOT, { GITHUB_OUTPUT: output, RUNNER_TEMP: dir, ...env });
    return { ...r, output: readFileSync(output, "utf8") };
  };
  /** Each job's `runs-on:` and `if:`, as battery.yml spells them. */
  const jobs = () => {
    const yaml = readFileSync(WORKFLOW, "utf8");
    const out: Record<string, { runsOn?: string; if?: string }> = {};
    for (const m of yaml.slice(yaml.indexOf("\njobs:\n")).matchAll(/^ {2}(\w+):\n((?:(?: {4}.*)?\n)*)/gm)) {
      out[m[1]!] = {
        runsOn: /^ {4}runs-on: (.+)$/m.exec(m[2]!)?.[1],
        if: /^ {4}if: (.+)$/m.exec(m[2]!)?.[1],
      };
    }
    return out;
  };

  it("is a dispatch input, `all` unless asked", () => {
    expect(readFileSync(WORKFLOW, "utf8")).toMatch(
      /\n {6}only:\n(?: {8}.*\n)*? {8}type: choice\n {8}default: 'all'\n {8}options: \['all', 'boot'\]\n/,
    );
  });

  it("derives no matrix, even where each lane would run against its own last pass", () => {
    const r = runStep("Derive the matrix from scripts/test-all.sh", {
      BATTERY_ONLY: "boot",
      BATTERY_PER_LANE: "1",
      LANE_FILTER: "",
      SHA: "0123abc",
    });
    expect(r.status, r.out).toBe(0);
    expect(r.output.split("\n")).toEqual(["matrix=[]", "skipped=[]", ""]);
  });

  it("leaves only self-hosted jobs to run: lanes, then the boot rehearsal on the VM slot", () => {
    const all = jobs();
    expect(Object.keys(all).sort()).toEqual(["boot_matrix", "lane", "lanes", "summary"]);
    const hosted = Object.entries(all).filter(([, job]) => job.runsOn?.includes("ubuntu-"));
    // The lane job is the only one that can be hosted, and it never starts on
    // an empty matrix, which is what a boot-only run derives.
    expect(hosted.map(([name]) => name)).toEqual(["lane"]);
    expect(all.lane!.if).toBe("${{ needs.lanes.outputs.matrix != '[]' }}");
    expect(all.lanes!.runsOn).toContain(`fromJSON('["self-hosted", "mai-battery"]')`);
    expect(all.boot_matrix!.runsOn).toContain(`fromJSON('["self-hosted", "mai-battery-docker"]')`);
    expect(all.boot_matrix!.if).toBe("${{ inputs.boot_matrix != 'no' }}");
    // No lane table to fold, so no summary job: the boot_matrix job is the result.
    expect(all.summary!.if).toBe("${{ always() && needs.lanes.result == 'success' && inputs.only != 'boot' }}");
    // A boot-only run never cancels a battery running on the same ref.
    expect(readFileSync(WORKFLOW, "utf8")).toContain(
      "group: battery-${{ inputs.only == 'boot' && 'boot-' || '' }}${{ inputs.ref || github.ref }}",
    );
  });

  it("refuses an input that would choose lanes or turn the rehearsal off, by name", () => {
    const check = (env: Record<string, string>) =>
      runStep("Check the tested ref supports what was asked", {
        BATTERY_ONLY: "boot",
        LANE_FILTER: "",
        SHA: "0123abc",
        BATTERY_WITH_E2E: "",
        BATTERY_CHANGED_SINCE: "",
        BOOT_MATRIX_INPUT: "yes",
        ...env,
      });
    expect(check({}).status).toBe(0);
    // force-skip still proves a skip fails the job, so it is allowed.
    expect(check({ BOOT_MATRIX_INPUT: "force-skip" }).status).toBe(0);
    for (const [env, named] of [
      [{ LANE_FILTER: "tc-ui" }, "lanes=tc-ui"],
      [{ BATTERY_CHANGED_SINCE: "abc" }, "changed_since=abc"],
      [{ BATTERY_WITH_E2E: "1" }, "with_e2e=yes"],
      [{ BOOT_MATRIX_INPUT: "no" }, "boot_matrix=no"],
    ] as const) {
      const r = check(env);
      expect(r.status, named).toBe(1);
      expect(r.out).toContain(named);
    }
  });
});

describe("the no-test escape hatch stays wired, as a second guard", () => {
  it("skips every job when a pushed tag says no-test", () => {
    const yaml = readFileSync(WORKFLOW, "utf8");
    // OPERATOR RULING (2026-08-31, recorded in checks.yml): tests never gate
    // releases and a tag carrying 'no-test' must never trigger test gating.
    // Nothing runs this workflow on a tag now (the test above), so the hatch
    // cannot fire; it stays so a tag trigger added back on purpose still honours
    // it. Every other job `needs: lanes`, so gating that one job gates the
    // battery.
    expect(yaml).toContain("!contains(github.ref_name, 'no-test')");
    for (const job of ["lane:", "boot_matrix:", "summary:"]) {
      expect(yaml).toContain(job);
    }
    expect(yaml).toContain("needs: lanes");
  });
});

describe("the verdict's exit code tells the truth on its own", () => {
  // OPERATOR RULING (2026-09-03): failure beats partial. The verdict block used
  // to return PARTIAL before it looked at whether a lane had failed, so a run
  // that both skipped lanes AND had a failing lane exited 5. In the per-job CI
  // matrix every job skips every other lane, so EVERY job exited 5 whatever its
  // own lane did. Nothing was hidden from a reader -- the table always showed
  // the lane's exit -- but anything keying on the exit code was told "partial".
  //
  // These RUN the real script, per this file's doctrine. Doing so needs a hook:
  // no lane fails quickly AND portably, because the only reds on any given box
  // are slow and box-specific, so a pin built on them is green in one place and
  // red in another. test-all.sh therefore carries TEST_ALL_FAKE_LANE_RC, refused
  // unless TEST_ALL_ALLOW_FAKE=1 is set too. The third case pins that refusal,
  // which is what stops the hook being switched on by accident on a real run.
  const TESTALL = join(ROOT, "scripts/test-all.sh");
  const LANE = "runtime-line";

  // --gate refuses to start on a dirty tree, by design, so the two --gate cases
  // are meaningless on a working copy someone is editing. They skip there and
  // always run in CI, where the checkout is clean. A pin that goes red because a
  // colleague had a file open teaches people to ignore pins.
  const treeIsClean = () =>
    execFileSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" })
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.startsWith("??")).length === 0;

  it.skipIf(!treeIsClean())("a failing lane exits 1 even though lanes were skipped", () => {
    const r = shFails(TESTALL, ["--gate", "--no-lock", `--lanes=${LANE}`], ROOT, {
      TEST_ALL_ALLOW_FAKE: "1",
      TEST_ALL_FAKE_LANE_RC: `${LANE}=1`,
    });
    expect(r.status).toBe(1);
    expect(r.out).toContain("RESULT: NOT CLEAN");
    expect(r.out).toContain("lanes were also skipped");
  });

  it.skipIf(!treeIsClean())("skipped lanes with everything green still exit 5", () => {
    const r = shFails(TESTALL, ["--gate", "--no-lock", `--lanes=${LANE}`], ROOT);
    expect(r.status).toBe(5);
    expect(r.out).toContain("RESULT: PARTIAL GATE");
  });

  it("the fake-exit hook is refused unless it is explicitly allowed", () => {
    const r = shFails(TESTALL, ["--list"], ROOT, { TEST_ALL_FAKE_LANE_RC: `${LANE}=1` });
    expect(r.status).toBe(7);
    expect(r.out).toContain("TEST_ALL_ALLOW_FAKE=1 is not");
  });
});

/**
 * The shipped text of one step's `run: |` block in battery.yml, so the test
 * runs what CI runs rather than a copy of it.
 */
function workflowStep(name: string): string {
  const lines = readFileSync(WORKFLOW, "utf8").split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  if (start < 0) throw new Error(`no step named ${name}`);
  const run = lines.findIndex((line, i) => i > start && /^\s+run: \|$/.test(line));
  if (run < 0) throw new Error(`step ${name} has no run block`);
  const indent = lines[run].search(/\S/) + 2;
  const body: string[] = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== "" && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join("\n");
}

describe("the boot matrix cannot skip itself green (#857)", () => {
  const runStep = (name: string, env: Record<string, string>, pathPrefix?: string) => {
    const dir = tempTree();
    const script = join(dir, "step.sh");
    writeFileSync(script, `set -eo pipefail\n${workflowStep(name)}\n`);
    const output = join(dir, "github-output");
    writeFileSync(output, "");
    const r = shAny(script, [], ROOT, {
      GITHUB_OUTPUT: output,
      GITHUB_WORKSPACE: dir,
      ...(pathPrefix ? { PATH: `${pathPrefix}:${process.env.PATH ?? ""}` } : {}),
      ...env,
    });
    return { ...r, output: readFileSync(output, "utf8"), dir };
  };

  it("a skip writes a NO RESULT row and an rc that fails the job", () => {
    const r = runStep("Run the boot matrix (all four shapes)", {
      BOOT_MATRIX_SKIP: "1",
      BOOT_MATRIX_REASON: "harness base image unreachable: node:24-bookworm@sha256:x",
    });
    expect(r.output).toContain("rc=skipped");
    const row = readFileSync(join(r.dir, "battery-rows/boot-matrix.tsv"), "utf8").split("\t");
    expect(row[1]).toBe("-");
    expect(row[3]).toBe("RESULT: NO RESULT");
    expect(row[4].trim()).toBe("skipped");
    // The job's last step fires on any rc but "0", and says why for a skip.
    const yaml = readFileSync(WORKFLOW, "utf8");
    expect(yaml).toContain("if: ${{ steps.matrix.outputs.rc != '0' }}");
    expect(workflowStep("Fail the job when the boot matrix failed or did not run")).toContain("exit 1");
  });

  it("the force-skip input makes the preflight skip, so the red path can be proved on demand", () => {
    const r = runStep("Preflight the image bases", { BOOT_MATRIX_INPUT: "force-skip" });
    expect(r.status, r.out).toBe(0);
    expect(r.output).toContain("skip=1");
    expect(r.output).toContain("reason=forced by the boot_matrix=force-skip input");
    expect(readFileSync(WORKFLOW, "utf8")).toContain("options: ['yes', 'no', 'force-skip']");
  });

  it("times boots under one CPU by default, a tenant's limit", () => {
    const runSh = readFileSync(join(ROOT, "scripts/boot-matrix/run.sh"), "utf8");
    expect(runSh).toContain('CPUS="${BOOT_MATRIX_CPUS-1}"');
    expect(runSh).toContain('if [ -n "$CPUS" ]; then args+=(--cpus "$CPUS"); fi');
  });
});

// Operator, 2026-10-15: "we always seem to test everything, even when it's
// already passed and nothing has changed". A dispatch with changed_since runs
// each lane whole, runs only the tests the change can affect, or skips it --
// and every one of those says so in the summary.
describe("a changed-files battery", () => {
  const MATRIX = join(ROOT, "scripts/ci/battery-matrix.sh");
  const changedFile = (paths: string[]) => {
    const file = join(tempTree(), "changed.txt");
    writeFileSync(file, `${paths.join("\n")}\n`);
    return file;
  };
  type ChangedEntry = MatrixEntry & { scope?: string; reason?: string };
  const changedMatrix = (paths: string[], filter?: string, env: Record<string, string> = {}) => {
    const side = join(tempTree(), "side");
    const out = sh(MATRIX, filter ? [filter] : [], ROOT, {
      BATTERY_CHANGED_SINCE: "HEAD",
      TEST_ALL_CHANGED_FILES: changedFile(paths),
      BATTERY_MATRIX_SIDE: side,
      ...env,
    });
    return {
      entries: JSON.parse(out) as ChangedEntry[],
      skipped: JSON.parse(readFileSync(join(side, "skipped.json"), "utf8")) as Array<{ lane: string; reason: string }>,
      side,
    };
  };

  it("leaves a skipped lane out of the matrix and names it, with its reason, for the summary", () => {
    const r = changedMatrix(["ui/src/components/setup/SetupForm.tsx"]);
    const ran = matrixLanes(r.entries);
    const skipped = r.skipped.map((s) => s.lane);
    // Every lane is either in the matrix or named as skipped, never neither.
    expect([...ran, ...skipped].sort()).toEqual(declaredLanes().sort());
    expect(skipped).toEqual(expect.arrayContaining(["search-indexer", "runtime-lint", "tc-runtime"]));
    expect(r.skipped.find((s) => s.lane === "runtime-lint")!.reason).toBe("no-change-in-roots");
    const entry = (lane: string) => r.entries.find((e) => e.lane === lane)!;
    expect([entry("ui").scope, entry("ui").reason]).toEqual(["candidate", "in-reach"]);
    expect([entry("tc-ui").scope, entry("tc-ui").reason]).toEqual([
      "full",
      "root=ui/src/components/setup/SetupForm.tsx",
    ]);
  });

  it("gives an empty matrix when every lane is skipped, which only a changed-files run may", () => {
    // Spelt in pieces: this file naming the path literally would make
    // tests-unit a candidate for it, by the reference rule.
    const r = changedMatrix([["engram", "events", "2026-10-15-note.md"].join("/")]);
    expect(r.entries).toEqual([]);
    expect(r.skipped.map((s) => s.lane).sort()).toEqual(declaredLanes().sort());
  });

  it("never skips runtime-e2e or the boot rehearsal, whose base may not have run them", () => {
    // The dispatch router-testing recommends sets with_e2e=no and
    // boot_matrix=no, so the base a later run names usually ran neither, and
    // nothing can check what it ran: a skip would stand on no evidence.
    const prose = [["engram", "events", "2026-10-15-note.md"].join("/")];
    const r = changedMatrix(prose, undefined, { BATTERY_WITH_E2E: "1" });
    const e2e = r.entries.filter((e) => e.lane === "runtime-e2e");
    expect(e2e.length).toBeGreaterThan(0);
    for (const e of e2e) {
      expect([e.scope, e.reason]).toEqual(["full", "opt-in-lane-base-unchecked"]);
    }
    // The boot rehearsal has no path stage at all: the matrix writes no
    // scope for it, and the workflow runs it whenever boot_matrix asks.
    expect(existsSync(join(r.side, "boot-scope"))).toBe(false);
    expect(readFileSync(WORKFLOW, "utf8")).toMatch(/\n  boot_matrix:\n    needs: lanes\n    if: \$\{\{ inputs\.boot_matrix != 'no' \}\}\n/);
  });

  it("leaves a full battery's entries exactly as they were", () => {
    for (const entry of matrixEntries()) {
      expect(Object.keys(entry).sort(), entry.id).toEqual(["id", "lane", "name", "pool", "scale", "shard", "shards", "timeout"]);
    }
  });

  it("refuses changed_since against a ref whose matrix script predates it", () => {
    const probe = (matrixScript: string, since: string) => {
      const dir = tempTree();
      mkdirSync(join(dir, "scripts/ci"), { recursive: true });
      writeFileSync(join(dir, "scripts/ci/battery-matrix.sh"), matrixScript);
      const step = join(dir, "step.sh");
      writeFileSync(step, `set -eo pipefail\n${workflowStep("Check the tested ref supports what was asked")}\n`);
      return shAny(step, [], dir, { LANE_FILTER: "", SHA: "0123abc", BATTERY_CHANGED_SINCE: since });
    };
    const current = readFileSync(MATRIX, "utf8");
    expect(current).toMatch(/^# battery-capabilities: .*\bchanged-since\b/m);
    const slicesOnly = current.replace(/^# battery-capabilities:.*$/m, "# battery-capabilities: slices");
    const refused = probe(slicesOnly, "abc");
    expect(refused.status).toBe(1);
    expect(refused.out).toContain("predates 'changed-since'");
    expect(probe(slicesOnly, "").status).toBe(0);
    expect(probe(current, "abc").status).toBe(0);
  });

  it("is a dispatch input and never a pushed tag's, and gates the jobs that may have nothing to do", () => {
    const yaml = readFileSync(WORKFLOW, "utf8");
    expect(yaml).toContain("      changed_since:");
    expect(yaml).toContain(
      "BATTERY_CHANGED_SINCE: ${{ github.event_name == 'workflow_dispatch' && inputs.changed_since || '' }}",
    );
    // GitHub refuses a matrix with no entries, so the lane job is gated on one.
    expect(yaml).toContain("if: ${{ needs.lanes.outputs.matrix != '[]' }}");
    // The lane job gets the resolved base and the list the lanes job made.
    expect(yaml).toContain("BATTERY_CHANGED_SINCE: ${{ matrix.entry.since || needs.lanes.outputs.since }}");
    expect(yaml).toContain("name: battery-changes");
    // The list is a targeted, blob-less fetch and a tree diff, and the
    // workflow file running the battery is compared with the base's.
    expect(yaml).toContain('bash scripts/ci/battery-changes.sh "$BATTERY_CHANGED_SINCE" "$SHA"');
    expect(yaml).toContain("BATTERY_WORKFLOW_SHA: ${{ github.workflow_sha }}");
    const changes = readFileSync(join(ROOT, "scripts/ci/battery-changes.sh"), "utf8");
    expect(changes).toContain("--depth=1 --filter=blob:none origin");
    expect(changes).toContain("git -c core.quotePath=false diff --name-status -z --no-renames");
  });

  it("hands the summary what it needs through env, so an older ref's summary ignores it", () => {
    const yaml = readFileSync(WORKFLOW, "utf8");
    for (const line of [
      "BATTERY_SKIPPED_JSON: ${{ needs.lanes.outputs.skipped }}",
      "BATTERY_CHANGED_SINCE: ${{ needs.lanes.outputs.since || (needs.lanes.outputs.per_lane == '1' && 'per-lane' || '') }}",
      "BATTERY_LANE_FILTER: ${{ inputs.lanes }}",
    ]) {
      expect(yaml).toContain(line);
    }
    expect(yaml).toContain('bash scripts/ci/battery-summary.sh rows "$MATRIX" "$BOOT_RESULT" "$SHA"');
  });
});

describe("a changed-files lane's row", () => {
  const stub = (transcript: string) => {
    const dir = tempTree();
    mkdirSync(join(dir, "scripts/ci"), { recursive: true });
    writeFileSync(
      join(dir, "scripts/ci/battery-run-lane.sh"),
      readFileSync(join(ROOT, "scripts/ci/battery-run-lane.sh")),
    );
    writeFileSync(
      join(dir, "scripts/test-all.sh"),
      `#!/usr/bin/env bash\nprintf '%s ' "$@" > "$(dirname "$0")/argv.txt"\ncat <<'TRANSCRIPT'\n${transcript}\nTRANSCRIPT\n`,
    );
    return dir;
  };
  const run = (dir: string, lane: string, shard = "1/1") =>
    shAny(join(dir, "scripts/ci/battery-run-lane.sh"), [lane, shard], dir, {
      TEST_ALL_OUT: join(dir, "logs"),
      BATTERY_ROWS: join(dir, "rows"),
      BATTERY_CHANGED_SINCE: "0123456789abcdef0123456789abcdef01234567",
      BATTERY_STREAM: "0",
    });

  it("calls a lane that ran nothing unaffected, passes its job, and still leaves its log and selection", () => {
    const dir = stub(
      [
        "=== search-indexer SCOPE:skip:no-change-in-reach ===",
        "=== search-indexer exit=0 UNAFFECTED (no-change-in-reach) ===",
        "RESULT: clean for what ran -- UNAFFECTED (evidence is 0123456789abcdef0123456789abcdef01234567): search-indexer; AFFECTED-ONLY: none",
      ].join("\n"),
    );
    const r = run(dir, "search-indexer");
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(join(dir, "scripts/argv.txt"), "utf8")).toContain(
      "--changed-since=0123456789abcdef0123456789abcdef01234567",
    );
    const row = readFileSync(join(dir, "rows/search-indexer.tsv"), "utf8").trim().split("\t");
    expect(row[4]).toBe("unaffected");
    expect(row[2]).toBe("=== search-indexer exit=0 UNAFFECTED (no-change-in-reach) SCOPE:skip:no-change-in-reach ===");
    expect(existsSync(join(dir, "logs/search-indexer.log"))).toBe(true);
    expect(existsSync(join(dir, "logs/search-indexer.selection.json"))).toBe(true);
  });

  it("carries an affected-only slice's scope into its row, beside its counts", () => {
    const dir = stub(
      [
        "=== runtime-unit SCOPE:affected:98/530:72/9/17 ===",
        "=== runtime-unit exit=0 files 98/0f tests 900/0f SUB-LANES:4 ===",
        "RESULT: clean for what ran -- UNAFFECTED (evidence is x): none; AFFECTED-ONLY: runtime-unit",
      ].join("\n"),
    );
    const r = run(dir, "runtime-unit", "3/4");
    expect(r.status, r.out).toBe(0);
    const row = readFileSync(join(dir, "rows/runtime-unit-3of4.tsv"), "utf8").trim().split("\t");
    expect(row[4]).toBe("pass");
    expect(row[2]).toBe("=== runtime-unit exit=0 files 98/0f tests 900/0f SUB-LANES:4 SCOPE:affected:98/530:72/9/17 ===");
  });

  it("keeps a harness fault a harness fault, whatever its scope", () => {
    const dir = stub(["=== ui SCOPE:full:all-affected:3/3 ===", "=== ui exit=1 NO-SUMMARY ===", "RESULT: NOT CLEAN"].join("\n"));
    const r = run(dir, "ui");
    expect(r.status).toBe(2);
    expect(readFileSync(join(dir, "rows/ui.tsv"), "utf8").split("\t")[4]!.trim()).toBe("harness");
  });
});

describe("the summary of a changed-files battery", () => {
  const summary = join(ROOT, "scripts/ci/battery-summary.sh");
  const SINCE = "0123456789abcdef0123456789abcdef01234567";
  const rowsDir = (rows: Record<string, string>) => {
    const dir = join(tempTree(), "rows");
    mkdirSync(dir, { recursive: true });
    for (const [id, line] of Object.entries(rows)) writeFileSync(join(dir, `${id}.tsv`), line);
    return dir;
  };
  const row = (lane: string, rc: number, text: string, status: string) =>
    `${lane}\t${rc}\t=== ${lane} exit=${rc} ${text} ===\tRESULT: x\t${status}\n`;
  const slices = (lane: string, n: number) =>
    Array.from({ length: n }, (_, k) => ({ lane, shard: k + 1, shards: n, id: `${lane}-${k + 1}of${n}` }));
  const env = (extra: Record<string, string> = {}) => ({ BATTERY_CHANGED_SINCE: SINCE, ...extra });

  it("gives every lane its scope, and folds slices into one N of M", () => {
    const dir = rowsDir({
      "runtime-unit-1of2": row("runtime-unit", 0, "UNAFFECTED (no affected tests: 0 of 530) SCOPE:skip:no-affected:0/530", "unaffected"),
      "runtime-unit-2of2": row("runtime-unit", 0, "files 3/0f tests 30/0f SCOPE:affected:3/528:2/1/0", "pass"),
      "tc-ui": row("tc-ui", 0, "clean SCOPE:full:root=ui/src/x.tsx", "pass"),
    });
    const matrix = JSON.stringify([...slices("runtime-unit", 2), { lane: "tc-ui", id: "tc-ui" }]);
    const table = sh(summary, [dir, matrix, "skipped", "abc1234"], ROOT, env());
    expect(table).toContain("| lane | exit | files | tests | failures | note | scope |");
    expect(table).toContain("| `runtime-unit` | 0 | 3/0f | 30/0f | files 0, tests 0 |");
    expect(table).toContain("affected-only (3 of 1058; 2 by import, 1 by name, 0 opaque)");
    expect(table).toContain("| full (root=ui/src/x.tsx) |");
    expect(table).toContain("**RESULT: clean for what ran.** Changed-files run since `0123456789ab`: 1 full, 1 affected-only, 0 skipped.");
    expect(table).toContain("A skipped or affected-only lane is evidence only together with the run at `0123456789ab`.");
    expect(table).not.toContain("every lane clean");
  });

  it("calls a lane skipped only when every slice of it ran nothing, and that fails nothing", () => {
    const dir = rowsDir({
      "tests-unit-1of2": row("tests-unit", 0, "UNAFFECTED (x) SCOPE:skip:no-affected:0/90", "unaffected"),
      "tests-unit-2of2": row("tests-unit", 0, "UNAFFECTED (x) SCOPE:skip:no-affected:0/91", "unaffected"),
    });
    const table = sh(summary, [dir, JSON.stringify(slices("tests-unit", 2)), "skipped", "abc1234"], ROOT, env());
    expect(table).toContain("| `tests-unit` | 0 | - | - | - | ran nothing: no test it runs can be reached by the change |");
    expect(table).toContain("skipped (no affected tests: 0/181; evidence `0123456789ab`)");
    expect(table).toContain("0 full, 0 affected-only, 1 skipped");
  });

  it("names the lanes the matrix skipped, and reports a battery that skipped them all", () => {
    const table = sh(summary, [rowsDir({}), "[]", "skipped", "abc1234"], ROOT, {
      ...env(),
      BATTERY_SKIPPED_JSON: JSON.stringify([
        { lane: "search-indexer", reason: "no-change-in-reach" },
        { lane: "tc-ui", reason: "no-change-in-roots" },
      ]),
    });
    expect(table).toContain(
      "| `search-indexer` | - | - | - | - | not run: nothing it covers changed | skipped (no change in reach; evidence `0123456789ab`) |",
    );
    // The boot rehearsal is never skipped by a change list, so it has no
    // skipped row to give.
    expect(table).not.toContain("`boot-matrix`");
    expect(table).toContain("0 full, 0 affected-only, 2 skipped");
    // ...while an empty matrix with nothing named is still nothing to report.
    expect(shFails(summary, [rowsDir({}), "[]", "skipped", "abc1234"], ROOT, env()).out).toContain("names no lanes");
  });

  it("lets a failure lead, and says when this run can be the next base", () => {
    const dir = rowsDir({ ui: row("ui", 1, "files 13/1f tests 98/1f SCOPE:affected:14/761:2/11/1", "fail") });
    const failed = shFails(summary, [dir, JSON.stringify([{ lane: "ui", id: "ui" }]), "skipped", "abc1234"], ROOT, {
      ...env(),
      BATTERY_LANE_FILTER: "ui",
    });
    expect(failed.status).toBe(1);
    expect(failed.out).toContain("**RESULT: NOT CLEAN");
    expect(failed.out).toContain(
      "**This sha is not a base for the next `changed_since`:** RESULT is not clean; it was filtered (`lanes=ui`), so it covered only the lanes it ran.",
    );
  });

  it("decides the next base itself, so 'clean for what ran' is never read either way", () => {
    const clean = rowsDir({ ui: row("ui", 0, "files 14/0f tests 98/0f SCOPE:affected:14/761:2/11/1", "pass") });
    const matrix = JSON.stringify([{ lane: "ui", id: "ui" }]);
    // A clean changed-files run is a base: its skipped lanes stand on its own
    // base, the chain the changed_since input describes.
    const ok = sh(summary, [clean, matrix, "skipped", "abc1234"], ROOT, env());
    expect(ok).toContain("**RESULT: clean for what ran.**");
    expect(ok).toContain("**This sha may be the next `changed_since`.**");
    // A profile other than the default is not the local battery's command.
    expect(sh(summary, [clean, matrix, "skipped", "abc1234"], ROOT, env({ TEST_PROFILE: "low" }))).toContain(
      "**This sha is not a base for the next `changed_since`:** it ran with `test_profile=low`.",
    );
    // A slice-only run says "clean for what ran" too, and is no base.
    const part = rowsDir({ "runtime-unit-2of4": row("runtime-unit", 0, "files 3/0f tests 30/0f", "pass") });
    const partOut = sh(summary, [part, JSON.stringify([slices("runtime-unit", 4)[1]]), "skipped", "abc1234"], ROOT, env());
    expect(partOut).toContain("**This sha is not a base for the next `changed_since`:** it ran only some slices of runtime-unit (2/4 only).");
  });

  it("calls a lane mixed, slice by slice, when one slice ran whole beside slices that ran less", () => {
    // Before: one slice's reach violation made the whole lane "full", while
    // the other three slices ran 15 of their 390 files.
    const rows: Record<string, string> = {};
    for (const i of [1, 3, 4]) {
      rows[`runtime-unit-${i}of4`] = row("runtime-unit", 0, "files 5/0f tests 50/0f SCOPE:affected:5/130:5/0/0", "pass");
    }
    rows["runtime-unit-2of4"] = row("runtime-unit", 0, "files 130/0f tests 900/0f SCOPE:full:reach-violation=ui/src/x.ts", "pass");
    const table = sh(summary, [rowsDir(rows), JSON.stringify(slices("runtime-unit", 4)), "skipped", "abc1234"], ROOT, env());
    expect(table).toContain(
      "mixed by slice: slice 1/4 affected-only (5 of 130; 5 by import, 0 by name, 0 opaque); slice 2/4 full (reach-violation=ui/src/x.ts); slice 3/4 affected-only",
    );
    expect(table).toContain("0 full, 1 affected-only, 0 skipped");
    // Every slice whole is the lane whole.
    const whole: Record<string, string> = {};
    for (const i of [1, 2, 3, 4]) {
      whole[`runtime-unit-${i}of4`] = row("runtime-unit", 0, "files 130/0f tests 900/0f SCOPE:full:config=runtime/package.json", "pass");
    }
    expect(sh(summary, [rowsDir(whole), JSON.stringify(slices("runtime-unit", 4)), "skipped", "abc1234"], ROOT, env())).toContain(
      "| full (config=runtime/package.json) |",
    );
  });

  it("says a requested slice that ran nothing is that slice only", () => {
    const dir = rowsDir({
      "runtime-unit-2of4": row("runtime-unit", 0, "UNAFFECTED (x) SCOPE:skip:no-affected:0/130", "unaffected"),
    });
    const table = sh(summary, [dir, JSON.stringify([slices("runtime-unit", 4)[1]]), "skipped", "abc1234"], ROOT, {
      ...env(),
      BATTERY_LANE_FILTER: "runtime-unit:2/4",
    });
    expect(table).toContain(
      "| `runtime-unit` | 0 | - | - | - | **slice 2/4 only**: slices 1,3,4 were not run by this battery. ran nothing",
    );
    expect(table).toContain("PARTIAL lanes as well: runtime-unit (2/4 only)");
  });

  it("names a selection mismatch, which is why such a lane is red", () => {
    const dir = rowsDir({
      ui: row("ui", 1, "files 3/0f tests 30/0f SELECTION-MISMATCH:3/4 SCOPE:affected:4/761:4/0/0", "fail"),
    });
    const r = shFails(summary, [dir, JSON.stringify([{ lane: "ui", id: "ui" }]), "skipped", "abc1234"], ROOT, env());
    expect(r.status).toBe(1);
    expect(r.out).toContain("**SELECTION-MISMATCH** -- 3 of the 4 selected test files ran; a selected file never ran.");
    // Folded across slices too.
    const sliced = rowsDir({
      "runtime-unit-1of2": row("runtime-unit", 1, "files 3/0f tests 30/0f SELECTION-MISMATCH:3/4 SCOPE:affected:4/9:4/0/0", "fail"),
      "runtime-unit-2of2": row("runtime-unit", 0, "files 2/0f tests 20/0f SCOPE:affected:2/9:2/0/0", "pass"),
    });
    expect(shFails(summary, [sliced, JSON.stringify(slices("runtime-unit", 2)), "skipped", "abc1234"], ROOT, env()).out).toContain(
      "SELECTION-MISMATCH:3/4",
    );
  });
});

describe("battery-changes.sh lists what differs between two commits", () => {
  // An origin with two commits, and a depth-1 clone of the second: the shape of
  // the lanes job's checkout. The base is fetched by sha.
  const setup = () => {
    const dir = tempTree();
    const origin = join(dir, "origin");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=fixture", ...args], { cwd, encoding: "utf8" }).trim();
    mkdirSync(join(origin, ".github/workflows"), { recursive: true });
    git(origin, "init", "-q");
    writeFileSync(join(origin, ".github/workflows/battery.yml"), "name: one\n");
    writeFileSync(join(origin, "a.txt"), "a\n");
    writeFileSync(join(origin, "c.ts"), "export {};\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "base");
    const base = git(origin, "rev-parse", "HEAD");
    writeFileSync(join(origin, "b.txt"), "b\n");
    writeFileSync(join(origin, "a.txt"), "a2\n");
    // A name git C-quotes by default ("caf\303\251.ts"), which no glob matches.
    writeFileSync(join(origin, "caf\u00e9.ts"), "export {};\n");
    rmSync(join(origin, "c.ts"));
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "tip");
    const tip = git(origin, "rev-parse", "HEAD");
    writeFileSync(join(origin, ".github/workflows/battery.yml"), "name: two\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "workflow");
    const workflow = git(origin, "rev-parse", "HEAD");
    git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    git(origin, "config", "uploadpack.allowFilter", "true");
    // The tip alone, at depth 1, as actions/checkout leaves the lanes job.
    const clone = join(dir, "clone");
    mkdirSync(clone);
    git(clone, "init", "-q");
    git(clone, "remote", "add", "origin", `file://${origin}`);
    git(clone, "fetch", "-q", "--depth=1", "origin", tip);
    git(clone, "checkout", "-q", "FETCH_HEAD");
    return { clone, base, tip, workflow };
  };
  const run = (cwd: string, args: string[], env: Record<string, string> = {}) =>
    shAny(join(ROOT, "scripts/ci/battery-changes.sh"), args, cwd, {
      GITHUB_OUTPUT: join(cwd, "github-output"),
      ...env,
    });

  it("fetches the base by sha and lists the files that differ, nothing more", () => {
    const { clone, base, tip } = setup();
    const r = run(clone, [base, tip], { BATTERY_WORKFLOW_SHA: base });
    expect(r.status, r.out).toBe(0);
    // Unquoted, and a deleted file named as such: no test's import graph
    // holds a module that is gone, so the path stage is told by name.
    expect(readFileSync(join(clone, "battery-changes/changed.txt"), "utf8")).toBe(
      "a.txt\nb.txt\nc.ts\ncaf\u00e9.ts\n#deleted: c.ts\n",
    );
    expect(readFileSync(join(clone, "github-output"), "utf8")).toContain(`since=${base}`);
  });

  it("runs everything when the workflow file running the battery differs from the base's", () => {
    const { clone, base, tip, workflow } = setup();
    const r = run(clone, [base, tip], { BATTERY_WORKFLOW_SHA: workflow });
    expect(r.status, r.out).toBe(0);
    const listed = readFileSync(join(clone, "battery-changes/changed.txt"), "utf8");
    expect(listed).toMatch(/^#force-all: \.github\/workflows\/battery\.yml running this battery/m);
  });

  // Only the part of the workflow that shapes a lane job counts: its top-level
  // env and its lane job. The copy that runs comes from the default branch at
  // the workflow sha, never from the tested sha, so the base's copy is compared
  // with that one.
  const WORKFLOW_BASE = [
    "name: Release battery",
    "on:",
    "  workflow_dispatch:",
    "    inputs:",
    "      lanes:",
    "        type: string",
    "env:",
    '  NODE_VERSION: "22"',
    "jobs:",
    "  lanes:",
    "    runs-on: [self-hosted, mai-battery]",
    "    steps:",
    "      - run: echo plan",
    "  # The lane job.",
    "  lane:",
    "    needs: lanes",
    "    runs-on: ubuntu-24.04",
    "    steps:",
    "      - run: |",
    "          # Run the lane.",
    "          bash scripts/ci/battery-run-lane.sh",
    "  summary:",
    "    runs-on: [self-hosted, mai-battery]",
    "    steps:",
    "      - run: echo summary",
    "",
  ].join("\n");
  const workflowSetup = (variants: Record<string, (yaml: string) => string>) => {
    const dir = tempTree();
    const origin = join(dir, "origin");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=fixture", ...args], { cwd, encoding: "utf8" }).trim();
    mkdirSync(join(origin, ".github/workflows"), { recursive: true });
    git(origin, "init", "-q");
    writeFileSync(join(origin, ".github/workflows/battery.yml"), WORKFLOW_BASE);
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "base");
    const base = git(origin, "rev-parse", "HEAD");
    const shas: Record<string, string> = {};
    for (const [name, edit] of Object.entries(variants)) {
      writeFileSync(join(origin, ".github/workflows/battery.yml"), edit(WORKFLOW_BASE));
      git(origin, "commit", "-q", "-am", name);
      shas[name] = git(origin, "rev-parse", "HEAD");
    }
    git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    git(origin, "config", "uploadpack.allowFilter", "true");
    const clone = join(dir, "clone");
    mkdirSync(clone);
    git(clone, "init", "-q");
    git(clone, "remote", "add", "origin", `file://${origin}`);
    git(clone, "fetch", "-q", "--depth=1", "origin", base);
    git(clone, "checkout", "-q", "FETCH_HEAD");
    return { clone, base, shas };
  };
  const forced = (clone: string) =>
    readFileSync(join(clone, "battery-changes/changed.txt"), "utf8")
      .split("\n")
      .filter((line) => line.startsWith("#force-all:"));

  it("keeps every lane's scope when the workflow changed only outside the lane job and its env", () => {
    const { clone, base, shas } = workflowSetup({
      outside: (yaml) =>
        yaml
          .replace("echo plan", "echo plan, then the bases")
          .replace("echo summary", "echo a longer summary")
          .replace("        type: string", "        type: string\n      since_last_pass:\n        type: string")
          // A comment, even inside the lane job, is not a new machine.
          .replace("          # Run the lane.", "          # Run the lane, as test-all.sh does."),
    });
    const r = run(clone, [base, base], { BATTERY_WORKFLOW_SHA: shas.outside! });
    expect(r.status, r.out).toBe(0);
    expect(forced(clone)).toEqual([]);
    expect(r.out).toContain("only outside the lane job and its env, so every lane keeps its scope");
  });

  it("runs every lane whole when the lane job or the top-level env changed", () => {
    const { clone, base, shas } = workflowSetup({
      lane: (yaml) => yaml.replace("bash scripts/ci/battery-run-lane.sh", "bash scripts/ci/battery-run-lane.sh --strict"),
      env: (yaml) => yaml.replace('NODE_VERSION: "22"', 'NODE_VERSION: "24"'),
      pool: (yaml) => yaml.replace("    runs-on: ubuntu-24.04", "    runs-on: [self-hosted, mai-battery]"),
    });
    for (const name of ["lane", "env", "pool"]) {
      rmSync(join(clone, "battery-changes"), { recursive: true, force: true });
      const r = run(clone, [base, base], { BATTERY_WORKFLOW_SHA: shas[name]! });
      expect(r.status, r.out).toBe(0);
      expect(forced(clone), name).toEqual([
        `#force-all: the lane job or top-level env of .github/workflows/battery.yml running this battery (${shas[name]}) differs from the one at ${base}`,
      ]);
    }
  });

  it("refuses a base it cannot read, by name", () => {
    const { clone, tip } = setup();
    const r = run(clone, ["0123456789abcdef0123456789abcdef01234567", tip]);
    expect(r.status).toBe(1);
    expect(r.out).toContain("::error title=changed_since cannot be read::");
  });
});

describe("each lane against its own last pass", () => {
  // Operator, 2026-10-31: "not re-run tests that just passed". GitHub's record
  // of the runs is injected as a fixture (BATTERY_BASES_HISTORY) in the shape
  // scripts/ci/battery-bases.py reads it into, newest run first.
  const BASES = join(ROOT, "scripts/ci/battery-bases.py");
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const C = "c".repeat(40);
  type Job = { name: string; status?: string; conclusion: string };
  const job = (name: string, conclusion = "success", status = "completed"): Job => ({ name, status, conclusion });
  const history = (runs: Array<{ id: number; sha: string | null; jobs: Job[] }>) => {
    const file = join(tempTree(), "history.json");
    writeFileSync(file, JSON.stringify(runs));
    return file;
  };
  const python = (args: string[], env: Record<string, string>) =>
    execFileSync("python3", [BASES, ...args], { cwd: ROOT, encoding: "utf8", stdio: "pipe", env: batteryFreeEnv(env) });
  type Base = { base: string | null; run: number | null; why: string };
  const bases = (lanes: string[], file: string) =>
    JSON.parse(python(["bases", ...lanes], { BATTERY_BASES_HISTORY: file })) as Record<string, Base>;

  it("takes the newest run in which the WHOLE lane passed, and never a failed, cancelled or unfinished one", () => {
    const file = history([
      // One slice dispatched on its own says nothing about the other three.
      { id: 4, sha: C, jobs: [job("runtime-unit 3/4"), job("tc-ui", "failure"), job("web-sdk", "", "in_progress")] },
      {
        id: 3,
        sha: B,
        jobs: [
          ...[1, 2, 4].map((i) => job(`runtime-unit ${i}/4`)),
          job("runtime-unit 3/4", "failure"),
          job("tc-ui"),
          job("web-sdk", "cancelled"),
          // A lane whose name another lane's begins with is its own lane.
          job("runtime-agents-timing"),
          job("runtime-agents 1/3", "failure"),
          job("runtime-agents 2/3"),
          job("runtime-agents 3/3"),
        ],
      },
      // A run whose tested sha is unknown cannot be anyone's base.
      { id: 2, sha: null, jobs: [job("runtime-agents 1/3"), job("runtime-agents 2/3"), job("runtime-agents 3/3")] },
      { id: 1, sha: A, jobs: [...[1, 2, 3, 4].map((i) => job(`runtime-unit ${i}/4`)), job("web-sdk"), job("tc-ui")] },
    ]);
    const got = bases(["runtime-unit", "tc-ui", "web-sdk", "runtime-agents", "runtime-agents-timing", "ui"], file);
    expect(got["runtime-unit"]).toEqual({ base: A, run: 1, why: "passed in run 1" });
    expect(got["tc-ui"]).toEqual({ base: B, run: 3, why: "passed in run 3" });
    expect(got["web-sdk"]!.base).toBe(A);
    expect(got["runtime-agents-timing"]!.base).toBe(B);
    expect(got["runtime-agents"]).toEqual({ base: null, run: null, why: "no passing run in the last 4 batteries" });
    expect(got.ui!.base).toBeNull();
  });

  it("reads an unreadable history as no bases, so every lane runs whole", () => {
    const got = bases(["ui"], join(tempTree(), "missing.json"));
    expect(got.ui).toEqual({ base: null, run: null, why: "battery history unreadable" });
  });

  it("plans each base's lanes through the changed-files machinery, and runs a lane with no base whole", () => {
    const changes = tempTree();
    // The changed list against A, as scripts/ci/battery-changes.sh writes it.
    mkdirSync(join(changes, A), { recursive: true });
    writeFileSync(join(changes, A, "changed.txt"), "ui/src/components/setup/SetupForm.tsx\n");
    const side = join(tempTree(), "side");
    const file = history([{ id: 7, sha: A, jobs: [job("ui"), job("runtime-lint"), job("tc-ui")] }]);
    const out = python(["plan", C, "ui,runtime-lint,tc-ui,web-sdk"], {
      BATTERY_BASES_HISTORY: file,
      BATTERY_CHANGES_ROOT: changes,
      BATTERY_MATRIX_SIDE: side,
    });
    const entries = JSON.parse(out) as Array<MatrixEntry & { scope?: string; reason?: string; since?: string }>;
    const skipped = JSON.parse(readFileSync(join(side, "skipped.json"), "utf8")) as Array<{ lane: string; reason: string; since: string }>;
    const entry = (lane: string) => entries.find((e) => e.lane === lane)!;
    // Nothing runtime-lint lints changed since it passed at A: no runner.
    expect(skipped).toEqual([{ lane: "runtime-lint", reason: "no-change-in-roots", since: A }]);
    expect([entry("ui").scope, entry("ui").since]).toEqual(["candidate", A]);
    expect([entry("tc-ui").scope, entry("tc-ui").reason, entry("tc-ui").since]).toEqual([
      "full",
      "root=ui/src/components/setup/SetupForm.tsx",
      A,
    ]);
    // web-sdk never passed: whole, with no base for its job to compare against.
    expect([entry("web-sdk").scope, entry("web-sdk").reason, entry("web-sdk").since]).toEqual(["full", "no-base", undefined]);
    // In the full matrix's order, every lane in the matrix or named as skipped.
    expect(entries.map((e) => e.lane)).toEqual(["ui", "web-sdk", "tc-ui"]);
    const recorded = JSON.parse(readFileSync(join(side, "bases.json"), "utf8")) as Record<string, Base>;
    expect(recorded["runtime-lint"]!.base).toBe(A);
    expect(recorded["web-sdk"]!.base).toBeNull();
  });

  it("names each lane's own base in the summary, and a lane with none", () => {
    const summary = join(ROOT, "scripts/ci/battery-summary.sh");
    const dir = join(tempTree(), "rows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ui.tsv"), "ui\t0\t=== ui exit=0 files 3/0f tests 30/0f SCOPE:affected:3/800:3/0/0 ===\tRESULT: x\tpass\n");
    writeFileSync(join(dir, "web-sdk.tsv"), "web-sdk\t0\t=== web-sdk exit=0 files 4/0f tests 66/0f ===\tRESULT: x\tpass\n");
    const matrix = JSON.stringify([
      { lane: "ui", id: "ui", since: A },
      { lane: "web-sdk", id: "web-sdk", scope: "full", reason: "no-base" },
    ]);
    const table = sh(summary, [dir, matrix, "skipped", "abc1234"], ROOT, {
      BATTERY_CHANGED_SINCE: "per-lane",
      BATTERY_SKIPPED_JSON: JSON.stringify([{ lane: "runtime-lint", reason: "no-change-in-roots", since: B }]),
    });
    expect(table).toContain("Each lane against its own base, the newest sha it passed at in an earlier battery");
    expect(table).toContain("affected-only (3 of 800; 3 by import, 0 by name, 0 opaque); base `aaaaaaaaaaaa` |");
    expect(table).toContain("| `web-sdk` | 0 | 4/0f | 66/0f | files 0, tests 0 |   | full; no earlier pass |");
    expect(table).toContain("skipped (no change in roots; evidence `bbbbbbbbbbbb`); base `bbbbbbbbbbbb` |");
    expect(table).toContain("**RESULT: clean for what ran.** Each lane against its own base: 1 full, 1 affected-only, 1 skipped.");
  });

  it("is the default for a dispatch, never for a tag, and every job reads its own base", () => {
    const yaml = readFileSync(WORKFLOW, "utf8");
    expect(yaml).toContain(
      "BATTERY_PER_LANE: ${{ github.event_name == 'workflow_dispatch' && inputs.changed_since == '' && inputs.since_last_pass != 'no' && '1' || '' }}",
    );
    expect(yaml).toMatch(/since_last_pass:\n(?:\s{8}.*\n)*?\s{8}default: 'yes'/);
    // GitHub's record of the runs, and the tested sha where that record keeps it.
    expect(yaml).toMatch(/permissions:\n\s+contents: read\n\s+actions: read/);
    expect(yaml).toContain("- name: battery sha ${{ steps.resolve.outputs.sha }}");
    expect(yaml).toContain("python3 scripts/ci/battery-bases.py plan \"$SHA\" \"$LANE_FILTER\"");
    expect(yaml).toContain("BATTERY_CHANGED_SINCE: ${{ matrix.entry.since || needs.lanes.outputs.since }}");
    expect(yaml).toContain("format('{0}/battery-changes/{1}/changed.txt', github.workspace, matrix.entry.since)");
    expect(yaml).toContain("(needs.lanes.outputs.per_lane == '1' && 'per-lane' || '')");
  });
});
