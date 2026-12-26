/**
 * Dictation in a chat whose account pool holds no transcriber's account: the start says the chat's own pool (its name
 * only for the turn's own person, from the seam's field) instead of "No provider can transcribe…", and names no account.
 * The pool question is asked in the dictation's turn, and only when nothing can transcribe on either path.
 */
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withTempHome } from "../../../test/helpers/temp-home.js";
import { saveAuthProfileStore, type AuthProfileCredential, type AuthProfileStore } from "../../agents/auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { resetRoutingDbDegradedWarnForTests } from "../../agents/routing/pool-fence-seen.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { currentTurnUseScope } from "../../agents/turn-use-scope.js";
import { runInTurnUseScope } from "../../agents/turn-use-scope.js";
import { PLAYER_ONE_VOICE_PROFILE_ID, PLAYER_ONE_VOICE_PROVIDER_ID } from "../../canon/player-one-voice.js";
import { MediaUnderstandingSkipError } from "../../media-understanding/errors.js";
import { resolveMediaConnection } from "../../media-understanding/provider-connection.js";
import { RECORDING_TRANSCRIBER_REFUSAL } from "../../media-understanding/recording-transcription-messages.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { resolveDictationRoutePlan, type DictationRoutingDeps } from "./routing.js";
import {
  cancelDictationSession,
  pushDictationAudio,
  startDictationSession,
  type DictationManagerDeps,
} from "./sessions.js";

const TURN = { outside: false, unattended: false, poolId: "g1" };

function routing(poolLack: DictationRoutingDeps["resolveTranscriptionPoolLack"]): DictationRoutingDeps {
  return {
    connectedProviders: () => [],
    resolveListeningCandidates: () => [],
    resolveTranscriptionChain: () => [],
    authStore: { profiles: {} },
    resolveTranscriptionPoolLack: poolLack,
  };
}

function start(poolLack: DictationRoutingDeps["resolveTranscriptionPoolLack"], connId: string) {
  const deps: DictationManagerDeps = { routing: routing(poolLack), resolveLanguage: () => undefined };
  return startDictationSession({ connId, cfg: {}, turnContext: TURN, emit: () => {} }, deps);
}

describe("dictation in a chat whose pool holds no transcriber's account", () => {
  it("names the chat's own pool for its own person, never an account", async () => {
    await expect(start(() => ({ poolName: "G1" }), "conn-pool-owner")).rejects.toThrow(
      "This chat's pool G1 has no voice account that transcribes recordings. Switch the chat's pool, or add one to G1.",
    );
  });

  it("gives an outsider the reason only: no pool name", async () => {
    const error = await start(() => ({}), "conn-pool-outsider").catch((caught: unknown) => caught);
    expect((error as Error).message).toBe("This chat's account pool has no voice account that transcribes recordings.");
    expect((error as Error).message).not.toMatch(/G1|elevenlabs:|openai:/);
  });

  it("keeps the generic refusal when the pool is not why", async () => {
    await expect(start(() => undefined, "conn-pool-none")).rejects.toThrow(RECORDING_TRANSCRIBER_REFUSAL);
  });

  it("asks the pool question in the dictation's turn, and only when nothing can transcribe", async () => {
    const poolLack = vi.fn(() => {
      expect(currentTurnUseScope()).toMatchObject({ poolId: "g1" });
      return { poolName: "G1" };
    });
    const plan = await resolveDictationRoutePlan({ cfg: {}, turnContext: TURN }, routing(poolLack));
    expect(plan.poolLack).toEqual({ poolName: "G1" });
    expect(poolLack).toHaveBeenCalledTimes(1);

    const asked = vi.fn(() => ({ poolName: "G1" }));
    const withChain = await resolveDictationRoutePlan(
      { cfg: {}, turnContext: TURN },
      { ...routing(asked), resolveTranscriptionChain: () => [{ provider: "player-one-voice" }] },
    );
    expect(withChain.poolLack).toBeUndefined();
    expect(asked).not.toHaveBeenCalled();
  });
});

describe("dictation real pool check with stored accounts and the included transcriber", () => {
  afterEach(() => {
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    setProvidersDbPathForTests(null);
    resetRoutingDbDegradedWarnForTests();
    recheckAuthSingleStoreEnabled();
  });

  const managedPlatformCred = {
    type: "api_key",
    provider: PLAYER_ONE_VOICE_PROVIDER_ID,
    key: "platform-key", // secret-scan-ok: test fixture
    metadata: {
      vaultCutover: "player-one-vault-v1",
      vaultCutoverMode: "secure",
      vaultMigrationSource: "managed-groq",
      vaultManaged: "managed-infrastructure-groq",
    },
  } as unknown as AuthProfileCredential;

  it("refuses with the pool message through the real pool check when the only transcriber's account is outside the chat's pool", async () => {
    await withTempHome(
      async (home) => {
        recheckAuthSingleStoreEnabled();
        const stateDir = path.join(home, ".1p");
        setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
        setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
        setProvidersDbPathForTests(path.join(stateDir, "providers.db"));

        const store: AuthProfileStore = {
          version: 1,
          profiles: {
            "openai:default": { type: "api_key", provider: "openai", key: "openai-key" }, // secret-scan-ok: test fixture
            "brave:g1": { type: "api_key", provider: "brave", key: "brave-key" }, // secret-scan-ok: test fixture
          },
          accountKindPlaces: {
            "openai:default": { places: { transcription: "routable" } },
          },
        };
        saveAuthProfileStore(store);

        writeAccountPool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          accountOrder: ["openai:default"],
          strategy: { kind: "inherit" },
        });
        writeAccountPool({
          id: "g1",
          name: "G1",
          isDefault: false,
          accountOrder: ["brave:g1"],
          strategy: { kind: "inherit" },
        });

        // Do NOT replace resolveTranscriptionPoolLack or resolveTranscriptionChain: exercises dictation/routing.ts:357 live.
        const ownerPlan = await resolveDictationRoutePlan(
          { cfg: {}, turnContext: { outside: false, unattended: false, poolId: "g1" } },
          { connectedProviders: () => [], resolveListeningCandidates: () => [] },
        );
        expect(ownerPlan.chunkedChain).toEqual([]);
        expect(ownerPlan.poolLack).toEqual({ poolName: "G1" });

        await expect(
          startDictationSession(
            {
              connId: "conn-real-owner",
              cfg: {},
              turnContext: { outside: false, unattended: false, poolId: "g1" },
              emit: () => {},
            },
            {
              routing: { connectedProviders: () => [], resolveListeningCandidates: () => [] },
              resolveLanguage: () => undefined,
            },
          ),
        ).rejects.toThrow(
          "This chat's pool G1 has no voice account that transcribes recordings. Switch the chat's pool, or add one to G1.",
        );

        const outsiderPlan = await resolveDictationRoutePlan(
          { cfg: {}, turnContext: { outside: true, unattended: false, poolId: "g1" } },
          { connectedProviders: () => [], resolveListeningCandidates: () => [] },
        );
        expect(outsiderPlan.chunkedChain).toEqual([]);
        expect(outsiderPlan.poolLack).toEqual({});

        const outsiderErr = await startDictationSession(
          {
            connId: "conn-real-outsider",
            cfg: {},
            turnContext: { outside: true, unattended: false, poolId: "g1" },
            emit: () => {},
          },
          {
            routing: { connectedProviders: () => [], resolveListeningCandidates: () => [] },
            resolveLanguage: () => undefined,
          },
        ).catch((caught: unknown) => caught);
        expect((outsiderErr as Error).message).toBe(
          "This chat's account pool has no voice account that transcribes recordings.",
        );
        expect((outsiderErr as Error).message).not.toMatch(/G1|openai/i);
      },
      { env: { PLAYER_ONE_AUTH_SINGLE_STORE: "1", PLAYER_ONE_VOICE_BASE_URL: undefined } },
    );
  });

  it("uses the included transcriber in a chat on any pool, unless the pool has transcription off or is gone", async () => {
    await withTempHome(
      async (home) => {
        recheckAuthSingleStoreEnabled();
        const stateDir = path.join(home, ".1p");
        setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
        setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
        setProvidersDbPathForTests(path.join(stateDir, "providers.db"));

        saveAuthProfileStore({
          version: 1,
          profiles: {
            [PLAYER_ONE_VOICE_PROFILE_ID]: managedPlatformCred,
            "brave:g1": { type: "api_key", provider: "brave", key: "brave-key" }, // secret-scan-ok: test fixture
          },
        });
        const writeG1 = (transcriptionOff: boolean) =>
          writeAccountPool({
            id: "g1",
            name: "G1",
            isDefault: false,
            accountOrder: ["brave:g1"],
            strategy: { kind: "inherit" },
            ...(transcriptionOff ? { disabledKinds: { transcription: true } } : {}),
          });
        const planIn = (poolId: string, outside = false) =>
          resolveDictationRoutePlan(
            { cfg: {}, turnContext: { outside, unattended: false, poolId } },
            { connectedProviders: () => [], resolveListeningCandidates: () => [] },
          );

        writeG1(false);
        for (const outside of [false, true]) {
          const plan = await planIn("g1", outside);
          expect(plan.chunkedChain).toEqual([{ provider: PLAYER_ONE_VOICE_PROVIDER_ID }]);
          expect(plan.poolLack).toBeUndefined();
        }

        writeG1(true);
        const off = await planIn("g1");
        expect(off.chunkedChain).toEqual([]);
        expect(off.poolLack?.message).toContain("switched off in this chat's account pool, G1");

        const gone = await planIn("gone");
        expect(gone.chunkedChain).toEqual([]);
        expect(gone.poolLack).toEqual({});
      },
      { env: { PLAYER_ONE_AUTH_SINGLE_STORE: "1", PLAYER_ONE_VOICE_BASE_URL: undefined } },
    );
  });

  it("does not report a missing transcriber in the pool when a transcriber in the pool is resting beside an account outside the pool", async () => {
    await withTempHome(
      async (home) => {
        recheckAuthSingleStoreEnabled();
        const stateDir = path.join(home, ".1p");
        setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
        setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
        setProvidersDbPathForTests(path.join(stateDir, "providers.db"));

        const store: AuthProfileStore = {
          version: 1,
          profiles: {
            "groq:default": { type: "api_key", provider: "groq", key: "groq-key" }, // secret-scan-ok: test fixture
            "openai:g1": { type: "api_key", provider: "openai", key: "openai-key" }, // secret-scan-ok: test fixture
          },
          accountKindPlaces: {
            "groq:default": { places: { transcription: "routable" } },
            "openai:g1": { places: { transcription: "routable" } },
          },
          usageStats: {
            "openai:g1": { cooldownUntil: Date.now() + 60_000 },
          },
        };
        saveAuthProfileStore(store);

        writeAccountPool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          accountOrder: ["groq:default"],
          strategy: { kind: "inherit" },
        });
        writeAccountPool({
          id: "g1",
          name: "G1",
          isDefault: false,
          accountOrder: ["openai:g1"],
          strategy: { kind: "inherit" },
        });

        const plan = await resolveDictationRoutePlan(
          { cfg: {}, turnContext: { outside: false, unattended: false, poolId: "g1" } },
          { connectedProviders: () => [], resolveListeningCandidates: () => [] },
        );
        expect(plan.chunkedChain).toEqual([]);
        expect(plan.poolLack).toBeUndefined();
      },
      { env: { PLAYER_ONE_AUTH_SINGLE_STORE: "1", PLAYER_ONE_VOICE_BASE_URL: undefined } },
    );
  });

  it("emits the pool refusal instead of a raw account name if a chunked session hits not-in-pool mid-session", async () => {
    await withTempHome(
      async (home) => {
        recheckAuthSingleStoreEnabled();
        const stateDir = path.join(home, ".1p");
        setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
        setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
        setProvidersDbPathForTests(path.join(stateDir, "providers.db"));

        const store: AuthProfileStore = {
          version: 1,
          profiles: {
            "openai:default": { type: "api_key", provider: "openai", key: "openai-key" }, // secret-scan-ok: test fixture
            "brave:g1": { type: "api_key", provider: "brave", key: "brave-key" }, // secret-scan-ok: test fixture
          },
        };
        saveAuthProfileStore(store);
        writeAccountPool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          accountOrder: ["openai:default"],
          strategy: { kind: "inherit" },
        });
        writeAccountPool({
          id: "g1",
          name: "G1",
          isDefault: false,
          accountOrder: ["brave:g1"],
          strategy: { kind: "inherit" },
        });

        const events: Array<{ kind: string; message?: string }> = [];
        const started = await startDictationSession(
          {
            connId: "conn-mid-session",
            cfg: {},
            turnContext: { outside: false, unattended: false, poolId: "g1" },
            emit: (ev) => events.push(ev),
          },
          {
            routing: {
              ...routing(() => undefined),
              resolveTranscriptionChain: () => [{ provider: "openai" }],
            },
            resolveLanguage: () => undefined,
          },
        );
        try {
          await pushDictationAudio(
            { connId: "conn-mid-session", dictationId: started.dictationId, audio: Buffer.from([1, 2, 3, 4]) },
            {
              prepareAudio: async () => ({ kind: "original" }),
              transcribeFile: async () => {
                throw new MediaUnderstandingSkipError(
                  "no-connection",
                  "OpenAI (work) isn't in this chat's account pool, G1.",
                  "not-in-pool",
                );
              },
            },
          );
          const errorEvent = events.find((e) => e.kind === "error");
          expect(errorEvent?.message).toBe(
            "This chat's pool G1 has no voice account that transcribes recordings. Switch the chat's pool, or add one to G1.",
          );
          expect(errorEvent?.message).not.toMatch(/OpenAI|work/i);
        } finally {
          cancelDictationSession({ connId: "conn-mid-session", dictationId: started.dictationId });
        }
      },
      { env: { PLAYER_ONE_AUTH_SINGLE_STORE: "1", PLAYER_ONE_VOICE_BASE_URL: undefined } },
    );
  });

  it("keeps the switched-off-kind message when a pool has transcription disabled during chunked dictation", async () => {
    await withTempHome(
      async (home) => {
        recheckAuthSingleStoreEnabled();
        const stateDir = path.join(home, ".1p");
        setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
        setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
        setProvidersDbPathForTests(path.join(stateDir, "providers.db"));

        const store: AuthProfileStore = {
          version: 1,
          profiles: {
            "openai:g1": { type: "api_key", provider: "openai", key: "openai-key" }, // secret-scan-ok: test fixture
          },
        };
        saveAuthProfileStore(store);
        writeAccountPool({
          id: "g1",
          name: "G1",
          isDefault: false,
          accountOrder: ["openai:g1"],
          disabledKinds: { transcription: true },
          strategy: { kind: "inherit" },
        });

        const turnContext = { outside: false, unattended: false, poolId: "g1" };
        // Verify resolveMediaConnection carries lacksKind on MediaUnderstandingSkipError and names the provider, not an account.
        const connErr = await runInTurnUseScope(turnContext, () =>
          resolveMediaConnection({
            providerId: "openai",
            entry: {},
            kind: "transcription",
            cfg: {},
          }),
        ).catch((err: unknown) => err);
        expect(connErr).toBeInstanceOf(MediaUnderstandingSkipError);
        expect((connErr as MediaUnderstandingSkipError).connectionReason).toBe("not-in-pool");
        expect((connErr as MediaUnderstandingSkipError).lacksKind).toBe(true);
        expect((connErr as Error).message).toBe("OpenAI isn't used for this in this chat's account pool, G1.");

        const events: Array<{ kind: string; message?: string }> = [];
        const started = await startDictationSession(
          {
            connId: "conn-lacks-kind",
            cfg: {},
            turnContext,
            emit: (ev) => events.push(ev),
          },
          {
            routing: {
              ...routing(() => undefined),
              resolveTranscriptionChain: () => [{ provider: "openai" }],
            },
            resolveLanguage: () => undefined,
          },
        );
        try {
          await pushDictationAudio(
            { connId: "conn-lacks-kind", dictationId: started.dictationId, audio: Buffer.from([1, 2, 3, 4]) },
            {
              prepareAudio: async () => ({ kind: "original" }),
              transcribeFile: async () => {
                throw connErr;
              },
            },
          );
          const errorEvent = events.find((e) => e.kind === "error");
          expect(errorEvent?.message).toBe("OpenAI isn't used for this in this chat's account pool, G1.");
          expect(errorEvent?.message).not.toContain("has no voice account that transcribes recordings");
        } finally {
          cancelDictationSession({ connId: "conn-lacks-kind", dictationId: started.dictationId });
        }
      },
      { env: { PLAYER_ONE_AUTH_SINGLE_STORE: "1", PLAYER_ONE_VOICE_BASE_URL: undefined } },
    );
  });
});
