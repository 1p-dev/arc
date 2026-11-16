import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { baseConfigSnapshot, createTestRuntime } from "./test-runtime-config-helpers.js";

const readConfigFileSnapshotMock = vi.hoisted(() => vi.fn());
const writeConfigFileMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

const wizardMocks = vi.hoisted(() => ({
  createClackPrompter: vi.fn(),
}));

const transactionMocks = vi.hoisted(() => ({
  clearAgentDeletionTombstone: vi.fn(),
  ensureWorkspaceAndSessions: vi.fn(async () => {}),
  setupChannels: vi.fn(async (config: unknown) => config),
  warnIfModelConfigLooksOff: vi.fn(async () => {}),
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  readConfigFileSnapshot: readConfigFileSnapshotMock,
  writeConfigFile: writeConfigFileMock,
}));

vi.mock("../wizard/clack-prompter.js", () => ({
  createClackPrompter: wizardMocks.createClackPrompter,
}));

vi.mock("../config/agent-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/agent-files.js")>()),
  clearAgentDeletionTombstone: transactionMocks.clearAgentDeletionTombstone,
}));

vi.mock("./onboard-helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./onboard-helpers.js")>()),
  ensureWorkspaceAndSessions: transactionMocks.ensureWorkspaceAndSessions,
}));

vi.mock("./onboard-channels.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./onboard-channels.js")>()),
  setupChannels: transactionMocks.setupChannels,
}));

vi.mock("./auth-choice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-choice.js")>()),
  warnIfModelConfigLooksOff: transactionMocks.warnIfModelConfigLooksOff,
}));

import { readAgentProfileRow, recordChosenAgentProfile } from "../agents/agent-profiles/store.js";
import { pluginStateFilePath } from "../agents/agent-record/plugin-state-file.js";
import { getAgentTitle, loadAgentTitleCache, setAgentTitle } from "../agents/registry/title.js";
import {
  getAgentToolConfig,
  loadToolConfigCache,
  setAgentToolConfig,
} from "../agents/tools/registry/agent-tool-config.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { WizardCancelledError } from "../wizard/prompts.js";
import { agentsAddCommand, agentsDeleteCommand } from "./agents.js";

const runtime = createTestRuntime();
// A delete that gets past its refusals must not reach a gateway running on this
// machine: one is "there, and not answering", so the command stops and deletes nothing.
const NO_GATEWAY = {
  askGateway: async () => {
    throw new Error("no gateway in this test");
  },
  gatewayListener: async () => ({ at: "nowhere", listens: true }),
};

describe("agents add command", () => {
  beforeEach(() => {
    readConfigFileSnapshotMock.mockClear();
    writeConfigFileMock.mockClear();
    wizardMocks.createClackPrompter.mockClear();
    transactionMocks.clearAgentDeletionTombstone.mockClear();
    transactionMocks.ensureWorkspaceAndSessions.mockClear();
    transactionMocks.setupChannels.mockClear();
    transactionMocks.setupChannels.mockImplementation(async (config: unknown) => config);
    transactionMocks.warnIfModelConfigLooksOff.mockClear();
    runtime.log.mockClear();
    runtime.error.mockClear();
    runtime.exit.mockClear();
  });

  it("requires --workspace when flags are present", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({ ...baseConfigSnapshot });

    await agentsAddCommand({ name: "Work" }, runtime, { hasFlags: true });

    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("--workspace"));
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  });

  it("requires --workspace in non-interactive mode", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({ ...baseConfigSnapshot });

    await agentsAddCommand({ name: "Work", nonInteractive: true }, runtime, {
      hasFlags: false,
    });

    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("--workspace"));
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  });

  it("refuses to create or update the reserved Engram agent", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({ ...baseConfigSnapshot });

    await agentsAddCommand({ name: "Engram", workspace: "/tmp/replacement-engram", nonInteractive: true }, runtime);

    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining('"engram" is reserved'));
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  });

  it("refuses to delete the reserved Engram agent", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({
      ...baseConfigSnapshot,
      config: { agents: { list: [{ id: "engram", workspace: "/tmp/engram" }] } },
    });

    await agentsDeleteCommand({ id: "engram", force: true }, runtime, NO_GATEWAY);

    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("'engram' is a system agent"));
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  });

  it("refuses to delete a system agent, spelled the way it is registered or not", async () => {
    for (const [asked, id] of [
      ["passthrough", "passthrough"],
      ["coordinator", "coordinator"],
      ["flowdown-compiler", "flowdown-compiler"],
      ["Coordinator", "coordinator"],
    ] as const) {
      runtime.error.mockClear();
      runtime.exit.mockClear();
      readConfigFileSnapshotMock.mockResolvedValue({
        ...baseConfigSnapshot,
        config: { agents: { list: [{ id, workspace: `/tmp/${id}` }] } },
      });

      await agentsDeleteCommand({ id: asked, force: true }, runtime, NO_GATEWAY);

      expect(runtime.error, asked).toHaveBeenCalledWith(expect.stringContaining(`'${id}' is a system agent`));
      expect(runtime.exit, asked).toHaveBeenCalledWith(1);
    }
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  });

  it("exits with code 1 when the interactive wizard is cancelled", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({ ...baseConfigSnapshot });
    wizardMocks.createClackPrompter.mockReturnValue({
      intro: vi.fn().mockRejectedValue(new WizardCancelledError()),
      text: vi.fn(),
      confirm: vi.fn(),
      note: vi.fn(),
      outro: vi.fn(),
    });

    await agentsAddCommand({}, runtime);

    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  });

  it("threads explicit revive intent for a non-interactive add", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({ ...baseConfigSnapshot, config: {} });

    await agentsAddCommand({ name: "Work", workspace: "/tmp/work", nonInteractive: true }, runtime);

    expect(writeConfigFileMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ agentFileReviveIds: ["work"] }),
    );
    expect(transactionMocks.clearAgentDeletionTombstone).not.toHaveBeenCalled();
  });

  it("threads explicit revive intent for an interactive add", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({ ...baseConfigSnapshot, config: {} });
    const prompter = {
      intro: vi.fn(async () => {}),
      text: vi.fn(async () => "/tmp/work"),
      confirm: vi.fn(async () => false),
      note: vi.fn(async () => {}),
      select: vi.fn(),
      outro: vi.fn(async () => {}),
    };
    wizardMocks.createClackPrompter.mockReturnValue(prompter);

    await agentsAddCommand({ name: "Work" }, runtime);

    expect(writeConfigFileMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ agentFileReviveIds: ["work"] }),
    );
    expect(transactionMocks.clearAgentDeletionTombstone).not.toHaveBeenCalled();
    expect(prompter.outro).toHaveBeenCalledWith('Agent "work" ready.');
  });

  it("keeps what is stored about an agent the wizard updates, and settles one it adds: none of a predecessor's, and its row at once", async () => {
    closePlayerOneDb();
    fs.mkdirSync(path.dirname(pluginStateFilePath()), { recursive: true });
    fs.rmSync(pluginStateFilePath(), { force: true });
    loadToolConfigCache();
    loadAgentTitleCache();
    try {
      const wizard = () => {
        const prompter = {
          intro: vi.fn(async () => {}),
          text: vi.fn(async () => "/tmp/work"),
          // Yes to "already exists. Update it?", no to every other question.
          confirm: vi.fn(async ({ message }: { message: string }) => message.includes("Update it?")),
          note: vi.fn(async () => {}),
          select: vi.fn(),
          outro: vi.fn(async () => {}),
        };
        wizardMocks.createClackPrompter.mockReturnValue(prompter);
        return prompter;
      };

      await recordChosenAgentProfile({ agentId: "work", profile: "coordinator" });
      await setAgentToolConfig("work", { group: "coordinator", deny: ["exec"] });
      await setAgentTitle("work", "Lead");
      readConfigFileSnapshotMock.mockResolvedValue({
        ...baseConfigSnapshot,
        config: { agents: { list: [{ id: "work", workspace: "/tmp/work" }] } },
      });
      const updating = wizard();
      await agentsAddCommand({ name: "Work" }, runtime);

      expect(updating.confirm).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("Update it?") }),
      );
      expect(writeConfigFileMock).toHaveBeenCalledTimes(1);
      expect(readAgentProfileRow("work")).toMatchObject({ profile: "coordinator", provenance: "chosen" });
      expect(getAgentToolConfig("work")).toMatchObject({ group: "coordinator", deny: ["exec"] });
      expect(getAgentTitle("work")).toBe("Lead");

      // The same id with no agent registered under it: the row, the override
      // and the title were a predecessor's. The new agent has none of them,
      // and its own row before any restart: the guess, which decides nothing.
      readConfigFileSnapshotMock.mockResolvedValue({ ...baseConfigSnapshot, config: {} });
      wizard();
      await agentsAddCommand({ name: "Work" }, runtime);

      expect(writeConfigFileMock).toHaveBeenCalledTimes(2);
      expect(readAgentProfileRow("work")).toMatchObject({ profile: "worker", provenance: "guessed" });
      expect(getAgentToolConfig("work")).toBeNull();
      expect(getAgentTitle("work")).toBeNull();
      // And on disk, which is what the gateway beside this command reads.
      const stored = JSON.parse(fs.readFileSync(pluginStateFilePath(), "utf8")) as Record<string, object>;
      expect(Object.keys(stored.toolConfig ?? {})).toEqual([]);
      expect(Object.keys(stored.agentTitle ?? {})).toEqual([]);
    } finally {
      closePlayerOneDb();
      fs.rmSync(pluginStateFilePath(), { force: true });
      loadToolConfigCache();
      loadAgentTitleCache();
    }
  });
});
