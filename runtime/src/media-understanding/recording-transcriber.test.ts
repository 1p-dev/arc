/**
 * Who transcribes a voice recording from the web chat: the Transcription list's
 * routable rows in their order (the operator's placement, which the old audio
 * models read into it, then the platform's own transcriber, then the first
 * connected provider with a catalogue transcription default and a transcriber
 * here, in the operator's provider order); else nobody. On the fixture
 * catalogue, with fake providers.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFixtureCatalogue } from "../../test/helpers/models.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { FailoverError } from "../agents/failover-error.js";
import { resetRoutingDbDegradedWarnForTests } from "../agents/routing/pool-fence-seen.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { setRoutingDbPathForTests } from "../agents/routing/store.js";
import { curatedProviderIds } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { placeKindRows, placeKindRowsFromConfig } from "../test-utils/kind-lists.js";
import { resolveTranscribing } from "../voice/resolver/transcription.js";
import { MediaUnderstandingSkipError } from "./errors.js";
import {
  accountFailureReason,
  RECORDING_TRANSCRIBER_REFUSAL,
  type RecordingTranscriber,
  type RecordingTranscriberDeps,
  transcribeWithRecordingChain,
  transcriptionKindOrder,
  transcriptionPoolLack,
  transcriptionStoppedPastSeam,
} from "./recording-transcriber.js";
import type { MediaUnderstandingProvider } from "./types.js";

// The chain as every transcription path takes it, through the voice resolver.
const resolveRecordingTranscribers = (
  cfg: PlayerOneConfig,
  readers?: RecordingTranscriberDeps,
): RecordingTranscriber[] => resolveTranscribing(cfg, {}, readers).chain;
const resolveRecordingTranscriber = (cfg: PlayerOneConfig, readers?: RecordingTranscriberDeps) =>
  resolveRecordingTranscribers(cfg, readers)[0];

// Two fixture providers with a file transcription default.
const FIRST = "player-one-fixture-am";
const SECOND = "player-one-fixture-l6";

function transcriber(id: string): MediaUnderstandingProvider {
  return { id, transcribeAudio: async () => ({ text: "" }) } as unknown as MediaUnderstandingProvider;
}

/** The transcriber's readers; `connectedProviders` names the providers whose connection can serve, the rest are not connected. */
function deps(
  overrides: Partial<RecordingTranscriberDeps> & { connectedProviders?: () => string[] } = {},
): RecordingTranscriberDeps {
  const { connectedProviders = () => [FIRST, SECOND], ...rest } = overrides;
  return {
    mediaProviders: () => [transcriber(FIRST), transcriber(SECOND)],
    managedProviders: () => [],
    blockOf: (provider) => (connectedProviders().includes(provider) ? undefined : "not-connected"),
    providerOrder: () => [],
    // No credential store: no account is kept out.
    authStore: { version: 1, profiles: {} },
    ...rest,
  };
}

let restore: (() => void) | undefined;
beforeEach(async () => {
  restore = installFixtureCatalogue();
  await placeKindRows({});
});
afterEach(() => {
  restore?.();
});

describe("resolveRecordingTranscriber", () => {
  it("takes the provider and model the operator placed first", async () => {
    const cfg = {
      tools: { media: { audio: { models: [{ provider: SECOND, model: "transcribe-file" }] } } },
    } as PlayerOneConfig;
    await placeKindRowsFromConfig(cfg);
    // SECOND's file default, placed: the adapter reads the default when the clip is transcribed. A placed row is
    // allowed too (test-utils/kind-lists.ts).
    expect(resolveRecordingTranscriber(cfg, deps())).toEqual({ provider: SECOND, allowed: true });
    await placeKindRowsFromConfig({
      tools: { media: { audio: { models: [{ provider: SECOND, model: "a-private-model" }] } } },
    } as PlayerOneConfig);
    expect(resolveRecordingTranscriber({}, deps())).toEqual({
      provider: SECOND,
      model: "a-private-model",
      allowed: true,
    });
  });

  it("never takes a live-call transcriber that cannot take a file, even placed first", async () => {
    // SECOND's transcribe-live streams and is not its file default: calls listen with it, a file cannot be sent to it.
    await placeKindRowsFromConfig({
      tools: { media: { audio: { models: [{ provider: SECOND, model: "transcribe-live" }] } } },
    } as PlayerOneConfig);
    const chain = resolveRecordingTranscribers({}, deps());
    expect(chain.length).toBeGreaterThan(0);
    expect(chain.map((entry) => entry.model)).not.toContain("transcribe-live");
  });

  it("reads a CLI entry as nothing and takes the first provider entry, with its catalogue default when it names no model", async () => {
    const cfg = {
      tools: { media: { audio: { models: [{ type: "cli", command: "transcribe" }, { provider: FIRST }] } } },
    } as PlayerOneConfig;
    await placeKindRowsFromConfig(cfg);
    expect(resolveRecordingTranscriber(cfg, deps())).toEqual({ provider: FIRST, allowed: true });
  });

  it("marks a row the operator allowed, so a kept-out key that cannot bill may transcribe it, and no other row", () => {
    expect(resolveRecordingTranscribers({}, deps()).every((row) => row.allowed === undefined)).toBe(true);
    const key = transcriptionKindOrder({}, deps()).candidates.find((row) => row.provider === SECOND)?.key ?? "";
    const chain = resolveRecordingTranscribers(
      {},
      deps({ stored: () => ({ routable: [], notRoutable: [], allowed: [key] }) }),
    );
    expect(chain.find((row) => row.provider === SECOND)).toMatchObject({ allowed: true });
    expect(chain.find((row) => row.provider === FIRST)?.allowed).toBeUndefined();
  });

  // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use.
  it("never sends a recording to an allowed row whose key bills and was never allowed for transcription", () => {
    const key = transcriptionKindOrder({}, deps()).candidates.find((row) => row.provider === SECOND)?.key ?? "";
    const stored = () => ({ routable: [key], notRoutable: [], allowed: [key] });
    const keyStore = (place: "routable" | "not_routable") =>
      ({
        version: 1,
        profiles: { [`${SECOND}:default`]: { type: "api_key", provider: SECOND, key: "fixture-key" } }, // secret-scan-ok: inert fixture
        accountKindPlaces: { [`${SECOND}:default`]: { places: { transcription: place } } },
      }) as unknown as AuthProfileStore;
    const heldDeps = deps({ stored, authStore: keyStore("not_routable") });
    expect(resolveRecordingTranscribers({}, heldDeps).map((row) => row.provider)).not.toContain(SECOND);
    expect(transcriptionKindOrder({}, heldDeps).notRoutable.find((state) => state.row.key === key)).toMatchObject({
      needsOk: true,
    });
    // Once the key is allowed for transcription, the allowed row is first.
    expect(resolveRecordingTranscriber({}, deps({ stored, authStore: keyStore("routable") }))).toMatchObject({
      provider: SECOND,
      allowed: true,
    });
  });

  it("with nothing configured, takes the connected provider the operator's order puts first", () => {
    expect(resolveRecordingTranscriber({}, deps({ providerOrder: () => [SECOND, FIRST] }))).toEqual({
      provider: SECOND,
    });
    expect(resolveRecordingTranscriber({}, deps({ providerOrder: () => [FIRST] }))).toEqual({ provider: FIRST });
  });

  it("falls back to the catalogue's order when the operator's order names none", () => {
    const ids = curatedProviderIds();
    const first = [FIRST, SECOND].toSorted((a, b) => ids.indexOf(a) - ids.indexOf(b))[0];
    expect(resolveRecordingTranscriber({}, deps({ connectedProviders: () => [SECOND, FIRST] }))).toEqual({
      provider: first,
    });
  });

  it("an installation on the platform's managed key alone transcribes with it, as it always has", () => {
    // The managed key is not an operator connection, so nothing is connected.
    const managedOnly = deps({ managedProviders: () => [SECOND], connectedProviders: () => [] });
    expect(resolveRecordingTranscriber({}, managedOnly)).toEqual({ provider: SECOND });
  });

  it("skips a choice naming a provider with no key, and takes the platform's transcriber (local-ai #2)", async () => {
    // Before v0.3.259 the platform's Groq key was stored as a `groq` account
    // and the Files list wrote `groq` as the choice. The upgrade moved the key
    // to Player One Voice; the stale choice then named a provider with no key,
    // and every voice note failed on it instead of falling through.
    const cfg = { tools: { media: { audio: { models: [{ provider: FIRST, model: "stale" }] } } } } as PlayerOneConfig;
    await placeKindRowsFromConfig(cfg);
    const staleChoice = deps({ managedProviders: () => [SECOND], connectedProviders: () => [] });
    expect(resolveRecordingTranscribers(cfg, staleChoice)).toEqual([{ provider: SECOND }]);
  });

  it("honours a choice naming the platform's own transcriber, with its model", async () => {
    const cfg = { tools: { media: { audio: { models: [{ provider: SECOND, model: "fast" }] } } } } as PlayerOneConfig;
    await placeKindRowsFromConfig(cfg);
    const platformChosen = deps({ managedProviders: () => [SECOND], connectedProviders: () => [] });
    expect(resolveRecordingTranscriber(cfg, platformChosen)).toEqual({
      provider: SECOND,
      model: "fast",
      allowed: true,
    });
  });

  it("keeps the managed provider when the operator also connected one that transcribes, until the operator picks", async () => {
    const alsoConnected = deps({
      managedProviders: () => [SECOND],
      connectedProviders: () => [FIRST],
      providerOrder: () => [FIRST],
    });
    expect(resolveRecordingTranscriber({}, alsoConnected)).toEqual({ provider: SECOND });
    const picked = { tools: { media: { audio: { models: [{ provider: FIRST }] } } } } as PlayerOneConfig;
    await placeKindRowsFromConfig(picked);
    expect(resolveRecordingTranscriber(picked, alsoConnected)).toEqual({ provider: FIRST, allowed: true });
  });

  it("takes the only connected provider that transcribes", () => {
    expect(resolveRecordingTranscriber({}, deps({ connectedProviders: () => [SECOND] }))).toEqual({
      provider: SECOND,
    });
  });

  it("never picks a provider with a transcription default but no transcriber here", () => {
    const onlySecondTranscribes = deps({
      mediaProviders: () => [transcriber(SECOND)],
      providerOrder: () => [FIRST, SECOND],
    });
    expect(resolveRecordingTranscriber({}, onlySecondTranscribes)).toEqual({ provider: SECOND });
  });

  it("finds nobody when no connected provider transcribes, and the refusal names the setting", () => {
    expect(resolveRecordingTranscriber({}, deps({ connectedProviders: () => [] }))).toBeUndefined();
    expect(RECORDING_TRANSCRIBER_REFUSAL).toContain("under Accounts & Pools,");
    expect(RECORDING_TRANSCRIBER_REFUSAL).toContain("Admin > Voice > Services");
  });
});

describe("resolveRecordingTranscriber: ElevenLabs, like every transcriber, on its connection", () => {
  it("is connected only by its connection: the retired voice key store connects nothing (phase 6)", () => {
    // SECOND stands in for ElevenLabs. Its transcriber once ran on its voice key
    // with no account of its own; the chain now asks the connection alone.
    const only = (connected: string[]) =>
      deps({ mediaProviders: () => [transcriber(SECOND)], connectedProviders: () => connected });
    expect(resolveRecordingTranscriber({}, only([]))).toBeUndefined();
    expect(resolveRecordingTranscriber({}, only([SECOND]))).toEqual({ provider: SECOND });
  });
});

describe("resolveRecordingTranscribers: the order a recording is tried in", () => {
  // SECOND stands in for player-one-voice, the provider holding the platform's key.
  const platform = { managedProviders: () => [SECOND] };

  it("with no choice: Player One Provider first, then the operator's providers in their order", () => {
    const chain = resolveRecordingTranscribers(
      {},
      deps({ ...platform, connectedProviders: () => [FIRST], providerOrder: () => [FIRST] }),
    );
    expect(chain).toEqual([{ provider: SECOND }, { provider: FIRST }]);
  });

  it("an explicit choice leads, then Player One Provider, then the operator's providers, each once", async () => {
    // FIRST's own file default, placed: it leads, and the provider's default row is the same row, tried once.
    const picked = {
      tools: { media: { audio: { models: [{ provider: FIRST, model: "am-transcribe-file" }] } } },
    } as PlayerOneConfig;
    await placeKindRowsFromConfig(picked);
    const chain = resolveRecordingTranscribers(
      picked,
      deps({ ...platform, connectedProviders: () => [FIRST, SECOND] }),
    );
    expect(chain).toEqual([{ provider: FIRST, allowed: true }, { provider: SECOND }]);
  });

  it("without the platform's key the operator's providers follow their provider order", () => {
    const chain = resolveRecordingTranscribers({}, deps({ providerOrder: () => [SECOND, FIRST] }));
    expect(chain).toEqual([{ provider: SECOND }, { provider: FIRST }]);
  });
});

describe("transcribeWithRecordingChain: the next provider when one cannot serve on its account", () => {
  const chain: RecordingTranscriber[] = [
    { provider: "player-one-voice" },
    { provider: "openai" },
    { provider: "groq" },
  ];

  it("moves on when a provider is out of quota or billing", async () => {
    const seen: Array<{ provider: string }> = [];
    const attempt = vi.fn(async (transcriber: RecordingTranscriber) => {
      seen.push({ provider: transcriber.provider });
      if (transcriber.provider === "player-one-voice") {
        throw new Error(
          "Audio transcription failed (HTTP 429): You exceeded your current quota, please check your plan and billing details.",
        );
      }
      if (transcriber.provider === "openai") {
        throw new Error("Audio transcription failed (HTTP 402): insufficient credits");
      }
      return { text: "ok", provider: transcriber.provider };
    });
    const warn = vi.fn();
    await expect(transcribeWithRecordingChain(chain, attempt, { warn })).resolves.toEqual({
      text: "ok",
      provider: "groq",
    });
    expect(seen.map((entry) => entry.provider)).toEqual(["player-one-voice", "openai", "groq"]);
    expect(warn).toHaveBeenCalledTimes(2);
    // Metadata only in the log: providers and the reason's value, never the audio, a transcript or the provider's words.
    expect(warn.mock.calls[0]?.[0]).toBe("audio: player-one-voice cannot transcribe (rate_limit); trying openai");
    expect(warn.mock.calls[1]?.[0]).toBe("audio: openai cannot transcribe (billing); trying groq");
  });

  it("moves on when the platform's key is refused (401), to the operator's connected provider (mai, 2026-11-13)", async () => {
    // The refusal mai's Player One Voice key got from Groq, word for word. Before, an auth
    // failure ended the chain, and the connected OpenAI and ElevenLabs were never tried.
    const attempt = vi.fn(async (transcriber: RecordingTranscriber) => {
      if (transcriber.provider === "player-one-voice") {
        throw new Error(
          'Audio transcription failed (HTTP 401): {"error":{"message":"Invalid API Key","type":"invalid_request_error","code":"invalid_api_key"}}',
        );
      }
      return { text: "ok", provider: transcriber.provider };
    });
    const warn = vi.fn();
    await expect(transcribeWithRecordingChain(chain, attempt, { warn })).resolves.toEqual({
      text: "ok",
      provider: "openai",
    });
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toMatch(
      /^audio: player-one-voice cannot transcribe \(auth(_permanent)?\); trying openai$/,
    );
  });

  it("moves on when a provider's key is refused for good (403)", async () => {
    const attempt = vi.fn(async (transcriber: RecordingTranscriber) => {
      if (transcriber.provider === "player-one-voice") {
        throw new Error("Audio transcription failed (HTTP 403): Forbidden");
      }
      return { text: "ok", provider: transcriber.provider };
    });
    await expect(transcribeWithRecordingChain(chain, attempt)).resolves.toMatchObject({ provider: "openai" });
  });

  it("moves on when a provider's connection cannot serve: not connected, or a sign-in where a key is needed", async () => {
    // The seam's answer at the call (provider-connection.ts): the provider was in the chain, and its
    // connection went (or was only ever a sign-in) by the time the clip reached it.
    for (const reason of ["not-connected", "needs-api-key", "unavailable", "switched-off"] as const) {
      const attempt = vi.fn(async (transcriber: RecordingTranscriber) => {
        if (transcriber.provider === "player-one-voice") {
          throw new MediaUnderstandingSkipError("no-connection", "player-one-voice cannot serve now.", reason);
        }
        return { text: "ok", provider: transcriber.provider };
      });
      const warn = vi.fn();
      await expect(transcribeWithRecordingChain(chain, attempt, { warn })).resolves.toMatchObject({
        provider: "openai",
      });
      expect(warn.mock.calls[0]?.[0]).toBe(`audio: player-one-voice cannot transcribe (${reason}); trying openai`);
    }
  });

  it("moves on when a provider does not serve its model to this account: a project without access, a region gate", async () => {
    // Each provider transcribes with its own catalogue model, so the next one's may serve.
    for (const refusal of [
      'Audio transcription failed (HTTP 403): {"error":{"message":"Project `proj_fixture` does not have access to model `whisper-1`","type":"invalid_request_error","code":"model_not_found"}}',
      'Audio transcription failed (HTTP 404): {"error":{"message":"The model `whisper-large-v3-turbo` does not exist or you do not have access to it.","code":"model_not_found"}}',
    ]) {
      const attempt = vi.fn(async (transcriber: RecordingTranscriber) => {
        if (transcriber.provider === "player-one-voice") {
          throw new Error(refusal);
        }
        return { text: "ok", provider: transcriber.provider };
      });
      const warn = vi.fn();
      await expect(transcribeWithRecordingChain(chain, attempt, { warn })).resolves.toMatchObject({
        provider: "openai",
      });
      expect(warn.mock.calls[0]?.[0]).toBe(
        "audio: player-one-voice cannot transcribe (model_not_found); trying openai",
      );
    }
  });

  it("stops at any other failure, which the operator should see", async () => {
    const timedOut = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    for (const failure of [
      new Error("Audio transcription failed (HTTP 400): the file is not audio"),
      new Error("Audio transcription failed (HTTP 413): File exceeds 25 MB"),
      new Error("Audio transcription failed (HTTP 502): Bad Gateway"),
      new Error("Audio transcription failed (HTTP 503): Service Unavailable"),
      new Error("Audio transcription response missing text"),
      timedOut,
      new MediaUnderstandingSkipError("tooSmall", "Audio attachment 1 is too small (10 bytes, minimum 1024)"),
      new MediaUnderstandingSkipError("maxBytes", "Audio attachment 1 exceeds 26214400 bytes"),
      new MediaUnderstandingSkipError("timeout", "Audio attachment 1 timed out"),
    ]) {
      const attempt = vi.fn(async () => {
        throw failure;
      });
      await expect(transcribeWithRecordingChain(chain, attempt)).rejects.toBe(failure);
      expect(attempt).toHaveBeenCalledTimes(1);
    }
  });

  it("a single provider, with nothing behind it, fails with its own plain reason and nothing else is tried", async () => {
    // The pinned case: one provider in the chain (only it holds a key). Its refusal reaches the
    // operator as it came, never the empty chain's refusal and never another provider's answer.
    const refused = new Error("Audio transcription failed (HTTP 401): Invalid API Key");
    const notConnected = new MediaUnderstandingSkipError(
      "no-connection",
      "OpenAI is connected only by a sign-in, and this needs an API key. Add one on the Accounts page (Admin → Accounts & Pools).",
      "needs-api-key",
    );
    for (const failure of [refused, notConnected]) {
      const attempt = vi.fn(async () => {
        throw failure;
      });
      const warn = vi.fn();
      await expect(transcribeWithRecordingChain([{ provider: "openai" }], attempt, { warn })).rejects.toBe(failure);
      expect(attempt).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    }
  });

  it("throws the last provider's failure when every one fails on its account", async () => {
    const attempt = vi.fn(async (transcriber: RecordingTranscriber) => {
      throw new Error(`Audio transcription failed (HTTP 429): rate limit reached for ${transcriber.provider}`);
    });
    await expect(transcribeWithRecordingChain(chain, attempt)).rejects.toThrow(/groq/);
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it("refuses an empty chain with the setting's refusal", async () => {
    await expect(transcribeWithRecordingChain([], vi.fn())).rejects.toThrow(RECORDING_TRANSCRIBER_REFUSAL);
  });

  it("reads a refused key, billing, quota, a model not served and a connection that cannot serve as the account's, and nothing else", () => {
    expect(accountFailureReason(new Error("Audio transcription failed (HTTP 402): payment required"))).toBe("billing");
    expect(accountFailureReason(new Error("Audio transcription failed (HTTP 429): Too Many Requests"))).toBe(
      "rate_limit",
    );
    expect(accountFailureReason(new Error("Audio transcription failed (HTTP 401): Invalid API Key"))).toMatch(/^auth/);
    for (const reason of ["model_unavailable_on_account", "no_usable_account", "auth_permanent"] as const) {
      expect(accountFailureReason(new FailoverError("account", { reason }))).toBe(reason);
    }
    expect(accountFailureReason(new MediaUnderstandingSkipError("no-connection", "x", "not-connected"))).toBe(
      "not-connected",
    );
    expect(accountFailureReason(new FailoverError("not served here", { reason: "model_not_found" }))).toBe(
      "model_not_found",
    );
    // Not the account's: the clip, a timeout, an overloaded provider, an unreadable answer.
    expect(accountFailureReason(new Error("Audio transcription failed (HTTP 400): bad audio"))).toBeUndefined();
    expect(accountFailureReason(new MediaUnderstandingSkipError("tooSmall", "too small"))).toBeUndefined();
    for (const reason of ["timeout", "overloaded", "format", "unknown"] as const) {
      expect(accountFailureReason(new FailoverError("not the account", { reason }))).toBeUndefined();
    }
  });
});

describe("the chain on mai after phase 5 (2026-11-13): xAI chosen but only a sign-in, the platform key refused", () => {
  it("transcribes on the operator's connected provider", async () => {
    // The saved choice is xAI, connected only by a SuperGrok sign-in, so not connected for
    // transcription; SECOND stands in for Player One Voice (the platform's key, which Groq
    // refused) and FIRST for the operator's connected OpenAI.
    const cfg = {
      tools: { media: { audio: { models: [{ provider: "xai", model: "grok-voice-transcribe-2.0" }] } } },
    } as PlayerOneConfig;
    const chain = resolveRecordingTranscribers(
      cfg,
      deps({
        mediaProviders: () => [transcriber("xai"), transcriber(FIRST), transcriber(SECOND)],
        managedProviders: () => [SECOND],
        connectedProviders: () => [FIRST],
      }),
    );
    // The sign-in-only choice is left out; the platform leads, the connected provider follows.
    expect(chain).toEqual([{ provider: SECOND }, { provider: FIRST }]);
    const attempt = vi.fn(async (entry: RecordingTranscriber) => {
      if (entry.provider === SECOND) {
        throw new Error(
          'Audio transcription failed (HTTP 401): {"error":{"message":"Invalid API Key","type":"invalid_request_error","code":"invalid_api_key"}}',
        );
      }
      return { text: "The harness check passed.", provider: entry.provider };
    });
    await expect(transcribeWithRecordingChain(chain, attempt)).resolves.toEqual({
      text: "The harness check passed.",
      provider: FIRST,
    });
  });
});

describe("transcriptionPoolLack", () => {
  const poolDeps = (blocks: Record<string, string>, poolName?: string) => {
    const poolNameOf = vi.fn(() => poolName);
    return {
      poolNameOf,
      readers: deps({
        blockOf: (provider) => blocks[provider],
        poolNameOf,
      }),
    };
  };

  it("names the chat's pool, from the seam's field, when nothing transcribes because the pool holds no transcriber", () => {
    const { readers, poolNameOf } = poolDeps({ [FIRST]: "not-in-pool", [SECOND]: "not-in-pool" }, "G1");
    expect(transcriptionPoolLack({}, readers)).toEqual({ poolName: "G1" });
    expect(poolNameOf).toHaveBeenCalledWith(FIRST, {}, undefined);
  });

  it("gives no pool name where the seam sets none (an outsider's turn)", () => {
    const { readers } = poolDeps({ [FIRST]: "not-in-pool", [SECOND]: "not-connected" });
    expect(transcriptionPoolLack({}, readers)).toEqual({});
  });

  it("is undefined when something transcribes, a provider in the pool is resting, or the pool is not why", () => {
    expect(transcriptionPoolLack({}, poolDeps({ [FIRST]: "not-in-pool" }, "G1").readers)).toBeUndefined();
    expect(
      transcriptionPoolLack({}, poolDeps({ [FIRST]: "not-connected", [SECOND]: "switched-off" }, "G1").readers),
    ).toBeUndefined();
    // Resting account beside one outside the pool: pool has a transcriber, just resting.
    expect(
      transcriptionPoolLack({}, poolDeps({ [FIRST]: "not-in-pool", [SECOND]: "unavailable" }, "G1").readers),
    ).toBeUndefined();
  });

  it("treats a managed transcriber refused for the chat's pool as unavailable and reports the pool lack", () => {
    const poolNameOf = vi.fn(() => "G1");
    const readers = deps({
      managedProviders: () => [SECOND],
      blockOf: (provider) => (provider === SECOND ? "not-in-pool" : "not-connected"),
      poolNameOf,
    });
    expect(transcriptionKindOrder({}, readers).candidates).toEqual([]);
    expect(transcriptionPoolLack({}, readers)).toEqual({ poolName: "G1" });
    expect(poolNameOf).toHaveBeenCalledWith(SECOND, {}, undefined);
  });
});

describe("transcriptionStoppedPastSeam", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "p1-transcription-stopped-"));
    closePlayerOneDb();
    resetRoutingDbDegradedWarnForTests();
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
  });
  afterEach(() => {
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    resetRoutingDbDegradedWarnForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  function writeDefaultPool(transcriptionOff: boolean) {
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      ...(transcriptionOff ? { disabledKinds: { transcription: true } } : {}),
    });
  }

  it("is true when Default Pool has transcription off and a provider could serve, which is no pool lack", () => {
    writeDefaultPool(true);
    const readers = deps({ connectedProviders: () => [FIRST] });
    expect(transcriptionKindOrder({}, readers).candidates).toEqual([]);
    expect(transcriptionPoolLack({}, readers)).toBeUndefined();
    expect(transcriptionStoppedPastSeam({}, readers)).toBe(true);
  });

  it("makes the switch the pool's reason only when a provider could serve without it", () => {
    writeDefaultPool(true);
    const turnContext = { outside: false, unattended: false, poolId: "default" };
    const lackWith = (connected: string[]) =>
      transcriptionPoolLack({}, deps({ connectedProviders: () => connected, turnContext }));
    expect(lackWith([FIRST])?.message).toContain("switched off");
    expect(lackWith([])).toBeUndefined();
  });

  it("is false when no provider could serve, and when one transcribes", () => {
    writeDefaultPool(true);
    expect(transcriptionStoppedPastSeam({}, deps({ connectedProviders: () => [] }))).toBe(false);
    expect(transcriptionStoppedPastSeam({}, deps({ blockOf: () => "unavailable" }))).toBe(false);
    writeDefaultPool(false);
    expect(transcriptionStoppedPastSeam({}, deps())).toBe(false);
  });
});
