import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { realCatalogue } from "../../../test/helpers/models.js";
import { toModelEntry } from "../../catalog/curated-models.js";
import type { ModelCatalogEntry } from "../model-catalog.js";
import { saveAuthProfileStore } from "../auth-profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots, replaceRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";
import { resolveAuthStorePath } from "../auth-profiles/paths.js";
import type { AuthProfileCredential, AuthProfileStore } from "../auth-profiles/types.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

/**
 * An install shaped like mai's for the routing scale tests and probes (whole-scan audit, 1 Dec 2026): about twenty
 * accounts over ten connected providers from the shipped catalogue, some derived from a router's accounts
 * (`metadata.routerDerivedFrom`), some kept out of automatic use, per-model owner billing on a few, the frozen
 * secrets snapshot active as on a running gateway, and no default model unless a test writes a chain. Only the
 * runtime's own public writers are used, so the same arrangement runs against an older build in a probe.
 */

export const MAI_SHAPE_PROVIDER_COUNT = 10;
export const MAI_SHAPE_ACCOUNT_COUNT = 20;

export type MaiShape = {
  stateDir: string;
  authPath: string;
  providers: string[];
  /** Every current shipped row of the connected providers, `provider/id`, in catalogue order. */
  rows: string[];
  /** The shipped catalogue, as the router is primed with it. */
  catalog: ModelCatalogEntry[];
  /** Write a default chain of the first `count` rows (no default model when 0). */
  writeChain: (count: number) => string[];
  cleanup: () => void;
};

const AT = "2026-12-01T00:00:00.000Z";

/** A fake credential: never a real key; the scan's marker sits on the line that holds it. */
function fakeKey(index: number): string {
  return `test-only-key-${index}`; // secret-scan-ok: a fixture value, not a credential
}

function accountsFor(providers: string[], rowsByProvider: Map<string, string[]>): AuthProfileStore {
  const profiles: Record<string, AuthProfileCredential> = {};
  const accountPlace: Record<string, "routable" | "not_routable"> = {};
  const ownerBilling: NonNullable<AuthProfileStore["ownerBilling"]> = {};
  for (let index = 0; index < MAI_SHAPE_ACCOUNT_COUNT; index += 1) {
    const provider = providers[index % providers.length];
    const second = index >= providers.length;
    const profileId = `${provider}:${second ? "second" : "default"}`;
    // The second account on the first three providers comes from a router's accounts.
    const derived = second && index - providers.length < 3;
    profiles[profileId] = {
      type: "api_key",
      provider,
      key: fakeKey(index),
      ...(derived ? { metadata: { routerDerivedFrom: `router-${index}` } } : {}),
    } as AuthProfileCredential;
    // Every fourth account is kept out of automatic use; both accounts of provider 1 are, so it is kept out whole.
    if (index % 4 === 3 || index % providers.length === 1) {
      accountPlace[profileId] = "not_routable";
    }
    // Per-model billing on the first account of every other provider: the router then asks per row.
    const models = rowsByProvider.get(provider) ?? [];
    if (!second && index % 2 === 0 && models.length > 0) {
      ownerBilling[profileId] = {
        default: { mode: "flat_rate", by: "operator", at: AT },
        models: { [models[0]]: { mode: "pay_per_use", by: "operator", at: AT } },
      };
    }
  }
  return { version: 1, profiles, accountPlace, ownerBilling };
}

export function arrangeMaiShape(): MaiShape {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mai-shape-"));
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));

  const all = realCatalogue.all();
  const providers = realCatalogue.chatProviders().slice(0, MAI_SHAPE_PROVIDER_COUNT);
  const rowsByProvider = new Map<string, string[]>();
  for (const handle of all) {
    if (providers.includes(handle.provider)) {
      rowsByProvider.set(handle.provider, [...(rowsByProvider.get(handle.provider) ?? []), handle.row.id]);
    }
  }
  for (const id of providers) {
    upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
  }
  const accounts = accountsFor(providers, rowsByProvider);
  saveAuthProfileStore(accounts);
  // A running gateway serves the frozen secrets snapshot and overlays the live availability state from disk.
  replaceRuntimeAuthProfileStoreSnapshots([{ store: accounts }]);
  const authPath = resolveAuthStorePath();

  const rows = all.filter((handle) => providers.includes(handle.provider)).map((handle) => handle.ref);
  return {
    stateDir,
    authPath,
    providers,
    rows,
    catalog: all.map((handle) => toModelEntry(handle.row)),
    writeChain: (count) => {
      const chain = rows.slice(0, count);
      if (chain.length > 0) {
        writeRoutingTable({ default: { models: chain } });
      }
      return chain;
    },
    cleanup: () => {
      clearRuntimeAuthProfileStoreSnapshots();
      setRoutingDbPathForTests(null);
      setProvidersDbPathForTests(null);
      if (previousStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
