/**
 * The upgrade notice's one-time grant (`providers.redeemPlaceGrant`) on a real credential store and grant record: it
 * switches Chat on for the accounts the notice named, and never answers an account's open last step.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";

vi.mock("../player-one-plans-own-account.js", () => ({
  afterChatUseMayHaveStarted: vi.fn(),
  isRoutableOwnChatAccountNow: () => false,
}));

const { resolvePlayerOneCodingAgentDir } = await import("../../agents/agent-paths.js");
const { confirmAccountPlaces } = await import("../../agents/auth-profiles/account-place.js");
const { isPlaceStepOpen, readAccountPlace, readAccountYes } = await import("../../agents/auth-profiles/routability.js");
const { upsertAuthProfileWithLock } = await import("../../agents/auth-profiles/profiles.js");
const { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore, saveAuthProfileStore } =
  await import("../../agents/auth-profiles/store.js");
const { closeRoutingStore, setRoutingDbPathForTests } = await import("../../agents/routing/store.js");
const { providerPlacesHandlers } = await import("./providers-places.js");
const { planCorrectionOnConnect } = await import("./providers-plan-reconnect.js");

const GRANT = "grant-0123456789abcdef";
const ADDED = "openai:key";
const NAMED = "anthropic:key";
const key = (provider: string) => ({ type: "api_key" as const, provider, key: `fixture-${provider}` }); // secret-scan-ok

async function redeem(profileId: string) {
  const respond = vi.fn();
  await providerPlacesHandlers["providers.redeemPlaceGrant"]({
    params: { profileId, grant: GRANT },
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "1", method: "providers.redeemPlaceGrant" },
    isWebchatConnect: () => false,
  } as never);
  const [ok, , error] = respond.mock.calls[0] as [boolean, unknown, { message?: string } | undefined];
  return { ok, message: error?.message };
}
const read = () => ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false });

afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
});

type Entry = { places: { embedding: "not_routable" }; stepOpenAt?: number };

/** Two keys the notice named, a minute ago, both off for Chat. */
function seed(stateDir: string, added: Entry): void {
  clearRuntimeAuthProfileStoreSnapshots();
  saveAuthProfileStore(
    {
      version: 1,
      accountYesSince: 1,
      profiles: { [ADDED]: key("openai"), [NAMED]: key("anthropic") },
      accountPlace: { [ADDED]: "not_routable", [NAMED]: "not_routable" },
      accountKindPlaces: { [ADDED]: added },
    },
    resolvePlayerOneCodingAgentDir(),
  );
  fs.writeFileSync(
    path.join(stateDir, "routable-keys-notice.json"),
    JSON.stringify({
      version: 1,
      pending: [],
      placed: true,
      grants: [{ token: GRANT, profileIds: [ADDED, NAMED], at: Date.now() - 60_000 }],
    }),
  );
}
const keepChatOff = () =>
  confirmAccountPlaces({
    profileId: ADDED,
    places: { chat: "not_routable" },
    via: "add",
    agentDir: resolvePlayerOneCodingAgentDir(),
  });
const OPEN: Entry = { places: { embedding: "not_routable" }, stepOpenAt: 2 };

it("is refused for an account whose last step is open, for good, and still serves the others it names", async () => {
  await withStateDirEnv("redeem-grant-", async ({ stateDir }) => {
    seed(stateDir, OPEN);
    const refused = await redeem(ADDED);
    expect(refused).toEqual({ ok: false, message: expect.stringContaining("that grant does not cover this account") });
    expect(readAccountPlace(read(), ADDED, "chat")).toBe("not_routable");
    expect(readAccountYes(read(), ADDED, "chat")).toBeUndefined();
    expect(isPlaceStepOpen(read(), ADDED)).toBe(true);

    expect(await redeem(NAMED)).toMatchObject({ ok: true });
    expect(readAccountPlace(read(), NAMED, "chat")).toBe("routable");
    expect(readAccountYes(read(), NAMED, "chat")).toMatchObject({ via: "grant" });
  });
});

it("never switches Chat on after the operator answered the step and kept it off", async () => {
  await withStateDirEnv("redeem-grant-", async ({ stateDir }) => {
    seed(stateDir, OPEN);
    await keepChatOff();
    expect(isPlaceStepOpen(read(), ADDED)).toBe(false);
    expect(await redeem(ADDED)).toMatchObject({ ok: false });
    expect(readAccountPlace(read(), ADDED, "chat")).toBe("not_routable");
    expect(await redeem(NAMED)).toMatchObject({ ok: true });
  });
});

it("is not for an account removed and added again since, with or without a last step", async () => {
  await withStateDirEnv("redeem-grant-", async ({ stateDir }) => {
    for (const holdBillingUses of [true, false]) {
      seed(stateDir, { places: { embedding: "not_routable" } });
      const agentDir = resolvePlayerOneCodingAgentDir();
      const { [ADDED]: _removed, ...profiles } = read().profiles;
      saveAuthProfileStore({ version: 1, accountYesSince: 1, profiles }, agentDir);
      clearRuntimeAuthProfileStoreSnapshots();
      await upsertAuthProfileWithLock({ profileId: ADDED, credential: key("openai"), holdBillingUses, agentDir });
      expect(isPlaceStepOpen(read(), ADDED)).toBe(holdBillingUses);
      expect(await redeem(ADDED)).toMatchObject({ ok: false });
      expect(readAccountYes(read(), ADDED, "chat")).toBeUndefined();
    }
  });
});

it("still switches Chat on for a key the notice named and nothing was answered for since", async () => {
  await withStateDirEnv("redeem-grant-", async ({ stateDir }) => {
    seed(stateDir, { places: { embedding: "not_routable" } });
    expect(await redeem(ADDED)).toMatchObject({ ok: true });
    expect(readAccountPlace(read(), ADDED, "chat")).toBe("routable");
  });
});

const PLAN_ASKED = "cloud-ollama:default";
const planKey = (accountPlan: "on" | "off") => ({ ...key("cloud-ollama"), metadata: { accountPlan } });
const correctTo = (accountPlan: boolean) =>
  confirmAccountPlaces({
    profileId: PLAN_ASKED,
    places: { chat: "not_routable" },
    via: "page",
    accountPlan,
    accountPlanWas: !accountPlan,
    agentDir: resolvePlayerOneCodingAgentDir(),
  });

it.each([
  { what: "to no plan, in its window", was: "on" as const, correct: () => correctTo(false) },
  { what: "to a plan, in its window", was: "off" as const, correct: () => correctTo(true) },
  {
    what: "to a plan, by connecting it again",
    was: "off" as const,
    correct: () =>
      upsertAuthProfileWithLock({
        profileId: PLAN_ASKED,
        credential: planKey("on"),
        agentDir: resolvePlayerOneCodingAgentDir(),
        aroundWrite: planCorrectionOnConnect(PLAN_ASKED).aroundWrite,
      }),
  },
])("is not for an account corrected since $what, with Chat left off", async ({ was, correct }) => {
  await withStateDirEnv("redeem-grant-", async ({ stateDir }) => {
    setRoutingDbPathForTests(":memory:");
    const seedPlan = () => {
      clearRuntimeAuthProfileStoreSnapshots();
      saveAuthProfileStore(
        {
          version: 1,
          accountYesSince: 1,
          profiles: { [PLAN_ASKED]: planKey(was) },
          accountPlace: { [PLAN_ASKED]: "not_routable" },
          accountKindPlaces: { [PLAN_ASKED]: { places: { "pdf-reading": "routable" } } },
        },
        resolvePlayerOneCodingAgentDir(),
      );
      fs.writeFileSync(
        path.join(stateDir, "routable-keys-notice.json"),
        JSON.stringify({
          version: 1,
          pending: [],
          placed: true,
          grants: [{ token: GRANT, profileIds: [PLAN_ASKED], at: Date.now() - 60_000 }],
        }),
      );
    };
    seedPlan();
    expect(await redeem(PLAN_ASKED)).toMatchObject({ ok: true });

    seedPlan();
    await correct();
    expect(isPlaceStepOpen(read(), PLAN_ASKED)).toBe(false);
    expect(await redeem(PLAN_ASKED)).toEqual({
      ok: false,
      message: expect.stringContaining("that grant does not cover this account"),
    });
    expect(readAccountPlace(read(), PLAN_ASKED, "chat")).toBe("not_routable");
  });
});
