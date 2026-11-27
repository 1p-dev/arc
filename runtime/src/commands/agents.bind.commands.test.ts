import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_FILE_SCHEMA_VERSION } from "../config/agent-files.js";
import { baseConfigSnapshot, createTestRuntime } from "./test-runtime-config-helpers.js";

const readConfigFileSnapshotMock = vi.hoisted(() => vi.fn());
const writeConfigFileMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  readConfigFileSnapshot: readConfigFileSnapshotMock,
  writeConfigFile: writeConfigFileMock,
}));

vi.mock("../config/mutate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/mutate.js")>();
  return {
    ...actual,
    mutateConfigFile: async (mutator: (config: Record<string, unknown>) => unknown) => {
      const snapshot = (await readConfigFileSnapshotMock()) as { config?: Record<string, unknown> } | undefined;
      const fresh = structuredClone(snapshot?.config ?? {});
      const result = await mutator(fresh);
      if (result === actual.SKIP_WRITE) {
        return result;
      }
      await writeConfigFileMock(fresh);
      return result;
    },
  };
});

vi.mock("../channels/plugins/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../channels/plugins/index.js")>();
  return {
    ...actual,
    getChannelPlugin: (channel: string) => {
      if (channel === "matrix") {
        return {
          id: "matrix",
          setup: {
            resolveBindingAccountId: ({ agentId }: { agentId: string }) => agentId.toLowerCase(),
          },
        };
      }
      return actual.getChannelPlugin(channel);
    },
    normalizeChannelId: (channel: string) => {
      if (channel.trim().toLowerCase() === "matrix") {
        return "matrix";
      }
      return actual.normalizeChannelId(channel);
    },
  };
});

import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { agentsBindCommand, agentsBindingsCommand, agentsListCommand, agentsUnbindCommand } from "./agents.js";

const runtime = createTestRuntime();

describe("agents bind/unbind commands", () => {
  beforeEach(() => {
    readConfigFileSnapshotMock.mockClear();
    writeConfigFileMock.mockClear();
    runtime.log.mockClear();
    runtime.error.mockClear();
    runtime.exit.mockClear();
  });

  it("lists all bindings by default", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({
      ...baseConfigSnapshot,
      config: {
        bindings: [
          { agentId: "main", match: { channel: "matrix" } },
          { agentId: "ops", match: { channel: "telegram", accountId: "work" } },
        ],
      },
    });

    await agentsBindingsCommand({}, runtime);

    expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("main <- matrix"));
    expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("ops <- telegram accountId=work"));
  });

  it("binds routes to default agent when --agent is omitted", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({
      ...baseConfigSnapshot,
      config: {},
    });

    await agentsBindCommand({ bind: ["telegram"] }, runtime);

    expect(writeConfigFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        bindings: [
          {
            type: "route",
            agentId: "main",
            // The CLI writes the Project explicitly rather than leaving it to
            // the inbound fallback, so a route always states where its chats go.
            projectId: DEFAULT_PROJECT_ID,
            match: { channel: "telegram" },
          },
        ],
      }),
    );
    expect(runtime.exit).not.toHaveBeenCalled();
  });

  it("defaults matrix accountId to the target agent id when omitted", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({
      ...baseConfigSnapshot,
      config: {},
    });

    await agentsBindCommand({ agent: "main", bind: ["matrix"] }, runtime);

    expect(writeConfigFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        bindings: [
          {
            type: "route",
            agentId: "main",
            projectId: DEFAULT_PROJECT_ID,
            match: { channel: "matrix", accountId: "main" },
          },
        ],
      }),
    );
    expect(runtime.exit).not.toHaveBeenCalled();
  });

  it("refuses to bind a channel to the reserved Engram agent", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({
      ...baseConfigSnapshot,
      config: { agents: { list: [{ id: "engram", workspace: "/tmp/engram" }] } },
    });

    await agentsBindCommand({ agent: "engram", bind: ["telegram"] }, runtime);

    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("reserved system agent"));
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  });

  it("upgrades existing channel-only binding when accountId is later provided", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({
      ...baseConfigSnapshot,
      config: {
        bindings: [{ agentId: "main", match: { channel: "telegram" } }],
      },
    });

    await agentsBindCommand({ bind: ["telegram:work"] }, runtime);

    expect(writeConfigFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "work" } }],
      }),
    );
    expect(runtime.log).toHaveBeenCalledWith("Updated bindings:");
    expect(runtime.exit).not.toHaveBeenCalled();
  });

  it("unbinds all routes for an agent", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({
      ...baseConfigSnapshot,
      config: {
        agents: { list: [{ id: "ops", workspace: "/tmp/ops" }] },
        bindings: [
          { agentId: "main", match: { channel: "matrix" } },
          { agentId: "ops", match: { channel: "telegram", accountId: "work" } },
        ],
      },
    });

    await agentsUnbindCommand({ agent: "ops", all: true }, runtime);

    expect(writeConfigFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        bindings: [{ agentId: "main", match: { channel: "matrix" } }],
      }),
    );
    expect(runtime.exit).not.toHaveBeenCalled();
  });

  it("reports ownership conflicts during unbind and exits 1", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({
      ...baseConfigSnapshot,
      config: {
        agents: { list: [{ id: "ops", workspace: "/tmp/ops" }] },
        bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "ops" } }],
      },
    });

    await agentsUnbindCommand({ agent: "ops", bind: ["telegram:ops"] }, runtime);

    expect(writeConfigFileMock).not.toHaveBeenCalled();
    expect(runtime.error).toHaveBeenCalledWith("Bindings are owned by another agent:");
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });

  it("keeps role-based bindings when removing channel-level discord binding", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({
      ...baseConfigSnapshot,
      config: {
        bindings: [
          {
            agentId: "main",
            match: {
              channel: "discord",
              accountId: "guild-a",
              roles: ["111", "222"],
            },
          },
          {
            agentId: "main",
            match: {
              channel: "discord",
              accountId: "guild-a",
            },
          },
        ],
      },
    });

    await agentsUnbindCommand({ bind: ["discord:guild-a"] }, runtime);

    expect(writeConfigFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        bindings: [
          {
            agentId: "main",
            match: {
              channel: "discord",
              accountId: "guild-a",
              roles: ["111", "222"],
            },
          },
        ],
      }),
    );
    expect(runtime.exit).not.toHaveBeenCalled();
  });
});

// On mai the config file has no agents.list: every agent but the default lives in
// its own registration file (<state>/agents/<id>/agent.json, files-only mode),
// which is how the runtime lists them. The CLI read the file alone, so `bind`
// and `bindings --agent` answered "not found" for agents the runtime listed and
// `agents list` showed only main.
describe("agents commands find agents the way the runtime does", () => {
  let stateDir = "";

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-bind-files-"));
    vi.stubEnv("PLAYER_ONE_AGENT_FILES", "only");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    // The runtime registers main in a file too.
    for (const agent of [
      { id: "main", default: true },
      { id: "zz-files", name: "ZZ Files" },
    ]) {
      const dir = path.join(stateDir, "agents", agent.id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "agent.json"),
        `${JSON.stringify({ schemaVersion: AGENT_FILE_SCHEMA_VERSION, agent })}\n`,
      );
    }
    readConfigFileSnapshotMock.mockResolvedValue({ ...baseConfigSnapshot, config: {} });
    writeConfigFileMock.mockClear();
    runtime.log.mockClear();
    runtime.error.mockClear();
    runtime.exit.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("binds a route to an agent that lives only in its registration file", async () => {
    await agentsBindCommand({ agent: "zz-files", bind: ["telegram"] }, runtime);

    expect(runtime.error).not.toHaveBeenCalled();
    expect(runtime.exit).not.toHaveBeenCalled();
    expect(writeConfigFileMock).toHaveBeenCalledTimes(1);
    const written = writeConfigFileMock.mock.calls[0]?.[0] as { bindings?: unknown[]; agents?: unknown };
    expect(written.bindings).toEqual([
      expect.objectContaining({ agentId: "zz-files", match: { channel: "telegram" } }),
    ]);
    // The write is the config the command read: the composed view never reaches disk.
    expect(written.agents).toBeUndefined();
  });

  it("lists that agent and its bindings", async () => {
    await agentsBindingsCommand({ agent: "zz-files" }, runtime);
    expect(runtime.error).not.toHaveBeenCalled();
    expect(runtime.log).toHaveBeenCalledWith('No routing bindings for agent "zz-files".');

    await agentsListCommand({ json: true }, runtime);
    const listed = JSON.parse(String(runtime.log.mock.calls.at(-1)?.[0])) as Array<{ id: string }>;
    expect(listed.map((agent) => agent.id).toSorted()).toEqual(["main", "zz-files"]);
  });

  it("still answers not found for an agent nobody registered", async () => {
    await agentsBindCommand({ agent: "zz-nobody", bind: ["telegram"] }, runtime);
    expect(runtime.error).toHaveBeenCalledWith('Agent "zz-nobody" not found.');
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  });
});
