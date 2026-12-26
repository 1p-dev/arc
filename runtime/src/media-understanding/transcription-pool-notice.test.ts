/**
 * A channel's voice message that nothing transcribes because of its chat's account pool: the operator is told once,
 * by the pool's name, with the fix, and the message itself is left as it was.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../agents/auth-profiles/store.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../agents/providers/store.js";
import { resetRoutingDbDegradedWarnForTests } from "../agents/routing/pool-fence-seen.js";
import { UNREADABLE_ACCOUNT_POOL_ID, writeAccountPool } from "../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../agents/routing/store.js";
import { runInTurnUseScope } from "../agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../config/config.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { withEnvAsync } from "../test-utils/env.js";

const notifyOperator = vi.hoisted(() => vi.fn(async (_params: { message: string }): Promise<unknown> => undefined));
vi.mock("../channels/operator/registry.js", () => ({ notifyOperator }));

const { buildProviderRegistry, runCapability } = await import("./runner.js");
const { withAudioFixture } = await import("./runner.test-utils.js");
const { noteTranscriptionOutcome, resetTranscriptionPoolNotices } = await import("./transcription-pool-notice.js");

/** A guest's turn: the operator is still told the pool's name. */
const guestIn = <T>(poolId: string, fn: () => T): T =>
  runInTurnUseScope({ unattended: false, outside: true, poolId }, fn);

function writePool(id: string, name: string, accountOrder: string[], transcriptionOff = false) {
  writeAccountPool({
    id,
    name,
    isDefault: id === "default",
    accountOrder,
    strategy: { kind: "inherit" },
    ...(transcriptionOff ? { disabledKinds: { transcription: true as const } } : {}),
  });
}

/** OpenAI transcribes, on an account that only Default Pool holds. */
async function onInstall(fn: () => Promise<void>) {
  await withStateDirEnv("transcription-pool-notice-", async ({ tempRoot }) => {
    // No transcriber of this machine's own.
    await withEnvAsync({ PATH: tempRoot, PLAYER_ONE_VOICE_BASE_URL: undefined }, async () => {
      setRoutingDbPathForTests(`${tempRoot}/routing.db`);
      setProvidersDbPathForTests(`${tempRoot}/providers.db`);
      clearRuntimeAuthProfileStoreSnapshots();
      try {
        saveAuthProfileStore({
          version: 1,
          profiles: { "openai:default": { type: "api_key", provider: "openai", key: "sk-openai-fixture" } }, // secret-scan-ok
        });
        clearRuntimeAuthProfileStoreSnapshots();
        writePool("default", "Default Pool", ["openai:default"]);
        writePool("g1", "G1", []);
        await fn();
      } finally {
        clearRuntimeAuthProfileStoreSnapshots();
        closeRoutingStore();
        setRoutingDbPathForTests(null);
        closeProvidersStore();
        setProvidersDbPathForTests(null);
        closePlayerOneDb();
      }
    });
  });
}

const note = (outcome: "transcribed" | "refused" = "refused") => noteTranscriptionOutcome({ cfg: {}, outcome });
const messages = () => notifyOperator.mock.calls.map(([params]) => params.message);
const rungTimes = (count: number) => vi.waitFor(() => expect(notifyOperator).toHaveBeenCalledTimes(count));

describe("a voice message its chat's account pool can't transcribe", () => {
  beforeEach(() => {
    notifyOperator.mockClear();
    resetTranscriptionPoolNotices();
    resetRoutingDbDegradedWarnForTests();
  });

  afterEach(() => {
    resetRoutingDbDegradedWarnForTests();
  });

  it("tells the operator once when a channel's message is left untranscribed, and pays from no other pool", async () => {
    await onInstall(async () => {
      const transcribeAudio = vi.fn(async () => ({ text: "heard", model: "any" }));
      await withAudioFixture("transcription-pool-notice", async ({ ctx, media, cache }) => {
        const run = () =>
          guestIn("g1", () =>
            runCapability({
              capability: "audio",
              cfg: {},
              ctx,
              attachments: cache,
              media,
              providerRegistry: buildProviderRegistry({
                openai: { id: "openai", capabilities: ["audio"], transcribeAudio },
              }),
            }),
          );
        expect((await run()).outputs).toEqual([]);
        await rungTimes(1);
        await run();
      });
      expect(transcribeAudio).not.toHaveBeenCalled();
      expect(notifyOperator).toHaveBeenCalledTimes(1);
      expect(messages()[0]).toContain("account pool G1");
      expect(messages()[0]).toContain("Add one that does to G1");
    });
  });

  it("says when the pool has transcription switched off, and when the pools can't be read", async () => {
    await onInstall(async () => {
      writePool("g1", "G1", ["openai:default"], true);
      guestIn("g1", () => note());
      await rungTimes(1);
      guestIn(UNREADABLE_ACCOUNT_POOL_ID, () => note());
      await rungTimes(2);
      expect(messages()[0]).toContain("Transcription is switched off in that pool");
      expect(messages()[1]).toContain("Could not read the account pools");
    });
  });

  it("is rung again after a transcription in the pool worked in between", async () => {
    await onInstall(async () => {
      guestIn("g1", () => note());
      await rungTimes(1);
      guestIn("g1", () => note("transcribed"));
      guestIn("g1", () => note());
      await rungTimes(2);
    });
  });

  it("says nothing when this machine's own transcriber heard nothing in a clip", async () => {
    await onInstall(async () => {
      const cfg = {
        tools: { media: { audio: { models: [{ type: "cli", command: process.execPath, args: ["-e", ""] }] } } },
      } as unknown as PlayerOneConfig;
      await withAudioFixture("transcription-pool-silent", async ({ ctx, media, cache }) => {
        const result = await guestIn("g1", () =>
          runCapability({
            capability: "audio",
            cfg,
            ctx,
            attachments: cache,
            media,
            providerRegistry: buildProviderRegistry(undefined, cfg),
          }),
        );
        expect(result.outputs).toEqual([]);
        expect(result.decision.attachments[0]?.attempts[0]?.reason).toBe("empty output");
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(notifyOperator).not.toHaveBeenCalled();
    });
  });

  it("says the pool is gone when it was deleted, not that the pools can't be read", async () => {
    await onInstall(async () => {
      guestIn("deleted-pool", () => note());
      await rungTimes(1);
      expect(messages()[0]).toContain("account pool no longer exists");
      expect(messages()[0]).not.toContain("deleted-pool");
    });
  });

  it("says nothing on Default Pool, with no chat, or when the pool can transcribe", async () => {
    await onInstall(async () => {
      guestIn("default", () => note());
      note();
      writePool("g1", "G1", ["openai:default"]);
      guestIn("g1", () => note());
      await new Promise((resolve) => setImmediate(resolve));
      expect(notifyOperator).not.toHaveBeenCalled();
    });
  });
});
