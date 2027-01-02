import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { resolveAuthStorePathForDisplay } from "../../agents/auth-profiles/paths.js";
import { chatAccountBilling } from "./chat-served-billing.js";

// The store's path only: the reading and the billing rule are the real ones.
vi.mock("../../agents/auth-profiles/paths.js", () => ({
  resolveAuthStorePathForDisplay: vi.fn(),
}));

// T-cbf778d4a8f4: a provider with a plan sign-in and a pay-per-use key reads as in-plan, so the chip's note asks the
// chat's own account. chat.activity carries how that account bills, per provider, and never its id.

let storeDir: string | null = null;

afterEach(() => {
  if (storeDir) {
    fs.rmSync(storeDir, { recursive: true, force: true });
    storeDir = null;
  }
});

const PLAN = () => fixtureModel("oauth-priced").provider;
const OTHER = () => fixtureModel("api-flagship").provider;

const AT = "2026-12-01T00:00:00.000Z";

function writeStore(): void {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-served-billing-"));
  const storePath = path.join(storeDir, "auth-profiles.json");
  const profiles = {
    [`${PLAN()}:max`]: { type: "oauth", provider: PLAN(), access: "x", refresh: "y" },
    [`${PLAN()}:key`]: { type: "api_key", provider: PLAN(), key: "sk-test" }, // secret-scan-ok -- fake test key
    [`${OTHER()}:default`]: { type: "api_key", provider: OTHER(), key: "sk-test" }, // secret-scan-ok -- fake test key
    "my-router:default": { type: "api_key", provider: "my-router", key: "sk-test" }, // secret-scan-ok -- fake test key
  };
  // The router's connection is Flat rate, one model on it Pay per use.
  const ownerBilling = {
    "my-router:default": {
      default: { mode: "flat_rate", by: "operator", at: AT },
      models: { "paid-model": { mode: "pay_per_use", by: "operator", at: AT } },
    },
  };
  fs.writeFileSync(storePath, JSON.stringify({ version: 1, profiles, ownerBilling }));
  vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(storePath);
}

type Row = Parameters<typeof chatAccountBilling>[0];
type Ref = { provider: string; model: string };

function row(fields: {
  next?: string;
  last?: Ref & { account?: string };
  sessionId?: string;
  pin?: Ref;
  ran?: Ref;
  fallback?: string;
}): Row {
  return {
    sessionId: "s1",
    ...(fields.next ? { authProfileOverride: fields.next } : {}),
    ...(fields.pin ? { providerOverride: fields.pin.provider, modelOverride: fields.pin.model } : {}),
    ...(fields.ran ? { modelProvider: fields.ran.provider, model: fields.ran.model } : {}),
    ...(fields.fallback ? { fallbackNoticeActiveModel: fields.fallback } : {}),
    ...(fields.last
      ? {
          lastTurn: {
            sessionId: fields.sessionId ?? "s1",
            turn: {},
            request: {
              startedAt: 1,
              provider: fields.last.provider,
              model: fields.last.model,
              promptTokens: 10,
              ...(fields.last.account ? { authProfileId: fields.last.account } : {}),
            },
          },
        }
      : {}),
  } as Row;
}

const everyoneUsable = { usable: () => true };
const p = () => PLAN().toLowerCase();

describe("chatAccountBilling", () => {
  useFixtureCatalogue();

  it("a turn moved onto the key bills per use; one on the sign-in does not", () => {
    writeStore();
    expect(chatAccountBilling(row({ next: `${PLAN()}:key` }), everyoneUsable)).toEqual([
      { provider: p(), billing: "pay_per_use" },
    ]);
    expect(chatAccountBilling(row({ next: `${PLAN()}:max` }), everyoneUsable)).toEqual([
      { provider: p(), billing: "in_your_plan" },
    ]);
  });

  // Review-748 P1-2: a rotation can leave the next turn's account on the plan while the last turn ran on the key (a
  // refusal, a pinned account yielding, a failure cooldown). Either one that bills makes the note.
  it("says Pay per use when either the next turn's or the last turn's account bills", () => {
    writeStore();
    const onKey = { provider: PLAN(), model: "m", account: `${PLAN()}:key` };
    const onPlan = { provider: PLAN(), model: "m", account: `${PLAN()}:max` };
    expect(chatAccountBilling(row({ next: `${PLAN()}:max`, last: onKey }), everyoneUsable)).toEqual([
      { provider: p(), billing: "pay_per_use" },
    ]);
    expect(chatAccountBilling(row({ next: `${PLAN()}:key`, last: onPlan }), everyoneUsable)).toEqual([
      { provider: p(), billing: "pay_per_use" },
    ]);
    expect(chatAccountBilling(row({ next: `${PLAN()}:max`, last: onPlan }), everyoneUsable)).toEqual([
      { provider: p(), billing: "in_your_plan" },
    ]);
    // With no account named for the next turn, the last turn's account answers.
    expect(chatAccountBilling(row({ last: onKey }), everyoneUsable)).toEqual([
      { provider: p(), billing: "pay_per_use" },
    ]);
    // The next turn's account on another provider leaves the last turn's provider its own row.
    expect(chatAccountBilling(row({ next: `${OTHER()}:default`, last: onPlan }), everyoneUsable)).toEqual([
      { provider: OTHER().toLowerCase(), billing: "pay_per_use" },
      { provider: p(), billing: "in_your_plan" },
    ]);
  });

  // Review-748 P1-2: the next turn's account is cooled (by another chat, say): the turn falls through to another
  // account of the provider, so any of them that bills makes the note.
  it("reads the provider's other usable accounts when the next turn's account cannot take a turn", () => {
    writeStore();
    const planCooled = { usable: (id: string) => id !== `${PLAN()}:max` };
    expect(chatAccountBilling(row({ next: `${PLAN()}:max` }), planCooled)).toEqual([
      { provider: p(), billing: "pay_per_use" },
    ]);
    // Nothing else usable: no row, so the chip falls back to the model's own phrase.
    expect(chatAccountBilling(row({ next: `${PLAN()}:max` }), { usable: () => false })).toEqual([]);
  });

  // Review-748 P1-1: a router's billing is per model, so its row names the model the chat shows, and the page reads
  // it for that model only.
  it("names a router's model: the fallback serving, then the pin, then the row's model, then the last turn's", () => {
    writeStore();
    const next = "my-router:default";
    const lastIncluded = { provider: "my-router", model: "included-model", account: next };
    // Switched to the paid model after running the included one: the pin is the model shown.
    expect(
      chatAccountBilling(
        row({ next, last: lastIncluded, pin: { provider: "my-router", model: "paid-model" } }),
        everyoneUsable,
      ),
    ).toEqual([{ provider: "my-router", model: "paid-model", billing: "pay_per_use" }]);
    // A fallback on the same router serving the paid model.
    expect(
      chatAccountBilling(
        row({
          next,
          last: lastIncluded,
          pin: { provider: "my-router", model: "included-model" },
          fallback: "my-router/paid-model",
        }),
        everyoneUsable,
      ),
    ).toEqual([{ provider: "my-router", model: "paid-model", billing: "pay_per_use" }]);
    // The row's model, then the last turn's.
    expect(
      chatAccountBilling(
        row({ next, ran: { provider: "my-router", model: "paid-model" }, last: lastIncluded }),
        everyoneUsable,
      ),
    ).toEqual([{ provider: "my-router", model: "paid-model", billing: "pay_per_use" }]);
    expect(chatAccountBilling(row({ next, last: lastIncluded }), everyoneUsable)).toEqual([
      { provider: "my-router", model: "included-model", billing: "in_your_plan" },
    ]);
    // A pin on another provider says nothing about the router's model.
    expect(
      chatAccountBilling(row({ next, last: lastIncluded, pin: { provider: PLAN(), model: "m" } }), everyoneUsable),
    ).toEqual([{ provider: "my-router", model: "included-model", billing: "in_your_plan" }]);
    // No model known for the router: no row.
    expect(chatAccountBilling(row({ next }), everyoneUsable)).toEqual([]);
  });

  it("names nothing it cannot tell: no account, an account no longer stored, another transcript's last turn", () => {
    writeStore();
    expect(chatAccountBilling(undefined, everyoneUsable)).toEqual([]);
    expect(chatAccountBilling(row({}), everyoneUsable)).toEqual([]);
    expect(chatAccountBilling(row({ next: `${PLAN()}:gone` }), everyoneUsable)).toEqual([]);
    expect(
      chatAccountBilling(
        row({ last: { provider: PLAN(), model: "m", account: `${PLAN()}:key` }, sessionId: "old" }),
        everyoneUsable,
      ),
    ).toEqual([]);
  });

  it("carries no account id, so no email in a named profile reaches the page", () => {
    writeStore();
    const rows = chatAccountBilling(row({ next: `${PLAN()}:key` }), everyoneUsable);
    expect(JSON.stringify(rows)).not.toContain(":key");
  });
});

describe("a key that a vendor and its coding plan share", () => {
  const PER_USE = { provider: "volcengine", model: "doubao-per-use" };
  const IN_PLAN = { provider: "volcengine-plan", model: "doubao-seed-2.1-pro" };

  it.each(["volcengine", "volcengine-plan"])("bills by the model the chat is on, stored under %s", (storedAs) => {
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-served-billing-"));
    const storePath = path.join(storeDir, "auth-profiles.json");
    const account = `${storedAs}:default`;
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        profiles: { [account]: { type: "api_key", provider: storedAs, key: "sk-test" } }, // secret-scan-ok -- fake test key
      }),
    );
    vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(storePath);
    const billing = (ref: Ref) =>
      chatAccountBilling(row({ next: account, pin: ref, last: { ...ref, account } }), everyoneUsable);
    // The catalogue holds no billing for the vendor itself, so its row speaks for the one model, as a custom connection's.
    expect(billing(PER_USE)).toEqual([{ ...PER_USE, billing: "pay_per_use" }]);
    expect(billing(IN_PLAN)).toEqual([{ provider: "volcengine-plan", billing: "in_your_plan" }]);
  });
});
