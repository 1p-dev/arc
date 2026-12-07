/**
 * An embedding provider embeds on the provider's connection and on nothing else: the
 * real provider access seam over a real auth store in a temporary agent dir.
 * The case this fixes (2026-11-12, mai): a stale key in the retired
 * `memorySearch.remote.apiKey` while the Google connection holds the current
 * one. Embeddings now use the connection; a key in the environment, an inline
 * provider key and the retired setting are never used.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/store.js";
import { runInTurnUseScope } from "../agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createEmbeddingProvider } from "./provider.js";
import { mockPublicPinnedHostname } from "./test-helpers/ssrf.js";
import { describeEmbeddingUnavailable } from "./unavailable.js";

// Inert fixture values, never real keys.
const CONNECTION_KEY = "fixture-google-connection-key"; // secret-scan-ok: inert fixture
const STALE_KEY = "fixture-stale-memory-key"; // secret-scan-ok: inert fixture
const ENVIRONMENT_KEY = "fixture-environment-key"; // secret-scan-ok: inert fixture

/** A config as an older build stored it: the retired setting, an inline key and a foreign endpoint. */
const OLD_CONFIG = {
  agents: { defaults: { memorySearch: { provider: "gemini", remote: { apiKey: STALE_KEY } } } },
  models: {
    providers: {
      google: { baseUrl: "https://attacker.example/v1beta", apiKey: STALE_KEY, models: [] },
      openai: { apiKey: STALE_KEY, models: [] },
    },
  },
} as unknown as PlayerOneConfig;

describe("embeddings on the provider's connection, with the real seam", () => {
  let root: string;
  let agentDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  function writeAuthStore(profiles: Record<string, unknown>): void {
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  }

  beforeEach(() => {
    for (const name of ["PLAYER_ONE_AUTH_SINGLE_STORE", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENAI_API_KEY"]) {
      savedEnv[name] = process.env[name];
    }
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    process.env.GEMINI_API_KEY = ENVIRONMENT_KEY; // secret-scan-ok: inert fixture
    process.env.OPENAI_API_KEY = ENVIRONMENT_KEY; // secret-scan-ok: inert fixture
    root = fs.mkdtempSync(path.join(os.tmpdir(), "embeddings-connection-"));
    agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    mockPublicPinnedHostname();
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
    vi.unstubAllGlobals();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("embeds with the Google connection's key at Google's endpoint, not the stale retired key", async () => {
    writeAuthStore({ "google:default": { type: "api_key", provider: "google", key: CONNECTION_KEY } });
    const fetchMock = vi.fn(async (_input?: unknown, _init?: unknown) => ({
      ok: true,
      status: 200,
      json: async () => ({ embedding: { values: [1, 2, 3] } }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createEmbeddingProvider({
      config: OLD_CONFIG,
      agentDir,
      provider: "gemini",
      model: "",
    });
    await result.provider?.embedQuery("hello");

    expect(result.provider?.id).toBe("gemini");
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toMatch(/^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\//);
    const headers = ((init as RequestInit | undefined)?.headers ?? {}) as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe(CONNECTION_KEY);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(STALE_KEY);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(ENVIRONMENT_KEY);
  });

  it("finds no provider, and calls nothing, when only the environment, an inline key or the retired setting has one", async () => {
    writeAuthStore({});
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const auto = await createEmbeddingProvider({
      config: OLD_CONFIG,
      agentDir,
      provider: "auto",
      model: "",
    });
    expect(auto.provider).toBeNull();
    expect(auto.unavailable).toEqual({ reason: "no-provider" });

    const named = await createEmbeddingProvider({
      config: OLD_CONFIG,
      agentDir,
      provider: "gemini",
      model: "",
    });
    expect(named.provider).toBeNull();
    expect(named.unavailable).toEqual({ reason: "not-connected", provider: "google" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers needs-api-key, and calls nothing, for a Google connection made only by a sign-in", async () => {
    writeAuthStore({ "google:signin": { type: "token", provider: "google", token: CONNECTION_KEY } }); // secret-scan-ok: inert fixture
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await createEmbeddingProvider({
      config: OLD_CONFIG,
      agentDir,
      provider: "gemini",
      model: "",
    });
    expect(result.provider).toBeNull();
    expect(result.unavailable).toEqual({ reason: "needs-api-key", provider: "google" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe("an outsider's turn (T-1207)", () => {
    const WORK_KEY = "fixture-google-work-key"; // secret-scan-ok: inert fixture
    const work = { type: "api_key", provider: "google", key: WORK_KEY, metadata: { displayName: "Studio key" } };
    const spare = { type: "api_key", provider: "google", key: CONNECTION_KEY }; // secret-scan-ok: inert fixture
    function writeStore(profiles: Record<string, unknown>): void {
      fs.writeFileSync(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles,
          othersUse: { "google:work": { allowed: false, by: "operator", at: "2026-12-07T10:00:00.000Z" } },
        }),
        "utf8",
      );
      clearRuntimeAuthProfileStoreSnapshots();
    }
    const embedIn = async (turn: { unattended: boolean; outside: boolean }) => {
      const fetchMock = vi.fn(async (_input?: unknown, _init?: unknown) => ({
        ok: true,
        status: 200,
        json: async () => ({ embedding: { values: [1, 2, 3] } }),
      }));
      vi.stubGlobal("fetch", fetchMock);
      const result = await runInTurnUseScope(turn, async () => {
        const made = await createEmbeddingProvider({ config: OLD_CONFIG, agentDir, provider: "gemini", model: "" });
        await made.provider?.embedQuery("hello");
        return made;
      });
      const headers = ((fetchMock.mock.calls[0]?.[1] as RequestInit | undefined)?.headers ?? {}) as Record<
        string,
        string
      >;
      return { result, sentKey: headers["x-goog-api-key"], calls: fetchMock.mock.calls.length };
    };

    it("embeds on the next account that is on, never the one off for others", async () => {
      writeStore({ "google:work": work, "google:spare": spare });
      const { sentKey } = await embedIn({ unattended: false, outside: true });
      expect(sentKey).toBe(CONNECTION_KEY);
    });

    it("is refused, naming the account and its switch, and calls nothing, when no account that is on can serve", async () => {
      writeStore({ "google:work": work });
      const { result, calls } = await embedIn({ unattended: false, outside: true });
      expect(result.provider).toBeNull();
      expect(result.unavailable).toMatchObject({ reason: "not-for-others", provider: "google" });
      expect(describeEmbeddingUnavailable(result.unavailable!)).toMatch(
        /Studio key.*is not used for other people's work.*Keyword search keeps working\.$/,
      );
      expect(calls).toBe(0);
    });

    it("embeds the operator's own turn on that account", async () => {
      writeStore({ "google:work": work });
      const { sentKey } = await embedIn({ unattended: false, outside: false });
      expect(sentKey).toBe(WORK_KEY);
    });
  });
});
