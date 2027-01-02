import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PlayerOnePluginCommandDefinition, PluginCommandContext } from "player-one/plugin-sdk/core";
import {
  resolveManualApprovalSignInMethod,
  resolveSetupCodeSignInMethod,
} from "player-one/plugin-sdk/device-bootstrap";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestPluginApi } from "../../test/helpers/extensions/plugin-api.js";
import type { PlayerOnePluginApi } from "./api.js";

const pluginApiMocks = vi.hoisted(() => ({
  clearDeviceBootstrapTokens: vi.fn(async () => ({ removed: 2 })),
  isCanonicalGatewayDeviceId: vi.fn<(deviceId: string) => boolean>(() => false),
  issueDeviceBootstrapToken: vi.fn(async () => ({
    token: "boot-token",
    expiresAtMs: Date.now() + 10 * 60_000,
  })),
  revokeDeviceBootstrapToken: vi.fn(async () => ({ removed: true })),
  renderQrPngBase64: vi.fn(async () => "ZmFrZXBuZw=="),
  resolvePreferredPlayerOneTmpDir: vi.fn(() => path.join(os.tmpdir(), "player-one-device-pair-tests")),
  createManagedTempDir: vi.fn(async (prefix: string) => {
    const root = path.join(os.tmpdir(), "player-one-device-pair-tests");
    await fs.mkdir(root, { recursive: true });
    return await fs.mkdtemp(path.join(root, `${prefix}-`));
  }),
}));

vi.mock("./api.js", () => {
  return {
    PAIRING_SETUP_BOOTSTRAP_PROFILE: {
      roles: ["node"],
      scopes: [],
    },
    approveDevicePairing: vi.fn(),
    clearDeviceBootstrapTokens: pluginApiMocks.clearDeviceBootstrapTokens,
    createManagedTempDir: pluginApiMocks.createManagedTempDir,
    definePluginEntry: vi.fn((entry) => entry),
    isCanonicalGatewayDeviceId: pluginApiMocks.isCanonicalGatewayDeviceId,
    issueDeviceBootstrapToken: pluginApiMocks.issueDeviceBootstrapToken,
    listDevicePairing: vi.fn(async () => ({ pending: [], paired: [] })),
    renderQrPngBase64: pluginApiMocks.renderQrPngBase64,
    resolveManualApprovalSignInMethod,
    resolveSetupCodeSignInMethod,
    revokeDeviceBootstrapToken: pluginApiMocks.revokeDeviceBootstrapToken,
    resolvePreferredPlayerOneTmpDir: pluginApiMocks.resolvePreferredPlayerOneTmpDir,
    resolveGatewayBindUrl: vi.fn(),
    resolveTailnetHostWithRunner: vi.fn(),
    runPluginCommandWithTimeout: vi.fn(),
  };
});

vi.mock("./notify.js", () => ({
  armPairNotifyOnce: vi.fn(async () => false),
  formatPendingRequests: vi.fn(() => "No pending device pairing requests."),
  handleNotifyCommand: vi.fn(async () => ({ text: "notify" })),
  registerPairingNotifierService: vi.fn(),
}));

import { approveDevicePairing, listDevicePairing } from "./api.js";
import registerDevicePair from "./index.js";

function createApi(params?: {
  runtime?: PlayerOnePluginApi["runtime"];
  pluginConfig?: Record<string, unknown>;
  registerCommand?: (command: PlayerOnePluginCommandDefinition) => void;
}): PlayerOnePluginApi {
  return createTestPluginApi({
    id: "device-pair",
    name: "device-pair",
    source: "test",
    config: {
      gateway: {
        auth: {
          mode: "token",
          token: "gateway-token",
        },
      },
    },
    pluginConfig: {
      publicUrl: "ws://51.79.175.165:18789",
      ...(params?.pluginConfig ?? {}),
    },
    runtime: (params?.runtime ?? {}) as PlayerOnePluginApi["runtime"],
    registerCommand: params?.registerCommand,
  }) as PlayerOnePluginApi;
}

function registerPairCommand(params?: {
  runtime?: PlayerOnePluginApi["runtime"];
  pluginConfig?: Record<string, unknown>;
}): PlayerOnePluginCommandDefinition {
  let command: PlayerOnePluginCommandDefinition | undefined;
  registerDevicePair.register(
    createApi({
      ...params,
      registerCommand: (nextCommand) => {
        command = nextCommand;
      },
    }),
  );
  if (!command) {
    throw new Error("device-pair plugin did not register its /pair command");
  }
  return command;
}

function requireText(result: { text?: unknown } | null | undefined): string {
  if (typeof result?.text !== "string") {
    throw new Error("pair command did not return a text response");
  }
  return result.text;
}

function createChannelRuntime(
  runtimeKey: string,
  sendKey: string,
  sendMessage: (...args: unknown[]) => Promise<unknown>,
): PlayerOnePluginApi["runtime"] {
  return {
    channel: {
      [runtimeKey]: {
        [sendKey]: sendMessage,
      },
    },
  } as unknown as PlayerOnePluginApi["runtime"];
}

function createCommandContext(params?: Partial<PluginCommandContext>): PluginCommandContext {
  return {
    channel: "webchat",
    isAuthorizedSender: true,
    gatewayClientScopes: ["operator.pairing"],
    commandBody: "/pair qr",
    args: "qr",
    config: {},
    requestConversationBinding: async () => ({
      status: "error",
      message: "unsupported",
    }),
    detachConversationBinding: async () => ({ removed: false }),
    getCurrentConversationBinding: async () => null,
    ...params,
  };
}

describe("device-pair /pair qr", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    pluginApiMocks.issueDeviceBootstrapToken.mockResolvedValue({
      token: "boot-token",
      expiresAtMs: Date.now() + 10 * 60_000,
    });
    await fs.mkdir(pluginApiMocks.resolvePreferredPlayerOneTmpDir(), { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(pluginApiMocks.resolvePreferredPlayerOneTmpDir(), { recursive: true, force: true });
  });

  it("returns an inline QR image for webchat surfaces", async () => {
    const command = registerPairCommand();
    const result = await command.handler(createCommandContext({ channel: "webchat" }));
    const text = requireText(result);

    expect(pluginApiMocks.renderQrPngBase64).toHaveBeenCalledTimes(1);
    expect(pluginApiMocks.issueDeviceBootstrapToken).toHaveBeenCalledWith({
      profile: {
        roles: ["node"],
        scopes: [],
      },
      signInMethod: "unknown",
    });
    expect(text).toContain("Scan this QR code with the Player One iOS app:");
    expect(text).toContain("![Player One pairing QR](data:image/png;base64,ZmFrZXBuZw==)");
    expect(text).toContain("- Security: single-use bootstrap token");
    expect(text).toContain("**Important:** Run `/pair cleanup` after pairing finishes.");
    expect(text).toContain("If this QR code leaks, run `/pair cleanup` immediately.");
    expect(text).not.toContain("```");
  });

  it("reissues the bootstrap token if webchat QR rendering fails before falling back", async () => {
    pluginApiMocks.issueDeviceBootstrapToken
      .mockResolvedValueOnce({
        token: "first-token",
        expiresAtMs: Date.now() + 10 * 60_000,
      })
      .mockResolvedValueOnce({
        token: "second-token",
        expiresAtMs: Date.now() + 10 * 60_000,
      });
    pluginApiMocks.renderQrPngBase64.mockRejectedValueOnce(new Error("render failed"));

    const command = registerPairCommand();
    const result = await command.handler(createCommandContext({ channel: "webchat" }));
    const text = requireText(result);

    expect(pluginApiMocks.revokeDeviceBootstrapToken).toHaveBeenCalledWith({
      token: "first-token",
    });
    expect(pluginApiMocks.issueDeviceBootstrapToken).toHaveBeenCalledTimes(2);
    expect(text).toContain(
      "QR image delivery is not available on this channel right now, so I generated a pasteable setup code instead.",
    );
    expect(text).toContain("Pairing setup code generated.");
  });

  it.each([
    {
      label: "Telegram",
      runtimeKey: "telegram",
      sendKey: "sendMessageTelegram",
      ctx: {
        channel: "telegram",
        senderId: "123",
        accountId: "default",
        messageThreadId: 271,
      },
      expectedTarget: "123",
      expectedOpts: {
        accountId: "default",
        messageThreadId: 271,
      },
    },
    {
      label: "Discord",
      runtimeKey: "discord",
      sendKey: "sendMessageDiscord",
      ctx: {
        channel: "discord",
        senderId: "123",
        accountId: "default",
      },
      expectedTarget: "user:123",
      expectedOpts: {
        accountId: "default",
      },
    },
    {
      label: "Slack",
      runtimeKey: "slack",
      sendKey: "sendMessageSlack",
      ctx: {
        channel: "slack",
        senderId: "user:U123",
        accountId: "default",
        messageThreadId: "1234567890.000001",
      },
      expectedTarget: "user:U123",
      expectedOpts: {
        accountId: "default",
        threadTs: "1234567890.000001",
      },
    },
    {
      label: "Signal",
      runtimeKey: "signal",
      sendKey: "sendMessageSignal",
      ctx: {
        channel: "signal",
        senderId: "signal:+15551234567",
        accountId: "default",
      },
      expectedTarget: "signal:+15551234567",
      expectedOpts: {
        accountId: "default",
      },
    },
    {
      label: "iMessage",
      runtimeKey: "imessage",
      sendKey: "sendMessageIMessage",
      ctx: {
        channel: "imessage",
        senderId: "+15551234567",
        accountId: "default",
      },
      expectedTarget: "+15551234567",
      expectedOpts: {
        accountId: "default",
      },
    },
    {
      label: "WhatsApp",
      runtimeKey: "whatsapp",
      sendKey: "sendMessageWhatsApp",
      ctx: {
        channel: "whatsapp",
        senderId: "+15551234567",
        accountId: "default",
      },
      expectedTarget: "+15551234567",
      expectedOpts: {
        accountId: "default",
        verbose: false,
      },
    },
  ])("sends $label a real QR image attachment", async (testCase) => {
    let sentPng = "";
    const sendMessage = vi.fn().mockImplementation(async (_target, _caption, opts) => {
      if (opts?.mediaUrl) {
        sentPng = await fs.readFile(opts.mediaUrl, "utf8");
      }
      return { messageId: "1" };
    });
    const command = registerPairCommand({
      runtime: createChannelRuntime(testCase.runtimeKey, testCase.sendKey, sendMessage),
    });

    const result = await command.handler(createCommandContext(testCase.ctx));
    const text = requireText(result);

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [target, caption, opts] = sendMessage.mock.calls[0] as [
      string,
      string,
      {
        mediaUrl?: string;
        mediaLocalRoots?: string[];
        accountId?: string;
      } & Record<string, unknown>,
    ];
    expect(target).toBe(testCase.expectedTarget);
    expect(caption).toContain("Scan this QR code with the Player One iOS app:");
    expect(caption).toContain("IMPORTANT: After pairing finishes, run /pair cleanup.");
    expect(caption).toContain("If this QR code leaks, run /pair cleanup immediately.");
    expect(opts.mediaUrl).toMatch(/pair-qr\.png$/);
    expect(opts.mediaLocalRoots).toEqual([path.dirname(opts.mediaUrl!)]);
    expect(opts).toMatchObject(testCase.expectedOpts);
    expect(sentPng).toBe("fakepng");
    await expect(fs.access(opts.mediaUrl!)).rejects.toThrow();
    expect(text).toContain("QR code sent above.");
    expect(text).toContain("IMPORTANT: Run /pair cleanup after pairing finishes.");
  });

  it("reissues the bootstrap token after QR delivery failure before falling back", async () => {
    pluginApiMocks.issueDeviceBootstrapToken
      .mockResolvedValueOnce({
        token: "first-token",
        expiresAtMs: Date.now() + 10 * 60_000,
      })
      .mockResolvedValueOnce({
        token: "second-token",
        expiresAtMs: Date.now() + 10 * 60_000,
      });

    const sendMessage = vi.fn().mockRejectedValue(new Error("upload failed"));
    const command = registerPairCommand({
      runtime: createChannelRuntime("discord", "sendMessageDiscord", sendMessage),
    });

    const result = await command.handler(
      createCommandContext({
        channel: "discord",
        senderId: "123",
      }),
    );
    const text = requireText(result);

    expect(pluginApiMocks.revokeDeviceBootstrapToken).toHaveBeenCalledWith({
      token: "first-token",
    });
    expect(pluginApiMocks.issueDeviceBootstrapToken).toHaveBeenCalledTimes(2);
    expect(text).toContain("Pairing setup code generated.");
    expect(text).toContain("If this code leaks or you are done, run /pair cleanup");
  });

  it("falls back to the setup code instead of ASCII when the channel cannot send media", async () => {
    const command = registerPairCommand();
    const result = await command.handler(
      createCommandContext({
        channel: "msteams",
        senderId: "8:orgid:123",
      }),
    );
    const text = requireText(result);

    expect(text).toContain("QR image delivery is not available on this channel");
    expect(text).toContain("Setup code:");
    expect(text).toContain("IMPORTANT: After pairing finishes, run /pair cleanup.");
    expect(text).not.toContain("```");
  });

  it("supports invalidating unused setup codes", async () => {
    const command = registerPairCommand();
    const result = await command?.handler(
      createCommandContext({
        args: "cleanup",
        commandBody: "/pair cleanup",
      }),
    );

    expect(pluginApiMocks.clearDeviceBootstrapTokens).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ text: "Invalidated 2 unused setup codes." });
  });
});

describe("device-pair /pair approve", () => {
  beforeEach(() => {
    vi.mocked(listDevicePairing).mockReset();
    vi.mocked(approveDevicePairing).mockReset();
  });

  it("rejects internal gateway callers without operator.pairing", async () => {
    vi.mocked(listDevicePairing).mockResolvedValueOnce({
      pending: [
        {
          requestId: "req-1",
          deviceId: "victim-phone",
          publicKey: "victim-public-key",
          displayName: "Victim Phone",
          platform: "ios",
          ts: Date.now(),
        },
      ],
      paired: [],
    });

    const command = registerPairCommand();
    const result = await command.handler(
      createCommandContext({
        channel: "webchat",
        args: "approve latest",
        commandBody: "/pair approve latest",
        gatewayClientScopes: ["operator.write"],
      }),
    );

    expect(vi.mocked(approveDevicePairing)).not.toHaveBeenCalled();
    expect(result).toEqual({
      text: "⚠️ This command requires operator.pairing for internal gateway callers.",
    });
  });

  it("allows internal gateway callers with operator.pairing", async () => {
    vi.mocked(listDevicePairing).mockResolvedValueOnce({
      pending: [
        {
          requestId: "req-1",
          deviceId: "victim-phone",
          publicKey: "victim-public-key",
          displayName: "Victim Phone",
          platform: "ios",
          ts: Date.now(),
        },
      ],
      paired: [],
    });
    vi.mocked(approveDevicePairing).mockResolvedValueOnce({
      status: "approved",
      requestId: "req-1",
      device: {
        deviceId: "victim-phone",
        publicKey: "victim-public-key",
        displayName: "Victim Phone",
        platform: "ios",
        role: "operator",
        roles: ["operator"],
        scopes: ["operator.pairing"],
        approvedScopes: ["operator.pairing"],
        tokens: {
          operator: {
            token: "token-1",
            role: "operator",
            scopes: ["operator.pairing"],
            createdAtMs: Date.now(),
          },
        },
        createdAtMs: Date.now(),
        approvedAtMs: Date.now(),
      },
      replaced: [],
    });

    const command = registerPairCommand();
    const result = await command.handler(
      createCommandContext({
        channel: "webchat",
        args: "approve latest",
        commandBody: "/pair approve latest",
        gatewayClientScopes: ["operator.write", "operator.pairing"],
      }),
    );

    expect(vi.mocked(approveDevicePairing)).toHaveBeenCalledWith("req-1", {
      callerScopes: ["operator.write", "operator.pairing"],
      signInMethod: "unknown",
    });
    expect(result).toEqual({ text: "✅ Paired Victim Phone (ios)." });
  });

  it("passes caller scopes during internal approval", async () => {
    vi.mocked(listDevicePairing).mockResolvedValueOnce({
      pending: [
        {
          requestId: "req-admin",
          deviceId: "admin-phone",
          publicKey: "admin-public-key",
          displayName: "Admin Phone",
          platform: "ios",
          ts: Date.now(),
        },
      ],
      paired: [],
    });
    vi.mocked(approveDevicePairing).mockResolvedValueOnce({
      status: "forbidden",
      missingScope: "operator.admin",
    });

    const command = registerPairCommand();
    const result = await command.handler(
      createCommandContext({
        channel: "webchat",
        args: "approve latest",
        commandBody: "/pair approve latest",
        gatewayClientScopes: ["operator.pairing"],
      }),
    );

    expect(vi.mocked(approveDevicePairing)).toHaveBeenCalledWith("req-admin", {
      callerScopes: ["operator.pairing"],
      signInMethod: "unknown",
    });
    expect(result).toEqual({
      text: "⚠️ This command requires operator.admin to approve the requested device scopes.",
    });
  });

  it("requires gatewayClientScopes for internal webchat approval", async () => {
    const command = registerPairCommand();
    const result = await command.handler(
      createCommandContext({
        channel: "webchat",
        args: "approve latest",
        commandBody: "/pair approve latest",
        gatewayClientScopes: undefined,
      }),
    );

    expect(vi.mocked(approveDevicePairing)).not.toHaveBeenCalled();
    expect(result).toEqual({
      text: "⚠️ This command requires operator.pairing for internal gateway callers.",
    });
  });

  it("requires operator.pairing for all non-status webchat /pair actions", async () => {
    vi.mocked(listDevicePairing).mockResolvedValue({ pending: [], paired: [] });
    const command = registerPairCommand();

    for (const [args, commandBody] of [
      ["", "/pair"],
      ["qr", "/pair qr"],
      ["cleanup", "/pair cleanup"],
      ["notify on", "/pair notify on"],
    ] as const) {
      const blocked = await command.handler(
        createCommandContext({
          channel: "webchat",
          args,
          commandBody,
          gatewayClientScopes: ["operator.write"],
        }),
      );
      expect(blocked).toEqual({
        text: "⚠️ This command requires operator.pairing for internal gateway callers.",
      });
    }

    const status = await command.handler(
      createCommandContext({
        channel: "webchat",
        args: "status",
        commandBody: "/pair status",
        gatewayClientScopes: ["operator.write"],
      }),
    );
    expect(requireText(status)).toContain("No pending device pairing requests.");

    const cleanupAllowed = await command.handler(
      createCommandContext({
        channel: "webchat",
        args: "cleanup",
        commandBody: "/pair cleanup",
        gatewayClientScopes: ["operator.pairing"],
      }),
    );
    expect(cleanupAllowed).toEqual({ text: "Invalidated 2 unused setup codes." });
  });

  it("records setup-code and manual provenance and propagates webchat caller provenance", async () => {
    const command = registerPairCommand();

    // External channel /pair issues setup-code provenance.
    await command.handler(
      createCommandContext({ channel: "discord", senderId: "123", args: "", commandBody: "/pair" }),
    );
    expect(pluginApiMocks.issueDeviceBootstrapToken).toHaveBeenLastCalledWith({
      profile: { roles: ["node"], scopes: [] },
      signInMethod: "setup-code",
    });

    // Webchat /pair from an oidc operator records setup-code and carries userId.
    vi.mocked(listDevicePairing).mockResolvedValueOnce({
      pending: [],
      paired: [
        {
          deviceId: "op-oidc",
          publicKey: "pk-oidc",
          signInMethod: "oidc",
          signedInUserId: "user-ann",
          createdAtMs: 1,
          approvedAtMs: 1,
        },
      ],
    });
    await command.handler(
      createCommandContext({
        channel: "webchat",
        args: "",
        commandBody: "/pair",
        gatewayClientDeviceId: "op-oidc",
      }),
    );
    expect(pluginApiMocks.issueDeviceBootstrapToken).toHaveBeenLastCalledWith({
      profile: { roles: ["node"], scopes: [] },
      signInMethod: "setup-code",
      userId: "user-ann",
    });

    // Webchat /pair from an extension-address operator propagates extension-address instead of setup-code.
    vi.mocked(listDevicePairing).mockResolvedValueOnce({
      pending: [],
      paired: [
        {
          deviceId: "op-ext",
          publicKey: "pk-ext",
          signInMethod: "extension-address",
          signedInUserId: "user-ann",
          createdAtMs: 1,
          approvedAtMs: 1,
        },
      ],
    });
    await command.handler(
      createCommandContext({
        channel: "webchat",
        args: "",
        commandBody: "/pair",
        gatewayClientDeviceId: "op-ext",
      }),
    );
    expect(pluginApiMocks.issueDeviceBootstrapToken).toHaveBeenLastCalledWith({
      profile: { roles: ["node"], scopes: [] },
      signInMethod: "extension-address",
      userId: "user-ann",
    });

    // Webchat /pair approve propagates extension-address and signedInUserId from the approving device.
    vi.mocked(listDevicePairing).mockResolvedValueOnce({
      pending: [
        {
          requestId: "req-ext",
          deviceId: "pending-dev",
          publicKey: "pk-pending",
          displayName: "Pending Dev",
          platform: "ios",
          ts: Date.now(),
        },
      ],
      paired: [
        {
          deviceId: "op-ext",
          publicKey: "pk-ext",
          signInMethod: "extension-address",
          signedInUserId: "user-ann",
          createdAtMs: 1,
          approvedAtMs: 1,
        },
      ],
    });
    vi.mocked(approveDevicePairing).mockResolvedValueOnce({
      status: "approved",
      requestId: "req-ext",
      device: {
        deviceId: "pending-dev",
        publicKey: "pk-pending",
        displayName: "Pending Dev",
        platform: "ios",
        createdAtMs: 1,
        approvedAtMs: 1,
      },
      replaced: [],
    });
    await command.handler(
      createCommandContext({
        channel: "webchat",
        args: "approve latest",
        commandBody: "/pair approve latest",
        gatewayClientScopes: ["operator.pairing"],
        gatewayClientDeviceId: "op-ext",
      }),
    );
    expect(vi.mocked(approveDevicePairing)).toHaveBeenLastCalledWith("req-ext", {
      callerScopes: ["operator.pairing"],
      signInMethod: "extension-address",
      signedInUserId: "user-ann",
    });

    // Webchat /pair approve from an oidc device records manual and carries signedInUserId.
    vi.mocked(listDevicePairing).mockResolvedValueOnce({
      pending: [
        {
          requestId: "req-oidc",
          deviceId: "pending-dev-2",
          publicKey: "pk-pending-2",
          displayName: "Pending Dev 2",
          platform: "ios",
          ts: Date.now(),
        },
      ],
      paired: [
        {
          deviceId: "op-oidc",
          publicKey: "pk-oidc",
          signInMethod: "oidc",
          signedInUserId: "user-ann",
          createdAtMs: 1,
          approvedAtMs: 1,
        },
      ],
    });
    vi.mocked(approveDevicePairing).mockResolvedValueOnce({
      status: "approved",
      requestId: "req-oidc",
      device: {
        deviceId: "pending-dev-2",
        publicKey: "pk-pending-2",
        displayName: "Pending Dev 2",
        platform: "ios",
        createdAtMs: 1,
        approvedAtMs: 1,
      },
      replaced: [],
    });
    await command.handler(
      createCommandContext({
        channel: "webchat",
        args: "approve latest",
        commandBody: "/pair approve latest",
        gatewayClientScopes: ["operator.pairing"],
        gatewayClientDeviceId: "op-oidc",
      }),
    );
    expect(vi.mocked(approveDevicePairing)).toHaveBeenLastCalledWith("req-oidc", {
      callerScopes: ["operator.pairing"],
      signInMethod: "manual",
      signedInUserId: "user-ann",
    });

    // External channel /pair approve records manual.
    vi.mocked(listDevicePairing).mockResolvedValueOnce({
      pending: [
        {
          requestId: "req-tg",
          deviceId: "pending-dev-3",
          publicKey: "pk-pending-3",
          displayName: "Pending Dev 3",
          platform: "ios",
          ts: Date.now(),
        },
      ],
      paired: [],
    });
    vi.mocked(approveDevicePairing).mockResolvedValueOnce({
      status: "approved",
      requestId: "req-tg",
      device: {
        deviceId: "pending-dev-3",
        publicKey: "pk-pending-3",
        displayName: "Pending Dev 3",
        platform: "ios",
        createdAtMs: 1,
        approvedAtMs: 1,
      },
      replaced: [],
    });
    await command.handler(
      createCommandContext({
        channel: "telegram",
        args: "approve latest",
        commandBody: "/pair approve latest",
        gatewayClientScopes: undefined,
      }),
    );
    expect(vi.mocked(approveDevicePairing)).toHaveBeenLastCalledWith("req-tg", {
      signInMethod: "manual",
    });

    // Local canonical gateway device (e.g. TUI over webchat) records setup-code and manual without user ownership.
    pluginApiMocks.isCanonicalGatewayDeviceId.mockImplementation((id) => id === "reserved-gw");
    try {
      await command.handler(
        createCommandContext({
          channel: "webchat",
          args: "",
          commandBody: "/pair",
          gatewayClientDeviceId: "reserved-gw",
        }),
      );
      expect(pluginApiMocks.issueDeviceBootstrapToken).toHaveBeenLastCalledWith({
        profile: { roles: ["node"], scopes: [] },
        signInMethod: "setup-code",
      });

      vi.mocked(listDevicePairing).mockResolvedValueOnce({
        pending: [
          {
            requestId: "req-tui",
            deviceId: "pending-tui",
            publicKey: "pk-tui",
            displayName: "Pending TUI",
            platform: "ios",
            ts: Date.now(),
          },
        ],
        paired: [
          {
            deviceId: "reserved-gw",
            publicKey: "pk-reserved",
            createdAtMs: 1,
            approvedAtMs: 1,
          },
        ],
      });
      vi.mocked(approveDevicePairing).mockResolvedValueOnce({
        status: "approved",
        requestId: "req-tui",
        device: {
          deviceId: "pending-tui",
          publicKey: "pk-tui",
          displayName: "Pending TUI",
          platform: "ios",
          createdAtMs: 1,
          approvedAtMs: 1,
        },
        replaced: [],
      });
      await command.handler(
        createCommandContext({
          channel: "webchat",
          args: "approve latest",
          commandBody: "/pair approve latest",
          gatewayClientScopes: ["operator.pairing"],
          gatewayClientDeviceId: "reserved-gw",
        }),
      );
      expect(vi.mocked(approveDevicePairing)).toHaveBeenLastCalledWith("req-tui", {
        callerScopes: ["operator.pairing"],
        signInMethod: "manual",
      });
    } finally {
      pluginApiMocks.isCanonicalGatewayDeviceId.mockImplementation(() => false);
    }
  });
});
