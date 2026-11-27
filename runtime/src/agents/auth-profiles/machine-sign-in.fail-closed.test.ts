import { describe, expect, it } from "vitest";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { kindsServedByAccount } from "../../catalog/provider-offers.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { credentialIdentity } from "../../gateway/harness-pool/credential-identity.js";
import { addableAccounts } from "../../gateway/harness-pool/view-list.js";
import { storeProviderAuthProfile } from "../../plugins/provider-auth-helpers.js";
import { iterateAuthProfileCredentials } from "../../secrets/auth-profiles-scan.js";
import { discoverProviderCredentialCandidates } from "../../vault/migration/provider-credentials.js";
import { accountKindForCredential } from "../account-plan-predicate.js";
import { buildAuthHealthSummary } from "../auth-health.js";
import { convertAuthProfileCredentialToPi, resolvePiCredentialMapFromStore } from "../pi-auth-credentials.js";
import { evaluateStoredCredentialEligibility } from "./credential-state.js";
import { storedSecretRefOf } from "./machine-sign-in-credential.js";
import { resolveApiKeyForProfile } from "./oauth.js";
import { resolveAuthProfileOrder } from "./order.js";
import {
  accountKindOfStoredProfile,
  accountUsedFor,
  billingPhraseOfStoredProfile,
  planCoverage,
  providerServesChat,
  servedKindsOfStoredProfile,
  storedProfileCanBill,
} from "./routability.js";
import type { AuthProfileStore, MachineSignInCredential } from "./types.js";

/**
 * A sign-in held on a computer (credential type `machine`, plan A-1126-42) holds no secret and serves only its own
 * harness. Each shared helper that reads a stored account is driven with one here: none may return a secret, a
 * refresh, a routable kind or a bill, and none may read it as an OAuth sign-in, a token or a key.
 */

const ID = machineSignInProfileId("node-7f3a", GOOGLE_ANTIGRAVITY_PROVIDER);
const MACHINE: MachineSignInCredential = {
  type: "machine",
  provider: GOOGLE_ANTIGRAVITY_PROVIDER,
  nodeId: "node-7f3a",
  status: "signed-in",
  statusAt: 1_764_190_000_000,
};
const CONFIG = {} as PlayerOneConfig;

function storeWithMachine(): AuthProfileStore {
  return { version: 1, profiles: { [ID]: { ...MACHINE } } };
}

describe("a sign-in held on a computer never becomes a credential", () => {
  it("is not eligible to dispatch on, and has no secret reference", () => {
    expect(evaluateStoredCredentialEligibility({ credential: MACHINE }).eligible).toBe(false);
    expect(storedSecretRefOf(MACHINE)).toBeUndefined();
  });

  it("resolves to no key, and is in no provider's account order", async () => {
    const store = storeWithMachine();
    await expect(resolveApiKeyForProfile({ cfg: CONFIG, store, profileId: ID })).resolves.toBeNull();
    expect(resolveAuthProfileOrder({ cfg: CONFIG, store, provider: GOOGLE_ANTIGRAVITY_PROVIDER })).toEqual([]);
  });

  it("is never handed to the model library, the Vault scan or the Vault migration", () => {
    const store = storeWithMachine();
    expect(convertAuthProfileCredentialToPi(MACHINE)).toBeNull();
    expect(resolvePiCredentialMapFromStore(store)).toEqual({});
    expect([...iterateAuthProfileCredentials(store.profiles)]).toEqual([]);
    const found = discoverProviderCredentialCandidates({ authStore: store, env: {}, config: CONFIG });
    expect(JSON.stringify(found)).not.toContain(ID);
  });

  it("has no token health to warn about", () => {
    expect(buildAuthHealthSummary({ store: storeWithMachine() }).profiles).toEqual([]);
  });

  it("is refused if a provider's sign-in ever returns one", async () => {
    await expect(storeProviderAuthProfile({ preferredProfileId: ID, credential: MACHINE })).rejects.toThrow(/refused/);
  });
});

describe("a sign-in held on a computer never routes and never bills", () => {
  it("serves no kind, for its type or its provider, and its provider serves no chat", () => {
    const store = storeWithMachine();
    expect(servedKindsOfStoredProfile(store, ID)).toEqual([]);
    expect(kindsServedByAccount({ provider: GOOGLE_ANTIGRAVITY_PROVIDER, signIn: true })).toEqual([]);
    expect(kindsServedByAccount({ provider: GOOGLE_ANTIGRAVITY_PROVIDER, signIn: false })).toEqual([]);
    expect(providerServesChat(GOOGLE_ANTIGRAVITY_PROVIDER)).toBe(false);
    expect(accountUsedFor({ store, profileId: ID })).toEqual([]);
  });

  it("is a subscription, in your plan, and cannot add to a bill", () => {
    const store = storeWithMachine();
    expect(accountKindForCredential(GOOGLE_ANTIGRAVITY_PROVIDER, MACHINE)).toBe("subscription");
    expect(accountKindOfStoredProfile(store, ID)).toBe("subscription");
    expect(billingPhraseOfStoredProfile(store, ID)).toBe("in_your_plan");
    expect(storedProfileCanBill(store, ID)).toBe(false);
  });

  it("covers no kind's plan, and is never offered to another harness's list", () => {
    const store = storeWithMachine();
    expect([...planCoverage({ store }).values()].flat()).not.toContain(ID);
    expect(addableAccounts(store, [], () => true)).toEqual([]);
  });

  it("is identified by its computer, never by a secret", () => {
    expect(credentialIdentity(storeWithMachine(), ID)).toMatch(/^machine:[0-9a-f]{16}$/);
  });
});
