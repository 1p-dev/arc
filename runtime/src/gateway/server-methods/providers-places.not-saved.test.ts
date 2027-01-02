/**
 * A change to what an account is used for that Arc can't save is an error, never "done": the switch and the last step
 * on the Accounts page, a model allowed on its kind's page, and Allow on the cards. The account store is the real one,
 * in a home of the test's own; only the write to disk fails, and in one case the model's switch.
 */
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** `after`: how many more writes succeed before the disk stops taking them. */
const disk = vi.hoisted(() => ({ fails: false, after: 0 }));
vi.mock("../../agents/auth-profiles/store-sidecar.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../agents/auth-profiles/store-sidecar.js")>();
  return {
    ...real,
    writeAuthStoreWithSidecarAsync: async (...args: Parameters<typeof real.writeAuthStoreWithSidecarAsync>) => {
      if (disk.fails && disk.after-- <= 0) {
        throw new Error("ENOSPC: no space left on device");
      }
      return await real.writeAuthStoreWithSidecarAsync(...args);
    },
  };
});
/** The model's own switch, written after its account: fails on its own. */
const modelSwitch = vi.hoisted(() => ({ fails: false }));
vi.mock("../../agents/routing/store.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../agents/routing/store.js")>();
  return {
    ...real,
    setModelSwitch: (...args: Parameters<typeof real.setModelSwitch>) => {
      if (modelSwitch.fails) {
        throw new Error("switch write failed");
      }
      return real.setModelSwitch(...args);
    },
  };
});
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));
vi.mock("../player-one-plans-own-account.js", () => ({
  afterChatUseMayHaveStarted: vi.fn(),
  isRoutableOwnChatAccountNow: () => false,
}));

import { withTempHome } from "../../../test/helpers/temp-home.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { clearAccountPlace } from "../../agents/auth-profiles/account-place.js";
import { accountUseSubject } from "../../agents/auth-profiles/account-use-refusal.js";
import { resolveAuthStorePath } from "../../agents/auth-profiles/paths.js";
import { upsertAuthProfileWithLock } from "../../agents/auth-profiles/profiles.js";
import { accountUsedFor, readAccountPlace, readAccountYes } from "../../agents/auth-profiles/routability.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  saveAuthProfileStore,
} from "../../agents/auth-profiles/store.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import {
  closeRoutingStore,
  readModelSwitches,
  setAgentsMayAskOutsideRouting,
  setRoutingDbPathForTests,
} from "../../agents/routing/store.js";
import type { PermissionRequestChange } from "../../canon/permission-requests.js";
import { createPermissionRequestHost } from "../../permission-requests/host.js";
import type { PermissionRequestRecord } from "../../permission-requests/registry.js";
import { providerPlacesHandlers } from "./providers-places.js";
import { providersHandlers } from "./providers.js";
import { routingKindListsHandlers } from "./routing-kind-lists.js";

const ID = "openai:default";
const ROW = "openai/gpt-6";
const CARD = {
  kind: "account-place",
  routingKind: "chat",
  routingKinds: ["chat"],
  profileId: ID,
  provider: "openai",
  label: "ChatGPT",
  phrase: "pay_per_use",
};
/** Says that the account goes on too: Allow switches on no account its card left out. */
const MODEL_CARD = {
  kind: "model-allow",
  routingKind: "chat",
  provider: "openai",
  rowKey: ROW,
  label: "GPT-6",
  accountGoesOn: "can_bill",
};
const NOT_SAVED = "Arc couldn't save this account's settings, so they stay as they were. Try again in a moment.";
const OPERATOR = { connect: { client: { id: "player-one-control-ui", version: "1", platform: "test", mode: "ui" } } };
const host = createPermissionRequestHost({
  appendSystemEntry: async () => undefined,
  deliverSystemSessionInput: async () => undefined,
  log: { info: () => {}, warn: () => {} },
});

const read = () => {
  clearRuntimeAuthProfileStoreSnapshots();
  return ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false });
};
const chat = () => ({ place: readAccountPlace(read(), ID, "chat"), yes: readAccountYes(read(), ID, "chat") });

/** The account, with chat on by the operator's add or held in the open last step; then the disk stops taking writes. */
async function withAccount(chatOn: boolean, run: () => Promise<void>) {
  await withTempHome(async () => {
    await upsertAuthProfileWithLock({
      profileId: ID,
      credential: { type: "api_key", provider: "openai", key: "fixture-openai" }, // secret-scan-ok -- test fixture
      agentDir: resolvePlayerOneCodingAgentDir(),
      ...(chatOn ? { yes: { via: "add" as const } } : { holdBillingUses: true }),
    });
    disk.fails = true;
    await run();
  });
}
async function page(handlers: Record<string, unknown>, method: string, params: Record<string, unknown>) {
  const respond = vi.fn();
  await (handlers[method] as (options: unknown) => Promise<void>)({ params, respond, client: OPERATOR });
  const [ok, , error] = respond.mock.calls[0] as [boolean, unknown, { message?: string }?];
  return { ok, message: error?.message };
}
const allow = (change: Record<string, unknown>) =>
  host.apply(
    {
      change: change as unknown as PermissionRequestChange,
      requesterId: "main",
      targetId: "main",
    } as PermissionRequestRecord,
    { byOperator: true },
  );

beforeEach(() => {
  disk.fails = false;
  disk.after = 0;
  modelSwitch.fails = false;
  setRoutingDbPathForTests(":memory:");
  setAgentsMayAskOutsideRouting(true);
});
afterEach(() => {
  disk.fails = false;
  disk.after = 0;
  modelSwitch.fails = false;
  closeRoutingStore();
  setRoutingDbPathForTests(null);
});

describe("a use that can't be saved", () => {
  it("stays on when it is switched off on the Accounts page, and the page is told", async () => {
    await withAccount(true, async () => {
      const before = chat();
      expect(before.place).toBe("routable");
      const off = { profileId: ID, kind: "chat", place: "not_routable" };
      expect(await page(providerPlacesHandlers, "providers.setAccountPlace", off)).toEqual({
        ok: false,
        message: NOT_SAVED,
      });
      expect(chat()).toEqual(before);
      await expect(
        clearAccountPlace({ profileId: ID, kind: "chat", agentDir: resolvePlayerOneCodingAgentDir() }),
      ).rejects.toThrow(NOT_SAVED);
      expect(chat()).toEqual(before);
    });
  });

  it("leaves the whole account on, or off, when its own switch can't be saved", async () => {
    await withAccount(true, async () => {
      const refused = { ok: false, message: NOT_SAVED };
      expect(await page(providersHandlers, "providers.setAccountDisabled", { profileId: ID })).toEqual(refused);
      expect(read().operatorDisabled?.[ID]).toBeUndefined();

      disk.fails = false;
      expect((await page(providersHandlers, "providers.setAccountDisabled", { profileId: ID })).ok).toBe(true);
      disk.fails = true;
      expect(await page(providersHandlers, "providers.clearAccountDisabled", { profileId: ID })).toEqual(refused);
      expect(read().operatorDisabled?.[ID]).toBeDefined();
    });
  });

  it("stays off in the last step of adding the account", async () => {
    await withAccount(false, async () => {
      const places = [{ kind: "chat", place: "routable" }];
      expect(await page(providerPlacesHandlers, "providers.confirmPlaces", { profileId: ID, places })).toEqual({
        ok: false,
        message: NOT_SAVED,
      });
      expect(chat()).toMatchObject({ place: "not_routable" });
    });
  });

  it("stays off on the account's card, with the last step open and closed", async () => {
    await withAccount(false, async () => {
      await expect(allow(CARD)).rejects.toThrow(NOT_SAVED);
      expect(chat()).toMatchObject({ place: "not_routable" });

      disk.fails = false;
      const off = [{ kind: "chat", place: "not_routable" }];
      expect((await page(providerPlacesHandlers, "providers.confirmPlaces", { profileId: ID, places: off })).ok).toBe(
        true,
      );
      disk.fails = true;
      await expect(allow(CARD)).rejects.toThrow(NOT_SAVED);
      expect(chat()).toMatchObject({ place: "not_routable" });
    });
  });

  it("allows no model, on its kind's page or on the model's card", async () => {
    await withAccount(false, async () => {
      const notAllowed =
        "Arc couldn't save the account's settings, so this model wasn't allowed. Try again in a moment.";
      const params = { kind: "chat", modelKey: ROW, switch: "always" };
      expect(await page(routingKindListsHandlers, "routing.model.setSwitch", params)).toEqual({
        ok: false,
        message: notAllowed,
      });
      await expect(allow(MODEL_CARD)).rejects.toThrow(notAllowed);
      expect(readModelSwitches("chat").allowed).not.toContain(ROW);
      expect(chat()).toMatchObject({ place: "not_routable" });
    });
  });

  it.each(["the kind's page", "the model's card"])(
    "says the account is on, and refreshes open pages, when %s can't switch it back off after a failed allow",
    async (from) => {
      await withAccount(false, async () => {
        const allowModel = async () => {
          if (from === "the kind's page") {
            const params = { kind: "chat", modelKey: ROW, switch: "always" };
            return (await page(routingKindListsHandlers, "routing.model.setSwitch", params)).message;
          }
          return await allow(MODEL_CARD).then(
            () => undefined,
            (err: Error) => err.message,
          );
        };
        modelSwitch.fails = true;
        // The account's write is saved, and so is taking it back: the model's own error stands.
        disk.after = 2;
        expect(await allowModel()).toContain("switch write failed");
        expect(chat()).toMatchObject({ place: "not_routable" });

        disk.after = 1;
        vi.mocked(emitCatalogChanged).mockClear();
        const message = await allowModel();
        expect(message).toBe(
          `This model wasn't allowed, but Arc now uses ${accountUseSubject(read(), ID)} by itself for Chat. To stop that, switch Chat off in the account's window on the Accounts page.`,
        );
        expect(emitCatalogChanged).toHaveBeenCalled();
        expect(chat()).toMatchObject({ place: "routable" });
        expect(readModelSwitches("chat").allowed).not.toContain(ROW);
      });
    },
  );

  it("says to stop the model, not the use, when the account's window shows the use as off", async () => {
    await withTempHome(async () => {
      const router = "my-router:default";
      const flat = { mode: "flat_rate" as const, by: "operator" as const, at: "2026-12-01T00:00:00.000Z" };
      saveAuthProfileStore(
        {
          version: 1,
          accountYesSince: 1,
          profiles: { [router]: { type: "api_key", provider: "my-router", key: "fixture-router" } }, // secret-scan-ok -- test fixture
          accountPlace: { [router]: "not_routable" },
          ownerBilling: { [router]: { models: { "plan-x": flat } } },
        },
        resolvePlayerOneCodingAgentDir(),
      );
      const setSwitch = (to: string) =>
        page(routingKindListsHandlers, "routing.model.setSwitch", {
          kind: "chat",
          modelKey: "my-router/plan-x",
          switch: to,
        });
      modelSwitch.fails = true;
      disk.fails = true;
      disk.after = 1;
      expect((await setSwitch("always")).message).toBe(
        `This model wasn't allowed, but Arc may now use it by itself for Chat, through ${accountUseSubject(read(), router)}. To stop that, switch the model off under “Also used automatically” (Admin → Routing & Models → Chat & Rules).`,
      );
      expect(accountUsedFor({ store: read(), profileId: router })?.find((row) => row.kind === "chat")?.routable).toBe(
        false,
      );
      expect(readAccountPlace(read(), router, "chat", "plan-x")).toBe("routable");
      expect(readAccountPlace(read(), router, "chat", "paid-y")).toBe("not_routable");

      // Switching the model off there needs nothing of the account's.
      modelSwitch.fails = false;
      expect((await setSwitch("never")).ok).toBe(true);
      expect(readModelSwitches("chat").blocked).toContain("my-router/plan-x");
    });
  });

  it("gives a model of Ollama Cloud's no yes that wasn't saved, and says so when one can't be taken back", async () => {
    await withTempHome(async () => {
      const router = "ollama:default";
      const at = "2026-12-01T00:00:00.000Z";
      const by = "operator" as const;
      saveAuthProfileStore(
        {
          version: 1,
          accountYesSince: 1,
          profiles: { [router]: { type: "api_key", provider: "ollama", key: "ollama-local" } }, // secret-scan-ok -- test fixture
          accountPlace: { [router]: "routable" },
          ownerBilling: {
            [router]: {
              default: { mode: "flat_rate", by, at },
              models: { "paid-y:cloud": { mode: "pay_per_use", by, at } },
            },
          },
        },
        resolvePlayerOneCodingAgentDir(),
      );
      const place = () => readAccountPlace(read(), router, "chat", "paid-y:cloud");
      const notAllowed =
        "Arc couldn't save the account's settings, so this model wasn't allowed. Try again in a moment.";
      const card = {
        kind: "model-allow",
        routingKind: "chat",
        provider: "ollama",
        rowKey: "ollama/paid-y:cloud",
        label: "Paid Y",
        accounts: [{ profileId: router, label: "My Router", setAt: at }],
      };
      const fromPage = () =>
        page(routingKindListsHandlers, "routing.model.setSwitch", {
          kind: "chat",
          modelKey: "ollama/paid-y:cloud",
          switch: "always",
          accounts: [{ id: router, setAt: at }],
        });
      expect(place()).toBe("not_routable");

      disk.fails = true;
      await expect(allow(card)).rejects.toThrow(notAllowed);
      expect(await fromPage()).toEqual({ ok: false, message: notAllowed });
      expect(place()).toBe("not_routable");

      // The yes is saved, the model's switch is not, and the yes can't be taken back. Chat was on before: it stays.
      modelSwitch.fails = true;
      disk.after = 1;
      expect((await fromPage()).message).toBe(
        `This model wasn't allowed, but Arc may now use it by itself for Chat, through ${accountUseSubject(read(), router)}. To stop that, switch Chat off in the account's window on the Accounts page. That stops its other models for Chat too.`,
      );
      expect(place()).toBe("routable");
    });
  });

  it("switches on none of a card's uses when they can't all be saved", async () => {
    await withAccount(false, async () => {
      disk.fails = false;
      const kinds = ["chat", "transcription"];
      const off = kinds.map((kind) => ({ kind, place: "not_routable" }));
      await page(providerPlacesHandlers, "providers.confirmPlaces", { profileId: ID, places: off });
      const card = { ...CARD, routingKinds: kinds };

      // One write for all of them: a second one would find the disk full, with chat on already.
      disk.fails = true;
      await expect(allow(card)).rejects.toThrow(NOT_SAVED);
      expect(kinds.map((kind) => readAccountPlace(read(), ID, kind as "chat"))).toEqual([
        "not_routable",
        "not_routable",
      ]);
      disk.after = 1;
      await allow(card);
      expect(kinds.map((kind) => readAccountPlace(read(), ID, kind as "chat"))).toEqual(["routable", "routable"]);
    });
  });

  it("is no unknown account when the accounts file can't be read", async () => {
    await withAccount(true, async () => {
      fs.writeFileSync(resolveAuthStorePath(resolvePlayerOneCodingAgentDir()), "{ not json", "utf8");
      clearRuntimeAuthProfileStoreSnapshots();
      const refused = { ok: false, message: NOT_SAVED };
      const off = { kind: "chat", place: "not_routable" };
      expect(await page(providerPlacesHandlers, "providers.setAccountPlace", { profileId: ID, ...off })).toEqual(
        refused,
      );
      expect(await page(providerPlacesHandlers, "providers.confirmPlaces", { profileId: ID, places: [off] })).toEqual(
        refused,
      );
      await expect(allow(CARD)).rejects.toThrow(NOT_SAVED);
    });
  });
});
