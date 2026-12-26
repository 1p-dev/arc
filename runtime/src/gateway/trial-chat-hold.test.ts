/**
 * An agent connects an account, or gives a switched-off one a new key, while the operator has the free trial: the
 * account is saved, and chat on it waits for them, since switching it on ends the trial. The account store is the real
 * one, in a home of the test's own.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withTempHome } from "../../test/helpers/temp-home.js";
import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { setOperatorDisable } from "../agents/auth-profiles/operator-disable.js";
import { upsertAuthProfileWithLock, upsertOAuthAccountProfileVaultBacked } from "../agents/auth-profiles/profiles.js";
import { readAccountPlace } from "../agents/auth-profiles/routability.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  updateAuthProfileStoreWithLock,
} from "../agents/auth-profiles/store.js";
import type { AuthProfileCredential, OAuthCredential } from "../agents/auth-profiles/types.js";
import { chatUseEndsTrial } from "../agents/providers/player-one-plans-own-chat.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../agents/providers/store.js";
import { PLAYER_ONE_PLAN_PROFILE_MARKER, PLAYER_ONE_TRIAL_PROVIDER_ID } from "../canon/player-one-plans.js";
import { holdChatThatEndsTrial, trialChatHold } from "./trial-chat-hold.js";

const TRIAL = `${PLAYER_ONE_TRIAL_PROVIDER_ID}:plan-trial`;
/** Kimi Code: every account is on a plan, so a new key is on for chat at once. */
const PLAN = "kimi:default";
const KEY = "openai:default";

const read = () => {
  clearRuntimeAuthProfileStoreSnapshots();
  return ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false });
};
const chatOf = (profileId: string) => readAccountPlace(read(), profileId, "chat");
const key = (provider: string, value = "fixture-key"): AuthProfileCredential => ({
  type: "api_key",
  provider,
  key: value, // secret-scan-ok -- test fixture
});
const save = (profileId: string, credential: AuthProfileCredential, extra: Record<string, unknown> = {}) =>
  upsertAuthProfileWithLock({ profileId, credential, agentDir: resolvePlayerOneCodingAgentDir(), ...extra });
const addTrial = () =>
  save(TRIAL, {
    ...key(PLAYER_ONE_TRIAL_PROVIDER_ID),
    metadata: { vaultManaged: PLAYER_ONE_PLAN_PROFILE_MARKER, playerOnePlanId: "trial" },
  });
/** The write `providers.connect` makes for an agent. */
async function agentConnects(profileId: string, credential: AuthProfileCredential) {
  const hold = trialChatHold(profileId);
  await save(profileId, credential, { holdBillingUses: true, aroundWrite: hold.aroundWrite });
  return hold.held();
}

beforeEach(() => setProvidersDbPathForTests(":memory:"));
afterEach(() => {
  closeProvidersStore();
  setProvidersDbPathForTests(null);
});

describe("chat on an account an agent connects, where it would end the free trial", () => {
  it("is stored off on a new account in a plan, which is saved with its other uses as they were", async () => {
    await withTempHome(async () => {
      await addTrial();
      expect(await agentConnects(PLAN, key("kimi"))).toBe(true);
      expect(read().profiles[PLAN]).toBeDefined();
      expect(chatOf(PLAN)).toBe("not_routable");
      // What the card then asks about.
      expect(chatUseEndsTrial(read(), PLAN, { switchedOffProviders: new Set(), now: Date.now() })).toBe(true);
    });
  });

  it("is on at once with no trial stored", async () => {
    await withTempHome(async () => {
      expect(await agentConnects(PLAN, key("kimi"))).toBe(false);
      expect(chatOf(PLAN)).toBe("routable");
    });
  });

  it("is stored off when a new key switches an account back on, one that bills and is allowed included", async () => {
    await withTempHome(async () => {
      await save(KEY, key("openai"), { yes: { via: "add" } });
      expect(chatOf(KEY)).toBe("routable");
      await setOperatorDisable({ profileId: KEY, agentDir: resolvePlayerOneCodingAgentDir() });
      await addTrial();

      expect(await agentConnects(KEY, key("openai", "fixture-new-key"))).toBe(true);
      expect(read().operatorDisabled?.[KEY]).toBeUndefined();
      expect(read().profiles[KEY]).toMatchObject({ key: "fixture-new-key" });
      expect(chatOf(KEY)).toBe("not_routable");
    });
  });

  it("stays on when a new key goes to an account already on for chat", async () => {
    await withTempHome(async () => {
      await save(PLAN, key("kimi"));
      await addTrial();
      expect(await agentConnects(PLAN, key("kimi", "fixture-new-key"))).toBe(false);
      expect(chatOf(PLAN)).toBe("routable");
    });
  });

  it("is stored off in the write that saves a sign-in, a plan with no paid extra included", async () => {
    await withTempHome(async () => {
      await addTrial();
      await updateAuthProfileStoreWithLock({
        agentDir: resolvePlayerOneCodingAgentDir(),
        updater: (store) => {
          store.accountYesSince = 1;
          return true;
        },
      });
      let held = false;
      const { profileId } = await upsertOAuthAccountProfileVaultBacked({
        credential: {
          type: "oauth",
          provider: "github-copilot",
          access: "",
          refresh: "",
          oauthRef: { source: "vault", provider: "player-one", id: "fixture" },
          expires: Date.now() + 3_600_000,
        } as OAuthCredential, // secret-scan-ok -- test fixture
        newProfileMetadata: { paidExtra: "off" },
        settleCreated: (store, id) => {
          held = holdChatThatEndsTrial(store, id);
        },
        agentDir: resolvePlayerOneCodingAgentDir(),
      });
      expect(held).toBe(true);
      expect(chatOf(profileId)).toBe("not_routable");
    });
  });
});
