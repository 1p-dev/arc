import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAuthStorePathForDisplay } from "./auth-profiles/paths.js";
import { billingPhraseOfStoredProfile, storedProfileCanBill } from "./auth-profiles/routability.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { billingPhraseServingKind } from "./model-billing.js";

// A plan router's models in the picker read their billing from the router's copies (D-1203 virtual accounts, each
// carrying the account kind the router's own sign-in data gives), never from the connection's key: models.list leaves
// the connection's own rows out. A Claude Max sign-in behind the router reads "In your plan"; a key behind it, or an
// upstream the router cannot vouch for, reads "Pay per use". The connection itself stays a key that can bill.

vi.mock("./auth-profiles/paths.js", () => ({
  resolveAuthStorePathForDisplay: vi.fn(),
}));

const CONNECTION = "cliproxy:default";
const MAX_COPY = "anthropic:via:cliproxy:a1";
const KEY_COPY = "anthropic:via:cliproxy:a3";

function copy(prefix: string, accountKind: "subscription" | "api"): AuthProfileStore["profiles"][string] {
  return {
    type: "api_key",
    provider: "anthropic",
    key: "router-client-key", // secret-scan-ok: inert fixture
    accountKind,
    servedModels: ["claude-opus-5-5"],
    servedKinds: ["chat", "image-description", "pdf-reading"],
    via: { adapter: "cliproxy", connectionProfileId: CONNECTION, prefix, ref: `${prefix}.json`, label: "CLIProxyAPI" },
  } as AuthProfileStore["profiles"][string];
}

function routerStore(copies: Record<string, AuthProfileStore["profiles"][string]>): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [CONNECTION]: { type: "api_key", provider: "cliproxy", key: "router-client-key" }, // secret-scan-ok: inert fixture
      ...copies,
    },
  } as AuthProfileStore;
}

let storeDir: string | null = null;

function useStore(store: AuthProfileStore): void {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-billing-router-"));
  const storePath = path.join(storeDir, "auth-profiles.json");
  fs.writeFileSync(storePath, JSON.stringify(store));
  vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(storePath);
}

afterEach(() => {
  if (storeDir) {
    fs.rmSync(storeDir, { recursive: true, force: true });
    storeDir = null;
  }
});

describe("a plan router's billing in the picker", () => {
  it("a Claude Max copy reads In your plan, as its picker row and as the provider's chat phrase", () => {
    const store = routerStore({ [MAX_COPY]: copy("a1", "subscription") });
    useStore(store);
    expect(billingPhraseOfStoredProfile(store, MAX_COPY, "claude-opus-5-5")).toBe("in_your_plan");
    expect(billingPhraseServingKind("anthropic", "chat", "claude-opus-5-5")).toBe("in_your_plan");
    expect(storedProfileCanBill(store, MAX_COPY, "claude-opus-5-5")).toBe(false);
  });

  it("a key copy behind the same router reads Pay per use and can bill", () => {
    const store = routerStore({ [MAX_COPY]: copy("a1", "subscription"), [KEY_COPY]: copy("a3", "api") });
    useStore(store);
    expect(billingPhraseOfStoredProfile(store, KEY_COPY, "claude-opus-5-5")).toBe("pay_per_use");
    expect(storedProfileCanBill(store, KEY_COPY, "claude-opus-5-5")).toBe(true);
  });

  it("the connection's own key stays Pay per use and able to bill: it does not follow its copies' plans", () => {
    const store = routerStore({ [MAX_COPY]: copy("a1", "subscription") });
    useStore(store);
    expect(billingPhraseOfStoredProfile(store, CONNECTION)).toBe("pay_per_use");
    expect(storedProfileCanBill(store, CONNECTION)).toBe(true);
  });

  it("a router connected with a client key alone (no copies) reads Pay per use until its owner sets Flat rate", () => {
    // With no management key there are no copies to vouch for the sign-ins, so the connection's own rows serve and
    // fail closed; the owner's own billing setting is what lifts them.
    const bare = routerStore({});
    useStore(bare);
    expect(billingPhraseServingKind("cliproxy", "chat", "claude-opus-5-5")).toBe("pay_per_use");
    const flatRate = {
      ...bare,
      ownerBilling: {
        [CONNECTION]: { default: { mode: "flat_rate", by: "operator", at: "2026-12-21T00:00:00.000Z" } },
      },
    } as AuthProfileStore;
    useStore(flatRate);
    expect(billingPhraseServingKind("cliproxy", "chat", "claude-opus-5-5")).toBe("in_your_plan");
  });
});
