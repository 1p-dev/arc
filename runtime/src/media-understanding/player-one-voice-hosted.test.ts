import { describe, expect, it } from "vitest";
import { isCredentialExtensionInstalled } from "../agents/auth-profiles/extension-ready.js";
import { resolveAuthProfileOrder } from "../agents/auth-profiles/order.js";
import type { AuthProfileCredential, AuthProfileStore } from "../agents/auth-profiles/types.js";
import {
  providerAccessStatus,
  resolveProviderAccess,
  type ProviderAccessDeps,
} from "../agents/providers/provider-access.js";
import { PLAYER_ONE_VOICE_PROVIDER_ID } from "../canon/player-one-voice.js";
import { resolveDictationRoutePlan } from "../voice/dictation/routing.js";
import { playerOneVoiceMediaUnderstandingProvider } from "./player-one-voice-provider.js";
import { recordingTranscribersOf, transcriptionKindOrder } from "./recording-transcriber.js";

/**
 * A hosted install's store as it is on 4.0.53 (T-1207, read on two broken installs): only the platform's managed
 * transcription key, linked at boot, placed routable for transcription, nothing else. Every transcription on it was
 * refused "player-one-voice has no account that can serve right now" before the key was read.
 */
const PLATFORM = "player-one-voice:platform";
const managed = {
  type: "api_key",
  provider: PLAYER_ONE_VOICE_PROVIDER_ID,
  keyRef: { source: "vault", provider: "player-one", id: "managed-item" },
  metadata: {
    vaultCutover: "player-one-vault-v1",
    vaultCutoverMode: "secure",
    vaultMigrationSource: "managed-groq",
    vaultManaged: "managed-infrastructure-groq",
    legacyEnvironmentName: "GROQ_API_KEY",
  },
} as unknown as AuthProfileCredential;

function hostedStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: { [PLATFORM]: managed },
    accountKindPlaces: { [PLATFORM]: { transcription: "routable" } },
  } as unknown as AuthProfileStore;
}

function accessDeps(store: AuthProfileStore): ProviderAccessDeps {
  return {
    authStore: () => store,
    providerRow: () => undefined,
    // secret-scan-ok: unit-test dummy
    resolveKey: async ({ profileId }) => (profileId === PLATFORM ? "platform-key" : undefined),
    now: () => Date.now(),
  } as ProviderAccessDeps;
}

function hostedTranscriptionOrder(store: AuthProfileStore) {
  return transcriptionKindOrder(
    {},
    {
      mediaProviders: () => [playerOneVoiceMediaUnderstandingProvider],
      managedProviders: () => [PLAYER_ONE_VOICE_PROVIDER_ID],
      blockOf: (provider) => {
        const status = providerAccessStatus({ provider }, accessDeps(store));
        return status.ok ? undefined : status.reason;
      },
      providerOrder: () => [],
      stored: () => ({ routable: [], notRoutable: [] }),
      ignored: () => new Set(),
      authStore: store,
    },
  );
}

describe("the platform's transcription key on a hosted install (T-1207)", () => {
  it("reads Player One Voice as installed: no extension provides it, so none can be missing", () => {
    expect(isCredentialExtensionInstalled(managed)).toBe(true);
    expect(isCredentialExtensionInstalled(managed, { isExtensionInstalled: () => false })).toBe(true);
  });

  it("still reads another catalogue provider's key as not installed when its extension is missing", () => {
    // secret-scan-ok: unit-test dummy
    const anthropic = { type: "api_key", provider: "anthropic", key: "x" } as unknown as AuthProfileCredential;
    expect(isCredentialExtensionInstalled(anthropic, { isExtensionInstalled: () => false })).toBe(false);
    // Only the platform's API key: a Player One Voice sign-in is no shape the platform writes.
    const signIn = { type: "oauth", provider: PLAYER_ONE_VOICE_PROVIDER_ID } as unknown as AuthProfileCredential;
    expect(isCredentialExtensionInstalled(signIn, { isExtensionInstalled: () => false })).toBe(false);
  });

  it("keeps the platform key in the provider's order", () => {
    const order = resolveAuthProfileOrder({ store: hostedStore(), provider: PLAYER_ONE_VOICE_PROVIDER_ID });
    expect(order).toEqual([PLATFORM]);
  });

  it("hands a voice note and chunked dictation the platform key, as the media runner asks", async () => {
    const store = hostedStore();
    // What `resolveMediaConnection` asks for a row the Transcription list chose by itself.
    const use = {
      provider: PLAYER_ONE_VOICE_PROVIDER_ID,
      kind: "transcription",
      automatic: true,
      modelId: "whisper-large-v3-turbo",
    } as const;
    expect(providerAccessStatus(use, accessDeps(store))).toEqual({
      ok: true,
      provider: PLAYER_ONE_VOICE_PROVIDER_ID,
      profileId: PLATFORM,
    });
    expect(await resolveProviderAccess(use, accessDeps(store))).toMatchObject({
      ok: true,
      profileId: PLATFORM,
      apiKey: "platform-key", // secret-scan-ok: unit-test dummy
    });
  });

  it("starts dictation in chunked mode on Player One Voice, with nothing refused", async () => {
    const store = hostedStore();
    const plan = await resolveDictationRoutePlan(
      { cfg: {} },
      {
        connectedProviders: () => [],
        resolveListeningCandidates: () => [],
        resolveTranscriptionChain: () => recordingTranscribersOf(hostedTranscriptionOrder(store)),
        authStore: store,
      },
    );
    expect(plan.liveCandidates).toEqual([]);
    expect(plan.chunkedChain[0]?.provider).toBe(PLAYER_ONE_VOICE_PROVIDER_ID);
    expect(plan.chunkedRefusals).toEqual([]);
    expect(plan.accountRefusals).toEqual([]);
  });

  it("puts Player One Voice first in the recording chain on that store", () => {
    const store = hostedStore();
    const order = hostedTranscriptionOrder(store);
    expect(recordingTranscribersOf(order)[0]?.provider).toBe(PLAYER_ONE_VOICE_PROVIDER_ID);
  });
});
