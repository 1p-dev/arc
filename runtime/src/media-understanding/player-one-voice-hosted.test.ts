import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { playerOneVoiceAccountTest, playerOneVoiceMediaUnderstandingProvider } from "./player-one-voice-provider.js";
import { resolveMediaConnection } from "./provider-connection.js";
import {
  listManagedInfrastructureProviders,
  recordingTranscribersOf,
  transcriptionKindOrder,
} from "./recording-transcriber.js";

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
    const anthropic = {
      type: "api_key",
      provider: "anthropic",
      key: "x",
    } as unknown as AuthProfileCredential;
    expect(isCredentialExtensionInstalled(anthropic, { isExtensionInstalled: () => false })).toBe(false);
    // Only the platform's API key: a Player One Voice sign-in is no shape the platform writes.
    const signIn = {
      type: "oauth",
      provider: PLAYER_ONE_VOICE_PROVIDER_ID,
    } as unknown as AuthProfileCredential;
    expect(isCredentialExtensionInstalled(signIn, { isExtensionInstalled: () => false })).toBe(false);
  });

  it("keeps the platform key in the provider's order", () => {
    const order = resolveAuthProfileOrder({
      store: hostedStore(),
      provider: PLAYER_ONE_VOICE_PROVIDER_ID,
    });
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

describe("Player One Voice via platform proxy without GROQ_API_KEY (T-1211)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("discovers, authorizes, transcribes and tests through the proxy using a models-audience token", async () => {
    let authBaseUrl = "";
    const receivedProxyPaths: string[] = [];
    const receivedAudiences: string[] = [];

    const oidcServer = http.createServer(async (req, res) => {
      if (req.url === "/.well-known/openid-configuration") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: `${authBaseUrl}/`,
            token_endpoint: `${authBaseUrl}/connect/token`,
            jwks_uri: `${authBaseUrl}/.well-known/jwks`,
            token_endpoint_auth_methods_supported: ["client_secret_post"],
            grant_types_supported: ["client_credentials"],
          }),
        );
        return;
      }
      if (req.url === "/connect/token") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        receivedAudiences.push(form.get("audience") ?? "");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "hosted-models-jwt", // secret-scan-ok: unit-test dummy
            token_type: "Bearer",
            expires_in: 300,
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });

    const proxyServer = http.createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer hosted-models-jwt") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad token" } }));
        return;
      }
      receivedProxyPaths.push(`${req.method} ${req.url}`);
      if (req.url === "/groq/openai/v1/audio/transcriptions") {
        for await (const _chunk of req) {
          // drain multipart body
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "proxy hosted transcript" }));
        return;
      }
      if (req.url === "/groq/openai/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "whisper-large-v3-turbo" }] }));
        return;
      }
      res.writeHead(404).end();
    });

    const listen = (server: http.Server) =>
      new Promise<{ url: string; close: () => Promise<void> }>((resolve, reject) => {
        const guard = setTimeout(() => server.close(), 15_000);
        guard.unref();
        server.once("error", (err) => {
          clearTimeout(guard);
          reject(err);
        });
        server.listen(0, "127.0.0.1", () => {
          const { port } = server.address() as AddressInfo;
          resolve({
            url: `http://127.0.0.1:${port}`,
            close: async () => {
              clearTimeout(guard);
              await new Promise<void>((done) => server.close(() => done()));
            },
          });
        });
      });

    const oidc = await listen(oidcServer);
    const proxy = await listen(proxyServer);
    authBaseUrl = oidc.url;

    try {
      vi.stubEnv("GROQ_API_KEY", "");
      vi.stubEnv("PLAYER_ONE_VOICE_BASE_URL", `${proxy.url}/groq`);
      vi.stubEnv("PLAYER_ONE_OIDC_ISSUER", `${oidc.url}/`);
      vi.stubEnv("PLAYER_ONE_OIDC_CLIENT_ID", "hosted-app");
      vi.stubEnv("PLAYER_ONE_OIDC_CLIENT_SECRET", "hosted-secret"); // secret-scan-ok: unit-test dummy

      const emptyStore = { version: 1, profiles: {} } as unknown as AuthProfileStore;
      expect(listManagedInfrastructureProviders()).toContain(PLAYER_ONE_VOICE_PROVIDER_ID);
      expect(
        providerAccessStatus(
          { provider: PLAYER_ONE_VOICE_PROVIDER_ID, kind: "transcription", automatic: true },
          accessDeps(emptyStore),
        ),
      ).toEqual({
        ok: true,
        provider: PLAYER_ONE_VOICE_PROVIDER_ID,
        profileId: PLATFORM,
      });

      const connection = await resolveMediaConnection({
        providerId: PLAYER_ONE_VOICE_PROVIDER_ID,
        cfg: {},
        entry: { provider: PLAYER_ONE_VOICE_PROVIDER_ID },
        kind: "transcription",
      });
      expect(connection.apiKey).toBe("hosted-models-jwt");

      const transcript = await playerOneVoiceMediaUnderstandingProvider.transcribeAudio!({
        buffer: Buffer.alloc(2048, 3),
        fileName: "clip.ogg",
        mime: "audio/ogg",
        apiKey: connection.apiKey,
        baseUrl: connection.baseUrl,
        timeoutMs: 5_000,
      });
      expect(transcript).toEqual({
        text: "proxy hosted transcript",
        model: "whisper-large-v3-turbo",
      });

      const testOutcome = await playerOneVoiceAccountTest()({
        connection: { apiKey: connection.apiKey }, // secret-scan-ok: unit-test dummy
        signal: AbortSignal.timeout(5_000),
        timeoutSeconds: 5,
      });
      expect(testOutcome).toMatchObject({ ok: true });
      expect(receivedAudiences).toEqual(["models"]);
      expect(receivedProxyPaths).toEqual(["POST /groq/openai/v1/audio/transcriptions", "GET /groq/openai/v1/models"]);
    } finally {
      await Promise.all([oidc.close(), proxy.close()]);
    }
  });
});
