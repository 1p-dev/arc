import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// The seam alias `registeredAgentIdsFromConfig` was trimmed with chunk 23's
// boot move; the projection it pinned is the runtime's own `listAgentIds`,
// held to the same cases (the boot hydration calls it directly now).
import { listAgentIds } from "../agents/agent-scope.js";
const registeredAgentIdsFromConfig = (config: Record<string, unknown>): string[] => listAgentIds(config as never);
import { resolveConfigHome } from "../canon/config-path.js";
import { composeAgentsListFromFiles, readAgentEntryFile } from "./agent-files.js";

// readAgentEntryFile is the tools-phase hook's source for a jailed agent's
// persisted allowlist. The hook ctx carries NO config (runtime's
// earlyHookCtx has no config field), so this direct per-agent file read is
// the only path that resolves file-backed agents there -- if it breaks,
// jailed agents silently fall back to the kernel floor and lose their
// persisted extras (sandbox_search, sandbox_skills_load, ...).

let dir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-entry-file-"));
  for (const k of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) {
    savedEnv[k] = process.env[k];
  }
  process.env.PLAYER_ONE_STATE_DIR = dir;
  delete process.env.PLAYER_ONE_CONFIG_PATH;
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeAgentFile(id: string, agent: Record<string, unknown> | null): void {
  const agentDir = path.join(dir, "agents", id);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "agent.json"),
    agent === null ? "{not json" : JSON.stringify({ schemaVersion: 1, agent }),
  );
}

describe("readAgentEntryFile", () => {
  it("returns the inner agent entry with its sandbox tools intact", () => {
    writeAgentFile("test", {
      id: "test",
      name: "Test",
      tools: {
        sandbox: {
          tools: {
            allow: ["read", "save_memory", "sandbox_search", "sandbox_skills_load"],
            deny: ["serve_file"],
          },
        },
      },
      sandbox: { mode: "all" },
    });
    const entry = readAgentEntryFile("test");
    expect(entry?.id).toBe("test");
    expect(entry?.tools?.sandbox?.tools?.allow).toEqual([
      "read",
      "save_memory",
      "sandbox_search",
      "sandbox_skills_load",
    ]);
    expect(entry?.tools?.sandbox?.tools?.deny).toEqual(["serve_file"]);
  });

  it("returns undefined for a missing agent, empty id, or unparseable file", () => {
    expect(readAgentEntryFile("nope")).toBeUndefined();
    expect(readAgentEntryFile("")).toBeUndefined();
    writeAgentFile("broken", null);
    expect(readAgentEntryFile("broken")).toBeUndefined();
  });

  it("returns undefined when the wrapper has no valid agent id", () => {
    writeAgentFile("anon", { name: "No Id" });
    expect(readAgentEntryFile("anon")).toBeUndefined();
  });

  it("rejects a mismatched directory identity or invalid agent schema", () => {
    writeAgentFile("scout", { id: "researcher" });
    writeAgentFile("sc-out", { id: "sc out" });
    writeAgentFile("Scout", { id: "Scout" });
    writeAgentFile("invalid", { id: "invalid", unsupported: true });

    expect(readAgentEntryFile("scout")).toBeUndefined();
    expect(readAgentEntryFile("sc-out")).toBeUndefined();
    expect(readAgentEntryFile("Scout")).toBeUndefined();
    expect(readAgentEntryFile("invalid")).toBeUndefined();
  });
});

describe("registeredAgentIdsFromConfig", () => {
  it("matches the gateway's canonical legacy registration projection", () => {
    expect(
      registeredAgentIdsFromConfig({
        agents: { list: [{ id: "Scout" }, { id: "sc out" }, { id: "researcher" }] },
      }),
    ).toEqual(["researcher"]);
  });

  it("keeps bootstrap main only for an absent or originally empty roster", () => {
    expect(registeredAgentIdsFromConfig({})).toEqual(["main"]);
    expect(registeredAgentIdsFromConfig({ agents: { list: [] } })).toEqual(["main"]);
    expect(
      registeredAgentIdsFromConfig({
        agents: { list: [{ id: "Scout" }, { id: "sc out" }] },
      }),
    ).toEqual([]);
  });
});

describe("an agent file an older build wrote", () => {
  it("reads its workspace and agentDir under this build's config home", () => {
    const configHome = resolveConfigHome();
    const old = path.join(path.dirname(configHome), ".openclaw");
    writeAgentFile("main", {
      id: "main",
      workspace: path.join(old, "workspaces", "main"),
      agentDir: path.join(old, "agents", "main"),
    });

    const entry = readAgentEntryFile("main");
    expect(entry?.workspace).toBe(path.join(configHome, "workspaces", "main"));
    expect(entry?.agentDir).toBe(path.join(configHome, "agents", "main"));

    const composed = composeAgentsListFromFiles({}, { env: { ...process.env, PLAYER_ONE_AGENT_FILES: "only" } });
    expect(composed.agents?.list?.[0]?.workspace).toBe(path.join(configHome, "workspaces", "main"));
    // Nothing is rewritten on disk; the next save of the agent writes the new path.
    expect(fs.readFileSync(path.join(dir, "agents", "main", "agent.json"), "utf-8")).toContain(".openclaw");
  });
});
