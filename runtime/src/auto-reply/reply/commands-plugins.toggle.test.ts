import { afterEach, describe, expect, it, vi } from "vitest";

const {
  readConfigFileSnapshotMock,
  readConfigFileSnapshotForWriteMock,
  validateConfigObjectWithPluginsMock,
  writeConfigFileMock,
  buildPluginStatusReportMock,
} = vi.hoisted(() => ({
  readConfigFileSnapshotMock: vi.fn(),
  readConfigFileSnapshotForWriteMock: vi.fn(),
  validateConfigObjectWithPluginsMock: vi.fn(),
  writeConfigFileMock: vi.fn(),
  buildPluginStatusReportMock: vi.fn(),
}));

vi.mock("../../config/config.js", async () => {
  const actual = await vi.importActual<typeof import("../../config/config.js")>("../../config/config.js");
  return {
    ...actual,
    readConfigFileSnapshot: readConfigFileSnapshotMock,
    readConfigFileSnapshotForWrite: readConfigFileSnapshotForWriteMock,
    validateConfigObjectWithPlugins: validateConfigObjectWithPluginsMock,
    writeConfigFile: writeConfigFileMock,
  };
});

vi.mock("../../plugins/status.js", async () => {
  const actual = await vi.importActual<typeof import("../../plugins/status.js")>("../../plugins/status.js");
  return {
    ...actual,
    buildPluginStatusReport: buildPluginStatusReportMock,
  };
});

// The toggle is a `mutateConfigFile` mutation. Here the config it mutates is
// the snapshot the command read, and the write goes to the write mock with the
// mutation's options, so these cases test the command; the transaction under it
// is `mutate.test.ts`'s subject.
vi.mock("../../config/mutate.js", async () => {
  const actual = await vi.importActual<typeof import("../../config/mutate.js")>("../../config/mutate.js");
  return {
    ...actual,
    mutateConfigFile: async (mutator: (config: Record<string, unknown>) => unknown, opts?: unknown) => {
      const snapshot = (await readConfigFileSnapshotMock()) as { resolved?: Record<string, unknown> } | undefined;
      const fresh = structuredClone(snapshot?.resolved ?? {});
      const result = await mutator(fresh);
      if (result === actual.SKIP_WRITE) {
        return result;
      }
      await writeConfigFileMock(fresh, opts);
      return result;
    },
  };
});

/** The options the toggle's mutation names itself with. */
const TEST_WRITE_OPTIONS = expect.objectContaining({ label: "chat/plugins" });

import { handleCommands } from "./commands-core.js";
import { buildCommandTestParams } from "./commands.test-harness.js";

function buildCfg() {
  return {
    plugins: {
      enabled: true,
    },
    commands: {
      text: true,
      plugins: true,
    },
  };
}

describe("handleCommands /plugins toggle", () => {
  afterEach(() => {
    readConfigFileSnapshotMock.mockReset();
    readConfigFileSnapshotForWriteMock.mockReset();
    validateConfigObjectWithPluginsMock.mockReset();
    writeConfigFileMock.mockReset();
    buildPluginStatusReportMock.mockReset();
  });

  it("enables a discovered plugin", async () => {
    const config = buildCfg();
    const snapshot = { valid: true, path: "/tmp/openclaw.json", resolved: config };
    readConfigFileSnapshotMock.mockResolvedValue(snapshot);
    readConfigFileSnapshotForWriteMock.mockResolvedValue({ snapshot, writeOptions: TEST_WRITE_OPTIONS });
    buildPluginStatusReportMock.mockReturnValue({
      workspaceDir: "/tmp/workspace",
      plugins: [
        {
          id: "superpowers",
          name: "superpowers",
          format: "bundle",
          source: "/tmp/workspace/.openclaw/extensions/superpowers",
          origin: "workspace",
          enabled: false,
          status: "disabled",
          toolNames: [],
          hookNames: [],
          channelIds: [],
          providerIds: [],
          speechProviderIds: [],
          mediaUnderstandingProviderIds: [],
          imageGenerationProviderIds: [],
          webSearchProviderIds: [],
          gatewayMethods: [],
          cliCommands: [],
          services: [],
          commands: [],
          httpRoutes: 0,
          hookCount: 0,
          configSchema: false,
        },
      ],
      diagnostics: [],
    });
    validateConfigObjectWithPluginsMock.mockImplementation((next) => ({ ok: true, config: next }));
    writeConfigFileMock.mockResolvedValue(undefined);

    const params = buildCommandTestParams("/plugins enable superpowers", buildCfg());
    params.command.senderIsOwner = true;

    const result = await handleCommands(params);
    expect(result.reply?.text).toContain('Plugin "superpowers" enabled');
    expect(writeConfigFileMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        plugins: expect.objectContaining({
          entries: expect.objectContaining({
            superpowers: expect.objectContaining({ enabled: true }),
          }),
        }),
      }),
      TEST_WRITE_OPTIONS,
    );
  });

  it("disables a discovered plugin", async () => {
    const config = buildCfg();
    const snapshot = { valid: true, path: "/tmp/openclaw.json", resolved: config };
    readConfigFileSnapshotMock.mockResolvedValue(snapshot);
    readConfigFileSnapshotForWriteMock.mockResolvedValue({ snapshot, writeOptions: TEST_WRITE_OPTIONS });
    buildPluginStatusReportMock.mockReturnValue({
      workspaceDir: "/tmp/workspace",
      plugins: [
        {
          id: "superpowers",
          name: "superpowers",
          format: "bundle",
          source: "/tmp/workspace/.openclaw/extensions/superpowers",
          origin: "workspace",
          enabled: true,
          status: "loaded",
          toolNames: [],
          hookNames: [],
          channelIds: [],
          providerIds: [],
          speechProviderIds: [],
          mediaUnderstandingProviderIds: [],
          imageGenerationProviderIds: [],
          webSearchProviderIds: [],
          gatewayMethods: [],
          cliCommands: [],
          services: [],
          commands: [],
          httpRoutes: 0,
          hookCount: 0,
          configSchema: false,
        },
      ],
      diagnostics: [],
    });
    validateConfigObjectWithPluginsMock.mockImplementation((next) => ({ ok: true, config: next }));
    writeConfigFileMock.mockResolvedValue(undefined);

    const params = buildCommandTestParams("/plugins disable superpowers", buildCfg());
    params.command.senderIsOwner = true;

    const result = await handleCommands(params);
    expect(result.reply?.text).toContain('Plugin "superpowers" disabled');
    expect(writeConfigFileMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        plugins: expect.objectContaining({
          entries: expect.objectContaining({
            superpowers: expect.objectContaining({ enabled: false }),
          }),
        }),
      }),
      TEST_WRITE_OPTIONS,
    );
  });
});
