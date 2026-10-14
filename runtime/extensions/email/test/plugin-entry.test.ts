import type { PlayerOnePluginApi, PluginRuntime } from "player-one/plugin-sdk/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import emailEntry from "../index.js";
import { getEmailChannelRuntime, shutdownEmailChannel } from "../src/channel.js";

const configuredEmail = {
  channels: {
    email: {
      accounts: {
        support: {
          address: "support@example.com",
          inbound: {
            mode: "imap",
            imap: {
              host: "imap.example.com",
              user: "support@example.com",
              pass: { type: "env", name: "EMAIL_PASS" },
            },
          },
        },
      },
    },
  },
};

function createApi(config: unknown) {
  const registerChannel = vi.fn();
  const registerService = vi.fn();
  const registerGatewayMethod = vi.fn();
  const resolveStateDir = vi.fn(() => "/tmp/email-channel-test-state");
  const api = {
    registrationMode: "full",
    runtime: {
      process: { isGateway: false },
      state: { resolveStateDir },
    } as unknown as PluginRuntime,
    config,
    registerChannel,
    registerService,
    registerGatewayMethod,
  } as unknown as PlayerOnePluginApi;
  return { api, registerChannel, registerService, registerGatewayMethod, resolveStateDir };
}

describe("email channel plugin entry", () => {
  beforeEach(async () => {
    await shutdownEmailChannel();
  });

  afterEach(async () => {
    await shutdownEmailChannel();
  });

  it("registers the gateway-owned channel without opening IMAP or declaring a service", () => {
    const harness = createApi(configuredEmail);

    emailEntry.register(harness.api);

    expect(harness.registerChannel).toHaveBeenCalledOnce();
    expect(harness.registerService).not.toHaveBeenCalled();
    expect(harness.resolveStateDir).not.toHaveBeenCalled();
    expect(getEmailChannelRuntime()).toBeNull();
  });

  it("registers account lifecycle hooks for the gateway channel manager", () => {
    const harness = createApi(configuredEmail);
    emailEntry.register(harness.api);

    const registration = harness.registerChannel.mock.calls[0]?.[0] as {
      plugin?: { gateway?: { startAccount?: unknown; stopAccount?: unknown }; lifecycle?: unknown };
    };
    expect(registration.plugin?.gateway?.startAccount).toBeInstanceOf(Function);
    expect(registration.plugin?.gateway?.stopAccount).toBeInstanceOf(Function);
    expect(registration.plugin?.lifecycle).toBeUndefined();
  });

  it("registers the filter dry-run gateway method on a full registration", () => {
    const harness = createApi(configuredEmail);
    emailEntry.register(harness.api);

    expect(harness.registerGatewayMethod).toHaveBeenCalledWith("channels.email.filters.test", expect.any(Function));
  });

  it("registers no gateway method on a setup-only registration", () => {
    const harness = createApi(configuredEmail);
    (harness.api as unknown as { registrationMode: string }).registrationMode = "setup";

    emailEntry.register(harness.api);

    expect(harness.registerChannel).toHaveBeenCalledOnce();
    expect(harness.registerGatewayMethod).not.toHaveBeenCalled();
  });
});
