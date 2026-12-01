/**
 * Allow on a use_for card (`switchOnAccountUses`) leaves the account exactly as the last step of adding it does when
 * the operator switches those uses on and presses Done (`providers.confirmPlaces` with the page's switches), on a
 * real auth profile store in a folder of its own: the same places, the step closed, a held use not named left off.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dirs = vi.hoisted(() => ({ agentDir: "" }));
vi.mock("../../agents/agent-paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-paths.js")>()),
  resolvePlayerOneCodingAgentDir: () => dirs.agentDir,
}));
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));

const { cardTermsVerdict, switchOnAccountUses } = await import("./providers-places.js");
const { applyConnectionBilling } = await import("../owner-billing/apply.js");
const { confirmAccountPlaces } = await import("../../agents/auth-profiles/account-place.js");
const { accountUsedFor } = await import("../../agents/auth-profiles/routability.js");
const { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } =
  await import("../../agents/auth-profiles/store.js");

const PROFILE = "openai:default";

function seed(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  // A key just added with its uses that can bill held: what the last step opens on.
  const store = {
    version: 1,
    profiles: { [PROFILE]: { type: "api_key", provider: "openai", key: "fixture-key" } }, // secret-scan-ok: inert fixture
    accountPlace: { [PROFILE]: "not_routable" },
    accountKindPlaces: {
      [PROFILE]: {
        places: { transcription: "not_routable", "image-generation": "not_routable", embedding: "not_routable" },
        stepOpenAt: 1,
      },
    },
  };
  fs.writeFileSync(path.join(dir, "auth-profiles.json"), JSON.stringify(store));
  clearRuntimeAuthProfileStoreSnapshots();
}

function standing(dir: string) {
  const store = ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
  return {
    stepOpen: store.accountKindPlaces?.[PROFILE]?.stepOpenAt !== undefined,
    rows: (accountUsedFor({ store, profileId: PROFILE }) ?? []).map((row) => ({ kind: row.kind, place: row.place })),
  };
}

let root = "";
const savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
beforeEach(() => {
  // Each store in a folder of its own, not the one store of the process.
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  root = fs.mkdtempSync(path.join(os.tmpdir(), "use-for-allow-"));
});
afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  if (savedSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe("Allow on the use_for card", () => {
  it("leaves the account as the last step's Done does with the same uses switched on", async () => {
    const viaStep = path.join(root, "step");
    const viaCard = path.join(root, "card");
    seed(viaStep);
    seed(viaCard);
    const before = standing(viaStep);
    expect(before.stepOpen).toBe(true);

    // The page: the switches start where the step puts them (held uses on, the rest where they stand); the operator
    // leaves transcription on, switches the other held uses off, and presses Done, which writes every row.
    const places = Object.fromEntries(
      before.rows.map((row) => [
        row.kind,
        row.kind === "transcription" || row.place === "routable" ? "routable" : "not_routable",
      ]),
    );
    await confirmAccountPlaces({ profileId: PROFILE, places, via: "add", agentDir: viaStep });

    dirs.agentDir = viaCard;
    expect(await switchOnAccountUses(PROFILE, ["transcription"], { phrase: "pay_per_use" })).toBe("ok");

    expect(standing(viaCard)).toEqual(standing(viaStep));
    expect(standing(viaCard).stepOpen).toBe(false);
    expect(standing(viaCard).rows.find((row) => row.kind === "transcription")?.place).toBe("routable");
    expect(standing(viaCard).rows.find((row) => row.kind === "image-generation")?.place).toBe("not_routable");
  });

  it("answers false and writes nothing for an account that is gone", async () => {
    dirs.agentDir = path.join(root, "gone");
    seed(dirs.agentDir);
    expect(await switchOnAccountUses("openai:other", ["transcription"])).toBe("gone");
    // The account billed otherwise than the card said: nothing is written, and the card says to ask again.
    expect(await switchOnAccountUses(PROFILE, ["transcription"], { phrase: "in_your_plan" })).toBe("billing");
    expect(standing(dirs.agentDir).stepOpen).toBe(true);
  });
});

// A-1201 (Frank on mai, 1 Dec 23:02). Mai raised a set_billing Flat rate card for her router's account, then a use_for
// card for it while the first was still open, so the use_for card showed "Pay per use". Frank allowed the billing
// card; Allow on the use_for card was then refused as stale every time. The operator's yes on paying terms covers a
// use that now costs nothing; only a change towards billing asks again.
describe("Allow on a use_for card after the account's billing changed", () => {
  const ROUTER = "my-router:default";

  function seedRouter(dir: string): void {
    fs.mkdirSync(dir, { recursive: true });
    const store = {
      version: 1,
      profiles: { [ROUTER]: { type: "api_key", provider: "my-router", key: "fixture-key" } }, // secret-scan-ok: inert fixture
      accountPlace: { [ROUTER]: "not_routable" },
      accountKindPlaces: { [ROUTER]: { places: { chat: "not_routable" }, stepOpenAt: 1 } },
    };
    fs.writeFileSync(path.join(dir, "auth-profiles.json"), JSON.stringify(store));
    clearRuntimeAuthProfileStoreSnapshots();
  }

  function rowsOf(dir: string) {
    clearRuntimeAuthProfileStoreSnapshots();
    const store = ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
    return accountUsedFor({ store, profileId: ROUTER }) ?? [];
  }

  it("switches the uses on once billing was set to Flat rate while the card was open", async () => {
    dirs.agentDir = path.join(root, "router");
    seedRouter(dirs.agentDir);

    // 1. The use_for card is raised on the terms as they stand: the router's key bills per use.
    const held = rowsOf(dirs.agentDir).filter((row) => row.canBill && !row.routable);
    expect(held.length).toBeGreaterThan(0);
    const kinds = held.map((row) => row.kind);
    const shown = held[0]?.phrase;
    expect(shown).toBe("pay_per_use");

    // 2. The operator allows the set_billing card: Flat rate, through the path every billing write takes.
    const billed = await applyConnectionBilling(
      { profileId: ROUTER, mode: "flat_rate" },
      { by: "agent", session: "agent:main:main", reason: "router on subscriptions", allowedBy: "operator" },
      { agentDir: () => dirs.agentDir, invalidate: vi.fn() },
    );
    expect(billed.ok).toBe(true);
    expect(
      rowsOf(dirs.agentDir)
        .filter((row) => kinds.includes(row.kind))
        .every((row) => !row.canBill),
    ).toBe(true);

    // 3. Allow on the use_for card writes what it asked.
    expect(await switchOnAccountUses(ROUTER, kinds, { phrase: shown })).toBe("ok");
    for (const kind of kinds) {
      expect(rowsOf(dirs.agentDir).find((row) => row.kind === kind)?.place).toBe("routable");
    }
  });
});

describe("cardTermsVerdict", () => {
  const row = (kind: string, phrase: string, canBill: boolean) => ({ kind, phrase, canBill }) as never;

  it("holds a kind on the card that never billed beside the kinds that do (the card names one phrase)", () => {
    const rows = [row("chat", "pay_per_use", true), row("embedding", "free", false)];
    expect(cardTermsVerdict(rows, ["chat", "embedding"], "pay_per_use")).toBe("holds");
  });

  it("holds a use that no longer bills, and refuses a change towards billing or to another way of billing", () => {
    expect(cardTermsVerdict([row("chat", "in_your_plan", false)], ["chat"], "pay_per_use")).toBe("holds");
    expect(cardTermsVerdict([row("chat", "pay_per_use", true)], ["chat"], "in_your_plan")).toBe("billing");
    expect(cardTermsVerdict([row("chat", "plan_can_cost_extra", true)], ["chat"], "pay_per_use")).toBe("billing");
    // Review-801 P3-1: a kind the account no longer serves refuses in its own words, not as a billing change.
    expect(cardTermsVerdict([row("chat", "pay_per_use", true)], ["chat", "embedding"], "pay_per_use")).toBe("uses");
    expect(cardTermsVerdict([row("chat", "plan_can_cost_extra", true)], ["chat", "embedding"], "pay_per_use")).toBe(
      "uses",
    );
  });
});
