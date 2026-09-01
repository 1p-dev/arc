// `agents.create` over RPC must be able to write on a booted gateway (#664).
//
// On a gateway `loadConfig()` returns the RUNTIME snapshot, not a disk read.
// That snapshot is rebuilt during boot and carries no read provenance, so a
// candidate spread out of it has nothing for `resolveConfigWriteBaseline` to
// trace. `writeConfigFile` then refuses it --
//
//   ConfigWriteConflictError: Config write candidate has no source baseline;
//   reload the config and retry.
//
// -- and the gateway surfaces that as `INVALID_REQUEST: another process was
// writing the config at the same time; nothing was changed -- try again
// shortly`, which is a lie: nothing else was writing. On mai this refused 4/4
// creates in 49-78 ms each with the config-write audit JSONL line count static
// throughout, so no concurrent writer existed to be told about.
//
// The sibling `agents.update` had exactly this and was fixed in #439
// (359b3ae7c) by taking its baseline from `readConfigFileSnapshotForWrite()`.
// `agents.create` was missed by the same change (4f3c062c7). The `agents.update`
// case below is the CONTROL: it shares this fixture and passes on both sides of
// the fix, which is what proves the fixture reproduces the defect rather than
// being broken.
//
// The #663 interaction is pinned here too. Since d857f4e83 the write baseline
// composes the per-agent files, and `stageAgentEntryFileChanges` decides
// replace-vs-patch by roster coverage: a candidate covering every file-backed
// agent is authoritative for the entries it names and serialises them WHOLE.
// A create routed through a baseline that did NOT compose would carry a
// one-agent roster and rewrite the bystanders as stubs -- the mai incident of
// 2026-08-31. So the bystanders are asserted byte-identical, key by key, and
// not merely present.
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withEnvAsync } from "../../test-utils/env.js";

/**
 * Fires immediately after the handler reads its write baseline, and is how the
 * REAL-conflict case below makes the baseline genuinely stale. It hangs off the
 * baseline read rather than off `loadConfig()` on purpose: a hook on the load
 * would clobber the file BEFORE the baseline is taken, and the write would then
 * succeed against the clobbered state instead of losing. The case asserts the
 * hook actually fired, so it cannot pass on a build where `agents.create` never
 * reads a baseline at all.
 */
const baselineReadHook = vi.hoisted(() => ({
  afterRead: undefined as (() => void) | undefined,
  calls: 0,
  /** Options every `writeConfigFile` the handler makes was given, in order. */
  writeOptions: [] as Array<Record<string, unknown> | undefined>,
}));

// Wrapped rather than replaced: everything below runs the REAL config I/O
// against a real file, and these two spies only record what passed through.
vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return {
    ...actual,
    readConfigFileSnapshotForWrite: async (
      ...args: Parameters<typeof actual.readConfigFileSnapshotForWrite>
    ) => {
      const result = await actual.readConfigFileSnapshotForWrite(...args);
      baselineReadHook.calls += 1;
      baselineReadHook.afterRead?.();
      return result;
    },
    writeConfigFile: async (...args: Parameters<typeof actual.writeConfigFile>) => {
      baselineReadHook.writeOptions.push(args[1] as Record<string, unknown> | undefined);
      return await actual.writeConfigFile(...args);
    },
  };
});

// Bootstrap-file creation is not what this file is about, and the real one
// writes four templates into the workspace on every create.
vi.mock("../../agents/workspace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/workspace.js")>()),
  ensureAgentWorkspace: vi.fn(async () => {}),
}));

// Same reason, for the delete case: what happens to the user's data AFTER the
// config transaction commits is `agents.transaction.test.ts`'s subject, and
// this file is about whether the transaction can commit at all.
vi.mock("../../browser/trash.js", () => ({
  movePathToTrash: vi.fn(async () => "/trashed"),
}));

import { AGENT_FILE_SCHEMA_VERSION, agentFilePath } from "../../config/agent-files.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/config.js";
import {
  clearConfigSnapshotCache,
  setRuntimeConfigSnapshotRefreshHandler,
} from "../../config/io.js";
import type { OpenClawConfig } from "../../config/types.js";
import { agentsHandlers } from "./agents.js";

/** The nine-key registration mai's `main` carried, in its exact shape. */
function richEntry(id: string, name: string, stateDir: string): Record<string, unknown> {
  return {
    id,
    ...(id === "main" ? { default: true } : {}),
    name,
    workspace: path.join(stateDir, "workspaces", id),
    agentDir: path.join(stateDir, "agents", id),
    skills: ["sandbox-admin"],
    identity: { name, emoji: "F", avatar: "avatar.webp" },
    subagents: { allowAgents: ["*"] },
    tools: { profile: "full", alsoAllow: ["oc_message", "web_search"], deny: ["workspace_delete"] },
  };
}

function writeAgentFile(root: string, agent: Record<string, unknown>): void {
  const dir = path.join(root, "agents", String(agent.id));
  fsSync.mkdirSync(dir, { recursive: true });
  fsSync.writeFileSync(
    path.join(dir, "agent.json"),
    `${JSON.stringify({ schemaVersion: AGENT_FILE_SCHEMA_VERSION, agent }, null, 2)}\n`,
    "utf-8",
  );
}

/**
 * A files-only install as a converged tenant has it: `openclaw.json` carries an
 * `agents` block with defaults and NO list, plus the `meta` stamp every written
 * config ends up with. Each run gets its own `lastTouchedAt` as well as its own
 * directory, so the process-wide lineage registry cannot bridge one run's
 * revision into another's.
 */
async function withBootedGateway(
  run: (params: { root: string; configPath: string }) => Promise<void>,
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agents-create-baseline-"));
  const configPath = path.join(root, "openclaw.json");
  const rootDocument = {
    agents: { defaults: {} },
    logging: { level: "info" },
    meta: { lastTouchedVersion: "0.0.0", lastTouchedAt: new Date().toISOString() },
  };
  await fs.writeFile(configPath, `${JSON.stringify(rootDocument, null, 2)}\n`, "utf-8");
  writeAgentFile(root, richEntry("main", "Mai", root));
  writeAgentFile(root, richEntry("helper", "Helper", root));
  try {
    await withEnvAsync(
      {
        OPENCLAW_AGENT_FILES: "only",
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_DISABLE_CONFIG_CACHE: "1",
        OPENCLAW_STATE_DIR: root,
        OPENCLAW_TEST_FAST: "1",
      },
      async () => {
        clearRuntimeConfigSnapshot();
        clearConfigCache();
        clearConfigSnapshotCache();
        // What a booted gateway holds, and the whole cause: the runtime
        // snapshot is REBUILT from the parsed document rather than handed over
        // by a tracked read, so neither the attached-identity route nor the
        // revision bridge can trace it back to the file. This is the same call
        // the boot path makes (`server.impl.ts`, `gateway-cli/run.ts`), with
        // the same two arguments.
        const bootConfig = JSON.parse(await fs.readFile(configPath, "utf-8")) as OpenClawConfig;
        setRuntimeConfigSnapshot(bootConfig, bootConfig);
        try {
          await run({ root, configPath });
        } finally {
          setRuntimeConfigSnapshotRefreshHandler(null);
          clearRuntimeConfigSnapshot();
          clearConfigCache();
          clearConfigSnapshotCache();
        }
      },
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function callHandler(
  method: "agents.create" | "agents.delete" | "agents.update",
  params: Record<string, unknown>,
) {
  const respond = vi.fn();
  const handler = agentsHandlers[method];
  if (!handler) {
    throw new Error(`${method} handler is unavailable`);
  }
  const promise = handler({
    req: { type: "req", id: crypto.randomUUID(), method },
    params,
    client: null,
    isWebchatConnect: () => false,
    respond,
    context: {} as never,
  });
  return { promise, respond };
}

function readAgentFileBytes(agentId: string): string {
  return fsSync.readFileSync(agentFilePath(agentId), "utf-8");
}

/** Every refusal this handler can produce, whatever its cause. */
function refusals(respond: ReturnType<typeof vi.fn>): string[] {
  return respond.mock.calls
    .filter((call) => call[0] === false)
    .map((call) => String((call[2] as { message?: unknown } | undefined)?.message ?? ""));
}

beforeEach(() => {
  baselineReadHook.afterRead = undefined;
  baselineReadHook.calls = 0;
  baselineReadHook.writeOptions = [];
  setRuntimeConfigSnapshotRefreshHandler(null);
});

describe("agents.create on a booted gateway", () => {
  it("writes the agent instead of refusing with a conflict nothing caused", async () => {
    await withBootedGateway(async ({ root }) => {
      const mainBefore = readAgentFileBytes("main");
      const helperBefore = readAgentFileBytes("helper");

      const { promise, respond } = callHandler("agents.create", {
        name: "Work",
        workspace: path.join(root, "workspace-work"),
      });
      await promise;

      // The surface the operator sees. Named explicitly so the failure at the
      // broken head reads as the defect rather than as "expected true, got
      // false": the message below is the false concurrency claim.
      expect(refusals(respond)).toEqual([]);
      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ ok: true, agentId: "work", name: "Work" }),
        undefined,
      );

      const persisted = JSON.parse(readAgentFileBytes("work")) as {
        agent?: Record<string, unknown>;
      };
      expect(persisted.agent?.id).toBe("work");
      expect(persisted.agent?.name).toBe("Work");
      expect(persisted.agent?.workspace).toBe(path.join(root, "workspace-work"));

      // #663: the candidate covers every file-backed agent, so the stage treats
      // it as authoritative and serialises its entries WHOLE. That is only safe
      // because the roster is composed -- a one-agent roster written whole is
      // exactly how mai's nine-key `main` became a two-key stub. Byte-identity
      // is the assertion that discriminates.
      expect(readAgentFileBytes("main")).toBe(mainBefore);
      expect(readAgentFileBytes("helper")).toBe(helperBefore);
    });
  });

  it("still refuses, and says so, when the baseline is genuinely overtaken", async () => {
    // The false message must not be deleted with the false cause: for a caller
    // that really is overtaken -- twice, because #572 absorbs the first loss by
    // re-deriving -- it is the truth and it must survive the fix.
    await withBootedGateway(async ({ root, configPath }) => {
      const mainBefore = readAgentFileBytes("main");
      let round = 0;
      baselineReadHook.afterRead = () => {
        round += 1;
        fsSync.writeFileSync(
          configPath,
          `${JSON.stringify({ logging: { level: `debug-${round}` } }, null, 2)}\n`,
          "utf-8",
        );
      };

      const { promise, respond } = callHandler("agents.create", {
        name: "Work",
        workspace: path.join(root, "workspace-work"),
      });
      await Promise.resolve(promise).catch(() => undefined);

      // The control on this case: the conflict has to have come FROM a
      // conflict. A build whose `agents.create` reads no baseline never fires
      // this hook, and this case then fails rather than agreeing for the wrong
      // reason.
      expect(baselineReadHook.calls).toBeGreaterThanOrEqual(2);
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "INVALID_REQUEST",
          message: expect.stringMatching(/another process was writing the config/iu),
        }),
      );
      // Nothing was changed, exactly as the message promises.
      expect(fsSync.existsSync(agentFilePath("work"))).toBe(false);
      expect(readAgentFileBytes("main")).toBe(mainBefore);
      expect(fsSync.existsSync(path.join(root, "agents", "work"))).toBe(false);
    });
  });

  it("names itself in the write options so the audit line can attribute it", async () => {
    // The agent-file audit lines #663 added carry `writer=`, and typed RPC write
    // paths were emitting `writer=unlabelled` because the baseline read passed
    // no label. Asserted on the write options rather than on the log text: the
    // line is suppressed under vitest, and the option is what the log reads.
    await withBootedGateway(async ({ root }) => {
      const { promise } = callHandler("agents.create", {
        name: "Work",
        workspace: path.join(root, "workspace-work"),
      });
      await promise;

      const options = baselineReadHook.writeOptions.at(-1);
      expect(options).toBeDefined();
      expect(options).toMatchObject({
        writerLabel: "gateway/agents.create",
        agentFileReviveIds: ["work"],
      });
      expect(options?.expectedConfigSource).toBeTruthy();
    });
  });
});

describe("agents.update on a booted gateway (the #439 control)", () => {
  it("writes on the same fixture the create refuses on", async () => {
    await withBootedGateway(async ({ root }) => {
      const { promise, respond } = callHandler("agents.update", {
        agentId: "helper",
        name: "Helper Renamed",
      });
      await promise;

      expect(refusals(respond)).toEqual([]);
      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ ok: true, agentId: "helper" }),
        undefined,
      );
      const persisted = JSON.parse(readAgentFileBytes("helper")) as {
        agent?: Record<string, unknown>;
      };
      expect(persisted.agent?.name).toBe("Helper Renamed");
      // The rename is the only change: an authoritative roster still carries
      // every other key.
      expect(persisted.agent?.skills).toEqual(["sandbox-admin"]);
      expect(persisted.agent?.workspace).toBe(path.join(root, "workspaces", "helper"));
    });
  });
});

describe("agents.delete on a booted gateway", () => {
  // Found by the #664 census and measured on this fixture before it was fixed:
  // `agents.delete` built its candidate from the same provenance-free snapshot
  // and refused every call with the same false concurrency message, so on a
  // booted gateway the RPC could not delete an agent at all.
  it("removes the agent instead of refusing with a conflict nothing caused", async () => {
    await withBootedGateway(async () => {
      const mainBefore = readAgentFileBytes("main");

      const { promise, respond } = callHandler("agents.delete", { agentId: "helper" });
      await promise;

      expect(refusals(respond)).toEqual([]);
      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ ok: true, agentId: "helper" }),
        undefined,
      );
      expect(fsSync.existsSync(agentFilePath("helper"))).toBe(false);
      // The delete names one id, and only that id: the bystander is the control
      // that a full-roster candidate did not take the whole directory with it.
      expect(readAgentFileBytes("main")).toBe(mainBefore);

      const options = baselineReadHook.writeOptions.at(-1);
      expect(options).toMatchObject({
        writerLabel: "gateway/agents.delete",
        agentFileDeleteIds: ["helper"],
      });
      expect(options?.expectedConfigSource).toBeTruthy();
    });
  });
});
