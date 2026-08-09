import type {
  OpenClawPluginApi,
  OpenClawPluginService,
  PluginRuntime,
} from "openclaw/plugin-sdk/core";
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
  const services: OpenClawPluginService[] = [];
  const registerChannel = vi.fn();
  const registerService = vi.fn((service: OpenClawPluginService) => {
    services.push(service);
  });
  const api = {
    registrationMode: "full",
    runtime: { process: { isGateway: false } } as PluginRuntime,
    config,
    registerChannel,
    registerService,
  } as unknown as OpenClawPluginApi;
  return { api, registerChannel, registerService, services };
}

describe("email channel plugin entry", () => {
  beforeEach(async () => {
    await shutdownEmailChannel();
  });

  afterEach(async () => {
    await shutdownEmailChannel();
  });

  it("declares configured email startup without opening IMAP during utility registration", () => {
    const harness = createApi(configuredEmail);

    emailEntry.register(harness.api);

    expect(harness.registerChannel).toHaveBeenCalledOnce();
    expect(harness.registerService).toHaveBeenCalledOnce();
    expect(harness.services.map((service) => service.id)).toEqual(["email-channel-runtime"]);
    expect(getEmailChannelRuntime()).toBeNull();
  });

  it("starts and stops through the gateway-managed service lifecycle", async () => {
    const harness = createApi({ channels: { email: { accounts: {} } } });
    emailEntry.register(harness.api);

    const service = harness.services[0];
    expect(service).toBeDefined();

    const serviceContext = {
      config: { channels: { email: { accounts: {} } } },
    } as never;
    await service?.start(serviceContext);
    await service?.stop?.(serviceContext);

    expect(getEmailChannelRuntime()).toBeNull();
  });
});
