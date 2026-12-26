/**
 * Which account pays for a chat's helper jobs once a person picked one for the chat. The routing, session and account
 * stores are real files; only the model call is a stand-in, and what it is given is the account that would be asked.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { redirectMigratedSessionModelPin } from "../../sessions/migrated-model-pin.js";
import { applyModelOverrideToSessionEntry } from "../../sessions/model-overrides.js";
import { settleOffPathEntryWrites } from "../../sessions/off-path-entry-writes.js";
import { reconcileSessionModelPinDetailed } from "../../sessions/reconcile-model-pin.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";
import { runHelperChatChain } from "./helper-chat.runtime.js";
import type { HelperChoice } from "./helper-model.js";
import { accountPickedByPerson } from "./helper-picked-account.js";
import { writeAccountPool } from "./pools-store.js";
import { setRoutingDbPathForTests } from "./store.js";

const completeSimpleText = vi.hoisted(() => vi.fn());
vi.mock("../simple-completion.js", () => ({ completeSimpleText }));

const SESSION = "agent:main:picked";
const FIRST = "anthropic:first";
const PICKED = "anthropic:picked";
const OUTSIDE = "anthropic:outside";
const FAST: HelperChoice = { kind: "chat", step: "fast", provider: "anthropic", model: "claude-haiku-4-5" };

describe("a helper job's account in a chat with a picked one", () => {
  let dir: string;
  let previousSingleStore: string | undefined;

  function writeAccounts(state: Record<string, unknown> = {}): void {
    const key = (id: string) => ({ type: "api_key", provider: "anthropic", key: `test-${id}` });
    fs.writeFileSync(
      path.join(dir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: { [FIRST]: key("first"), [PICKED]: key("picked"), [OUTSIDE]: key("outside") },
        accountPlace: { [FIRST]: "routable", [PICKED]: "routable", [OUTSIDE]: "routable" },
        ...state,
      }),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();
  }

  const pick = (row: Partial<SessionEntry>) =>
    SessionStore.upsert(path.join(dir, "sessions.json"), SESSION, {
      sessionId: "s-picked",
      updatedAt: 1,
      ...row,
    } as SessionEntry);

  const run = (choice: HelperChoice = FAST, auth?: PlayerOneConfig["auth"]) =>
    runHelperChatChain(
      {
        agentId: "main",
        sessionKey: SESSION,
        agentDir: dir,
        config: { session: { store: path.join(dir, "sessions.json") }, ...(auth ? { auth } : {}) },
      },
      choice,
      {
        message: "Which one?",
        read: (text) => text,
        deadlineMs: 5_000,
        nextEntryReserveMs: 1_000,
        maxTokens: () => 100,
        noun: "the helper",
        logLabel: "test",
      },
    );

  /** The account each model call named, in order; undefined where the call chooses by itself. */
  const asked = () => completeSimpleText.mock.calls.map(([call]) => (call as { profileId?: string }).profileId);

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "helper-picked-account-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setSessionsDbPathForTests(path.join(dir, "sessions.db"));
    writeAccounts();
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [FIRST, PICKED],
      strategy: { kind: "inherit" },
    });
    completeSimpleText.mockReset();
    completeSimpleText.mockResolvedValue("this one");
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    setRoutingDbPathForTests(null);
    clearRuntimeAuthProfileStoreSnapshots();
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("asks the account the person picked, and only that one", async () => {
    await pick({ authProfileOverride: PICKED, authProfileOverrideSource: "user" });
    expect(await run()).toMatchObject({ ok: true, value: "this one" });
    expect(completeSimpleText).toHaveBeenCalledTimes(1);
    expect(completeSimpleText).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: PICKED, allowedProfileIds: [PICKED] }),
    );
  });

  it("asks a picked account that is kept back from placement", async () => {
    await pick({ authProfileOverride: PICKED, authProfileOverrideSource: "user" });
    await run(FAST, { placement: { strategy: "reserve", reserve: PICKED } });
    expect(asked()).toEqual([PICKED]);
  });

  it("chooses by itself in a chat whose account Arc placed", async () => {
    await pick({ authProfileOverride: PICKED, authProfileOverrideSource: "auto" });
    await run();
    expect(asked()).toEqual([undefined]);
  });

  it("chooses by itself once Arc moved the chat off the person's pick, onto a default that names an account", async () => {
    const storePath = path.join(dir, "sessions.json");
    await pick({ providerOverride: "anthropic", modelOverride: `claude-haiku-4-5@${OUTSIDE}` });
    const moved = reconcileSessionModelPinDetailed({
      entry: { ...SessionStore.get(storePath, SESSION)! },
      cfg: { session: { store: storePath } },
      storePath,
      sessionKey: SESSION,
      deps: {
        evaluateDeps: { agentDir: dir },
        resolveDefaultRoute: () => ({
          source: "default",
          primary: { provider: "anthropic", model: "claude-haiku-4-5" },
          primaryProfileId: PICKED,
          fallbacks: [],
        }),
      },
    });
    await settleOffPathEntryWrites();
    expect(moved.repinned).toBe(true);
    const row = SessionStore.get(storePath, SESSION);
    expect(row?.modelOverride).toBe(`claude-haiku-4-5@${PICKED}`);
    expect(row?.modelInitiatedBy).toBeUndefined();

    await run();
    expect(asked()).toEqual([undefined]);
  });

  it.each([
    ["rests", { usageStats: { [PICKED]: { cooldownUntil: Date.now() + 3_600_000 } } }],
    ["is used only when picked", { accountPlace: { [FIRST]: "routable", [PICKED]: "not_routable" } }],
  ])("chooses by itself while the picked account %s", async (_why, state) => {
    writeAccounts(state);
    await pick({ authProfileOverride: PICKED, authProfileOverrideSource: "user" });
    expect(await run()).toMatchObject({ ok: true });
    expect(asked()).toEqual([undefined]);
  });

  it("chooses by itself when the picked account is outside the chat's pool or another provider's", async () => {
    await pick({ authProfileOverride: OUTSIDE, authProfileOverrideSource: "user" });
    await run();
    await pick({ authProfileOverride: PICKED, authProfileOverrideSource: "user" });
    await run({ ...FAST, provider: "openai", model: "gpt-6-mini" });
    expect(asked()).toEqual([undefined, undefined]);
  });

  it.each(["volcengine", "volcengine-plan"])(
    "asks a picked %s key that is on for its coding plan for the plan's models only",
    async (provider) => {
      const key = `${provider}:default`;
      const at = Date.now() - 30_000;
      writeAccounts({
        profiles: { [key]: { type: "api_key", provider, key: "test-plan" } },
        accountPlace: { [key]: "routable" },
        accountYesSince: at - 30_000,
        accountYes: { [key]: { chat: { by: "operator", at, via: "page", phrase: "in_your_plan" } } },
      });
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [key],
        strategy: { kind: "inherit" },
      });
      await pick({ authProfileOverride: key, authProfileOverrideSource: "user" });
      await run({ ...FAST, provider: "volcengine-plan", model: "doubao-seed-2.1-pro" });
      await run({ ...FAST, provider: "volcengine", model: "doubao-per-use" });
      expect(asked()).toEqual([key, undefined]);
    },
  );

  it("goes on by itself when the call on the picked account fails, and keeps the reason", async () => {
    await pick({ authProfileOverride: PICKED, authProfileOverrideSource: "user" });
    completeSimpleText.mockRejectedValueOnce(new Error("rate limit reached"));
    expect(await run()).toMatchObject({ ok: true, attempts: [{ reason: "rate limit reached" }] });
    expect(asked()).toEqual([PICKED, undefined]);
  });

  it("leaves a job's own routing rule, and an entry that names an account, as they are", async () => {
    await pick({ authProfileOverride: PICKED, authProfileOverrideSource: "user" });
    await run({ ...FAST, step: "rule", ruleId: "r1" });
    await run({ ...FAST, profileId: FIRST, allowedProfileIds: [FIRST] });
    expect(asked()).toEqual([undefined, FIRST]);
  });
});

describe("whose pick a chat's account is", () => {
  it("is a person's when they named it, beside the model or in it", () => {
    expect(accountPickedByPerson({ authProfileOverride: PICKED, authProfileOverrideSource: "user" })).toBe(PICKED);
    expect(accountPickedByPerson({ modelOverride: `claude-haiku-4-5@${PICKED}` })).toBe(PICKED);
  });

  it("is nobody's when Arc moved the chat to it, and a person's again with their next pick", () => {
    const pinned = { providerOverride: "anthropic", modelOverride: `claude-haiku-4-5@${PICKED}` };
    expect(accountPickedByPerson({ ...pinned, modelOnPlan: { from: "openai/gpt-6-mini" } })).toBeUndefined();
    expect(accountPickedByPerson({ ...pinned, modelPromotedFrom: "openai/gpt-6-mini" })).toBeUndefined();
    const row = {
      ...pinned,
      sessionId: "s-moved",
      updatedAt: 1,
      repinNotice: { oldModel: "openai/gpt-6-mini", newModel: "anthropic/claude-haiku-4-5", reason: "moved", at: 1 },
    } as SessionEntry;
    expect(accountPickedByPerson(row)).toBeUndefined();
    applyModelOverrideToSessionEntry({
      entry: row,
      selection: { provider: "anthropic", model: "claude-haiku-4-5" },
      profileOverride: PICKED,
    });
    expect(accountPickedByPerson(row)).toBe(PICKED);
  });

  it("stays nobody's when the account Arc moved the chat to is migrated to another provider", () => {
    const row = {
      sessionId: "s-migrated",
      updatedAt: 1,
      providerOverride: "cliproxy",
      modelOverride: "claude-haiku-4-5@cliproxy:default",
      repinNotice: { oldModel: "openai/gpt-6-mini", newModel: "cliproxy/claude-haiku-4-5", reason: "moved", at: 1 },
    } as SessionEntry;
    const redirected = redirectMigratedSessionModelPin({
      entry: row,
      resolveMigratedModelRef: (ref) =>
        ref === "cliproxy/claude-haiku-4-5@cliproxy:default"
          ? "anthropic/claude-haiku-4-5@anthropic:via:cliproxy:a1"
          : undefined,
      resolveMigratedProfile: () => undefined,
      hasProfile: () => true,
    });
    expect(redirected).toBe(true);
    expect(row.modelOverride).toBe("claude-haiku-4-5@anthropic:via:cliproxy:a1");
    expect(accountPickedByPerson(row)).toBeUndefined();
  });

  it("is nobody's when a spawned helper inherited it, and a person's once they pick one there", () => {
    const row = { authProfileOverride: PICKED, authProfileOverrideSource: "user" as const };
    expect(accountPickedByPerson({ ...row, authProfileOverrideSpawned: true })).toBeUndefined();
    // As a redirect to the migrated account leaves the row.
    expect(
      accountPickedByPerson({ modelOverride: `claude-haiku-4-5@${PICKED}`, authProfileOverrideSpawned: true }),
    ).toBeUndefined();
    expect(accountPickedByPerson(row)).toBe(PICKED);
  });

  it("is nobody's when Arc placed it, or when Auto or an agent chose the model", () => {
    expect(accountPickedByPerson(undefined)).toBeUndefined();
    expect(accountPickedByPerson({ authProfileOverride: PICKED, authProfileOverrideSource: "auto" })).toBeUndefined();
    expect(accountPickedByPerson({ authProfileOverride: PICKED })).toBeUndefined();
    for (const modelInitiatedBy of ["agent", "auto"] as const) {
      expect(
        accountPickedByPerson({ modelInitiatedBy, authProfileOverride: PICKED, authProfileOverrideSource: "user" }),
      ).toBeUndefined();
    }
  });
});
