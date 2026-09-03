/**
 * The container gateway boot ORDER, driven through the real CLI entry.
 *
 * ai.host.example.com crash-looped on 0.3.177 with a persisted config still naming the
 * retired `<image>/easy-models` and `<image>/email` load paths. The repair for
 * exactly that config already existed -- `RETIRED_ROOT_BUNDLED_EXTENSION_IDS`
 * in config/container-bootstrap.ts, called from server.impl.ts before plugin
 * discovery -- and `container-bootstrap.test.ts` proved both the repair and its
 * position inside `startGatewayServer`. The process never got there: the CLI
 * pre-action config guard exited fail-closed first.
 *
 * Issue #221 had already fixed that once, for the argv the test used
 * (`["gateway"]`). The shipped argv is `gateway --bind lan --port 18789`
 * (ops/deploy/start.sh), and `getCommandPathWithRootOptions` -- which knows only
 * the ROOT options -- reads `lan` as the gateway subcommand. `lan` is not on the
 * allow-invalid subcommand list, so the guard exited. The reconcile-in-isolation
 * suite passed throughout.
 *
 * So the pin here is the sequencing the isolation suite could not see: the real
 * pre-action hook, the real argv, a container-shaped invalid config on disk, and
 * the assertion that boot REACHES the gateway runtime and converges instead of
 * exiting 1.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readConfigFileSnapshot } from "../config/config.js";
import {
  clearConfigCache,
  clearConfigSnapshotCache,
  clearRuntimeConfigSnapshot,
} from "../config/io.js";
import { withEnvAsync } from "../test-utils/env.js";

const runtime = vi.hoisted(() => ({
  startGatewayServer: vi.fn<(port: number) => Promise<unknown>>(),
  errors: [] as string[],
  exitCodes: [] as number[],
}));

vi.mock("../gateway/server.js", () => ({
  startGatewayServer: (port: number) => runtime.startGatewayServer(port),
}));

vi.mock("./gateway-cli/run-loop.js", () => ({
  runGatewayLoop: async (params: { start: () => Promise<unknown> }) => {
    await params.start();
  },
}));

vi.mock("../runtime.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../runtime.js")>();
  return {
    ...original,
    defaultRuntime: {
      ...original.defaultRuntime,
      error: (message: string) => runtime.errors.push(message),
      exit: (code: number): never => {
        runtime.exitCodes.push(code);
        throw new Error(`__exit__:${code}`);
      },
    },
  };
});

import { reconcileContainerConfigBeforePluginDiscovery } from "../config/container-bootstrap.js";
import { getCommandPathWithRootOptions } from "./argv.js";
import { addGatewayRunCommand } from "./gateway-cli/run.js";
import { __test__ as configGuardTestHooks } from "./program/config-guard.js";
import { registerPreActionHooks } from "./program/preaction.js";

/** Verbatim from ops/deploy/start.sh, which is what the container runs. */
const CONTAINER_ARGV = ["node", "/app/easy.mjs", "gateway", "--bind", "lan", "--port", "18789"];

/**
 * The same command through the launcher's OpenClaw name. Plan step 1.3 renamed
 * the launcher and left `openclaw.mjs` as a shim, so this is what a host unit
 * or a deploy script written before the rename still runs -- and it has to read
 * as the same command, or the guard that was fixed here comes back for the
 * installs that did not get updated.
 */
const LEGACY_CONTAINER_ARGV = CONTAINER_ARGV.map((token) =>
  token === "/app/easy.mjs" ? "/app/openclaw.mjs" : token,
);

const RETIRED_ROOT_IDS = ["easy-models", "email"] as const;

type Fixture = {
  root: string;
  imageRoot: string;
  configPath: string;
  stateDir: string;
  retiredRoots: string[];
  env: Record<string, string | undefined>;
};

async function createContainerFixture(
  options: {
    /**
     * The `plugins.installs.team-orchestration` record to persist. The default
     * is the shape 0.3.177 wrote (`source: "path"`). The 1.1 matrix's F1 shape
     * is `{ version }` ONLY: written before `source` became required, so the
     * config is not merely invalid but UNSALVAGEABLE by dropping the reported
     * path -- the field is missing, there is nothing to drop.
     */
    installsRecord?: Record<string, unknown>;
  } = {},
): Promise<Fixture> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "container-boot-order-"));
  // The image as 0.3.177 ships it: the two extensions live under
  // `dist/extensions/<id>`, and the roots the persisted config still names are
  // GONE. `OPENCLAW_BUNDLED_PLUGIN_ROOT` is the production knob for that root
  // (it defaults to `/app`, which a test cannot create).
  const imageRoot = path.join(root, "app");
  for (const id of RETIRED_ROOT_IDS) {
    const bundled = path.join(imageRoot, "dist", "extensions", id);
    await fsp.mkdir(bundled, { recursive: true });
    await fsp.writeFile(
      path.join(bundled, "openclaw.plugin.json"),
      `${JSON.stringify({ id, name: id, version: "1.0.0" }, null, 2)}\n`,
      "utf-8",
    );
  }
  const retiredRoots = RETIRED_ROOT_IDS.map((id) => path.join(imageRoot, id));
  for (const retired of retiredRoots) {
    expect(fs.existsSync(retired)).toBe(false);
  }

  const stateDir = path.join(root, "state");
  await fsp.mkdir(stateDir, { recursive: true });
  const configPath = path.join(stateDir, "openclaw.json");
  await fsp.writeFile(
    configPath,
    `${JSON.stringify(
      {
        commands: { ownerDisplaySecret: "fixture-owner-display-secret-that-is-long-enough" },
        gateway: {
          auth: { mode: "token", token: "fixture-gateway-token-that-is-long-enough" },
          bind: "lan",
          mode: "local",
          port: 18789,
        },
        plugins: {
          // The two entries the crashed tenant carried, plus the id-level
          // records for the outright-retired plugin (step 4: both retirement
          // lists have to converge off the same boot).
          load: { paths: retiredRoots },
          entries: { "team-orchestration": { enabled: true } },
          installs: {
            "team-orchestration": options.installsRecord ?? {
              source: "path",
              installPath: path.join(imageRoot, "team-orchestration"),
              version: "1.0.0",
            },
          },
        },
      },
      null,
      2,
    )}\n`,
    "utf-8",
  );

  return {
    root,
    imageRoot,
    configPath,
    stateDir,
    retiredRoots,
    env: {
      HOME: root,
      OPENCLAW_BUNDLED_PLUGIN_ROOT: imageRoot,
      EASY_CONFIG_PATH: configPath,
      EASY_CONFIG_RECOVERY: "0",
      OPENCLAW_DISABLE_CONFIG_CACHE: "1",
      OPENCLAW_HIDE_BANNER: "1",
      EASY_STATE_DIR: stateDir,
      OPENCLAW_TEST_FAST: "1",
    },
  };
}

/**
 * The pre-action hook reads `process.argv` directly, so the argv has to be on
 * the process as well as handed to commander. Only the run command is wired:
 * that is the whole of the boot path, and the guard reads the subcommand out of
 * argv rather than out of the command tree.
 */
function buildBootProgram(): Command {
  const program = new Command();
  program.enablePositionalOptions();
  program.exitOverride();
  registerPreActionHooks(program, "0.0.0-boot-order-fixture");
  addGatewayRunCommand(
    program.command("gateway").description("Run, inspect, and query the WebSocket Gateway"),
  );
  return program;
}

async function runBootProgram(argv: string[]): Promise<void> {
  const originalArgv = process.argv;
  process.argv = argv;
  try {
    await buildBootProgram().parseAsync(argv);
  } finally {
    process.argv = originalArgv;
  }
}

describe("container gateway boot order", () => {
  beforeEach(() => {
    runtime.startGatewayServer.mockReset();
    runtime.errors.length = 0;
    runtime.exitCodes.length = 0;
    configGuardTestHooks.resetConfigGuardStateForTests();
    clearConfigCache();
    clearConfigSnapshotCache();
    // run.ts pins the sanitized snapshot process-wide (setRuntimeConfigSnapshot)
    // and loadConfig() serves the pin first: a pin left by an earlier case makes
    // a later case's loadConfig() read another fixture's config and pass for
    // the wrong reason (this suite's F1 case did exactly that before this line).
    clearRuntimeConfigSnapshot();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    configGuardTestHooks.resetConfigGuardStateForTests();
    clearConfigCache();
    clearConfigSnapshotCache();
    clearRuntimeConfigSnapshot();
  });

  it("reads the shipped container argv as `gateway lan`, not as a bare `gateway`", () => {
    // The mechanism that made the #221 fix one token short of production. Not a
    // behaviour under repair -- it is why an allow-list keyed on argv[1] cannot
    // be trusted to recognise the boot, and why the fix below does not key on it.
    expect(getCommandPathWithRootOptions(CONTAINER_ARGV, 2)).toEqual(["gateway", "lan"]);
    expect(getCommandPathWithRootOptions(LEGACY_CONTAINER_ARGV, 2)).toEqual(["gateway", "lan"]);
    expect(getCommandPathWithRootOptions(["node", "easy", "gateway"], 2)).toEqual(["gateway"]);
    expect(getCommandPathWithRootOptions(["node", "openclaw", "gateway"], 2)).toEqual(["gateway"]);
  });

  it("reaches the container reconcile and converges instead of exiting fail-closed", async () => {
    const fixture = await createContainerFixture();
    try {
      await withEnvAsync(fixture.env, async () => {
        // Control: the fixture really is the crashing shape. Without this, "the
        // guard did not exit" would pass against any valid config.
        const before = await readConfigFileSnapshot();
        expect(before.exists).toBe(true);
        expect(before.valid).toBe(false);
        expect(
          before.issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n"),
        ).toContain("plugins.load.paths");
        // Step 4: the id-level records never made the config invalid -- they are
        // warnings. Only the load paths were fatal, and only they needed the
        // guard out of the way. Both lists still have to converge off one boot.
        expect(
          before.warnings.map((warning) => `${warning.path}: ${warning.message}`).join("\n"),
        ).toContain("team-orchestration");

        runtime.startGatewayServer.mockImplementation(async (port) => {
          expect(port).toBe(18789);
          // Stands in for the reconcile server.impl.ts runs as its first config
          // step. That it sits there, before plugin discovery, is pinned by
          // "orders boot recovery, agent migration, and container reconciliation
          // before plugin loading" in config/container-bootstrap.test.ts; what
          // was never pinned is that the process gets this far at all.
          await reconcileContainerConfigBeforePluginDiscovery({
            env: process.env,
            logger: { info: () => {}, warn: () => {} },
          });
          return { close: async () => {} };
        });

        await runBootProgram(CONTAINER_ARGV);

        expect(runtime.exitCodes).toEqual([]);
        expect(runtime.startGatewayServer).toHaveBeenCalledTimes(1);

        const persisted = JSON.parse(await fsp.readFile(fixture.configPath, "utf-8"));
        for (const retired of fixture.retiredRoots) {
          expect(persisted.plugins.load.paths).not.toContain(retired);
        }
        expect(persisted.plugins.entries["team-orchestration"]).toBeUndefined();
        expect(persisted.plugins.installs?.["team-orchestration"]).toBeUndefined();
        for (const id of RETIRED_ROOT_IDS) {
          expect(persisted.plugins.entries[id]).toEqual({ enabled: true });
        }

        clearConfigCache();
        clearConfigSnapshotCache();
        const after = await readConfigFileSnapshot();
        expect(after.valid).toBe(true);
      });
    } finally {
      await fsp.rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("still fails closed for an ordinary CLI command on the same config", async () => {
    const fixture = await createContainerFixture();
    try {
      await withEnvAsync(fixture.env, async () => {
        const { ensureConfigReady } = await import("./program/config-guard.js");
        const { defaultRuntime } = await import("../runtime.js");
        await expect(
          ensureConfigReady({ runtime: defaultRuntime, commandPath: ["message"] }),
        ).rejects.toThrow("__exit__:1");
        expect(runtime.exitCodes).toEqual([1]);
        expect(runtime.errors.join("\n")).toContain("Config invalid");
      });
    } finally {
      await fsp.rm(fixture.root, { recursive: true, force: true });
    }
  });

  // The 1.1 Docker matrix's F1 (vr11-c2-boot1-attempt1, 2026-09-02): the same
  // boot-order family one level deeper. The guard lets `gateway` through, but
  // when the persisted installs record predates the now-required `source`
  // field, sanitize cannot repair it by dropping the reported path, run.ts's
  // own loadConfig() dies fail-closed, and the reconcile that scrubs exactly
  // this record never runs: any future tightened/required field in any
  // persisted record resurrects the ai.host.example.com crash-loop shape.
  it("boots and converges when an installs record predates the required source field", async () => {
    const fixture = await createContainerFixture({ installsRecord: { version: "1.0.0" } });
    try {
      await withEnvAsync(fixture.env, async () => {
        // Control: the fixture is the crashing shape, and the required-field
        // violation is the reason.
        const before = await readConfigFileSnapshot();
        expect(before.exists).toBe(true);
        expect(before.valid).toBe(false);
        expect(
          before.issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n"),
        ).toContain("plugins.installs.team-orchestration.source");

        runtime.startGatewayServer.mockImplementation(async () => {
          await reconcileContainerConfigBeforePluginDiscovery({
            env: process.env,
            logger: { info: () => {}, warn: () => {} },
          });
          return { close: async () => {} };
        });

        await runBootProgram(CONTAINER_ARGV);

        expect(runtime.exitCodes).toEqual([]);
        expect(runtime.startGatewayServer).toHaveBeenCalledTimes(1);

        // The reconcile got its chance and converged the record off the disk.
        const persisted = JSON.parse(await fsp.readFile(fixture.configPath, "utf-8"));
        expect(persisted.plugins.installs?.["team-orchestration"]).toBeUndefined();
        expect(persisted.plugins.entries["team-orchestration"]).toBeUndefined();

        clearConfigCache();
        clearConfigSnapshotCache();
        const after = await readConfigFileSnapshot();
        expect(after.valid).toBe(true);
      });
    } finally {
      await fsp.rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("still fails closed for an ordinary CLI command on the source-less config", async () => {
    // The human contract is the config-guard's gateway-only allowance, and the
    // F1 salvage must not widen it: sanitize is a boot-path read, the guard
    // reads the STRICT snapshot, and `message` on this config still exits 1.
    const fixture = await createContainerFixture({ installsRecord: { version: "1.0.0" } });
    try {
      await withEnvAsync(fixture.env, async () => {
        const { ensureConfigReady } = await import("./program/config-guard.js");
        const { defaultRuntime } = await import("../runtime.js");
        await expect(
          ensureConfigReady({ runtime: defaultRuntime, commandPath: ["message"] }),
        ).rejects.toThrow("__exit__:1");
        expect(runtime.exitCodes).toEqual([1]);
        expect(runtime.errors.join("\n")).toContain("Config invalid");
      });
    } finally {
      await fsp.rm(fixture.root, { recursive: true, force: true });
    }
  });
});
