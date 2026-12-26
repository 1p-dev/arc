import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __testing, type AuthProfileRotationEvent, runWithAuthProfileRotation } from "./auth-profile-rotation.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { providerAccountFailureTesting } from "./cooldown/provider-account-failure.js";
import { OutboundTransportError, type OutboundTransportFailureReason } from "./providers/outbound-transport.js";

/** A one-shot call Arc refuses before sending it: the log names the refusal, the next account is still asked. */

const markAuthProfileFailure = vi.fn(async () => {});
const MODEL = { provider: "openai-codex", id: "gpt-test", api: "openai-codex-responses" } as unknown as Model<Api>;

function signIn(name: string) {
  return {
    type: "oauth",
    provider: "openai-codex",
    access: `access-${name}`,
    refresh: `refresh-${name}`,
    expires: Date.now() + 3_600_000,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __testing.setDepsForTest({
    loadAuthProfileStoreForRuntime: () =>
      ({
        version: 1,
        profiles: { "openai-codex:one": signIn("one"), "openai-codex:two": signIn("two") },
        order: { "openai-codex": ["openai-codex:one", "openai-codex:two"] },
        usageStats: {},
      }) as unknown as AuthProfileStore,
    getApiKeyForModel: async (params: { profileId?: string }) => ({
      apiKey: `inert-${params.profileId}`, // secret-scan-ok: inert fixture
      profileId: params.profileId,
      source: `profile:${params.profileId}`,
      mode: "oauth" as const,
    }),
    prepareProviderRuntimeAuth: async () => undefined,
  } as unknown as Parameters<typeof __testing.setDepsForTest>[0]);
  providerAccountFailureTesting.setDepsForTest({ markAuthProfileFailure } as unknown as Parameters<
    typeof providerAccountFailureTesting.setDepsForTest
  >[0]);
});

afterEach(() => {
  __testing.setDepsForTest(null);
  providerAccountFailureTesting.setDepsForTest(null);
});

async function rotateAfter(reason: OutboundTransportFailureReason) {
  const events: AuthProfileRotationEvent[] = [];
  const result = await runWithAuthProfileRotation({
    model: MODEL,
    preferredProfileId: "openai-codex:one",
    fallback: { apiKey: "inherited" },
    onEvent: (event) => events.push(event),
    attempt: async (binding) => {
      if (binding.profileId === "openai-codex:one") {
        throw new OutboundTransportError({
          reason,
          message: "refused before sending",
          connectionProfileId: "router:default",
          profileId: "openai-codex:one",
          via: { adapter: "router", connectionProfileId: "router:default", prefix: "a1", ref: "a1", label: "Router" },
        });
      }
      return "answered";
    },
  });
  return { result, events };
}

describe("a one-shot call refused before it is sent", () => {
  it("is named as the refusal it was, benches nothing, and goes on to the next account", async () => {
    const { result, events } = await rotateAfter("unsupported_wire");
    expect(result).toBe("answered");
    expect(events).toContainEqual({
      kind: "rotate",
      from: "openai-codex:one",
      to: "openai-codex:two",
      reason: "unsupported_wire",
      message: "refused before sending",
    });
    expect(markAuthProfileFailure).not.toHaveBeenCalled();
  });

  it("stays overloaded while the router connection itself is out", async () => {
    const { events } = await rotateAfter("connection_unhealthy");
    expect(events).toContainEqual(expect.objectContaining({ kind: "rotate", reason: "overloaded" }));
  });
});
