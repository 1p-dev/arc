import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AGENT_FILE_SCHEMA_VERSION } from "../config/agent-files.js";
import { clearConfigCache, clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import { clearConfigSnapshotCache, setRuntimeConfigSnapshotRefreshHandler } from "../config/io.js";
import type { PlayerOneConfig } from "../config/types.js";
// The fixture that reproduces the #664 class: a config writer running inside a
// BOOTED gateway, where `loadConfig()` returns the runtime snapshot rather than
// a tracked disk read.
//
// The snapshot is rebuilt during boot from the parsed document, so it carries
// neither the enumerable source symbol nor a revision the lineage registry can
// bridge. Every candidate spread out of it is therefore untraceable, and
// `writeConfigFile` refuses it with
//
//   ConfigWriteConflictError: Config write candidate has no source baseline;
//   reload the config and retry.
//
// The same call site on the CLI reads from disk, gets a stamped object, and
// works -- which is why the class is runtime-only and why the CLI-facing suites
// never saw it. A suite that wants to see it must install the runtime snapshot
// the way boot does, which is what `withBootedGateway` is for.
//
// It lives here rather than in one suite because three separate handlers
// (`agents.*`, `skills.update`, the browser profiles service) need the identical
// arrangement, and a fixture this subtle drifts the moment it is copied: the
// files-only layout, the per-run `lastTouchedAt` and the two-argument
// `setRuntimeConfigSnapshot` are each load-bearing.
import { textFromUnknown } from "../shared/unknown-text.js";
import { withEnvAsync } from "./env.js";

/** The nine-key registration mai's `main` carried, in its exact shape. */
export function bootedGatewayAgentEntry(id: string, name: string, stateDir: string): Record<string, unknown> {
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

export function writeBootedGatewayAgentFile(root: string, agent: Record<string, unknown>): void {
  const dir = path.join(root, "agents", String(agent.id));
  fsSync.mkdirSync(dir, { recursive: true });
  fsSync.writeFileSync(
    path.join(dir, "agent.json"),
    `${JSON.stringify({ schemaVersion: AGENT_FILE_SCHEMA_VERSION, agent }, null, 2)}\n`,
    "utf-8",
  );
}

export type BootedGatewayFixture = {
  /** The state dir, the config home and the workspace root for this run. */
  root: string;
  /** `<root>/1p.json`, the live config file. */
  configPath: string;
};

/**
 * A files-only install as a converged tenant has it: `1p.json` carries an
 * `agents` block with defaults and NO list, plus the `meta` stamp every written
 * config ends up with. Each run gets its own `lastTouchedAt` as well as its own
 * directory, so the process-wide lineage registry cannot bridge one run's
 * revision into another's.
 */
export async function withBootedGateway(
  run: (params: BootedGatewayFixture) => Promise<void>,
  options: {
    agents?: Array<{ id: string; name: string }>;
    rootDocument?: Record<string, unknown>;
  } = {},
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "booted-gateway-config-"));
  const configPath = path.join(root, "1p.json");
  const rootDocument = {
    agents: { defaults: {} },
    logging: { level: "info" },
    ...options.rootDocument,
    meta: { lastTouchedVersion: "0.0.0", lastTouchedAt: new Date().toISOString() },
  };
  await fs.writeFile(configPath, `${JSON.stringify(rootDocument, null, 2)}\n`, "utf-8");
  for (const agent of options.agents ?? [
    { id: "main", name: "Mai" },
    { id: "helper", name: "Helper" },
  ]) {
    writeBootedGatewayAgentFile(root, bootedGatewayAgentEntry(agent.id, agent.name, root));
  }
  try {
    await withEnvAsync(
      {
        PLAYER_ONE_AGENT_FILES: "only",
        PLAYER_ONE_CONFIG_PATH: configPath,
        PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
        PLAYER_ONE_STATE_DIR: root,
        PLAYER_ONE_TEST_FAST: "1",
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
        const bootConfig = JSON.parse(await fs.readFile(configPath, "utf-8")) as PlayerOneConfig;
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

/** Every refusal a runtime handler produced, whatever its cause. */
export function respondRefusals(respond: { mock: { calls: unknown[][] } }): string[] {
  return respond.mock.calls
    .filter((call) => call[0] === false)
    .map((call) => textFromUnknown((call[2] as { message?: unknown } | undefined)?.message ?? ""));
}
