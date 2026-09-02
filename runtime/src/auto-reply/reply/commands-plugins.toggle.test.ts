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
  const actual =
    await vi.importActual<typeof import("../../config/config.js")>("../../config/config.js");
  return {
    ...actual,
    readConfigFileSnapshot: readConfigFileSnapshotMock,
    readConfigFileSnapshotForWrite: readConfigFileSnapshotForWriteMock,
    validateConfigObjectWithPlugins: validateConfigObjectWithPluginsMock,
    writeConfigFile: writeConfigFileMock,
  };
});

vi.mock("../../plugins/status.js", async () => {
  const actual =
    await vi.importActual<typeof import("../../plugins/status.js")>("../../plugins/status.js");
  return {
    ...actual,
    buildPluginStatusReport: buildPluginStatusReportMock,
  };
});

/** Stands in for the baseline `readConfigFileSnapshotForWrite` returns; the
 * toggle must hand it back to the writer or the write is refused (#439). */
const TEST_WRITE_OPTIONS = { expectedConfigPath: "/tmp/openclaw.json" };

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
