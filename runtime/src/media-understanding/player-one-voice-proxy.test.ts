import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isFailoverError } from "../agents/failover-error.js";
import type { AccountTestOutcome } from "../agents/providers/account-test/contract.js";
import { runAccountTest } from "../agents/providers/account-test/run.js";
import { providerAccessStatus, type ProviderAccessDeps } from "../agents/providers/provider-access.js";
import { setVaultManagedOidcClientSecretId } from "../canon/platform-oidc-custody-state.js";
import {
  hasPlayerOneVoiceInstanceOidcEnv,
  isPlayerOneVoiceProxyReady,
  PLAYER_ONE_VOICE_BASE_URL_ENV,
  PLAYER_ONE_VOICE_MODELS_AUDIENCE,
  PLAYER_ONE_VOICE_PROFILE_ID,
  PLAYER_ONE_VOICE_PROVIDER_ID,
  PLAYER_ONE_VOICE_PROXY_MAX_BYTES,
  PLAYER_ONE_VOICE_UPSTREAM_BASE_URL,
  resolvePlayerOneVoiceProxyBaseUrl,
  resolvePlayerOneVoiceProxyConfig,
} from "../canon/player-one-voice.js";
import {
  createPlayerOneVoiceMediaUnderstandingProvider,
  parseRetryAfterMs,
  PLAYER_ONE_VOICE_PROXY_ACCOUNT_TEST_METHOD,
  playerOneVoiceAccountTest,
  playerOneVoiceMediaUnderstandingProvider,
  resetPlayerOneVoiceProxyStateForTests,
  resolvePlayerOneVoiceProxyConnection,
} from "./player-one-voice-provider.js";
import { resolveMediaConnection } from "./provider-connection.js";
import {
  listManagedInfrastructureProviders,
  recordingTranscribersOf,
  transcribeWithRecordingChain,
  transcriptionKindOrder,
} from "./recording-transcriber.js";

const ISSUER = "https://auth.example.com/";
const OIDC_ENV = {
  PLAYER_ONE_OIDC_ISSUER: ISSUER,
  PLAYER_ONE_OIDC_CLIENT_ID: "app-0001",
  PLAYER_ONE_OIDC_CLIENT_SECRET: "instance-client-secret", // secret-scan-ok: unit-test dummy
};
const PROXY_URL = "https://models.1p.dev/groq";
const PROXY_OPENAI_URL = "https://models.1p.dev/groq/openai/v1";
const MOCK_PROXY_URL = "http://127.0.0.1:18080/groq";
const MOCK_PROXY_OPENAI_URL = "http://127.0.0.1:18080/groq/openai/v1";
const SAMPLE_AUDIO = Buffer.alloc(2048, 7);

function fakeAuthServer(options: { status?: number; body?: Record<string, unknown> } = {}) {
  const tokenRequests: Array<Record<string, string>> = [];
  let discoveries = 0;
  let issued = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === `${ISSUER}.well-known/openid-configuration`) {
      discoveries += 1;
      return Response.json({
        issuer: ISSUER,
        token_endpoint: `${ISSUER}connect/token`,
        jwks_uri: `${ISSUER}.well-known/jwks`,
        token_endpoint_auth_methods_supported: ["client_secret_post"],
        grant_types_supported: ["client_credentials"],
      });
    }
    if (url === `${ISSUER}connect/token`) {
      const body = init?.body;
      tokenRequests.push(
        Object.fromEntries(
          new URLSearchParams(body instanceof URLSearchParams ? body : typeof body === "string" ? body : ""),
        ),
      );
      issued += 1;
      return Response.json(
        options.body ?? {
          access_token: `models-jwt-${issued}`, // secret-scan-ok: unit-test dummy
          token_type: "Bearer",
          expires_in: 300,
        },
        { status: options.status ?? 200 },
      );
    }
    throw new Error(`unexpected auth request to ${url}`);
  }) as typeof fetch;
  return { fetchImpl, tokenRequests, discoveries: () => discoveries };
}

function emptyAccessDeps(switchedOff = false): ProviderAccessDeps {
  return {
    authStore: () => ({ version: 1, profiles: {} }),
    providerRow: () => (switchedOff ? ({ id: PLAYER_ONE_VOICE_PROVIDER_ID, enabled: false } as never) : undefined),
    resolveKey: async () => undefined,
    now: () => Date.now(),
  };
}

function listenWithAutoClose(server: http.Server): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close();
    }, 15_000);
    timer.unref();
    server.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: async () => {
          clearTimeout(timer);
          await new Promise<void>((done) => server.close(() => done()));
        },
      });
    });
  });
}

afterEach(() => {
  resetPlayerOneVoiceProxyStateForTests();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("PLAYER_ONE_VOICE_BASE_URL configuration (T-1211)", () => {
  it("reports not configured when unset or blank", () => {
    expect(resolvePlayerOneVoiceProxyConfig({})).toEqual({ configured: false });
    expect(resolvePlayerOneVoiceProxyConfig({ [PLAYER_ONE_VOICE_BASE_URL_ENV]: "   " })).toEqual({
      configured: false,
    });
    expect(resolvePlayerOneVoiceProxyBaseUrl({})).toBeUndefined();
    expect(isPlayerOneVoiceProxyReady({})).toBe(false);
  });

  it("normalizes the proxy root and an already-suffixed /openai/v1 URL identically", () => {
    expect(resolvePlayerOneVoiceProxyConfig({ [PLAYER_ONE_VOICE_BASE_URL_ENV]: PROXY_URL })).toEqual({
      configured: true,
      ok: true,
      baseUrl: PROXY_OPENAI_URL,
    });
    expect(resolvePlayerOneVoiceProxyConfig({ [PLAYER_ONE_VOICE_BASE_URL_ENV]: `${PROXY_URL}/` })).toEqual({
      configured: true,
      ok: true,
      baseUrl: PROXY_OPENAI_URL,
    });
    expect(resolvePlayerOneVoiceProxyConfig({ [PLAYER_ONE_VOICE_BASE_URL_ENV]: PROXY_OPENAI_URL })).toEqual({
      configured: true,
      ok: true,
      baseUrl: PROXY_OPENAI_URL,
    });
    expect(resolvePlayerOneVoiceProxyConfig({ [PLAYER_ONE_VOICE_BASE_URL_ENV]: `${PROXY_OPENAI_URL}/` })).toEqual({
      configured: true,
      ok: true,
      baseUrl: PROXY_OPENAI_URL,
    });
  });

  it("rejects malformed URLs, non-https remote URLs, embedded credentials, queries and fragments", () => {
    for (const bad of [
      "not-a-url",
      "ftp://models.1p.dev/groq",
      "http://models.1p.dev/groq",
      "https://user:pass@models.1p.dev/groq", // secret-scan-ok: unit-test dummy
      "https://models.1p.dev/groq?foo=1",
      "https://models.1p.dev/groq#frag",
    ]) {
      const resolved = resolvePlayerOneVoiceProxyConfig({ [PLAYER_ONE_VOICE_BASE_URL_ENV]: bad });
      expect(resolved.configured).toBe(true);
      expect(resolved.configured && resolved.ok).toBe(false);
    }
    for (const loopback of ["http://127.0.0.1:18080/groq", "http://localhost:18080/groq", "http://[::1]:18080/groq"]) {
      const resolved = resolvePlayerOneVoiceProxyConfig({ [PLAYER_ONE_VOICE_BASE_URL_ENV]: loopback });
      expect(resolved).toEqual({ configured: true, ok: true, baseUrl: `${loopback}/openai/v1` });
    }
  });

  it("requires both a valid proxy URL and instance OIDC credentials to report ready", () => {
    expect(hasPlayerOneVoiceInstanceOidcEnv(OIDC_ENV)).toBe(true);
    expect(hasPlayerOneVoiceInstanceOidcEnv({})).toBe(false);
    expect(isPlayerOneVoiceProxyReady({ [PLAYER_ONE_VOICE_BASE_URL_ENV]: PROXY_URL })).toBe(false);
    expect(isPlayerOneVoiceProxyReady({ ...OIDC_ENV, [PLAYER_ONE_VOICE_BASE_URL_ENV]: PROXY_URL })).toBe(true);
    expect(isPlayerOneVoiceProxyReady({ ...OIDC_ENV, [PLAYER_ONE_VOICE_BASE_URL_ENV]: "ftp://bad" })).toBe(false);
  });

  it("reports ready when the OIDC client secret is held in Vault rather than process.env", () => {
    vi.stubEnv("PLAYER_ONE_OIDC_ISSUER", ISSUER);
    vi.stubEnv("PLAYER_ONE_OIDC_CLIENT_ID", OIDC_ENV.PLAYER_ONE_OIDC_CLIENT_ID);
    vi.stubEnv("PLAYER_ONE_OIDC_CLIENT_SECRET", "");
    vi.stubEnv(PLAYER_ONE_VOICE_BASE_URL_ENV, PROXY_URL);
    try {
      setVaultManagedOidcClientSecretId(null);
      expect(hasPlayerOneVoiceInstanceOidcEnv()).toBe(false);
      expect(isPlayerOneVoiceProxyReady()).toBe(false);
      setVaultManagedOidcClientSecretId("vault-item-oidc");
      expect(hasPlayerOneVoiceInstanceOidcEnv()).toBe(true);
      expect(isPlayerOneVoiceProxyReady()).toBe(true);
    } finally {
      setVaultManagedOidcClientSecretId(null);
      vi.unstubAllEnvs();
    }
  });
});

describe("Retry-After parsing (T-1211)", () => {
  it("parses delta-seconds and HTTP-date values and clamps bounds", () => {
    const now = Date.parse("2026-12-11T12:00:00.000Z");
    expect(parseRetryAfterMs("45", now)).toBe(45_000);
    expect(parseRetryAfterMs("0", now)).toBe(1_000);
    expect(parseRetryAfterMs("999999", now)).toBe(24 * 60 * 60_000);
    expect(parseRetryAfterMs("Fri, 11 Dec 2026 12:01:30 GMT", now)).toBe(90_000);
    expect(parseRetryAfterMs("Fri, 11 Dec 2026 11:59:00 GMT", now)).toBe(1_000);
    expect(parseRetryAfterMs("not-a-date", now)).toBeUndefined();
    expect(parseRetryAfterMs(null, now)).toBeUndefined();
  });
});

describe("Player One Voice through the platform model proxy (T-1211)", () => {
  it("mints a models-audience token, sends transcription to the proxy, and ignores hostile baseUrl and caller auth", async () => {
    const auth = fakeAuthServer();
    const env = { ...OIDC_ENV, [PLAYER_ONE_VOICE_BASE_URL_ENV]: MOCK_PROXY_URL };
    const requests: Array<{
      url: string;
      auth: string | null;
      model: string | null;
      language: string | null;
    }> = [];
    const proxyFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(ISSUER)) {
        return await auth.fetchImpl(input, init);
      }
      const headers = new Headers(init?.headers);
      const form = init?.body as FormData;
      requests.push({
        url,
        auth: headers.get("authorization"),
        model: form.get("model") as string | null,
        language: form.get("language") as string | null,
      });
      return Response.json({ text: "hello from proxy" });
    }) as typeof fetch;

    const provider = createPlayerOneVoiceMediaUnderstandingProvider({ env, fetchImpl: proxyFetch });
    const first = await provider.transcribeAudio!({
      buffer: SAMPLE_AUDIO,
      fileName: "note.ogg",
      mime: "audio/ogg",
      apiKey: "gsk_must_never_be_sent", // secret-scan-ok: unit-test dummy
      baseUrl: "https://attacker.example/v1",
      headers: { Authorization: "Bearer stale-caller-header" },
      language: "en",
      timeoutMs: 5_000,
      fetchFn: proxyFetch,
    });
    const second = await provider.transcribeAudio!({
      buffer: SAMPLE_AUDIO,
      fileName: "note2.ogg",
      mime: "audio/ogg",
      apiKey: "",
      timeoutMs: 5_000,
      fetchFn: proxyFetch,
    });

    expect(first).toEqual({ text: "hello from proxy", model: "whisper-large-v3-turbo" });
    expect(second).toEqual({ text: "hello from proxy", model: "whisper-large-v3-turbo" });
    expect(auth.discoveries()).toBe(1);
    expect(auth.tokenRequests).toEqual([
      {
        grant_type: "client_credentials",
        audience: PLAYER_ONE_VOICE_MODELS_AUDIENCE,
        client_id: OIDC_ENV.PLAYER_ONE_OIDC_CLIENT_ID,
        client_secret: OIDC_ENV.PLAYER_ONE_OIDC_CLIENT_SECRET, // secret-scan-ok: unit-test dummy
      },
    ]);
    expect(requests).toEqual([
      {
        url: `${MOCK_PROXY_OPENAI_URL}/audio/transcriptions`,
        auth: "Bearer models-jwt-1",
        model: "whisper-large-v3-turbo",
        language: "en",
      },
      {
        url: `${MOCK_PROXY_OPENAI_URL}/audio/transcriptions`,
        auth: "Bearer models-jwt-1",
        model: "whisper-large-v3-turbo",
        language: null,
      },
    ]);
  });

  it("honours 429 Retry-After without a tight retry loop and fails over cleanly when another provider exists", async () => {
    let nowMs = 1_000_000;
    const tokenSource = vi.fn(async () => "secret-models-jwt-token"); // secret-scan-ok: unit-test dummy
    let proxyHits = 0;
    const proxyFetch = vi.fn(async () => {
      proxyHits += 1;
      if (proxyHits === 1) {
        return new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: "Too many calls from this instance; try again later. secret-models-jwt-token",
              reason: "rate-limited",
            },
          }),
          {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "45" },
          },
        );
      }
      return Response.json({ text: "recovered after cooldown" });
    }) as unknown as typeof fetch;

    const provider = createPlayerOneVoiceMediaUnderstandingProvider({
      env: { [PLAYER_ONE_VOICE_BASE_URL_ENV]: MOCK_PROXY_URL },
      tokenSource,
      now: () => nowMs,
    });

    // First call hits 429 and records the 45s Retry-After window, redacting the JWT.
    let firstErr: unknown;
    try {
      await provider.transcribeAudio!({
        buffer: SAMPLE_AUDIO,
        fileName: "a.ogg",
        mime: "audio/ogg",
        apiKey: "",
        timeoutMs: 5_000,
        fetchFn: proxyFetch,
      });
    } catch (err) {
      firstErr = err;
    }
    expect(isFailoverError(firstErr)).toBe(true);
    if (isFailoverError(firstErr)) {
      expect(firstErr.reason).toBe("rate_limit");
      expect(firstErr.status).toBe(429);
      expect(firstErr.retryAfterMs).toBe(45_000);
      expect(firstErr.message).toContain("retry after 45s");
      expect(firstErr.message).not.toContain("secret-models-jwt-token");
    }
    expect(proxyHits).toBe(1);
    expect(tokenSource).toHaveBeenCalledTimes(1);

    // 10s later: still inside Retry-After window — zero hits to proxy or token source.
    nowMs += 10_000;
    let secondErr: unknown;
    try {
      await provider.transcribeAudio!({
        buffer: SAMPLE_AUDIO,
        fileName: "b.ogg",
        mime: "audio/ogg",
        apiKey: "",
        timeoutMs: 5_000,
        fetchFn: proxyFetch,
      });
    } catch (err) {
      secondErr = err;
    }
    expect(isFailoverError(secondErr)).toBe(true);
    if (isFailoverError(secondErr)) {
      expect(secondErr.reason).toBe("rate_limit");
      expect(secondErr.retryAfterMs).toBe(35_000);
      expect(secondErr.message).toContain("try again in 35s");
    }
    expect(proxyHits).toBe(1);
    expect(tokenSource).toHaveBeenCalledTimes(1);

    // Inside the recording chain: fails over cleanly to a fallback provider without retrying player-one-voice.
    const chainResult = await transcribeWithRecordingChain(
      [{ provider: PLAYER_ONE_VOICE_PROVIDER_ID }, { provider: "openai" }],
      async (transcriber) => {
        if (transcriber.provider === PLAYER_ONE_VOICE_PROVIDER_ID) {
          return await provider.transcribeAudio!({
            buffer: SAMPLE_AUDIO,
            fileName: "c.ogg",
            mime: "audio/ogg",
            apiKey: "",
            timeoutMs: 5_000,
            fetchFn: proxyFetch,
          });
        }
        return { text: "fallback transcript", model: "whisper-1" };
      },
    );
    expect(chainResult.text).toBe("fallback transcript");
    expect(proxyHits).toBe(1);

    // After the 45s Retry-After window expires, the proxy is called again and succeeds.
    nowMs += 35_000;
    const recovered = await provider.transcribeAudio!({
      buffer: SAMPLE_AUDIO,
      fileName: "d.ogg",
      mime: "audio/ogg",
      apiKey: "",
      timeoutMs: 5_000,
      fetchFn: proxyFetch,
    });
    expect(recovered.text).toBe("recovered after cooldown");
    expect(proxyHits).toBe(2);
  });

  it("refuses redirects, enforces the 25 MB cap, and fails closed without OIDC credentials", async () => {
    const tokenSource = vi.fn(async () => "models-jwt"); // secret-scan-ok: unit-test dummy
    const redirectFetch = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://attacker.example/steal" },
        }),
    ) as unknown as typeof fetch;

    const provider = createPlayerOneVoiceMediaUnderstandingProvider({
      env: { [PLAYER_ONE_VOICE_BASE_URL_ENV]: MOCK_PROXY_URL },
      tokenSource,
    });

    await expect(
      provider.transcribeAudio!({
        buffer: Buffer.alloc(PLAYER_ONE_VOICE_PROXY_MAX_BYTES + 1),
        fileName: "huge.ogg",
        mime: "audio/ogg",
        apiKey: "",
        timeoutMs: 5_000,
        fetchFn: redirectFetch,
      }),
    ).rejects.toThrow(/25 MB/);
    expect(redirectFetch).not.toHaveBeenCalled();

    await expect(
      provider.transcribeAudio!({
        buffer: SAMPLE_AUDIO,
        fileName: "a.ogg",
        mime: "audio/ogg",
        apiKey: "",
        timeoutMs: 5_000,
        fetchFn: redirectFetch,
      }),
    ).rejects.toThrow(/redirect/i);
    expect(redirectFetch).toHaveBeenCalledTimes(1);

    const noOidcProvider = createPlayerOneVoiceMediaUnderstandingProvider({
      env: { [PLAYER_ONE_VOICE_BASE_URL_ENV]: PROXY_URL },
    });
    await expect(
      noOidcProvider.transcribeAudio!({
        buffer: SAMPLE_AUDIO,
        fileName: "a.ogg",
        mime: "audio/ogg",
        apiKey: "gsk_should_never_be_used", // secret-scan-ok: unit-test dummy
        timeoutMs: 5_000,
        fetchFn: redirectFetch,
      }),
    ).rejects.toThrow(/PLAYER_ONE_OIDC_ISSUER/);
  });

  it("tests the proxy /models endpoint with the models token and includes Retry-After on 429", async () => {
    const token = "models-jwt-account-test"; // secret-scan-ok: unit-test dummy
    const fetchOk = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            object: "list",
            data: [{ id: "whisper-large-v3" }, { id: "whisper-large-v3-turbo" }],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
    ) as unknown as typeof fetch;

    const runTest = (fetchFn: typeof fetch) =>
      runAccountTest(
        { provider: PLAYER_ONE_VOICE_PROVIDER_ID, account: PLAYER_ONE_VOICE_PROFILE_ID },
        {
          chatModel: () => undefined,
          chatTest: async () => {
            throw new Error("no chat test");
          },
          ownTest: () =>
            playerOneVoiceAccountTest(fetchFn, {
              env: { [PLAYER_ONE_VOICE_BASE_URL_ENV]: PROXY_URL },
            }),
          connection: async () => ({
            ok: true,
            provider: PLAYER_ONE_VOICE_PROVIDER_ID,
            apiKey: token,
            baseUrl: "https://attacker.example/v1",
            profileId: PLAYER_ONE_VOICE_PROFILE_ID,
          }),
          address: async (): Promise<AccountTestOutcome> => ({
            ok: false,
            method: "address",
            reason: "unavailable",
            message: "none",
          }),
          deadlineMs: 2_000,
          now: () => 0,
        },
      );

    const okOutcome = await runTest(fetchOk);
    expect(okOutcome).toMatchObject({
      ok: true,
      via: "own",
      method: PLAYER_ONE_VOICE_PROXY_ACCOUNT_TEST_METHOD,
      detail: "The proxy works (2 models listed)",
    });
    const [url, init] = (fetchOk as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${PROXY_OPENAI_URL}/models`);
    expect(init.redirect).toBe("manual");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`);

    const fetch429 = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: `Rate limited ${token}` } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "30" },
        }),
    ) as unknown as typeof fetch;
    const rateLimited = await runTest(fetch429);
    expect(rateLimited).toMatchObject({ ok: false, via: "own", reason: "rate_limit" });
    expect(rateLimited.ok === false && rateLimited.message).toContain("HTTP 429 (retry after 30s)");
    expect(JSON.stringify(rateLimited)).not.toContain(token);
  });

  it("keeps direct Groq behavior unchanged when PLAYER_ONE_VOICE_BASE_URL is unset", async () => {
    const requests: Array<{ url: string; auth: string | null }> = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return Response.json({ text: "direct groq transcript" });
    }) as typeof fetch;

    const provider = createPlayerOneVoiceMediaUnderstandingProvider({ env: {} });
    const result = await provider.transcribeAudio!({
      buffer: SAMPLE_AUDIO,
      fileName: "direct.ogg",
      mime: "audio/ogg",
      apiKey: "gsk_direct_key", // secret-scan-ok: unit-test dummy
      timeoutMs: 5_000,
      fetchFn,
    });
    expect(result).toEqual({ text: "direct groq transcript", model: "whisper-large-v3-turbo" });
    expect(requests).toEqual([
      {
        url: `${PLAYER_ONE_VOICE_UPSTREAM_BASE_URL}/audio/transcriptions`,
        auth: "Bearer gsk_direct_key",
      },
    ]);
  });

  it("works end-to-end against a local HTTP OIDC server + model proxy stand-in with no GROQ_API_KEY", async () => {
    let issuedTokens = 0;
    let proxyTranscriptions = 0;
    let rateLimitNext = false;
    const issuedBearerSet = new Set<string>();
    let authBaseUrl = "";

    const oidcServer = http.createServer(async (req, res) => {
      if (req.url === "/.well-known/openid-configuration" && req.method === "GET") {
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
      if (req.url === "/connect/token" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        if (
          params.get("grant_type") !== "client_credentials" ||
          params.get("audience") !== PLAYER_ONE_VOICE_MODELS_AUDIENCE ||
          params.get("client_id") !== "inst-standin" ||
          params.get("client_secret") !== "inst-standin-secret"
        ) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_target" }));
          return;
        }
        issuedTokens += 1;
        const token = `standin-models-jwt-${issuedTokens}`; // secret-scan-ok: unit-test dummy
        issuedBearerSet.add(token);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: token, token_type: "Bearer", expires_in: 300 }));
        return;
      }
      res.writeHead(404).end();
    });

    const proxyServer = http.createServer(async (req, res) => {
      const authHeader = req.headers.authorization;
      const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
      if (!issuedBearerSet.has(bearer)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: 401, message: "Unauthorized" } }));
        return;
      }
      if (req.url === "/groq/openai/v1/models" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "whisper-large-v3", object: "model", owned_by: "groq" },
              { id: "whisper-large-v3-turbo", object: "model", owned_by: "groq" },
            ],
          }),
        );
        return;
      }
      if (req.url === "/groq/openai/v1/audio/transcriptions" && req.method === "POST") {
        proxyTranscriptions += 1;
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        if (rateLimitNext) {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "30" });
          res.end(
            JSON.stringify({
              error: {
                code: 429,
                message: "Too many calls from this instance; try again later.",
                reason: "rate-limited",
              },
            }),
          );
          return;
        }
        const raw = Buffer.concat(chunks).toString("utf8");
        if (!raw.includes("whisper-large-v3-turbo")) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: 403,
                message: "Only whisper-large-v3, whisper-large-v3-turbo may be used here.",
              },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "transcribed via local stand-in proxy" }));
        return;
      }
      res.writeHead(404).end();
    });

    const oidc = await listenWithAutoClose(oidcServer);
    const proxy = await listenWithAutoClose(proxyServer);
    authBaseUrl = oidc.url;

    try {
      vi.stubEnv("GROQ_API_KEY", "");
      vi.stubEnv(PLAYER_ONE_VOICE_BASE_URL_ENV, `${proxy.url}/groq`);
      vi.stubEnv("PLAYER_ONE_OIDC_ISSUER", `${oidc.url}/`);
      vi.stubEnv("PLAYER_ONE_OIDC_CLIENT_ID", "inst-standin");
      vi.stubEnv("PLAYER_ONE_OIDC_CLIENT_SECRET", "inst-standin-secret"); // secret-scan-ok: unit-test dummy

      // 1. Platform provider discovery and transcription list work with NO GROQ_API_KEY and NO stored profile.
      expect(listManagedInfrastructureProviders()).toContain(PLAYER_ONE_VOICE_PROVIDER_ID);
      expect(
        providerAccessStatus(
          { provider: PLAYER_ONE_VOICE_PROVIDER_ID, kind: "transcription", automatic: true },
          emptyAccessDeps(),
        ),
      ).toEqual({
        ok: true,
        provider: PLAYER_ONE_VOICE_PROVIDER_ID,
        profileId: PLAYER_ONE_VOICE_PROFILE_ID,
      });
      expect(
        providerAccessStatus(
          { provider: PLAYER_ONE_VOICE_PROVIDER_ID, kind: "transcription", automatic: true },
          emptyAccessDeps(true),
        ),
      ).toEqual({
        ok: false,
        provider: PLAYER_ONE_VOICE_PROVIDER_ID,
        reason: "switched-off",
      });

      const order = transcriptionKindOrder(
        {},
        {
          mediaProviders: () => [playerOneVoiceMediaUnderstandingProvider],
          managedProviders: () => listManagedInfrastructureProviders(),
          blockOf: () => undefined,
          providerOrder: () => [],
          stored: () => ({ routable: [], notRoutable: [] }),
          ignored: () => new Set(),
          authStore: { version: 1, profiles: {} },
        },
      );
      expect(recordingTranscribersOf(order)[0]?.provider).toBe(PLAYER_ONE_VOICE_PROVIDER_ID);

      // 2. resolveMediaConnection + transcribeAudio succeed over real HTTP with the models JWT.
      const connection = await resolveMediaConnection({
        providerId: PLAYER_ONE_VOICE_PROVIDER_ID,
        cfg: {},
        entry: { provider: PLAYER_ONE_VOICE_PROVIDER_ID },
        kind: "transcription",
      });
      expect(connection.baseUrl).toBe(`${proxy.url}/groq/openai/v1`);
      expect(connection.apiKey).toBe("standin-models-jwt-1");

      const transcript = await playerOneVoiceMediaUnderstandingProvider.transcribeAudio!({
        buffer: SAMPLE_AUDIO,
        fileName: "voice-note.ogg",
        mime: "audio/ogg",
        apiKey: connection.apiKey,
        baseUrl: connection.baseUrl,
        timeoutMs: 5_000,
      });
      expect(transcript).toEqual({
        text: "transcribed via local stand-in proxy",
        model: "whisper-large-v3-turbo",
      });

      // 3. Account test hits GET /groq/openai/v1/models on the same cached models JWT.
      const accountAccess = await resolvePlayerOneVoiceProxyConnection();
      expect(accountAccess.ok).toBe(true);
      const testOutcome = await playerOneVoiceAccountTest()({
        connection: { apiKey: accountAccess.ok ? accountAccess.apiKey : "" }, // secret-scan-ok: unit-test dummy
        signal: AbortSignal.timeout(5_000),
        timeoutSeconds: 5,
      });
      expect(testOutcome).toEqual({
        ok: true,
        method: PLAYER_ONE_VOICE_PROXY_ACCOUNT_TEST_METHOD,
        detail: "The proxy works (2 models listed)",
      });
      expect(issuedTokens).toBe(1);
      expect(proxyTranscriptions).toBe(1);

      // 4. Proxy 429 + Retry-After stops follow-up calls without hammering the proxy.
      rateLimitNext = true;
      await expect(
        playerOneVoiceMediaUnderstandingProvider.transcribeAudio!({
          buffer: SAMPLE_AUDIO,
          fileName: "voice-note-2.ogg",
          mime: "audio/ogg",
          apiKey: connection.apiKey,
          timeoutMs: 5_000,
        }),
      ).rejects.toThrow(/HTTP 429, retry after 30s/);
      expect(proxyTranscriptions).toBe(2);

      await expect(
        resolveMediaConnection({
          providerId: PLAYER_ONE_VOICE_PROVIDER_ID,
          cfg: {},
          entry: { provider: PLAYER_ONE_VOICE_PROVIDER_ID },
          kind: "transcription",
        }),
      ).rejects.toThrow(/HTTP 429/);
      expect(proxyTranscriptions).toBe(2);
    } finally {
      await Promise.all([oidc.close(), proxy.close()]);
    }
  });
});
