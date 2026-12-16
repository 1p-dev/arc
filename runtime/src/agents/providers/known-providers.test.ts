import { describe, expect, it } from "vitest";
import { DEEPGRAM_AUDIO_BASE_URLS } from "../../../extensions/deepgram/audio.js";
import { RUNTIME_NATIVE_PROVIDER_IDS } from "../../canon/provider-extension-installed.js";
import { LIVE_DISCOVERED_CHAT_PROVIDER_IDS } from "../../canon/routing-kinds.js";
import { VOICE_CALL_PROVIDERS } from "../../canon/voice-speech-models.js";
import { curatedDefaultFor, curatedDefaultsFor } from "../../catalog/curated-models.js";
import { ELEVENLABS_DEFAULT_BASE_URL } from "../../voice/elevenlabs-api.js";
import {
  KNOWN_PROVIDERS,
  type KnownProvider,
  knownProviderCardProblems,
  knownProvidersWithoutPlugin,
  officialProviderEndpoints,
  resolveKnownProviderRegion,
} from "./known-providers.js";

const entry = (endpoints: Array<{ label: string; baseUrl: string; keysUrl?: string }>): KnownProvider => ({
  id: "player-one-fixture-regions",
  displayName: "Fixture Regions",
  type: "openai_compat",
  api: "openai-completions",
  baseUrl: "https://one.fixture.invalid/v1",
  curated: true,
  card: {
    auth: "api_key",
    description: "A fixture provider with regional keys",
    keyPlaceholder: "fixture-...",
    keyHelp: { url: "https://fixture.invalid/keys", linkText: "Create a key" },
    endpoints,
  },
});

describe("a connect card's regional endpoints", () => {
  it("hold for every provider in the registry", () => {
    expect(Object.values(KNOWN_PROVIDERS).flatMap(knownProviderCardProblems)).toEqual([]);
  });

  it("pass when they include the entry's own endpoint, all https, labels distinct", () => {
    expect(
      knownProviderCardProblems(
        entry([
          { label: "Region one", baseUrl: "https://one.fixture.invalid/v1" },
          { label: "Region two", baseUrl: "https://two.fixture.invalid/v1" },
        ]),
      ),
    ).toEqual([]);
  });

  it("fail without the entry's own endpoint, which the card chooses by default", () => {
    expect(
      knownProviderCardProblems(entry([{ label: "Region two", baseUrl: "https://two.fixture.invalid/v1" }])),
    ).toEqual([
      "player-one-fixture-regions: card.endpoints does not include the entry's own baseUrl https://one.fixture.invalid/v1",
    ]);
  });

  it("fail on an endpoint that is not https", () => {
    expect(
      knownProviderCardProblems(
        entry([
          { label: "Region one", baseUrl: "https://one.fixture.invalid/v1" },
          { label: "Region two", baseUrl: "http://two.fixture.invalid/v1" },
        ]),
      ),
    ).toEqual(['player-one-fixture-regions: endpoint "Region two" is not https (http://two.fixture.invalid/v1)']);
  });

  it("fail on two endpoints with one label, in any case", () => {
    expect(
      knownProviderCardProblems(
        entry([
          { label: "Region one", baseUrl: "https://one.fixture.invalid/v1" },
          { label: "region ONE", baseUrl: "https://two.fixture.invalid/v1" },
        ]),
      ),
    ).toEqual(['player-one-fixture-regions: two endpoints are labelled "region one"']);
  });

  it("fail on a region's key page that is not https", () => {
    expect(
      knownProviderCardProblems(
        entry([
          {
            label: "Region one",
            baseUrl: "https://one.fixture.invalid/v1",
            keysUrl: "https://one.fixture.invalid/keys",
          },
          {
            label: "Region two",
            baseUrl: "https://two.fixture.invalid/v1",
            keysUrl: "http://two.fixture.invalid/keys",
          },
        ]),
      ),
    ).toEqual([
      'player-one-fixture-regions: endpoint "Region two" key page is not https (http://two.fixture.invalid/keys)',
    ]);
  });
});

describe("Kimi Code's two services", () => {
  // Operator ruling, 2026-09-25: a new Kimi Code connection goes to the Overseas
  // service. A key works only on its own region's host, so each region names
  // its own console.
  it("connects a new account to the Overseas service, and offers China with its own console", () => {
    const kimi = KNOWN_PROVIDERS.kimi;
    expect(kimi.baseUrl).toBe("https://api.kimi.ai/coding/");
    expect(kimi.card?.endpoints).toEqual([
      { label: "Overseas", baseUrl: "https://api.kimi.ai/coding/", keysUrl: "https://www.kimi.ai/code/console" },
      { label: "China", baseUrl: "https://api.kimi.com/coding/", keysUrl: "https://www.kimi.com/code/console" },
    ]);
  });
});

describe("Amazon Bedrock's regions", () => {
  it("offers us-east-1 (the default), us-east-2 and us-west-2, Converse decided by the catalogue, no logo", () => {
    const bedrock = KNOWN_PROVIDERS["amazon-bedrock"];
    expect(bedrock?.curated).toBe(true);
    expect(bedrock?.api).toBeUndefined();
    expect(bedrock?.card?.logo).toBeUndefined();
    expect(bedrock?.envVars).toEqual(["AWS_BEARER_TOKEN_BEDROCK"]);
    expect(bedrock?.card?.endpoints?.map((endpoint) => endpoint.baseUrl)).toEqual([
      "https://bedrock-runtime.us-east-1.amazonaws.com",
      "https://bedrock-runtime.us-east-2.amazonaws.com",
      "https://bedrock-runtime.us-west-2.amazonaws.com",
    ]);
  });

  it("resolves a region an agent names only to one of the card's own endpoints", () => {
    expect(resolveKnownProviderRegion("amazon-bedrock", "us-west-2")).toEqual({
      baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com",
    });
    expect(resolveKnownProviderRegion("amazon-bedrock", "US East (Ohio)")).toEqual({
      baseUrl: "https://bedrock-runtime.us-east-2.amazonaws.com",
    });
    expect(resolveKnownProviderRegion("kimi", "china")).toEqual({ baseUrl: "https://api.kimi.com/coding/" });
    for (const hostile of [
      "eu-central-1",
      "https://bedrock-runtime.us-east-1.amazonaws.com.evil.com",
      "evil.com",
      "",
      // A substring of every Bedrock host names no region.
      "amazonaws",
      "AMAZONAWS",
      "bedrock-runtime",
      "us-west",
    ]) {
      expect("error" in resolveKnownProviderRegion("amazon-bedrock", hostile), hostile).toBe(true);
    }
    expect("error" in resolveKnownProviderRegion("anthropic", "us-east-1")).toBe(true);
  });
});

describe("Deepgram's regions", () => {
  // Deepgram's regional endpoints keep the audio in that region and take the
  // same keys (developers.deepgram.com/reference/regional-endpoints), so an EU
  // account chooses EU on the card and its voice notes are transcribed there.
  it("offers the global endpoint (the default), EU, Australia and India, all on one key console", () => {
    const deepgram = KNOWN_PROVIDERS.deepgram;
    expect(deepgram.baseUrl).toBe("https://api.deepgram.com/v1");
    expect(deepgram.card?.endpoints).toEqual([
      { label: "Global", baseUrl: "https://api.deepgram.com/v1" },
      { label: "EU", baseUrl: "https://api.eu.deepgram.com/v1" },
      { label: "Australia", baseUrl: "https://api.au.deepgram.com/v1" },
      { label: "India", baseUrl: "https://api.in.deepgram.com/v1" },
    ]);
    // One console for every region, so no region names a key page of its own.
    expect(deepgram.card?.endpoints?.some((endpoint) => endpoint.keysUrl)).toBe(false);
  });

  it("is the list of hosts the transcriber treats as Deepgram's own", () => {
    expect(KNOWN_PROVIDERS.deepgram.card?.endpoints?.map((endpoint) => endpoint.baseUrl)).toEqual(
      DEEPGRAM_AUDIO_BASE_URLS,
    );
  });

  it("resolves a region an agent names only to one of the card's own endpoints", () => {
    expect(resolveKnownProviderRegion("deepgram", "EU")).toEqual({ baseUrl: "https://api.eu.deepgram.com/v1" });
    expect(resolveKnownProviderRegion("deepgram", "https://api.eu.deepgram.com/v1/")).toEqual({
      baseUrl: "https://api.eu.deepgram.com/v1",
    });
    for (const hostile of ["europe", "https://api.eu.deepgram.com.evil.example/v1", "deepgram", ""]) {
      expect("error" in resolveKnownProviderRegion("deepgram", hostile), hostile).toBe(true);
    }
  });
});

describe("the transcription providers' connections", () => {
  // Every provider the catalogue transcribes with can be connected from the
  // Accounts page (plan one-provider-connection, phase 5), since transcription
  // takes its key from the connection and nothing else. Player One Voice is
  // the platform's own, never connected by an operator.
  const NOT_CONNECTED_HERE = new Set(["player-one-voice"]);

  it("has a connection entry for every provider the catalogue names a transcription model for", () => {
    const transcribers = [
      ...new Set([
        ...curatedDefaultsFor("transcription").map((row) => row.provider),
        ...curatedDefaultsFor("audio-description").map((row) => row.provider),
      ]),
    ].filter((provider) => !NOT_CONNECTED_HERE.has(provider));
    expect(transcribers).toEqual(expect.arrayContaining(["deepgram", "elevenlabs", "groq", "openai"]));
    for (const provider of transcribers) {
      expect(KNOWN_PROVIDERS[provider], provider).toBeDefined();
    }
  });

  it("gives Deepgram and Groq a connect card an agent can use too, and no environment key", () => {
    for (const id of ["deepgram", "groq"]) {
      const known = KNOWN_PROVIDERS[id];
      expect(known, id).toBeDefined();
      expect(known.card?.auth, id).toBe("api_key");
      expect(known.agentConnectableAuth, id).toBe("api_key");
      // GROQ_API_KEY is the platform's own key for Player One Voice, and no key in the environment calls a provider.
      expect(known.envVars, id).toBeUndefined();
      expect(knownProviderCardProblems(known), id).toEqual([]);
      expect(curatedDefaultFor(id, "transcription"), id).toBeDefined();
    }
  });
});

describe("the voice providers' connections", () => {
  // A live call, audio_say and spoken replies take a voice provider's key from
  // its connection (plan one-provider-connection, phase 6), so every provider a
  // live call can use is connected from the Accounts page.
  it("has a connection entry for every voice call provider", () => {
    for (const provider of VOICE_CALL_PROVIDERS) {
      expect(KNOWN_PROVIDERS[provider], provider).toBeDefined();
    }
  });

  it("gives ElevenLabs a connect card an agent can use too, on its host root, and no environment key", () => {
    const known = KNOWN_PROVIDERS.elevenlabs;
    expect(known.card?.auth).toBe("api_key");
    expect(known.agentConnectableAuth).toBe("api_key");
    // ELEVENLABS_API_KEY and XI_API_KEY are never used to call ElevenLabs.
    expect(known.envVars).toBeUndefined();
    expect(knownProviderCardProblems(known)).toEqual([]);
    // Every ElevenLabs path names its own version, so the endpoint is the host the voice paths start under.
    expect(known.baseUrl).toBe(ELEVENLABS_DEFAULT_BASE_URL);
    expect(curatedDefaultFor("elevenlabs", "speech")).toBeDefined();
    expect(curatedDefaultFor("elevenlabs", "transcription")).toBeDefined();
  });
});

describe("runtime-native vs plugin-owned KNOWN_PROVIDERS", () => {
  it("pins RUNTIME_NATIVE_PROVIDER_IDS to the exact runtimeNative entries in KNOWN_PROVIDERS", () => {
    const flagged = Object.values(KNOWN_PROVIDERS)
      .filter((known) => known.runtimeNative === true)
      .map((known) => known.id)
      .toSorted((a, b) => a.localeCompare(b));
    const expected = [...RUNTIME_NATIVE_PROVIDER_IDS].toSorted((a, b) => a.localeCompare(b));
    expect(flagged).toEqual(expected);
  });

  it("pins LIVE_DISCOVERED_CHAT_PROVIDER_IDS to the exact curated:false entries in KNOWN_PROVIDERS", () => {
    const uncurated = Object.values(KNOWN_PROVIDERS)
      .filter((known) => known.curated === false)
      .map((known) => known.id)
      .toSorted((a, b) => a.localeCompare(b));
    const expected = [...LIVE_DISCOVERED_CHAT_PROVIDER_IDS].toSorted((a, b) => a.localeCompare(b));
    expect(uncurated).toEqual(expected);
  });

  it("includes only runtimeNative entries in knownProvidersWithoutPlugin and hides unmounted plugin-owned cards", () => {
    const fallbackIds = new Set(knownProvidersWithoutPlugin(new Set()).map((row) => row.id));
    for (const nativeId of RUNTIME_NATIVE_PROVIDER_IDS) {
      expect(fallbackIds.has(nativeId), `expected runtimeNative provider ${nativeId}`).toBe(true);
    }
    for (const pluginOwnedId of [
      "anthropic",
      "openai",
      "google",
      "xai",
      "kimi",
      "github-copilot",
      "amazon-bedrock",
      "mistral",
      "openrouter",
      "cliproxy",
    ]) {
      expect(fallbackIds.has(pluginOwnedId), `plugin-owned ${pluginOwnedId} must not leak`).toBe(false);
    }
  });

  it("projects deduplicated officialProviderEndpoints across built-in and PLAYER_ONE_EXTRA_PROXY_HOSTS origins at call time", () => {
    for (const id of ["player-one-provider", "player-one-trial"] as const) {
      const defaultEndpoints = officialProviderEndpoints(id);
      expect(defaultEndpoints.length).toBe(new Set(defaultEndpoints).size);
      expect(defaultEndpoints).toEqual([
        "https://providers.1p.dev",
        "https://providers.1p.dev/v1",
        "https://providers.1p.dev/v1beta",
      ]);
    }

    const prev = process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS;
    process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS = "proxy.example.com";
    try {
      for (const id of ["player-one-provider", "player-one-trial"] as const) {
        const endpoints = officialProviderEndpoints(id);
        expect(endpoints.length).toBe(new Set(endpoints).size);
        expect(endpoints).toEqual(
          expect.arrayContaining([
            "https://providers.1p.dev",
            "https://providers.1p.dev/v1",
            "https://providers.1p.dev/v1beta",
            "https://proxy.example.com",
            "https://proxy.example.com/v1",
            "https://proxy.example.com/v1beta",
          ]),
        );
      }
    } finally {
      if (prev === undefined) {
        delete process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS;
      } else {
        process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS = prev;
      }
    }
  });
});
