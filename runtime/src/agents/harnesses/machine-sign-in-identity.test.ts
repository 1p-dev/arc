import { describe, expect, it, vi } from "vitest";
import { markRestoredMachineSignIns } from "../../backup/apply-instance.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { confirmSignInIdentity } from "../../gateway/harness-pool/sign-in-identity-confirm.js";
import type { AuthProfileStore, MachineSignInCredential } from "../auth-profiles/types.js";
import { applyMachineSignIn, recordMachineSignIn } from "./machine-sign-in-account.js";
import { applyProbedIdentity, machineSignInIdentityOf } from "./machine-sign-in-identity.js";
import { hookMayWriteSignInChange } from "./sign-in.js";

// Who a machine sign-in is: its email is the anchor, a probe that sees another account refuses it until the operator
// confirms, an older account's first probe takes what it sees without refusing, and an agent's word never moves it.

const NOW = Date.parse("2026-12-21T19:00:00Z");
const NODE = "node-id-01";
const ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER);
const OLD = "frank-coder@example.test"; // pii-ok
const OTHER = "someone-else@example.test"; // pii-ok

function account(extra: Partial<MachineSignInCredential> = {}): MachineSignInCredential {
  return {
    type: "machine",
    provider: GOOGLE_ANTIGRAVITY_PROVIDER,
    nodeId: NODE,
    status: "signed-in",
    statusAt: NOW - 60_000,
    ...extra,
  };
}

function storeWith(entry: MachineSignInCredential): AuthProfileStore {
  return { version: 1, profiles: { [ID]: entry } };
}

const probe = (store: AuthProfileStore, email: string, now = NOW) =>
  applyMachineSignIn(store, {
    provider: GOOGLE_ANTIGRAVITY_PROVIDER,
    nodeId: NODE,
    now,
    change: { kind: "probed", email },
  });

describe("an account stored before the identity check", () => {
  it("takes the email its first probe sees as the anchor and marks a different told one for checking, refusing nothing", () => {
    const store = storeWith(account({ email: OLD, metadata: { emailTold: "1" } }));
    expect(probe(store, OTHER)).toBe(true);
    const after = store.profiles[ID] as MachineSignInCredential;
    expect(after.email).toBe(OTHER);
    expect(after.metadata).toEqual({ seenEmail: OTHER, identityAnchored: "1", identityCheck: "1" });
    expect(machineSignInIdentityOf(after)).toMatchObject({ drifted: false, checkAccount: true });
  });

  it("anchors quietly when the told email is the one seen", () => {
    const store = storeWith(account({ email: OLD, metadata: { emailTold: "1" } }));
    probe(store, OLD.toUpperCase());
    const identity = machineSignInIdentityOf(store.profiles[ID] as MachineSignInCredential);
    expect(identity).toMatchObject({ expected: OLD.toUpperCase(), drifted: false, checkAccount: false });
  });

  it("is refused from then on when a later probe sees another account", () => {
    const store = storeWith(account({ email: OLD, metadata: { emailTold: "1" } }));
    probe(store, OLD);
    probe(store, OTHER, NOW + 1_000);
    const after = store.profiles[ID] as MachineSignInCredential;
    expect(after.email).toBe(OLD);
    expect(machineSignInIdentityOf(after)).toMatchObject({ expected: OLD, seen: OTHER, drifted: true });
  });
});

describe("an account made since the identity check", () => {
  it("is anchored at birth, so a told email that a probe contradicts drifts at once", () => {
    const store: AuthProfileStore = { version: 1, profiles: {} };
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW,
      change: { kind: "told", status: "signed-in", email: OLD },
    });
    expect((store.profiles[ID] as MachineSignInCredential).metadata?.identityAnchored).toBe("1");
    probe(store, OTHER);
    expect(machineSignInIdentityOf(store.profiles[ID] as MachineSignInCredential).drifted).toBe(true);
  });

  it("clears a drift when the expected account is signed in again, and keeps the first drift time", () => {
    const anchored = account({ email: OLD, metadata: { identityAnchored: "1" } });
    const drifted = applyProbedIdentity(anchored, OTHER, NOW);
    expect(drifted.event).toBe("drifted");
    expect(applyProbedIdentity(drifted.account, OTHER, NOW + 5).account.metadata?.identityDriftAt).toBe(String(NOW));
    const back = applyProbedIdentity(drifted.account, OLD, NOW + 10);
    expect(back.event).toBe("drift-cleared");
    expect(machineSignInIdentityOf(back.account).drifted).toBe(false);
  });

  it("anchors on the first email seen when it has none, with no mark when it was not restored", () => {
    const store = storeWith(account({ metadata: { identityAnchored: "1" } }));
    probe(store, OLD);
    expect(machineSignInIdentityOf(store.profiles[ID] as MachineSignInCredential)).toMatchObject({
      expected: OLD,
      drifted: false,
      checkAccount: false,
    });
  });
});

describe("only the operator moves an anchor", () => {
  it("never lets a told email (an agent's setup) move a probed anchor or clear a drift", () => {
    const store = storeWith(account({ email: OLD, metadata: { identityAnchored: "1" } }));
    probe(store, OTHER);
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW + 1,
      change: { kind: "told", email: OTHER },
    });
    const after = store.profiles[ID] as MachineSignInCredential;
    expect(after.email).toBe(OLD);
    expect(machineSignInIdentityOf(after).drifted).toBe(true);
  });

  it("refuses the operator's confirmation from a harness's hooks", () => {
    expect(hookMayWriteSignInChange("confirmed")).toBe(false);
    expect(hookMayWriteSignInChange("probed")).toBe(false);
    expect(hookMayWriteSignInChange("told")).toBe(true);
  });

  it("confirms the account a probe saw, clearing the drift and the check mark", async () => {
    const store = storeWith(account({ email: OLD, metadata: { identityAnchored: "1" } }));
    probe(store, OTHER);
    const deps = {
      read: () => structuredClone(store),
      update: (async (params: { updater: (s: AuthProfileStore) => boolean | Promise<boolean> }) => {
        await params.updater(store);
        return store;
      }) as never,
      markCooldown: vi.fn() as never,
      clearCooldown: vi.fn() as never,
    };
    const result = await confirmSignInIdentity(
      { harness: "antigravity", machine: "dev-wsl", storeId: "default" },
      {
        readMachine: () => ({ name: "dev-wsl", kind: "sidekick", nodeId: NODE, setup: [], notes: "" }),
        record: async (params) => await recordMachineSignIn(params, deps),
        now: () => NOW + 2,
      },
    );
    expect(result).toEqual({ ok: true, email: OTHER });
    expect(machineSignInIdentityOf(store.profiles[ID] as MachineSignInCredential)).toMatchObject({
      expected: OTHER,
      drifted: false,
      checkAccount: false,
    });
  });

  it("has nothing to confirm before a probe has seen who is signed in", async () => {
    const store = storeWith(account({ email: OLD, metadata: { identityAnchored: "1" } }));
    const result = await confirmSignInIdentity(
      { harness: "antigravity", machine: "dev-wsl", storeId: "default" },
      {
        readMachine: () => ({ name: "dev-wsl", kind: "sidekick", nodeId: NODE, setup: [], notes: "" }),
        record: async () => store.profiles[ID] as MachineSignInCredential,
      },
    );
    expect(result).toMatchObject({ ok: false, code: "nothing_seen" });
  });
});

describe("after a restore", () => {
  it("marks every machine sign-in for a recheck and leaves other accounts alone", () => {
    const restored = markRestoredMachineSignIns({
      version: 1,
      profiles: { [ID]: account({ email: OLD }), "openai:default": { type: "api_key", provider: "openai" } },
    }) as AuthProfileStore;
    expect(machineSignInIdentityOf(restored.profiles[ID] as MachineSignInCredential).recheckDue).toBe(true);
    expect(restored.profiles["openai:default"]).toEqual({ type: "api_key", provider: "openai" });
  });

  it("anchors a restored account to its stored email, so another account is a drift, never adopted", () => {
    const restored = markRestoredMachineSignIns({
      version: 1,
      profiles: { [ID]: account({ email: OLD, metadata: { emailTold: "1" } }) },
    }) as AuthProfileStore;
    probe(restored, OTHER);
    const after = restored.profiles[ID] as MachineSignInCredential;
    expect(after.email).toBe(OLD);
    expect(machineSignInIdentityOf(after)).toMatchObject({ drifted: true, recheckDue: false, checkAccount: false });
  });

  it("anchors a restored account with no email to the first account seen, marked for checking, and refuses nothing", () => {
    // Restored before the identity check (no anchor), and after it (anchored, no email yet): both are marked.
    for (const metadata of [undefined, { identityAnchored: "1" }]) {
      const restored = markRestoredMachineSignIns({
        version: 1,
        profiles: { [ID]: account(metadata ? { metadata } : {}) },
      }) as AuthProfileStore;
      probe(restored, OTHER);
      expect(machineSignInIdentityOf(restored.profiles[ID] as MachineSignInCredential)).toEqual({
        expected: OTHER,
        seen: OTHER,
        drifted: false,
        recheckDue: false,
        checkAccount: true,
      });
    }
  });

  it("the operator's confirmation clears the mark on a restored account", () => {
    const restored = markRestoredMachineSignIns({ version: 1, profiles: { [ID]: account() } }) as AuthProfileStore;
    probe(restored, OTHER);
    applyMachineSignIn(restored, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW + 1,
      change: { kind: "confirmed" },
    });
    expect(machineSignInIdentityOf(restored.profiles[ID] as MachineSignInCredential)).toMatchObject({
      expected: OTHER,
      checkAccount: false,
    });
  });

  const tell = (store: AuthProfileStore, email: string) =>
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW + 1,
      change: { kind: "told", email },
    });

  it("keeps a restored account's stored email when an agent tells another before the first probe", () => {
    const restored = markRestoredMachineSignIns({
      version: 1,
      profiles: { [ID]: account({ email: OLD, metadata: { emailTold: "1" } }) },
    }) as AuthProfileStore;
    tell(restored, OTHER);
    expect((restored.profiles[ID] as MachineSignInCredential).email).toBe(OLD);
    probe(restored, OTHER);
    expect(machineSignInIdentityOf(restored.profiles[ID] as MachineSignInCredential)).toMatchObject({
      expected: OLD,
      drifted: true,
    });
  });

  it("still marks a restored account with no email when an agent tells the address the probe then finds", () => {
    const restored = markRestoredMachineSignIns({ version: 1, profiles: { [ID]: account() } }) as AuthProfileStore;
    tell(restored, OTHER);
    expect((restored.profiles[ID] as MachineSignInCredential).email).toBeUndefined();
    probe(restored, OTHER);
    expect(machineSignInIdentityOf(restored.profiles[ID] as MachineSignInCredential)).toMatchObject({
      expected: OTHER,
      checkAccount: true,
    });
  });

  it("lets a sign-in that was never restored take a told email as before", () => {
    const store = storeWith(account({ metadata: { identityAnchored: "1" } }));
    tell(store, OTHER);
    expect((store.profiles[ID] as MachineSignInCredential).email).toBe(OTHER);
  });

  it("a probe that reads it clears the recheck", () => {
    const store = storeWith(account({ email: OLD, metadata: { identityAnchored: "1", identityRecheckDue: "1" } }));
    probe(store, OLD);
    expect(machineSignInIdentityOf(store.profiles[ID] as MachineSignInCredential).recheckDue).toBe(false);
  });
});
