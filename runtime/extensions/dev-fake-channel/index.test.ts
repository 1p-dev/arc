import { afterEach, describe, expect, it, vi } from "vitest";
import entry from "./index.js";
import { DEV_FAKE_CHANNEL_METHODS } from "./src/rpc.js";

/**
 * The fake operator channel registers only on a development box. The loader
 * already keeps the plugin out elsewhere (`src/plugins/config-state.ts`); these
 * pin the second lock, register() itself, and the handlers' own check.
 */

type Handler = (opts: { params: Record<string, unknown>; respond: ReturnType<typeof vi.fn> }) => Promise<void>;

function recordingApi(registrationMode: "full" | "setup-only" = "full") {
  const channels: unknown[] = [];
  const methods = new Map<string, Handler>();
  const api = {
    id: "dev-fake-channel",
    registrationMode,
    runtime: {},
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    registerChannel: (registration: unknown) => channels.push(registration),
    registerGatewayMethod: (name: string, handler: Handler) => methods.set(name, handler),
  };
  return { api, channels, methods };
}

function devBox(): void {
  vi.stubEnv("PLAYER_ONE_DEV_FAKE_PROVIDER", "1");
  vi.stubEnv("KUBERNETES_SERVICE_HOST", "");
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the dev fake channel's registration", () => {
  it("registers nothing, no channel and no method, where the dev-fake variable is not set", async () => {
    vi.stubEnv("PLAYER_ONE_DEV_FAKE_PROVIDER", "");
    vi.stubEnv("KUBERNETES_SERVICE_HOST", "");
    const { api, channels, methods } = recordingApi();
    await entry.register(api as never);
    expect(channels).toEqual([]);
    expect([...methods.keys()]).toEqual([]);
  });

  it("registers nothing in a Kubernetes pod, even with the dev-fake variable set", async () => {
    vi.stubEnv("PLAYER_ONE_DEV_FAKE_PROVIDER", "1");
    vi.stubEnv("KUBERNETES_SERVICE_HOST", "10.96.0.1");
    const { api, channels, methods } = recordingApi();
    await entry.register(api as never);
    expect(channels).toEqual([]);
    expect([...methods.keys()]).toEqual([]);
  });

  it("registers the channel and its three methods on a development box", async () => {
    devBox();
    const { api, channels, methods } = recordingApi();
    await entry.register(api as never);
    expect(channels).toHaveLength(1);
    expect((channels[0] as { plugin: { id: string } }).plugin.id).toBe("dev-fake-channel");
    expect([...methods.keys()].toSorted()).toEqual([...DEV_FAKE_CHANNEL_METHODS].toSorted());
  });

  it("registers only the channel in a setup-only pass", async () => {
    devBox();
    const { api, channels, methods } = recordingApi("setup-only");
    await entry.register(api as never);
    expect(channels).toHaveLength(1);
    expect(methods.size).toBe(0);
  });

  it("has every method refuse once the gate shuts after registration", async () => {
    devBox();
    const { api, methods } = recordingApi();
    await entry.register(api as never);
    vi.stubEnv("KUBERNETES_SERVICE_HOST", "10.96.0.1");
    for (const method of DEV_FAKE_CHANNEL_METHODS) {
      const respond = vi.fn();
      await methods.get(method)!({ params: { kind: "text", text: "hi" }, respond });
      expect(respond, method).toHaveBeenCalledWith(
        false,
        expect.objectContaining({ error: "dev_fake_channel_disabled" }),
        expect.objectContaining({ code: "UNAVAILABLE" }),
      );
    }
  });
});
