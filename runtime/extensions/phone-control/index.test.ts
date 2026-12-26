import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTestPluginApi } from "../../test/helpers/extensions/plugin-api.js";
import registerPhoneControl from "./index.js";
import type { PlayerOnePluginApi, PlayerOnePluginCommandDefinition, PluginCommandContext } from "./runtime-api.js";

function createApi(params: {
  stateDir: string;
  getConfig: () => Record<string, unknown>;
  writeConfig: (next: Record<string, unknown>) => Promise<void>;
  registerCommand: (command: PlayerOnePluginCommandDefinition) => void;
}): PlayerOnePluginApi {
  return createTestPluginApi({
    id: "phone-control",
    name: "phone-control",
    source: "test",
    config: {},
    pluginConfig: {},
    runtime: {
      state: {
        resolveStateDir: () => params.stateDir,
      },
      config: {
        loadConfig: () => params.getConfig(),
        writeConfigFile: (next: Record<string, unknown>) => params.writeConfig(next),
      },
    } as PlayerOnePluginApi["runtime"],
    registerCommand: params.registerCommand,
  }) as PlayerOnePluginApi;
}

function createCommandContext(args: string): PluginCommandContext {
  return {
    channel: "test",
    isAuthorizedSender: true,
    commandBody: `/phone ${args}`,
    args,
    config: {},
    requestConversationBinding: async () => ({
      status: "error",
      message: "unsupported",
    }),
    detachConversationBinding: async () => ({ removed: false }),
    getCurrentConversationBinding: async () => null,
  };
}

describe("phone-control plugin", () => {
  it("arms sms.send as part of the writes group", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-phone-control-test-"));
    try {
      let config: Record<string, unknown> = {
        gateway: {
          nodes: {
            allowCommands: [],
            denyCommands: ["calendar.add", "contacts.add", "reminders.add", "sms.send"],
          },
        },
      };
      const writeConfigFile = vi.fn(async (next: Record<string, unknown>) => {
        config = next;
      });

      let command: PlayerOnePluginCommandDefinition | undefined;
      registerPhoneControl.register(
        createApi({
          stateDir,
          getConfig: () => config,
          writeConfig: writeConfigFile,
          registerCommand: (nextCommand) => {
            command = nextCommand;
          },
        }),
      );

      if (!command) {
        throw new Error("phone-control plugin did not register its command");
      }
      expect(command.name).toBe("phone");

      const res = await command.handler(createCommandContext("arm writes 30s"));
      const text = String(res?.text ?? "");
      const nodes = (config.gateway as { nodes?: { allowCommands?: string[]; denyCommands?: string[] } }).nodes;
      if (!nodes) {
        throw new Error("phone-control command did not persist gateway node config");
      }

      expect(writeConfigFile).toHaveBeenCalledTimes(1);
      expect(nodes.allowCommands).toEqual(["calendar.add", "contacts.add", "reminders.add", "sms.send"]);
      expect(nodes.denyCommands).toEqual([]);
      expect(text).toContain("sms.send");
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("blocks internal operator.write callers from mutating phone control", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-phone-control-test-"));
    try {
      let config: Record<string, unknown> = {
        gateway: {
          nodes: {
            allowCommands: [],
            denyCommands: ["calendar.add", "contacts.add", "reminders.add", "sms.send"],
          },
        },
      };
      const writeConfigFile = vi.fn(async (next: Record<string, unknown>) => {
        config = next;
      });

      let command: PlayerOnePluginCommandDefinition | undefined;
      registerPhoneControl.register(
        createApi({
          stateDir,
          getConfig: () => config,
          writeConfig: writeConfigFile,
          registerCommand: (nextCommand) => {
            command = nextCommand;
          },
        }),
      );

      if (!command) {
        throw new Error("phone-control plugin did not register its command");
      }

      const res = await command.handler({
        ...createCommandContext("arm writes 30s"),
        channel: "webchat",
        gatewayClientScopes: ["operator.write"],
      });

      expect(String(res?.text ?? "")).toContain("requires operator.admin");
      expect(writeConfigFile).not.toHaveBeenCalled();
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("allows internal operator.admin callers to mutate phone control", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-phone-control-test-"));
    try {
      let config: Record<string, unknown> = {
        gateway: {
          nodes: {
            allowCommands: [],
            denyCommands: ["calendar.add", "contacts.add", "reminders.add", "sms.send"],
          },
        },
      };
      const writeConfigFile = vi.fn(async (next: Record<string, unknown>) => {
        config = next;
      });

      let command: PlayerOnePluginCommandDefinition | undefined;
      registerPhoneControl.register(
        createApi({
          stateDir,
          getConfig: () => config,
          writeConfig: writeConfigFile,
          registerCommand: (nextCommand) => {
            command = nextCommand;
          },
        }),
      );

      if (!command) {
        throw new Error("phone-control plugin did not register its command");
      }

      const res = await command.handler({
        ...createCommandContext("arm writes 30s"),
        channel: "webchat",
        gatewayClientScopes: ["operator.admin"],
      });

      expect(String(res?.text ?? "")).toContain("sms.send");
      expect(writeConfigFile).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("caps phone unlock duration at 24h and rejects invalid or longer durations", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-phone-control-test-"));
    try {
      let config: Record<string, unknown> = {
        gateway: {
          nodes: {
            allowCommands: [],
            denyCommands: ["camera.snap", "camera.clip"],
          },
        },
      };
      const writeConfigFile = vi.fn(async (next: Record<string, unknown>) => {
        config = next;
      });

      let command: PlayerOnePluginCommandDefinition | undefined;
      registerPhoneControl.register(
        createApi({
          stateDir,
          getConfig: () => config,
          writeConfig: writeConfigFile,
          registerCommand: (nextCommand) => {
            command = nextCommand;
          },
        }),
      );
      if (!command) {
        throw new Error("phone-control plugin did not register its command");
      }

      const tooLong = await command.handler(createCommandContext("arm camera 25h"));
      expect(String(tooLong?.text ?? "")).toContain("Maximum phone unlock duration is 24h");
      expect(writeConfigFile).not.toHaveBeenCalled();

      const invalid = await command.handler(createCommandContext("arm camera forever"));
      expect(String(invalid?.text ?? "")).toContain("Invalid duration");
      expect(writeConfigFile).not.toHaveBeenCalled();

      const oneDay = await command.handler(createCommandContext("arm camera 1d"));
      expect(String(oneDay?.text ?? "")).toContain("camera.snap");
      expect(writeConfigFile).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });
});
