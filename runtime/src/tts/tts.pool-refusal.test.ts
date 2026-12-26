/**
 * Speech status and a speech connection the seam refuses because the chat's pool holds none of the provider's accounts
 * (`not-in-pool`): the provider and the chat's own pool only (the seam's `poolName` field, set for the turn's own
 * person), never the seam's sentence, whose account can be another pool's; an outsider the reason only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildElevenLabsSpeechProvider } from "../../extensions/elevenlabs/speech-provider.ts";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";

const seam = vi.hoisted(() => ({ refusal: undefined as undefined | Record<string, unknown> }));

vi.mock("../agents/providers/provider-access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/providers/provider-access.js")>()),
  providerAccessStatus: ({ provider }: { provider: string }) => ({ ok: false, provider, ...seam.refusal }),
}));

const { speechProviderConnectionStatus } = await import("./tts.js");

/** The seam's own sentence, which names an account that may be another pool's. */
const SEAM_SENTENCE = "ElevenLabs (API key) isn't in this chat's account pool, G1.";
const INSIDE = { outside: false, unattended: false };
const OUTSIDER = { outside: true, unattended: false };

describe("speech status in a chat whose pool holds none of the provider's accounts", () => {
  beforeEach(() => {
    const registry = createEmptyPluginRegistry();
    registry.speechProviders = [{ pluginId: "elevenlabs", provider: buildElevenLabsSpeechProvider(), source: "test" }];
    setActivePluginRegistry(registry, `tts-pool-refusal-${Math.random()}`);
  });

  it("names the provider and the chat's own pool for its own person, never the seam's account", () => {
    seam.refusal = { reason: "not-in-pool", message: SEAM_SENTENCE, profileId: "elevenlabs:default", poolName: "G1" };
    const status = speechProviderConnectionStatus("elevenlabs", undefined, INSIDE);
    expect(status).toEqual({
      connection: "elevenlabs",
      connected: false,
      reason: "not-in-pool",
      message: "ElevenLabs isn't in this chat's account pool, G1.",
    });
    expect(JSON.stringify(status)).not.toMatch(/\(API key\)|elevenlabs:default/);
  });

  it("gives an outsider the reason only: no pool, no account", () => {
    seam.refusal = { reason: "not-in-pool", message: "This isn't in this chat's account pool." };
    const status = speechProviderConnectionStatus("elevenlabs", undefined, OUTSIDER);
    expect(status).toMatchObject({ message: "This isn't in this chat's account pool." });
    expect(JSON.stringify(status)).not.toMatch(/G1|\(API key\)|elevenlabs:/);
  });

  it("reports a use switched off in the pool as switched off rather than missing from the pool", () => {
    seam.refusal = {
      reason: "not-in-pool",
      message: "ElevenLabs isn't used for this in this chat's account pool, G1.",
      poolName: "G1",
      lacksKind: true,
    };
    const owner = speechProviderConnectionStatus("elevenlabs", undefined, INSIDE);
    expect(owner).toMatchObject({
      reason: "not-in-pool",
      message: "ElevenLabs isn't used for this in this chat's account pool, G1.",
    });
    const outsider = speechProviderConnectionStatus("elevenlabs", undefined, OUTSIDER);
    expect(outsider).toMatchObject({
      reason: "not-in-pool",
      message: "This isn't in this chat's account pool.",
    });
    expect(JSON.stringify(outsider)).not.toMatch(/G1|\(API key\)|elevenlabs:/);
  });

  it("keeps the seam's own sentence for any other refusal", () => {
    seam.refusal = { reason: "needs-api-key", message: "ElevenLabs needs an API key on the Accounts page." };
    expect(speechProviderConnectionStatus("elevenlabs", undefined, INSIDE)).toMatchObject({
      message: "ElevenLabs needs an API key on the Accounts page.",
    });
  });
});
