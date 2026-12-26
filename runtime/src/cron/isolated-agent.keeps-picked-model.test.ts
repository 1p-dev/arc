import "./isolated-agent.mocks.js";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { type SessionEntry, SessionStore } from "../config/sessions.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { applyModelOverrideToSessionEntry } from "../sessions/model-overrides.js";
import { runCronIsolatedAgentTurn } from "./isolated-agent.js";
import { makeCfg, makeJob, withTempCronHome, writeSessionStoreEntries } from "./isolated-agent.test-harness.js";
import { setupIsolatedAgentTurnMocks } from "./isolated-agent.test-setup.js";

const CHAT = "agent:main:main";
const RAN = realCatalogue.recommended("anthropic");
const PICKED = realCatalogue.where(
  "another Claude chat model",
  (model) => model.provider === "anthropic" && model.id !== RAN.id,
);

/**
 * One job inside an existing chat; `meanwhile` changes the chat's stored row while the model is answering, or before
 * the run settles its account.
 */
async function runJobInChat(
  meanwhile: (row: SessionEntry) => SessionEntry,
  when: "answering" | "before the account" = "answering",
): Promise<SessionEntry | undefined> {
  return await withTempCronHome(async (home) => {
    setPlayerOneDbPathForTests(path.join(home, "1p.db"));
    const storePath = await writeSessionStoreEntries(home, { [CHAT]: { sessionId: "chat-1", updatedAt: Date.now() } });
    // An account the run can settle on by itself.
    const agentDir = path.join(home, ".1p", "agents", "main", "agent");
    await fs.mkdir(agentDir, { recursive: true });
    await fs.writeFile(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: { "anthropic:default": { type: "api_key", provider: "anthropic", key: "key-default" } }, // secret-scan-ok: test fixture
      }),
    );
    let changed = false;
    const changeRow = async () => {
      if (changed) {
        return;
      }
      changed = true;
      const live = SessionStore.get(storePath, CHAT);
      if (!live) {
        throw new Error("the chat has no row");
      }
      await SessionStore.upsert(storePath, CHAT, meanwhile({ ...live }));
    };
    if (when === "before the account") {
      // The run reads the catalogue after it has read the chat's row and before it settles its account.
      vi.mocked(loadModelCatalog).mockImplementation(async () => {
        await changeRow();
        return [];
      });
    }
    vi.mocked(runEmbeddedPiAgent).mockImplementation(async () => {
      if (when === "before the account" && !changed) {
        throw new Error("the row was not changed before the run settled its account");
      }
      await changeRow();
      return {
        payloads: [{ text: "done" }],
        meta: {
          durationMs: 5,
          agentMeta: { sessionId: "s", provider: RAN.provider, model: RAN.id, usage: { input: 10, output: 20 } },
        },
      };
    });
    const result = await runCronIsolatedAgentTurn({
      cfg: makeCfg(home, storePath),
      deps: {
        sendMessageSlack: vi.fn(),
        sendMessageWhatsApp: vi.fn(),
        sendMessageTelegram: vi.fn(),
        sendMessageDiscord: vi.fn(),
        sendMessageSignal: vi.fn(),
        sendMessageIMessage: vi.fn(),
      },
      job: { ...makeJob({ kind: "agentTurn", message: "do it" }), sessionTarget: `session:${CHAT}` },
      message: "do it",
      sessionKey: CHAT,
      lane: "cron",
    });
    expect(result.status).toBe("ok");
    const row = SessionStore.get(storePath, CHAT);
    closePlayerOneDb();
    return row;
  });
}

describe("a scheduled job inside a chat", () => {
  beforeEach(() => {
    // The shared test setup turns this on, and a run then saves nothing to the chat's row.
    vi.stubEnv("PLAYER_ONE_TEST_FAST", undefined);
    setupIsolatedAgentTurnMocks();
  });

  afterEach(() => {
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    vi.unstubAllEnvs();
  });

  it.each(["answering", "before the account"] as const)("keeps a model and account picked: %s", async (when) => {
    const row = await runJobInChat((entry) => {
      applyModelOverrideToSessionEntry({
        entry,
        selection: { provider: PICKED.provider, model: PICKED.id },
        profileOverride: "anthropic:picked",
        profileOverrideSource: "user",
      });
      return entry;
    }, when);
    expect(row).toMatchObject({
      providerOverride: PICKED.provider,
      modelOverride: PICKED.id,
      authProfileOverride: "anthropic:picked",
      authProfileOverrideSource: "user",
    });
    // The job's own bookkeeping is still saved.
    expect(row?.systemSent).toBe(true);
  });

  it("records the model it used when nobody picked one", async () => {
    const row = await runJobInChat((entry) => ({ ...entry }));
    expect(row).toMatchObject({ model: RAN.id, modelProvider: RAN.provider });
    expect(row?.modelOverride).toBeUndefined();
  });
});
