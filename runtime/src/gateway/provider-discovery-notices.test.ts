import { afterEach, describe, expect, it, vi } from "vitest";
import { emitProviderCredentialRefused, setProviderCredentialRefusedSink } from "../agents/providers/events.js";
import {
  describeRefusedProviderAccount,
  formatProviderCredentialRefusedNotice,
  installProviderDiscoveryNotices,
} from "./provider-discovery-notices.js";

afterEach(() => setProviderCredentialRefusedSink(null));

describe("provider discovery notices (shakedown F4)", () => {
  it("names the provider and plain kind, never a raw profile id suffix", () => {
    expect(
      describeRefusedProviderAccount({
        providerId: "moonshot-kimi-api",
        profileId: "moonshot-kimi-api:default",
        status: 401,
      }),
    ).toBe("moonshot-kimi-api (API key)");
    expect(describeRefusedProviderAccount({ providerId: "moonshot-kimi-api", status: 401 })).toBe("moonshot-kimi-api");
    // A curated provider still reads as its product name -- the canon's, the
    // same one the terminal-credential card and the dashboard row read, so one
    // dead xAI key cannot be three different things on three surfaces.
    expect(describeRefusedProviderAccount({ providerId: "anthropic", profileId: "anthropic:work", status: 403 })).toBe(
      "Claude (API key)",
    );
    expect(describeRefusedProviderAccount({ providerId: "xai", profileId: "xai:default", status: 401 })).toBe(
      "xAI (API key)",
    );
  });

  it("says the key was refused and what unblocks it", () => {
    const text = formatProviderCredentialRefusedNotice({
      providerId: "moonshot-kimi-api",
      profileId: "moonshot-kimi-api:default",
      status: 401,
    });
    expect(text).toContain("refused its stored API key (HTTP 401)");
    expect(text).toContain("backed off");
    expect(text).toContain("Admin → Accounts");
  });

  it("writes one durable connection-status card on the main session", async () => {
    const append = vi.fn(async (_entry: Record<string, unknown>) => ({ ok: true }) as const);
    const uninstall = installProviderDiscoveryNotices({
      append: append as never,
      resolveSessionKey: () => "agent:main:main",
    });
    try {
      emitProviderCredentialRefused({
        providerId: "moonshot-kimi-api",
        profileId: "moonshot-kimi-api:default",
        status: 401,
      });
      expect(append).toHaveBeenCalledTimes(1);
      const entry = append.mock.calls[0][0];
      expect(entry.sessionKey).toBe("agent:main:main");
      expect(entry.type).toBe("connection-status");
      expect(entry.severity).toBe("error");
      expect(entry.rollupKey).toBe("provider-discovery:moonshot-kimi-api");
      // No boot salt: a refused key is one standing condition, so a restart
      // must not re-arm the card.
      expect(entry.idempotencyKey).toBe("provider-discovery-refused:moonshot-kimi-api:moonshot-kimi-api:default");
      expect(entry.data).toMatchObject({
        source: "provider-discovery",
        status: "refused",
        providerId: "moonshot-kimi-api",
        profileId: "moonshot-kimi-api:default",
        code: "http_401",
      });
    } finally {
      uninstall();
    }
  });

  it("uninstalling clears the sink, so a later refusal writes nothing", () => {
    const append = vi.fn(async () => ({ ok: true }) as const);
    const uninstall = installProviderDiscoveryNotices({
      append: append as never,
      resolveSessionKey: () => "agent:main:main",
    });
    uninstall();
    emitProviderCredentialRefused({ providerId: "kimi", status: 403 });
    expect(append).not.toHaveBeenCalled();
  });
});
