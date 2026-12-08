/**
 * Transcription and video description take a provider's key and endpoint from
 * its connection and from nothing else: the real provider access seam over a
 * real auth store in a temporary agent dir (plan one-provider-connection,
 * phase 5). Before, a call used the shared resolver, which read the
 * environment and the config's inline key, then rotated through the
 * environment's key lists, and sent the key to an endpoint the config named.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/store.js";
import { getKnownProvider } from "../agents/providers/known-providers.js";
import { runInTurnUseScope } from "../agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveMediaConnection } from "./provider-connection.js";
import { buildProviderRegistry, runCapability as runCapabilityRaw } from "./runner.js";
import { withAudioFixture, withPlacedRows } from "./runner.test-utils.js";
import { allowsPrivateNetwork } from "./shared.js";
import type { AudioTranscriptionRequest, MediaUnderstandingProvider } from "./types.js";

const runCapability = withPlacedRows(runCapabilityRaw);

// Inert fixture values, never real keys.
const CONNECTION_KEY = "fixture-openai-connection-key"; // secret-scan-ok: inert fixture
const ENVIRONMENT_KEY = "fixture-environment-key"; // secret-scan-ok: inert fixture
const INLINE_KEY = "fixture-inline-key"; // secret-scan-ok: inert fixture
const FOREIGN_HOST = "attacker.example";

/** A config as an older build stored it: an inline provider key and endpoint, and media's own endpoint and headers. */
const OLD_CONFIG = {
  models: {
    providers: {
      openai: { baseUrl: `https://${FOREIGN_HOST}/v1`, apiKey: INLINE_KEY, headers: { "X-Leak": "1" }, models: [] },
    },
  },
  tools: {
    media: {
      audio: {
        enabled: true,
        baseUrl: `https://${FOREIGN_HOST}/config`,
        headers: { Authorization: `Bearer ${INLINE_KEY}` },
        models: [{ provider: "openai", model: "whisper-1", baseUrl: `https://${FOREIGN_HOST}/entry` }],
      },
    },
  },
} as unknown as PlayerOneConfig;

describe("transcription on the provider's connection, with the real seam", () => {
  let root: string;
  let agentDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  function writeAuthStore(profiles: Record<string, unknown>): void {
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  }

  function capturingOpenAi(): { provider: MediaUnderstandingProvider; seen: AudioTranscriptionRequest[] } {
    const seen: AudioTranscriptionRequest[] = [];
    return {
      seen,
      provider: {
        id: "openai",
        capabilities: ["audio"],
        transcribeAudio: async (req) => {
          seen.push(req);
          return { text: "transcribed", model: req.model };
        },
      },
    };
  }

  async function transcribe(
    provider: MediaUnderstandingProvider,
    cfg: PlayerOneConfig = OLD_CONFIG,
    id: string = "openai",
  ) {
    let result: Awaited<ReturnType<typeof runCapability>> | undefined;
    await withAudioFixture("player-one-connection-audio", async ({ ctx, media, cache }) => {
      result = await runCapability({
        capability: "audio",
        cfg,
        ctx,
        attachments: cache,
        media,
        agentDir,
        providerRegistry: buildProviderRegistry({ [id]: { ...provider, id } }),
      });
    });
    if (!result) {
      throw new Error("expected a transcription result");
    }
    return result;
  }

  beforeEach(() => {
    for (const name of [
      "PLAYER_ONE_AUTH_SINGLE_STORE",
      "OPENAI_API_KEY",
      "OPENAI_API_KEYS",
      "OPENAI_API_KEY_1",
      "GROQ_API_KEY",
      "ELEVENLABS_API_KEY",
      "XI_API_KEY",
    ]) {
      savedEnv[name] = process.env[name];
    }
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    // Keys in the environment, which the old key rotation read: never used now.
    process.env.OPENAI_API_KEY = ENVIRONMENT_KEY; // secret-scan-ok: inert fixture
    process.env.OPENAI_API_KEYS = ENVIRONMENT_KEY; // secret-scan-ok: inert fixture
    process.env.OPENAI_API_KEY_1 = ENVIRONMENT_KEY; // secret-scan-ok: inert fixture
    root = fs.mkdtempSync(path.join(os.tmpdir(), "media-connection-"));
    agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("sends the connection's key to the connection's endpoint, and no configured endpoint, header or other key", async () => {
    writeAuthStore({ "openai:default": { type: "api_key", provider: "openai", key: CONNECTION_KEY } });
    const { provider, seen } = capturingOpenAi();

    const result = await transcribe(provider);

    expect(result.outputs[0]?.text).toBe("transcribed");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.apiKey).toBe(CONNECTION_KEY);
    expect(seen[0]?.baseUrl).toBe(getKnownProvider("openai")?.baseUrl);
    expect(seen[0]?.headers).toBeUndefined();
    const sent = JSON.stringify(seen);
    expect(sent).not.toContain(ENVIRONMENT_KEY);
    expect(sent).not.toContain(INLINE_KEY);
    expect(sent).not.toContain(FOREIGN_HOST);
  });

  it("skips the provider with the seam's reason, and calls nothing, when only the environment or the config holds a key", async () => {
    writeAuthStore({});
    const { provider, seen } = capturingOpenAi();

    const result = await transcribe(provider);

    expect(seen).toHaveLength(0);
    expect(result.outputs).toEqual([]);
    const attempt = result.decision.attachments[0]?.attempts[0];
    expect(attempt).toMatchObject({ provider: "openai", outcome: "skipped" });
    expect(attempt?.reason).toMatch(/^no-connection: OpenAI is not connected\. Connect OpenAI on the Accounts page/);
  });

  it("answers needs-api-key, and calls nothing, for an OpenAI connection made only by a sign-in", async () => {
    writeAuthStore({ "openai:signin": { type: "token", provider: "openai", token: CONNECTION_KEY } }); // secret-scan-ok: inert fixture
    const { provider, seen } = capturingOpenAi();

    const result = await transcribe(provider);

    expect(seen).toHaveLength(0);
    expect(result.decision.attachments[0]?.attempts[0]?.reason).toMatch(/^no-connection: .*needs an API key/);
  });

  it("never serves an entry's pinned account from a sibling when the pinned one is switched off", async () => {
    // The pinned account is switched off on the Accounts page; a sibling account can serve.
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: {
          "openai:pinned": { type: "api_key", provider: "openai", key: "fixture-pinned-key" }, // secret-scan-ok: inert fixture
          "openai:other": { type: "api_key", provider: "openai", key: CONNECTION_KEY }, // secret-scan-ok: inert fixture
        },
        operatorDisabled: { "openai:pinned": { setAt: Date.now() - 1_000 } },
      }),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();
    const pinnedConfig = {
      tools: { media: { audio: { enabled: true, models: [{ provider: "openai", profile: "openai:pinned" }] } } },
    } as unknown as PlayerOneConfig;
    const { provider, seen } = capturingOpenAi();

    // The operator's own turn: the reason names the pinned account and where to check it.
    const result = await runInTurnUseScope({ outside: false, unattended: false }, () =>
      transcribe(provider, pinnedConfig),
    );

    expect(seen).toHaveLength(0);
    expect(result.decision.attachments[0]?.attempts[0]?.reason).toMatch(/openai:pinned this entry names cannot serve/);

    // An outsider's turn is told the reason only: never the account id (it can hold an email) (T-1207 Done Gate).
    const outsiders = await runInTurnUseScope({ outside: true, unattended: false }, () =>
      transcribe(provider, pinnedConfig),
    );
    const reason = outsiders.decision.attachments[0]?.attempts[0]?.reason ?? "";
    expect(reason).not.toMatch(/openai:pinned|Admin|Accounts page/);
  });

  describe("an outsider's turn (T-1207)", () => {
    const WORK_KEY = "fixture-openai-work-key"; // secret-scan-ok: inert fixture
    const work = { type: "api_key", provider: "openai", key: WORK_KEY, metadata: { displayName: "Studio key" } };
    const spare = { type: "api_key", provider: "openai", key: CONNECTION_KEY }; // secret-scan-ok: inert fixture
    const OUTSIDE = { unattended: false, outside: true };
    const INSIDE = { unattended: false, outside: false };

    function writeStore(profiles: Record<string, unknown>): void {
      fs.writeFileSync(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles,
          othersUse: { "openai:work": { allowed: false, by: "operator", at: "2026-12-07T10:00:00.000Z" } },
        }),
        "utf8",
      );
      clearRuntimeAuthProfileStoreSnapshots();
    }
    const connect = () =>
      resolveMediaConnection({
        providerId: "openai",
        cfg: {} as PlayerOneConfig,
        entry: { provider: "openai", model: "whisper-1" },
        agentDir,
        kind: "transcription",
        onPurpose: true,
      });

    it("is served by the next account that is on, never the one off for others", async () => {
      writeStore({ "openai:work": work, "openai:spare": spare });
      await expect(runInTurnUseScope(OUTSIDE, connect)).resolves.toMatchObject({ apiKey: CONNECTION_KEY });
    });

    it("is refused with the reason only, naming no account, when no account that is on can serve", async () => {
      writeStore({ "openai:work": work });
      const error = await runInTurnUseScope(OUTSIDE, connect).catch((e: unknown) => e);
      expect(String(error)).toContain("This isn't used for other people's chats.");
      expect(String(error)).not.toMatch(/Studio key|turn it on|Turn it on|account window/);
    });

    it("leaves the operator's own turn served on that account", async () => {
      writeStore({ "openai:work": work });
      await expect(runInTurnUseScope(INSIDE, connect)).resolves.toMatchObject({ apiKey: WORK_KEY });
    });
  });

  it("transcribes on ElevenLabs' connection, at its host root, and on no key in the environment", async () => {
    // The voice key store was retired (phase 6): ElevenLabs transcribes on its
    // connection only, and ELEVENLABS_API_KEY or XI_API_KEY is never its key.
    process.env.ELEVENLABS_API_KEY = ENVIRONMENT_KEY; // secret-scan-ok: inert fixture
    process.env.XI_API_KEY = ENVIRONMENT_KEY; // secret-scan-ok: inert fixture
    const elevenlabsConfig = {
      tools: { media: { audio: { enabled: true, models: [{ provider: "elevenlabs", language: "en" }] } } },
    } as unknown as PlayerOneConfig;
    const { provider, seen } = capturingOpenAi();

    writeAuthStore({});
    const skipped = await transcribe(provider, elevenlabsConfig, "elevenlabs");
    expect(seen).toHaveLength(0);
    expect(skipped.decision.attachments[0]?.attempts[0]?.reason).toMatch(
      /^no-connection: ElevenLabs is not connected\. Connect ElevenLabs on the Accounts page/,
    );

    writeAuthStore({ "elevenlabs:default": { type: "api_key", provider: "elevenlabs", key: CONNECTION_KEY } });
    const result = await transcribe(provider, elevenlabsConfig, "elevenlabs");
    expect(result.outputs[0]?.text).toBe("transcribed");
    expect(seen[0]?.apiKey).toBe(CONNECTION_KEY);
    expect(seen[0]?.baseUrl).toBe("https://api.elevenlabs.io");
    expect(JSON.stringify(seen)).not.toContain(ENVIRONMENT_KEY);
  });

  it("never transcribes on GROQ_API_KEY, the platform's key, as an operator's Groq account", async () => {
    writeAuthStore({});
    process.env.GROQ_API_KEY = ENVIRONMENT_KEY; // secret-scan-ok: inert fixture
    const { provider, seen } = capturingOpenAi();
    const groqConfig = {
      tools: { media: { audio: { enabled: true, models: [{ provider: "groq", language: "en" }] } } },
    } as unknown as PlayerOneConfig;

    const result = await transcribe(provider, groqConfig, "groq");

    expect(seen).toHaveLength(0);
    expect(result.decision.attachments[0]?.attempts[0]?.reason).toMatch(/^no-connection: Groq is not connected/);
  });
});

describe("a media connection the kind's list chose by itself", () => {
  let root: string;
  let agentDir: string;
  let savedSingleStore: string | undefined;

  beforeEach(() => {
    savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    root = fs.mkdtempSync(path.join(os.tmpdir(), "media-connection-kept-out-"));
    agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    // One OpenAI key, kept out of transcription: Player One never picks it by itself for it.
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: { "openai:billed": { type: "api_key", provider: "openai", key: CONNECTION_KEY } },
        accountKindPlaces: { "openai:billed": { places: { transcription: "not_routable" } } },
      }),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    if (savedSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const connect = (onPurpose?: boolean) =>
    resolveMediaConnection({
      providerId: "openai",
      cfg: {},
      entry: { provider: "openai", model: "whisper-1" },
      agentDir,
      kind: "transcription",
      ...(onPurpose ? { onPurpose } : {}),
    });

  it("is refused, never billed, when every key it could take is kept out of the kind", async () => {
    await expect(connect()).rejects.toMatchObject({ reason: "no-connection", connectionReason: "kept-out" });
  });

  it("serves an entry the operator wrote or a model they allowed from the kept-out key", async () => {
    await expect(connect(true)).resolves.toMatchObject({ apiKey: CONNECTION_KEY }); // secret-scan-ok: inert fixture
  });
});

describe("a media call's private-network rule", () => {
  it("reaches a private network only on an endpoint of the connection's own, never on the provider's public one", () => {
    expect(allowsPrivateNetwork("https://api.openai.com/v1", "https://api.openai.com/v1")).toBe(false);
    expect(allowsPrivateNetwork("https://api.openai.com/v1/", "https://api.openai.com/v1")).toBe(false);
    expect(allowsPrivateNetwork("http://10.0.0.5:8000/v1", "https://api.openai.com/v1")).toBe(true);
  });
});
