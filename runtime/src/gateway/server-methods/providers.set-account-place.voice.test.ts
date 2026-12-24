/**
 * Real-store checks for `providers.setAccountPlace` on voice call lists (`realtime` and `call-listening`):
 * both share the account's `live-voice` place (`accountUseOf`), and moves up check `shown` against the
 * account's own billing phrase before writing.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  saveAuthProfileStore,
  updateAuthProfileStoreWithLock,
} from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { BillingPhrase } from "../../canon/billing-phrase.js";
import { ErrorCodes } from "../protocol/index.js";
import type { GatewayClient } from "./types.js";

const state = vi.hoisted(() => ({
  agentDir: "",
}));

vi.mock("../../agents/agent-paths.js", () => ({
  resolvePlayerOneCodingAgentDir: () => state.agentDir,
}));
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));
vi.mock("../../agents/providers/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/store.js")>()),
  readProviders: () => [],
}));
vi.mock("../../agents/providers/player-one-plans-own-account.js", () => ({
  removePlayerOnePlansForOwnAccount: vi.fn(async () => ({ status: "no-plans" })),
}));
vi.mock("./kind-positions.js", () => ({
  currentProviderOrders: async () => ({}),
  forgetProviderOrders: () => {},
  providerPosition: () => undefined,
}));

const { providerPlacesHandlers } = await import("./providers-places.js");

const operatorUi = {
  connect: {
    client: { id: "player-one-control-ui", displayName: "Player One", version: "1", platform: "test", mode: "ui" },
  },
} as unknown as GatewayClient;

const KEY = "openai:voice-key";

async function setVoicePlace(params: {
  profileId?: string;
  kind: "realtime" | "call-listening";
  place: "routable" | "not_routable" | null;
  shown?: BillingPhrase | "not_asked";
}) {
  const respond = vi.fn();
  await providerPlacesHandlers["providers.setAccountPlace"]({
    params: {
      profileId: params.profileId ?? KEY,
      kind: params.kind,
      place: params.place,
      ...(params.shown !== undefined ? { shown: params.shown } : {}),
    },
    respond: respond as never,
    context: {} as never,
    client: operatorUi,
    req: { type: "req", id: "1", method: "providers.setAccountPlace" },
    isWebchatConnect: () => false,
  } as never);
  return respond.mock.calls[0] as [
    boolean,
    Record<string, unknown>?,
    { code: number; message: string; details?: { reason?: string; kind?: string; phrase?: string } }?,
  ];
}

describe("providers.setAccountPlace billing check on voice kinds", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-voice-place-"));
    state.agentDir = tmpDir;
    setRoutingDbPathForTests(path.join(tmpDir, "routing.sqlite"));
    clearRuntimeAuthProfileStoreSnapshots();
    const initial: AuthProfileStore = {
      version: 1,
      profiles: {
        [KEY]: {
          type: "api_key",
          provider: "openai",
          keyRef: { source: "vault", provider: "player-one", id: "k-voice" },
        },
      },
      accountKindPlaces: {
        [KEY]: { places: { "live-voice": "not_routable" } },
      },
    } as AuthProfileStore;
    saveAuthProfileStore(initial, tmpDir);
    clearRuntimeAuthProfileStoreSnapshots();
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    clearRuntimeAuthProfileStoreSnapshots();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each(["realtime", "call-listening"] as const)(
    "refuses %s on changed phrase, not_asked, or missing shown without writing, and writes live-voice with yes on matching phrase",
    async (kind) => {
      // Changed phrase -> refused, cleared sentence, nothing written.
      const [mismatchOk, , mismatchErr] = await setVoicePlace({
        kind,
        place: "routable",
        shown: "plan_can_cost_extra",
      });
      expect(mismatchOk).toBe(false);
      expect(mismatchErr?.code).toBe(ErrorCodes.INVALID_REQUEST);
      expect(mismatchErr?.message).toBe(
        "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
      );
      expect(mismatchErr?.details).toEqual({ reason: "billing_changed", kind, phrase: "pay_per_use" });

      // "not_asked" -> refused, cleared sentence, nothing written.
      const [notAskedOk, , notAskedErr] = await setVoicePlace({
        kind,
        place: "routable",
        shown: "not_asked",
      });
      expect(notAskedOk).toBe(false);
      expect(notAskedErr?.message).toBe(
        "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
      );
      expect(notAskedErr?.details).toEqual({ reason: "billing_changed", kind, phrase: "pay_per_use" });

      // Missing shown -> refused, outdated-page sentence, nothing written.
      const [missingOk, , missingErr] = await setVoicePlace({
        kind,
        place: "routable",
      });
      expect(missingOk).toBe(false);
      expect(missingErr?.message).toBe(
        "This use can add to a bill, and this page is out of date. Reload it and try again.",
      );
      expect(missingErr?.details).toEqual({ reason: "billing_changed", kind, phrase: "pay_per_use" });

      clearRuntimeAuthProfileStoreSnapshots();
      const afterRefusals = ensureAuthProfileStore(tmpDir, { allowKeychainPrompt: false });
      expect(afterRefusals.accountKindPlaces?.[KEY]?.places?.["live-voice"]).toBe("not_routable");
      expect(afterRefusals.accountYes?.[KEY]?.["live-voice"]).toBeUndefined();

      // Matching phrase -> written under live-voice with the operator's yes.
      const [ok] = await setVoicePlace({
        kind,
        place: "routable",
        shown: "pay_per_use",
      });
      expect(ok).toBe(true);

      clearRuntimeAuthProfileStoreSnapshots();
      const afterWrite = ensureAuthProfileStore(tmpDir, { allowKeychainPrompt: false });
      expect(afterWrite.accountKindPlaces?.[KEY]?.places?.["live-voice"]).toBe("routable");
      expect(afterWrite.accountYes?.[KEY]?.["live-voice"]).toMatchObject({
        via: "page",
        phrase: "pay_per_use",
      });
    },
  );

  it("still answers unknown provider account when the profile does not exist", async () => {
    const [ok, , err] = await setVoicePlace({
      profileId: "openai:missing",
      kind: "realtime",
      place: "routable",
      shown: "not_asked",
    });
    expect(ok).toBe(false);
    expect(err?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(err?.message).toBe("unknown provider account: openai:missing");
  });

  it("re-checks billing inside the store lock when an account starts to bill after the pre-check, writing nothing and recording no yes", async () => {
    const planId = "anthropic:plan-race";
    const initial: AuthProfileStore = {
      version: 1,
      profiles: {
        [planId]: {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: Date.now() + 3_600_000,
        },
      },
      accountPlace: { [planId]: "not_routable" },
    } as AuthProfileStore;
    saveAuthProfileStore(initial, tmpDir);
    clearRuntimeAuthProfileStoreSnapshots();

    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      markLocked = resolve;
    });
    let releaseLock!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    // Hold the real store lock while providers.setAccountPlace runs its pre-check against the pre-paidExtra file.
    const concurrentUpdate = updateAuthProfileStoreWithLock({
      agentDir: tmpDir,
      updater: async (lockedStore) => {
        markLocked();
        await hold;
        (lockedStore.profiles[planId] as { metadata?: Record<string, string> }).metadata = { paidExtra: "on" };
        return true;
      },
    });
    await locked;

    const respond = vi.fn();
    const pendingCall = providerPlacesHandlers["providers.setAccountPlace"]({
      params: { profileId: planId, kind: "chat", place: "routable", shown: "not_asked" },
      respond: respond as never,
      context: {} as never,
      client: operatorUi,
      req: { type: "req", id: "2", method: "providers.setAccountPlace" },
      isWebchatConnect: () => false,
    } as never);

    // Let the pre-check complete and queue behind the lock, then flip paidExtra inside the lock and release.
    await new Promise((r) => setTimeout(r, 20));
    releaseLock();
    await concurrentUpdate;
    await pendingCall;

    const [ok, , err] = respond.mock.calls[0] as [
      boolean,
      unknown?,
      { code: number; message: string; details?: { reason?: string; kind?: string; phrase?: string } }?,
    ];
    expect(ok).toBe(false);
    expect(err?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(err?.details).toEqual({ reason: "billing_changed", kind: "chat", phrase: "plan_can_cost_extra" });

    clearRuntimeAuthProfileStoreSnapshots();
    const after = ensureAuthProfileStore(tmpDir, { allowKeychainPrompt: false });
    expect(after.accountPlace?.[planId]).toBe("not_routable");
    expect(after.accountYes?.[planId]?.chat).toBeUndefined();
  });
});
