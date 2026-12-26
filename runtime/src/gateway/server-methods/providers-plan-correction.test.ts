/**
 * The operator corrects whether an account is on a plan, in its window on the Accounts page: the correction starts
 * nothing by itself, in a coding harness and through a model allowed one by one included. The account store, the
 * routing store and the harness lists are the real ones, in a home of the test's own.
 */
import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));
vi.mock("../player-one-plans-own-account.js", () => ({
  afterChatUseMayHaveStarted: vi.fn(),
  isRoutableOwnChatAccountNow: () => false,
}));

import { withTempHome } from "../../../test/helpers/temp-home.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { confirmAccountPlaces, setAccountPlace } from "../../agents/auth-profiles/account-place.js";
import { resolveAuthStorePath } from "../../agents/auth-profiles/paths.js";
import { upsertAuthProfileWithLock } from "../../agents/auth-profiles/profiles.js";
import { readAccountPlace } from "../../agents/auth-profiles/routability.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import {
  closeRoutingStore,
  readAllowedModelKeys,
  setModelSwitch,
  setRoutingDbPathForTests,
} from "../../agents/routing/store.js";
import { credentialIdentity } from "../harness-pool/credential-identity.js";
import { defaultHarnessPoolEditDeps, editHarnessPool } from "../harness-pool/edits.js";
import { accountConsentedForHarnessPool, readEffectiveHarnessListedAccounts } from "../harness-pool/effective-pool.js";
import { readHarnessPoolRecordStrict, writeHarnessPoolRecord } from "../harness-pool/list-store.js";
import type { HarnessPoolRecord } from "../harness-pool/list.js";
import { providerPlacesHandlers } from "./providers-places.js";
import { planCorrectionOnConnect } from "./providers-plan-reconnect.js";

const ID = "cloud-ollama:default";
const MODEL = "cloud-ollama/deepseek-v4-pro";
const OPERATOR = { connect: { client: { id: "player-one-control-ui", version: "1", platform: "test", mode: "ui" } } };

const read = () => {
  clearRuntimeAuthProfileStoreSnapshots();
  return ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false });
};
const harnessMayUse = (record?: HarnessPoolRecord) =>
  accountConsentedForHarnessPool({ store: read(), profileId: ID, record });
const ownYes = () => {
  const result = readHarnessPoolRecordStrict("claude");
  return result.status === "present" ? result.record.accounts.find((entry) => entry.profileId === ID)?.yes : undefined;
};

async function correct(accountPlan: boolean, chat: "routable" | "not_routable") {
  const respond = vi.fn();
  const params = {
    profileId: ID,
    places: [{ kind: "chat", place: chat }],
    accountPlan,
    accountPlanWas: !accountPlan,
  };
  await providerPlacesHandlers["providers.confirmPlaces"]?.({ params, respond, client: OPERATOR } as never);
  expect(respond.mock.calls[0]?.[0]).toBe(true);
  return respond.mock.calls[0]?.[1] as { clearedAllowed?: string[] };
}

async function withAccount(onPlan: boolean, run: () => Promise<void>) {
  await withTempHome(async () => {
    setRoutingDbPathForTests(":memory:");
    try {
      await upsertAuthProfileWithLock({
        profileId: ID,
        credential: {
          type: "api_key",
          provider: "cloud-ollama",
          key: "fixture-ollama", // secret-scan-ok -- test fixture
          metadata: { accountPlan: onPlan ? "on" : "off" },
        },
        agentDir: resolvePlayerOneCodingAgentDir(),
        yes: { via: "add" },
      });
      await run();
    } finally {
      closeRoutingStore();
      setRoutingDbPathForTests(null);
    }
  });
}
const switchChat = (place: "routable" | "not_routable") =>
  setAccountPlace({ profileId: ID, place, yes: { via: "page" }, agentDir: resolvePlayerOneCodingAgentDir() });

describe("a correction to a plan with Chat off", () => {
  it("starts no harness, until Chat is switched on", async () => {
    await withAccount(false, async () => {
      await switchChat("not_routable");
      expect(harnessMayUse()).toBe(false);
      await correct(true, "not_routable");
      expect(harnessMayUse()).toBe(false);

      await switchChat("routable");
      expect(harnessMayUse()).toBe(true);
      // The operator's later switch is an ordinary one: a harness uses a plan account with Chat off, as any other.
      await switchChat("not_routable");
      expect(harnessMayUse()).toBe(true);
    });
  });

  it("leaves a harness that had its own yes to this key", async () => {
    await withAccount(false, async () => {
      await switchChat("not_routable");
      const fingerprint = credentialIdentity(read(), ID);
      const yes = { at: 1, via: "page", phrase: "pay_per_use", fingerprint } as const;
      const record: HarnessPoolRecord = { accounts: [{ profileId: ID, yes }] };
      expect(harnessMayUse(record)).toBe(true);
      await correct(true, "not_routable");
      expect(harnessMayUse(record)).toBe(true);
      expect(harnessMayUse({ accounts: [{ profileId: ID, yes: { ...yes, fingerprint: "another-key" } }] })).toBe(false);
    });
  });

  it("switches off the models allowed one by one, and says which", async () => {
    await withAccount(false, async () => {
      await switchChat("not_routable");
      setModelSwitch("chat", MODEL, "always");
      expect((await correct(true, "not_routable")).clearedAllowed).toEqual([MODEL]);
      expect(readAllowedModelKeys("chat")).not.toContain(MODEL);
    });
  });

  it("leaves a plan account nobody corrected to the harnesses as before", async () => {
    await withAccount(true, async () => {
      await switchChat("not_routable");
      expect(harnessMayUse()).toBe(true);
    });
  });
});

describe("taking an account a harness uses only with the operator's yes out of its own list", () => {
  const KEY = "cloud-ollama:key";
  const yesTo = (profileId: string) => ({
    profileId,
    yes: {
      at: 1,
      via: "page" as const,
      phrase: "pay_per_use" as const,
      fingerprint: credentialIdentity(read(), profileId),
    },
  });
  /** The accounts that may serve Codex by themselves, in a chat of a project whose pool is Studio Pool. */
  const serving = () =>
    readEffectiveHarnessListedAccounts(
      { harness: "codex", scope: { projectId: "shop" }, store: read() },
      { readProjectPoolPolicyStrict: () => ({ status: "present", defaultPoolId: "studio" }) },
    )
      .filter((account) => !account.needsOk)
      .map((account) => account.profileId);
  const takeOut = (by: "agent" | "operator", profileId = ID) =>
    editHarnessPool({
      harness: "codex",
      edit: { action: "remove", profileId },
      ...(by === "agent" ? { asksToPutAhead: true } : {}),
      deps: defaultHarnessPoolEditDeps(),
    });

  /** ID was corrected to a plan with Chat off; KEY, of the same provider, bills. Both are in Studio Pool. */
  async function withBoth(run: () => Promise<void>) {
    await withAccount(false, async () => {
      const agentDir = resolvePlayerOneCodingAgentDir();
      await upsertAuthProfileWithLock({
        profileId: KEY,
        credential: {
          type: "api_key",
          provider: "cloud-ollama",
          key: "fixture-second", // secret-scan-ok -- test fixture
          metadata: { accountPlan: "off" },
        },
        agentDir,
        yes: { via: "add" },
      });
      await setAccountPlace({ profileId: KEY, place: "not_routable", agentDir });
      await switchChat("not_routable");
      await correct(true, "not_routable");
      writeAccountPool({
        id: "studio",
        name: "Studio Pool",
        isDefault: false,
        accountOrder: [ID, KEY],
        strategy: { kind: "inherit" },
      });
      await run();
    });
  }

  it.each([
    { name: "bound to the pool", poolId: "studio", keyListed: true },
    { name: "bound to the pool, the key that bills only in the pool", poolId: "studio", keyListed: false },
    { name: "bound to none, in a chat whose project has the pool", poolId: undefined, keyListed: true },
  ])("is the operator's alone, for a harness $name", async ({ poolId, keyListed }) => {
    await withBoth(async () => {
      if (!keyListed) {
        const agentDir = resolvePlayerOneCodingAgentDir();
        await setAccountPlace({ profileId: KEY, place: "routable", yes: { via: "page" }, agentDir });
      }
      writeHarnessPoolRecord("codex", {
        accounts: [yesTo(ID), ...(keyListed ? [yesTo(KEY)] : [])],
        ...(poolId ? { poolId } : {}),
      });
      expect(serving()).toEqual([ID, KEY]);
      const before = readHarnessPoolRecordStrict("codex");

      const refused = takeOut("agent");
      expect(refused).toMatchObject({ ok: false, code: "keeps_yes" });
      expect(refused.ok ? "" : refused.message).not.toContain(ID);
      expect(readHarnessPoolRecordStrict("codex")).toEqual(before);
      expect(serving()).toEqual([ID, KEY]);

      expect(takeOut("operator")).toMatchObject({ ok: true, changed: true });
      expect(serving()).toEqual([KEY]);
    });
  });

  it("stays open to an agent where the harness needs no yes for the account, or has none", async () => {
    await withBoth(async () => {
      writeHarnessPoolRecord("codex", { accounts: [{ profileId: ID }], poolId: "studio" });
      expect(takeOut("agent")).toMatchObject({ ok: true, changed: true });

      // With Chat on, the account serves by itself: the yes in the list decides nothing.
      await switchChat("routable");
      writeHarnessPoolRecord("codex", { accounts: [yesTo(ID)], poolId: "studio" });
      expect(takeOut("agent")).toMatchObject({ ok: true, changed: true });
    });
  });
});

describe("a correction to no plan", () => {
  it("lets a harness on a pool follow Chat, and withdraws a list's own yes, an old one included", async () => {
    await withAccount(false, async () => {
      const fingerprint = credentialIdentity(read(), ID);
      const yes = { at: 1, via: "page", phrase: "pay_per_use", fingerprint } as const;
      writeHarnessPoolRecord("claude", { accounts: [{ profileId: ID, yes }] });
      await correct(true, "routable");
      expect(ownYes()).toMatchObject({ phrase: "pay_per_use" });

      await correct(false, "not_routable");
      expect(ownYes()).toBeUndefined();
      expect(harnessMayUse()).toBe(false);
      expect(readAccountPlace(read(), ID, "chat")).toBe("not_routable");
    });
  });

  it("lets a harness on a pool go on where Chat stays on", async () => {
    await withAccount(true, async () => {
      await correct(false, "routable");
      expect(harnessMayUse()).toBe(true);
    });
  });
});

describe("a new key for an account that was not on a plan, saved with the answer that it is on one", () => {
  const reconnect = async () => {
    const correction = planCorrectionOnConnect(ID);
    const saved = await upsertAuthProfileWithLock({
      profileId: ID,
      credential: {
        type: "api_key",
        provider: "cloud-ollama",
        key: "fixture-new-key", // secret-scan-ok -- test fixture
        metadata: { accountPlan: "on" },
      },
      agentDir: resolvePlayerOneCodingAgentDir(),
      holdBillingUses: true,
      aroundWrite: correction.aroundWrite,
    });
    return saved ? correction.clearedAllowed() : undefined;
  };

  it("starts no harness and no allowed model where Chat was off", async () => {
    await withAccount(false, async () => {
      await switchChat("not_routable");
      setModelSwitch("chat", MODEL, "always");
      expect(await reconnect()).toEqual([MODEL]);
      expect(read().profiles[ID]).toMatchObject({ key: "fixture-new-key", metadata: { accountPlan: "on" } });
      expect(readAccountPlace(read(), ID, "chat")).toBe("not_routable");
      expect(harnessMayUse()).toBe(false);
    });
  });

  it("changes nothing where Chat was on, nor for an account already on a plan", async () => {
    await withAccount(false, async () => {
      setModelSwitch("chat", MODEL, "always");
      expect(await reconnect()).toEqual([]);
      expect(readAccountPlace(read(), ID, "chat")).toBe("routable");
      expect(harnessMayUse()).toBe(true);
    });
    await withAccount(true, async () => {
      await switchChat("not_routable");
      expect(await reconnect()).toEqual([]);
      expect(harnessMayUse()).toBe(true);
    });
  });
});

it("a correction that can't be saved is no answer", async () => {
  await withAccount(true, async () => {
    const agentDir = resolvePlayerOneCodingAgentDir();
    fs.writeFileSync(resolveAuthStorePath(agentDir), "{ not json", "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
    await expect(
      confirmAccountPlaces({
        profileId: ID,
        places: {},
        via: "page",
        accountPlan: false,
        accountPlanWas: true,
        agentDir,
      }),
    ).rejects.toThrow("so they stay as they were");
  });
});
