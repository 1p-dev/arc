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

import { WizardCancelledError } from "../wizard/prompts.js";
import { agentsAddCommand, agentsDeleteCommand } from "./agents.js";

const runtime = createTestRuntime();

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

    await agentsAddCommand(
      { name: "Engram", workspace: "/tmp/replacement-engram", nonInteractive: true },
      runtime,
    );

    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining('"engram" is reserved'));
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  });

  it("refuses to delete the reserved Engram agent", async () => {
    readConfigFileSnapshotMock.mockResolvedValue({
      ...baseConfigSnapshot,
      config: { agents: { list: [{ id: "engram", workspace: "/tmp/engram" }] } },
    });

    await agentsDeleteCommand({ id: "engram", force: true }, runtime);

    expect(runtime.error).toHaveBeenCalledWith('"engram" cannot be deleted.');
    expect(runtime.exit).toHaveBeenCalledWith(1);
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
});
