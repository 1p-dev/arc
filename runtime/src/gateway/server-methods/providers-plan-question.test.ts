/**
 * An agent connects an account of a provider whose accounts are on a plan unless declined (Ollama Cloud): nothing uses
 * it by itself until the operator says, on the card that switches it on, whether this one is on a plan. The account
 * store is the real one, in a home of the test's own.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));
vi.mock("../player-one-plans-own-account.js", () => ({
  afterChatUseMayHaveStarted: vi.fn(),
  isRoutableOwnChatAccountNow: () => false,
}));

import { withTempHome } from "../../../test/helpers/temp-home.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { placeAccountForAllowedModel, placeAccountForKind } from "../../agents/auth-profiles/account-place.js";
import { accountGoesOnWithModel, allowedModelOfRow } from "../../agents/auth-profiles/allowed-model-account.js";
import { upsertAuthProfileWithLock } from "../../agents/auth-profiles/profiles.js";
import {
  accountUsedFor,
  planQuestionOpen,
  readAccountPlace,
  readAccountYes,
} from "../../agents/auth-profiles/routability.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { closeRoutingStore, readModelSwitches, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { PermissionRequestChange, PlanQuestion } from "../../canon/permission-requests.js";
import {
  describePermissionRequest,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
} from "../../canon/permission-requests.js";
import { PLAYER_ONE_PLAN_PROFILE_MARKER, PLAYER_ONE_TRIAL_PROVIDER_ID } from "../../canon/player-one-plans.js";
import { createPermissionRequestHost } from "../../permission-requests/host.js";
import type { PermissionRequestRecord } from "../../permission-requests/registry.js";
import { providerPlacesHandlers } from "./providers-places.js";

const ID = "cloud-ollama:default";
const host = createPermissionRequestHost({
  appendSystemEntry: async () => undefined,
  deliverSystemSessionInput: async () => undefined,
  log: { info: () => {}, warn: () => {} },
});

const read = () => {
  clearRuntimeAuthProfileStoreSnapshots();
  return ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false });
};
const connect = () =>
  upsertAuthProfileWithLock({
    profileId: ID,
    credential: { type: "api_key", provider: "cloud-ollama", key: "fixture-ollama" }, // secret-scan-ok -- test fixture
    agentDir: resolvePlayerOneCodingAgentDir(),
    holdBillingUses: true,
    holdEveryUse: true,
  });

const change: PermissionRequestChange = {
  kind: "account-place",
  routingKind: "chat",
  routingKinds: ["chat"],
  profileId: ID,
  provider: "cloud-ollama",
  label: "Ollama Cloud",
  phrase: "in_your_plan",
  planQuestion: { on: "in_your_plan", off: "pay_per_use", onKinds: ["chat"], offKinds: ["chat"] },
};
const record = { change, requesterId: "main", targetId: "main" } as PermissionRequestRecord;

describe("whether an account an agent connected is on a plan", () => {
  it("is asked before anything uses the account by itself", async () => {
    await withTempHome(async () => {
      await connect();
      const store = read();
      expect(planQuestionOpen(store, ID)).toBe(true);
      expect(accountUsedFor({ store, profileId: ID })?.some((row) => row.routable)).toBe(false);
      expect(readAccountPlace(store, ID, "chat")).toBe("not_routable");

      const respond = vi.fn();
      const params = { profileId: ID };
      await providerPlacesHandlers["providers.usedFor"]?.({ params, respond } as never);
      expect(respond.mock.calls[0]?.[1]).toMatchObject({
        stepOpen: true,
        planQuestion: { on: "in_your_plan", off: "pay_per_use" },
      });
      const answer = respond.mock.calls[0]?.[1] as { planQuestion: PlanQuestion } | undefined;
      expect(answer?.planQuestion.onKinds).toContain("chat");
      expect(answer?.planQuestion.offKinds).toEqual(answer?.planQuestion.onKinds);
      expect(answer?.planQuestion.coveredBy).toBeUndefined();
    });
  });

  it.each([
    { accountPlan: true, stored: "on", phrase: "in_your_plan" },
    { accountPlan: false, stored: "off", phrase: "pay_per_use" },
  ])("answered $accountPlan with Allow, is stored and Chat goes on", async ({ accountPlan, stored, phrase }) => {
    await withTempHome(async () => {
      await connect();
      const applied = await host.apply(record, { byOperator: true, accountPlan });
      expect(applied).toEqual({ outcomeData: { accountPlan } });
      const store = read();
      expect(store.profiles[ID]?.metadata?.accountPlan).toBe(stored);
      expect(readAccountPlace(store, ID, "chat")).toBe("routable");
      expect(readAccountYes(store, ID, "chat")?.phrase).toBe(phrase);
      expect(planQuestionOpen(store, ID)).toBe(false);
      // Answered once: an older card changes nothing.
      await expect(host.apply(record, { accountPlan: !accountPlan })).rejects.toThrow("Nothing was changed");
      expect(read().profiles[ID]?.metadata?.accountPlan).toBe(stored);
    });
  });

  it("answered no, leaves off a use another plan covers already, as adding it yourself does", async () => {
    await withTempHome(async () => {
      await upsertAuthProfileWithLock({
        profileId: "anthropic:plan",
        credential: {
          type: "oauth",
          provider: "anthropic",
          access: "fixture-access",
          refresh: "fixture-refresh",
          expires: Date.now() + 3_600_000,
        }, // secret-scan-ok -- test fixture
        agentDir: resolvePlayerOneCodingAgentDir(),
        yes: { via: "add" },
      });
      await connect();
      const usedFor = (await page("providers.usedFor", { profileId: ID }))[1];
      const { onKinds, offKinds, coveredBy } = (usedFor as { planQuestion: PlanQuestion }).planQuestion;
      expect(coveredBy?.chat).toEqual(["anthropic:plan"]);
      expect(onKinds).toContain("chat");
      expect(offKinds).not.toContain("chat");

      const covered = {
        ...change,
        planQuestion: { on: "in_your_plan", off: "pay_per_use", onKinds: ["chat"], offKinds: [] },
      };
      await host.apply(
        { ...record, change: covered as PermissionRequestChange },
        { byOperator: true, accountPlan: false },
      );
      const store = read();
      expect(store.profiles[ID]?.metadata?.accountPlan).toBe("off");
      expect(planQuestionOpen(store, ID)).toBe(false);
      expect(readAccountPlace(store, ID, "chat")).toBe("not_routable");
      expect(readAccountYes(store, ID, "chat")).toBeUndefined();
    });
  });

  it("is asked again when Allow would end a free trial that came since the card", async () => {
    await withTempHome(async () => {
      await connect();
      await upsertAuthProfileWithLock({
        profileId: `${PLAYER_ONE_TRIAL_PROVIDER_ID}:plan-trial`,
        credential: {
          type: "api_key",
          provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
          key: "fixture-trial", // secret-scan-ok -- test fixture
          metadata: { vaultManaged: PLAYER_ONE_PLAN_PROFILE_MARKER, playerOnePlanId: "trial" },
        },
        agentDir: resolvePlayerOneCodingAgentDir(),
      });
      const answer = { byOperator: true, accountPlan: true };
      await expect(host.apply(record, answer)).rejects.toThrow(
        "would now end your Player One free trial, which this card didn't say. Tell the agent to ask again.",
      );
      expect(planQuestionOpen(read(), ID)).toBe(true);
      expect(readAccountPlace(read(), ID, "chat")).toBe("not_routable");

      // A card that said so goes through.
      const said = { ...change, endsTrial: true } as PermissionRequestChange;
      await host.apply({ ...record, change: said }, answer);
      expect(readAccountPlace(read(), ID, "chat")).toBe("routable");
    });
  });

  describe("corrected later in the account's window", () => {
    const answered = async (onPlan?: boolean) => {
      await upsertAuthProfileWithLock({
        profileId: ID,
        credential: {
          type: "api_key",
          provider: "cloud-ollama",
          key: "fixture-ollama", // secret-scan-ok -- test fixture
          ...(onPlan === undefined ? {} : { metadata: { accountPlan: onPlan ? "on" : "off" } }),
        },
        agentDir: resolvePlayerOneCodingAgentDir(),
        yes: { via: "add" },
      });
    };
    const planAnswer = async () =>
      ((await page("providers.usedFor", { profileId: ID }))[1] as { planAnswer?: Record<string, unknown> }).planAnswer;
    const correct = (params: Record<string, unknown>) => page("providers.confirmPlaces", { profileId: ID, ...params });
    const chat = (place: string) => [{ kind: "chat", place }];

    it("shows the saved answer, also of an account connected before it was asked", async () => {
      await withTempHome(async () => {
        await answered();
        expect(await planAnswer()).toMatchObject({
          onPlan: true,
          answered: false,
          on: "in_your_plan",
          off: "pay_per_use",
        });
        await answered(false);
        expect(await planAnswer()).toMatchObject({ onPlan: false, answered: true });
        expect(await planAnswer()).toMatchObject({ words: { fact: "Paid plan", asks: "has a paid plan" } });
      });
      await withTempHome(async () => {
        await connect();
        expect(await planAnswer()).toBeUndefined();
      });
    });

    it("to no plan: a use left on is allowed as it bills now, and one switched off stays off", async () => {
      await withTempHome(async () => {
        await answered(true);
        const on = await correct({ places: chat("routable"), accountPlan: false, accountPlanWas: true });
        expect(on[0]).toBe(true);
        expect(read().profiles[ID]?.metadata?.accountPlan).toBe("off");
        expect(readAccountPlace(read(), ID, "chat")).toBe("routable");
        expect(readAccountYes(read(), ID, "chat")).toMatchObject({ phrase: "pay_per_use", via: "page" });

        await correct({ places: chat("not_routable"), accountPlan: true, accountPlanWas: false });
        expect(await planAnswer()).toMatchObject({ onPlan: true });
        expect(readAccountPlace(read(), ID, "chat")).toBe("not_routable");
      });
    });

    it("to no plan: a use the page did not send goes off, since it bills now", async () => {
      await withTempHome(async () => {
        await answered(true);
        expect((await correct({ places: [], accountPlan: false, accountPlanWas: true }))[0]).toBe(true);
        expect(readAccountPlace(read(), ID, "chat")).toBe("not_routable");
      });
    });

    it("to a plan: a use that was off stays off, sent or not", async () => {
      await withTempHome(async () => {
        await answered(true);
        await correct({ places: [], accountPlan: false, accountPlanWas: true });
        expect(readAccountPlace(read(), ID, "chat")).toBe("not_routable");
        expect((await correct({ places: [], accountPlan: true, accountPlanWas: false }))[0]).toBe(true);
        expect(readAccountPlace(read(), ID, "chat")).toBe("not_routable");
      });
    });

    it("changes nothing from a page that shows another answer, without the shown one, or while it is asked", async () => {
      await withTempHome(async () => {
        await answered(true);
        const places = chat("routable");
        const old = await correct({ places, accountPlan: true, accountPlanWas: false });
        expect([old[0], old[2]?.message]).toEqual([false, expect.stringContaining("Reload the page")]);
        const unasked = await correct({ places, accountPlan: false });
        expect([unasked[0], unasked[2]?.message]).toEqual([false, expect.stringContaining("isn't asked now")]);
        expect((await correct({ places, accountPlanWas: true }))[0]).toBe(false);
        expect(read().profiles[ID]?.metadata?.accountPlan).toBe("on");
      });
      await withTempHome(async () => {
        await connect();
        expect((await correct({ places: chat("routable"), accountPlan: true, accountPlanWas: true }))[0]).toBe(false);
        expect(planQuestionOpen(read(), ID)).toBe(true);
      });
    });

    it("is the operator's alone", async () => {
      await withTempHome(async () => {
        await answered(true);
        const respond = vi.fn();
        const params = { profileId: ID, places: chat("routable"), accountPlan: false, accountPlanWas: true };
        const agent = {
          connect: { client: { id: "gateway-client", version: "1", platform: "test", mode: "backend" } },
        };
        await providerPlacesHandlers["providers.confirmPlaces"]?.({ params, respond, client: agent } as never);
        expect(respond.mock.calls[0]?.[0]).toBe(false);
        expect(read().profiles[ID]?.metadata?.accountPlan).toBe("on");
      });
    });
  });

  it("needs the answer: an Allow without one changes nothing", async () => {
    await withTempHome(async () => {
      await connect();
      await expect(host.apply(record, { byOperator: true })).rejects.toThrow("Nothing was changed");
      expect(planQuestionOpen(read(), ID)).toBe(true);
    });
  });

  const OPERATOR = { connect: { client: { id: "player-one-control-ui", version: "1", platform: "test", mode: "ui" } } };
  const page = async (method: string, params: Record<string, unknown>) => {
    const respond = vi.fn();
    await providerPlacesHandlers[method]?.({ params, respond, client: OPERATOR } as never);
    return respond.mock.calls[0] as [boolean, unknown, { message?: string }?];
  };
  const CHAT_ON = [{ kind: "chat", place: "routable" }];

  it("is asked on the Accounts page too, which switches nothing on without the answer", async () => {
    await withTempHome(async () => {
      await connect();
      const step = await page("providers.confirmPlaces", { profileId: ID, places: CHAT_ON });
      expect([step[0], step[2]?.message]).toEqual([
        false,
        expect.stringContaining("whether this account has a paid plan"),
      ]);
      const used = await page("providers.setAccountPlace", { profileId: ID, kind: "chat", place: "routable" });
      expect([used[0], used[2]?.message]).toEqual([
        false,
        expect.stringContaining("whether this account has a paid plan"),
      ]);
      expect(planQuestionOpen(read(), ID)).toBe(true);

      const params = { profileId: ID, places: CHAT_ON, accountPlan: false };
      expect((await page("providers.confirmPlaces", params))[0]).toBe(true);
      expect(read().profiles[ID]?.metadata?.accountPlan).toBe("off");
      expect(readAccountYes(read(), ID, "chat")?.phrase).toBe("pay_per_use");
    });
  });

  it.each([
    { accountPlan: true, stored: "on" },
    { accountPlan: false, stored: "off" },
  ])("is answered with every use left off too: $accountPlan is stored", async ({ accountPlan, stored }) => {
    await withTempHome(async () => {
      await connect();
      const places = [{ kind: "chat", place: "not_routable" }];
      const refused = await page("providers.confirmPlaces", { profileId: ID, places });
      expect([refused[0], planQuestionOpen(read(), ID)]).toEqual([false, true]);

      expect((await page("providers.confirmPlaces", { profileId: ID, places, accountPlan }))[0]).toBe(true);
      const store = read();
      expect(store.profiles[ID]?.metadata?.accountPlan).toBe(stored);
      expect(planQuestionOpen(store, ID)).toBe(false);
      expect(accountUsedFor({ store, profileId: ID })?.some((row) => row.routable)).toBe(false);
      expect((await page("providers.usedFor", { profileId: ID }))[1]).not.toHaveProperty("planQuestion");
    });
  });

  it("is not answered by Allow on the card for one of its models", async () => {
    await withTempHome(async () => {
      setRoutingDbPathForTests(":memory:");
      try {
        await connect();
        const rowKey = "cloud-ollama/deepseek-v4-pro";
        const allow: PermissionRequestChange = {
          kind: "model-allow",
          routingKind: "chat",
          provider: "cloud-ollama",
          rowKey,
          label: "DeepSeek V4 Pro",
        };
        await expect(host.apply({ ...record, change: allow }, { byOperator: true })).rejects.toThrow(
          "The Ollama Cloud account waits for your answer in its window on the Accounts page, so nothing was switched on. Answer there, then allow the model again.",
        );
        expect(readModelSwitches("chat").allowed).not.toContain(rowKey);
        expect(planQuestionOpen(read(), ID)).toBe(true);

        // Answered with Chat left off: this card said nothing of the account, so the agent asks on a new one.
        const places = [{ kind: "chat", place: "not_routable" }];
        expect((await page("providers.confirmPlaces", { profileId: ID, places, accountPlan: true }))[0]).toBe(true);
        await expect(host.apply({ ...record, change: allow }, { byOperator: true })).rejects.toThrow(
          "Tell the agent to ask again.",
        );
        expect(readAccountPlace(read(), ID, "chat")).toBe("not_routable");
        const accountGoesOn = accountGoesOnWithModel(allowedModelOfRow("cloud-ollama", "chat", rowKey));
        expect(accountGoesOn).toBeDefined();
        await host.apply({ ...record, change: { ...allow, accountGoesOn } }, { byOperator: true });
        expect(readModelSwitches("chat").allowed).toContain(rowKey);
        expect(readAccountPlace(read(), ID, "chat")).toBe("routable");
      } finally {
        closeRoutingStore();
        setRoutingDbPathForTests(null);
      }
    });
  });

  it("is not answered by allowing a model, nor by a card that did not ask", async () => {
    await withTempHome(async () => {
      await connect();
      const commit = vi.fn();
      const allowed = { provider: "cloud-ollama", kind: "chat", modelId: "deepseek-v4-pro", via: "page" } as const;
      await expect(placeAccountForAllowedModel({ ...allowed, rowPhrase: "in_your_plan", commit })).rejects.toThrow(
        "The Ollama Cloud account waits for your answer in its window on the Accounts page, so nothing was switched on. Answer there, then allow the model again.",
      );
      expect(commit).not.toHaveBeenCalled();
      const { planQuestion: _asked, ...older } = change;
      await expect(host.apply({ ...record, change: older as PermissionRequestChange })).rejects.toThrow(
        "Nothing was changed",
      );
      expect(planQuestionOpen(read(), ID)).toBe(true);
    });
  });

  it.each([
    { answer: "Chat on", place: "routable", placed: undefined },
    { answer: "Chat off", place: "not_routable", placed: ID },
  ])("answered with $answer, lets the model be allowed again", async ({ place, placed }) => {
    await withTempHome(async () => {
      await connect();
      const commit = vi.fn();
      const allow = () =>
        placeAccountForAllowedModel({
          provider: "cloud-ollama",
          kind: "chat",
          modelId: "deepseek-v4-pro",
          rowPhrase: "in_your_plan",
          via: "page",
          commit,
        });
      await expect(allow()).rejects.toThrow("Answer there, then allow the model again.");
      const places = [{ kind: "chat", place }];
      expect((await page("providers.confirmPlaces", { profileId: ID, places, accountPlan: true }))[0]).toBe(true);
      expect(readAccountPlace(read(), ID, "chat")).toBe(place);

      expect(await allow()).toBe(placed);
      expect(commit).toHaveBeenCalledOnce();
      expect(readAccountPlace(read(), ID, "chat")).toBe("routable");
    });
  });

  it("names the account that waits when more than one is connected", async () => {
    await withTempHome(async () => {
      setRoutingDbPathForTests(":memory:");
      try {
        const agentDir = resolvePlayerOneCodingAgentDir();
        const keyed = (metadata: Record<string, string>) => ({
          type: "api_key" as const,
          provider: "cloud-ollama",
          key: `fixture-${metadata.displayName}`, // secret-scan-ok -- test fixture
          metadata,
        });
        await upsertAuthProfileWithLock({
          profileId: ID,
          credential: keyed({ displayName: "Home", accountPlan: "off" }),
          agentDir,
        });
        await placeAccountForKind({ profileId: ID, place: "not_routable", agentDir });
        await upsertAuthProfileWithLock({
          profileId: "cloud-ollama:second",
          credential: keyed({ displayName: "Work" }),
          agentDir,
          holdBillingUses: true,
          holdEveryUse: true,
        });
        const allowed = { provider: "cloud-ollama", kind: "chat", modelId: "deepseek-v4-pro", via: "page" } as const;
        await expect(placeAccountForAllowedModel({ ...allowed, rowPhrase: "in_your_plan" })).rejects.toThrow(
          "The Ollama Cloud (Work) account waits for your answer in its window on the Accounts page, so nothing was switched on. Answer there, then allow the model again.",
        );
        expect(readAccountPlace(read(), ID, "chat")).toBe("not_routable");
      } finally {
        closeRoutingStore();
        setRoutingDbPathForTests(null);
      }
    });
  });

  it("is not asked again of an account that was already connected", async () => {
    await withTempHome(async () => {
      await upsertAuthProfileWithLock({
        profileId: ID,
        credential: { type: "api_key", provider: "cloud-ollama", key: "fixture-first" }, // secret-scan-ok -- test fixture
        agentDir: resolvePlayerOneCodingAgentDir(),
        yes: { via: "add" },
      });
      await connect();
      const store = read();
      expect(planQuestionOpen(store, ID)).toBe(false);
      expect(readAccountPlace(store, ID, "chat")).toBe("routable");
    });
  });

  it("is what the card asks", () => {
    expect(normalizePermissionRequestChange(change)).toEqual({ ok: true, change });
    expect(normalizePermissionRequestChange({ ...change, planQuestion: { on: "in_your_plan" } }).ok).toBe(false);
    const parties = { requester: "Nova", target: "Nova", self: true };
    expect(describePermissionRequest(parties, change)).toBe("Nova asks how Arc may use the account Ollama Cloud");
    const question = { on: "in_your_plan", off: "pay_per_use", onKinds: ["chat"], offKinds: ["chat"] };
    for (const wrong of [
      { offKinds: undefined },
      { onKinds: undefined },
      { offKinds: ["pdf-reading"] },
      { coveredBy: { chat: "x" } },
      { words: { label: "Paid?" } },
    ]) {
      expect(normalizePermissionRequestChange({ ...change, planQuestion: { ...question, ...wrong } }).ok).toBe(false);
    }

    const told = (accountPlan: boolean, offKinds: string[]) =>
      describePermissionRequestOutcome(
        parties,
        {
          ...change,
          routingKinds: ["chat", "pdf-reading"],
          planQuestion: { ...question, onKinds: ["chat", "pdf-reading"], offKinds },
        },
        "approved",
        { accountPlan },
      );
    expect(told(true, ["pdf-reading"])).toBe(
      "The operator answered: Arc now uses the account Ollama Cloud by itself for chat and reading PDFs. Continue the task.",
    );
    expect(told(false, ["pdf-reading"])).toBe(
      "The operator answered: Arc now uses the account Ollama Cloud by itself for reading PDFs. Continue the task.",
    );
    expect(told(false, [])).toBe(
      "The operator answered: Arc uses the account Ollama Cloud only when the operator picks it. Continue the task.",
    );
  });
});
