/**
 * Voice on the provider's connection (plan one-provider-connection, phase 6):
 * a live call, audio_say, spoken replies and voice_setup take a voice
 * provider's key and endpoint from the connection the Accounts page made,
 * through the real provider access seam over a credential store held here,
 * and from nothing else. A provider that cannot serve answers the seam's
 * reason as a value, with the sentence naming the Accounts page.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { type ProviderAccessDeps, providerAccessDepsForStore } from "../agents/providers/provider-access.js";
import type { ProviderRecord } from "../agents/providers/store.js";
import {
  connectedVoiceProviders,
  liveCallEndpointRefusal,
  resolveVoiceCallConnections,
  resolveVoiceConnection,
  voiceApiRoot,
  voiceCallKeys,
  VoiceConnectionError,
  voiceConnectionStatus,
  voiceConnectionStatuses,
  voiceEndpoint,
} from "./connection.js";

// Inert fixture values, never real keys.
const ELEVEN_KEY = "fixture-elevenlabs-connection-key"; // secret-scan-ok: inert fixture
const ELEVEN_WORK_KEY = "fixture-elevenlabs-work-key"; // secret-scan-ok: inert fixture
const OPENAI_KEY = "fixture-openai-connection-key"; // secret-scan-ok: inert fixture
const OPENAI_LIVE_KEY = "fixture-openai-live-calls-key"; // secret-scan-ok: inert fixture
const XAI_KEY = "fixture-xai-connection-key"; // secret-scan-ok: inert fixture
const ENVIRONMENT_KEY = "fixture-environment-key"; // secret-scan-ok: inert fixture
const SIGN_IN_TOKEN = "fixture-sign-in-token"; // secret-scan-ok: inert fixture

const ENV_KEYS = ["ELEVENLABS_API_KEY", "XI_API_KEY", "OPENAI_API_KEY", "VOICE_TTS_API_KEY"] as const;

const apiKey = (provider: string, key: string) => ({ type: "api_key" as const, provider, key });

describe("voice on the provider's connection", () => {
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
  let rows: Record<string, ProviderRecord>;

  function deps(profiles: AuthProfileStore["profiles"]): ProviderAccessDeps {
    const store: AuthProfileStore = { version: 1, profiles };
    return { ...providerAccessDepsForStore(store), providerRow: (provider) => rows[provider] };
  }

  beforeEach(() => {
    rows = {};
    for (const name of ENV_KEYS) {
      saved[name] = process.env[name];
      // Keys in the environment, which the old voice paths read: never a voice provider's key now.
      process.env[name] = ENVIRONMENT_KEY;
    }
  });

  afterEach(() => {
    for (const name of ENV_KEYS) {
      if (saved[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = saved[name];
      }
    }
  });

  it("gives the connected account's key and the API root its paths start under", async () => {
    const connected = deps({
      "elevenlabs:default": apiKey("elevenlabs", ELEVEN_KEY),
      "openai:default": apiKey("openai", OPENAI_KEY),
    });
    await expect(resolveVoiceConnection("elevenlabs", {}, connected)).resolves.toEqual({
      provider: "elevenlabs",
      apiKey: ELEVEN_KEY, // secret-scan-ok: inert fixture
      profileId: "elevenlabs:default",
      baseUrl: "https://api.elevenlabs.io",
    });
    // OpenAI's endpoint is its API base, version included, as the OpenAI speech plugin reads it.
    await expect(resolveVoiceConnection("openai", {}, connected)).resolves.toMatchObject({
      apiKey: OPENAI_KEY, // secret-scan-ok: inert fixture
      baseUrl: "https://api.openai.com/v1",
    });
  });

  it("answers each reason as a value, with the Accounts page, and never reads a key from the environment", async () => {
    const nothing = deps({});
    const notConnected = await resolveVoiceConnection("elevenlabs", {}, nothing).catch((error: unknown) => error);
    expect(notConnected).toBeInstanceOf(VoiceConnectionError);
    expect(notConnected).toMatchObject({ provider: "elevenlabs", reason: "not-connected" });
    expect((notConnected as Error).message).toBe(
      "ElevenLabs is not connected. Connect ElevenLabs on the Accounts page (Admin → Accounts & Pools).",
    );
    expect(JSON.stringify(notConnected)).not.toContain(ENVIRONMENT_KEY);

    // A ChatGPT sign-in serves chat, never voice: it needs an API-key account on the same provider.
    const signIn = deps({ "openai:chatgpt": { type: "token", provider: "openai", token: SIGN_IN_TOKEN } }); // secret-scan-ok: inert fixture
    await expect(resolveVoiceConnection("openai", {}, signIn)).rejects.toMatchObject({
      reason: "needs-api-key",
      message: expect.stringContaining("Add an API key to OpenAI on the Accounts page"),
    });

    // Switched off on the Accounts page.
    rows.elevenlabs = { id: "elevenlabs", type: "openai_compat", enabled: false, discovery: false, position: 0 };
    await expect(
      resolveVoiceConnection("elevenlabs", {}, deps({ "elevenlabs:default": apiKey("elevenlabs", ELEVEN_KEY) })),
    ).rejects.toMatchObject({ reason: "switched-off" });
  });

  it("lists each voice provider's connection, in the canon's order, and which can serve", () => {
    const mixed = deps({
      "elevenlabs:default": apiKey("elevenlabs", ELEVEN_KEY),
      "openai:chatgpt": { type: "token", provider: "openai", token: SIGN_IN_TOKEN }, // secret-scan-ok: inert fixture
    });
    expect(voiceConnectionStatuses({}, mixed)).toEqual([
      { provider: "elevenlabs", connected: true, liveCalls: true },
      {
        provider: "openai",
        connected: false,
        reason: "needs-api-key",
        message: expect.stringContaining("needs an API key"),
      },
      { provider: "xai", connected: false, reason: "not-connected", message: expect.any(String) },
    ]);
    expect(connectedVoiceProviders({}, mixed)).toEqual(["elevenlabs"]);
    expect(connectedVoiceProviders({}, deps({}))).toEqual([]);
  });

  it("resolves a call's two directions, once for one provider, and keeps the account a call started on", async () => {
    const two = deps({
      "elevenlabs:default": apiKey("elevenlabs", ELEVEN_KEY),
      "elevenlabs:work": apiKey("elevenlabs", ELEVEN_WORK_KEY),
    });
    const same = await resolveVoiceCallConnections({ sttProvider: "elevenlabs", ttsProvider: "elevenlabs" }, two);
    expect(same.tts).toBe(same.stt);

    // A reconnect names the account the call started on; the seam keeps it while it can serve.
    const resumed = await resolveVoiceCallConnections(
      { sttProvider: "elevenlabs", ttsProvider: "elevenlabs", sttCredentialId: "elevenlabs:work" },
      two,
    );
    expect(resumed.stt).toMatchObject({ profileId: "elevenlabs:work", apiKey: ELEVEN_WORK_KEY }); // secret-scan-ok: inert fixture
    // An id from the retired voice key store names no account: the seam chooses as chat does.
    const stale = await resolveVoiceCallConnections(
      { ttsProvider: "elevenlabs", ttsCredentialId: "voice:elevenlabs:default" },
      two,
    );
    expect(stale.tts?.profileId).toMatch(/^elevenlabs:/);

    // The voice-bot gets each direction's key and account, and no endpoint.
    expect(voiceCallKeys(resumed)).toEqual({
      sttCredentialId: "elevenlabs:work",
      sttApiKey: ELEVEN_WORK_KEY, // secret-scan-ok: inert fixture
      ttsCredentialId: "elevenlabs:work",
      ttsApiKey: ELEVEN_WORK_KEY, // secret-scan-ok: inert fixture
    });
    expect(JSON.stringify(voiceCallKeys(resumed))).not.toContain("https://");
  });

  // Frank, 2026-11-14: no automatic part uses a non-routable model by its own choice.
  it("chooses each direction's account for live calls: a key kept out of them never serves a provider the list chose", async () => {
    const withPlaces = (profiles: AuthProfileStore["profiles"], keptOut: string[]): ProviderAccessDeps => {
      const store: AuthProfileStore = {
        version: 1,
        profiles,
        accountKindPlaces: Object.fromEntries(keptOut.map((id) => [id, { places: { "live-voice": "not_routable" } }])),
      };
      return { ...providerAccessDepsForStore(store), providerRow: (provider) => rows[provider] };
    };
    const automatic = { kind: "live-voice" as const, automatic: true, onPurpose: false };
    const onPurpose = { kind: "live-voice" as const, automatic: false, onPurpose: true };

    const two = withPlaces(
      { "openai:default": apiKey("openai", OPENAI_KEY), "openai:live": apiKey("openai", OPENAI_LIVE_KEY) },
      ["openai:default"],
    );
    const listed = await resolveVoiceCallConnections(
      { sttProvider: "openai", ttsProvider: "openai", sttUse: automatic, ttsUse: automatic },
      two,
    );
    expect(listed.stt).toMatchObject({ profileId: "openai:live", apiKey: OPENAI_LIVE_KEY }); // secret-scan-ok: inert fixture
    expect(listed.tts).toBe(listed.stt);

    const onlyKeptOut = withPlaces({ "openai:default": apiKey("openai", OPENAI_KEY) }, ["openai:default"]);
    await expect(
      resolveVoiceCallConnections({ ttsProvider: "openai", ttsUse: automatic }, onlyKeptOut),
    ).rejects.toMatchObject({ provider: "openai", reason: "kept-out" });
    // Named on purpose (an agent's own voice, a request, a reconnect): it serves.
    const named = await resolveVoiceCallConnections({ ttsProvider: "openai", ttsUse: onPurpose }, onlyKeptOut);
    expect(named.tts?.profileId).toBe("openai:default");
    // One direction named, the other the list's: the list's direction is not handed the named one's account.
    await expect(
      resolveVoiceCallConnections(
        { sttProvider: "openai", ttsProvider: "openai", sttUse: onPurpose, ttsUse: automatic },
        onlyKeptOut,
      ),
    ).rejects.toMatchObject({ provider: "openai", reason: "kept-out" });
  });

  it("fails a call whose second direction's provider cannot serve, naming that provider", async () => {
    const onlyEleven = deps({ "elevenlabs:default": apiKey("elevenlabs", ELEVEN_KEY) });
    await expect(
      resolveVoiceCallConnections({ sttProvider: "elevenlabs", ttsProvider: "openai" }, onlyEleven),
    ).rejects.toMatchObject({ provider: "openai", reason: "not-connected" });
  });

  it("serves no live call on a connection with an endpoint of its own, whose key would go to the public host", async () => {
    rows.openai = {
      id: "openai",
      type: "openai_compat",
      enabled: true,
      discovery: false,
      position: 0,
      baseUrl: "https://gateway.example/openai/v1",
    };
    const proxied = deps({ "openai:default": apiKey("openai", OPENAI_KEY) });
    // Its HTTP voice paths (audio_say, spoken replies) run on that endpoint.
    await expect(resolveVoiceConnection("openai", {}, proxied)).resolves.toMatchObject({
      // OpenAI's endpoint is its API base, version included (voiceEndpoint).
      baseUrl: "https://gateway.example/openai/v1",
    });
    // A live call's sockets go to api.openai.com, so the call is refused, saying why.
    const refused = await resolveVoiceCallConnections({ sttProvider: "openai", ttsProvider: "openai" }, proxied).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(VoiceConnectionError);
    expect(refused).toMatchObject({ provider: "openai", reason: "unavailable" });
    expect((refused as Error).message).toBe(
      "OpenAI is connected through an address of its own, and live calls work only at OpenAI's public address. For calls, connect OpenAI without that address in Accounts & Pools.",
    );
    expect((refused as Error).message).not.toContain(OPENAI_KEY);

    // The public address, with or without its version, serves as before.
    rows.openai = { ...rows.openai, baseUrl: "https://api.openai.com/v1/" };
    await expect(
      resolveVoiceCallConnections({ sttProvider: "openai" }, deps({ "openai:default": apiKey("openai", OPENAI_KEY) })),
    ).resolves.toMatchObject({ stt: { profileId: "openai:default" } });
  });

  it("says before any call that a connection with an endpoint of its own takes no live call, in the call's own words", async () => {
    rows.openai = {
      id: "openai",
      type: "openai_compat",
      enabled: true,
      discovery: false,
      position: 0,
      baseUrl: "https://gateway.example/openai/v1",
    };
    const proxied = deps({
      "openai:default": apiKey("openai", OPENAI_KEY),
      "elevenlabs:default": apiKey("elevenlabs", ELEVEN_KEY),
    });
    const status = voiceConnectionStatus("openai", {}, proxied);
    // Connected: spoken replies and audio_say run on that endpoint.
    expect(status).toEqual({
      provider: "openai",
      connected: true,
      liveCalls: false,
      liveCallsMessage: expect.stringContaining("For calls, connect OpenAI without that address in Accounts & Pools."),
    });
    expect(connectedVoiceProviders({}, proxied)).toEqual(["elevenlabs", "openai"]);
    // The sentence is the one a call is refused with, and it carries no key.
    const refused = await resolveVoiceCallConnections({ ttsProvider: "openai" }, proxied).catch(
      (error: unknown) => error,
    );
    expect(status.connected && !status.liveCalls && status.liveCallsMessage).toBe((refused as Error).message);
    expect(JSON.stringify(status)).not.toContain(OPENAI_KEY);
    // A provider on its public address, or on the registry's default with no row, takes calls.
    expect(voiceConnectionStatus("elevenlabs", {}, proxied)).toEqual({
      provider: "elevenlabs",
      connected: true,
      liveCalls: true,
    });
    rows.openai = { ...rows.openai, baseUrl: "https://api.openai.com/v1/" };
    expect(voiceConnectionStatus("openai", {}, proxied)).toMatchObject({ liveCalls: true });
    // A provider that is not connected says only why, with no live-call answer.
    expect(voiceConnectionStatus("openai", {}, deps({}))).not.toHaveProperty("liveCalls");
  });

  it("refuses live calls only on an endpoint other than the provider's public address", () => {
    expect(liveCallEndpointRefusal("openai", undefined)).toBeUndefined();
    expect(liveCallEndpointRefusal("openai", " ")).toBeUndefined();
    expect(liveCallEndpointRefusal("openai", "https://api.openai.com/v1")).toBeUndefined();
    expect(liveCallEndpointRefusal("elevenlabs", "https://api.elevenlabs.io/v1/")).toBeUndefined();
    // A look-alike host, a subdomain of another or a plain-http copy is an endpoint of its own.
    for (const hostile of [
      "https://api.openai.com.evil.example/v1",
      "https://evil.example/api.openai.com/v1",
      "http://api.openai.com/v1",
      "https://api.openai.com:8443/v1",
    ]) {
      expect(liveCallEndpointRefusal("openai", hostile), hostile).toContain("address of its own");
    }
    // A provider live calls do not use has no rule here.
    expect(liveCallEndpointRefusal("deepgram", "https://api.eu.deepgram.com/v1")).toBeUndefined();
  });

  it("runs a call on xAI's connection at its public address, and on no endpoint of its own", async () => {
    // xAI's endpoint is https://api.x.ai/v1 (KNOWN_PROVIDERS); the voice-bot's sockets go to api.x.ai.
    expect(liveCallEndpointRefusal("xai", "https://api.x.ai/v1")).toBeUndefined();
    for (const hostile of [
      "https://api.x.ai.evil.example/v1",
      "http://api.x.ai/v1",
      "https://gateway.example/xai/v1",
    ]) {
      expect(liveCallEndpointRefusal("xai", hostile), hostile).toContain("address of its own");
    }
    const xai = deps({ "xai:default": apiKey("xai", XAI_KEY) });
    expect(connectedVoiceProviders({}, xai)).toEqual(["xai"]);
    const call = await resolveVoiceCallConnections({ sttProvider: "xai", ttsProvider: "xai" }, xai);
    expect(call.stt).toEqual({
      provider: "xai",
      apiKey: XAI_KEY, // secret-scan-ok: inert fixture
      profileId: "xai:default",
      baseUrl: "https://api.x.ai",
    });
    // One provider both ways is resolved once.
    expect(call.tts).toBe(call.stt);
    expect(voiceCallKeys(call)).toMatchObject({ sttApiKey: XAI_KEY, ttsApiKey: XAI_KEY }); // secret-scan-ok: inert fixture

    rows.xai = {
      id: "xai",
      type: "openai_compat",
      enabled: true,
      discovery: false,
      position: 0,
      baseUrl: "https://gateway.example/xai/v1",
    };
    await expect(resolveVoiceCallConnections({ ttsProvider: "xai" }, xai)).rejects.toMatchObject({
      provider: "xai",
      reason: "unavailable",
    });
  });

  it("builds one endpoint per provider, so every voice path reaches the same URL on one connection", () => {
    // OpenAI: the API base as the connection gives it; its paths (`/audio/speech`) name no version.
    expect(voiceEndpoint("openai", "https://api.openai.com/v1/")).toBe("https://api.openai.com/v1");
    expect(voiceEndpoint("openai", "https://proxy.example")).toBe("https://proxy.example");
    // ElevenLabs: the host root; its paths (`/v1/text-to-speech`) name their version.
    expect(voiceEndpoint("elevenlabs", "https://api.elevenlabs.io/v1")).toBe("https://api.elevenlabs.io");
    expect(voiceEndpoint("openai", " ")).toBeUndefined();
  });

  it("strips only a trailing version from an endpoint, and keeps a connection's own host", () => {
    expect(voiceApiRoot("https://api.openai.com/v1")).toBe("https://api.openai.com");
    expect(voiceApiRoot("https://api.openai.com/v1/")).toBe("https://api.openai.com");
    expect(voiceApiRoot("https://api.elevenlabs.io")).toBe("https://api.elevenlabs.io");
    expect(voiceApiRoot("https://proxy.example/openai/v1")).toBe("https://proxy.example/openai");
    expect(voiceApiRoot("https://proxy.example/v1beta")).toBe("https://proxy.example/v1beta");
    expect(voiceApiRoot("  ")).toBeUndefined();
    expect(voiceApiRoot(undefined)).toBeUndefined();
  });
});
