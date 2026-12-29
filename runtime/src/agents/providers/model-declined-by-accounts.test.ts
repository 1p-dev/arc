/**
 * When a new default could move work onto a bill (`newDefaultWouldBill`): the accounts are stored ones in the Default
 * pool, the catalogue is this build's. The turns it decides are in `auto-reply/reply/refused-recommendation.turn.test.ts`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { clearModelAccountRefusals, noteModelRefusedByAccount } from "../../canon/model-account-refusal.js";
import { buildPublishedCatalogue } from "../../catalog/catalogue-format.js";
import {
  buildCatalogueSnapshot,
  bundledCatalogue,
  catalogueSourceDir,
  readCatalogueSources,
  replaceCatalogue,
} from "../../catalog/catalogue-holder.js";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import type { AuthProfileCredential, AuthProfileStore } from "../auth-profiles/types.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { newDefaultWouldBill, newDefaultWouldMoveChat } from "./model-declined-by-accounts.js";

const HELD = realCatalogue.recommended("anthropic").id;
const NEW = { id: "claude-test-newest" };
const OTHER = "claude-haiku-5-5";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "new-default-bill-"));
const at = "2026-12-01T00:00:00Z";

function installDefaultFromCatalogue(): void {
  const { index, files } = readCatalogueSources(catalogueSourceDir());
  const file = structuredClone(files.get("anthropic")) as { models: Array<Record<string, unknown>> };
  const before = file.models.find((row) => row.id === HELD);
  if (!before) {
    throw new Error("the recommended Anthropic row is not in the source file");
  }
  const {
    alias: ownName,
    harnessNames: _names,
    otherIds: _ids,
    defaultFrom: _claim,
    recommended: _recommended,
    ...row
  } = before;
  for (const each of file.models) {
    delete each.defaultFrom;
  }
  file.models.unshift({
    ...row,
    id: NEW.id,
    name: "Claude Test Newest",
    releasedAt: "2099-01-01",
    defaultFrom: {
      requires: "default-model-fallback",
      recommended: true,
      ...(typeof ownName === "string" ? { alias: ownName } : {}),
    },
  });
  const published = buildPublishedCatalogue(index, new Map([...files, ["anthropic", file]]));
  const snapshot = buildCatalogueSnapshot({
    index: published.index,
    indexBytes: published.indexBytes,
    files: new Map(published.providers.map((provider) => [provider.id, provider.bytes])),
    origin: "bundled",
  });
  if (!snapshot.ok) {
    throw new Error(snapshot.errors.join("\n"));
  }
  replaceCatalogue(snapshot.value);
}

const plan = (ref: string, servedModels: string[], paidExtra?: "on"): AuthProfileCredential => ({
  ...(paidExtra ? { metadata: { paidExtra } } : {}),
  type: "api_key",
  provider: "anthropic",
  key: "router-test-key", // secret-scan-ok: inert fixture
  accountKind: "subscription",
  servedModels,
  servedKinds: ["chat", "image-description", "pdf-reading"],
  display: { plan: "max", status: "active" },
  via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: ref, ref, label: "CLIProxyAPI" },
});
const KEY: AuthProfileCredential = { type: "api_key", provider: "anthropic", key: "sk-ant-api03-test" }; // secret-scan-ok: inert fixture

function pool(
  profiles: Record<string, AuthProfileCredential>,
  place: Record<string, "routable" | "not_routable"> = {},
): AuthProfileStore {
  const ids = Object.keys(profiles);
  const each = <T>(value: T): Record<string, T> => Object.fromEntries(ids.map((id) => [id, value]));
  writeAccountPool({
    id: "default",
    name: "Default",
    isDefault: true,
    strategy: { kind: "inherit" },
    accountOrder: ids,
  });
  return {
    version: 1,
    profiles,
    arcUse: each({ allowed: true, by: "operator", at }),
    accountPlace: { ...each("routable"), ...place },
  } as AuthProfileStore;
}

const asked = (
  store: AuthProfileStore,
  more: { modelId?: string; held?: string; kind?: "image-description" | "pdf-reading"; onAccount?: string } = {},
) => newDefaultWouldBill({ cfg: {}, store, provider: "anthropic", modelId: NEW.id, ...more });

beforeAll(() => {
  installDefaultFromCatalogue();
});

afterAll(() => {
  replaceCatalogue(bundledCatalogue());
  setRoutingDbPathForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("newDefaultWouldBill", () => {
  beforeEach(() => {
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    clearModelAccountRefusals();
    expect(HELD).not.toBe("");
    const current = curatedRowsForProvider("anthropic").find((row) => row.recommended);
    expect(current?.id).toBe(NEW.id);
    expect(current?.defaultFromTaken?.recommended).toBe(HELD);
  });

  it.each([
    ["after the plan's account", { a1: plan("a1", [HELD]), key: KEY }],
    ["before it", { key: KEY, a1: plan("a1", [HELD]) }],
    ["with another plan account that offers it", { a1: plan("a1", [HELD]), a2: plan("a2", [HELD, NEW.id]), key: KEY }],
  ])("is yes where a key would serve what a plan's account can't: the key %s", (_name, profiles) => {
    expect(asked(pool(profiles))).toBe(true);
  });

  it("counts a plan's paid extra as less than a key's every use, and as more than none", () => {
    const [extraWithout, extraWith] = [plan("a1", [HELD], "on"), plan("a2", [HELD, NEW.id], "on")];
    expect(asked(pool({ a1: extraWithout, key: KEY }))).toBe(true);
    expect(asked(pool({ a1: extraWithout, a2: extraWith }))).toBe(false);
    expect(asked(pool({ a1: plan("a1", [HELD]), a2: extraWith }))).toBe(true);
    expect(asked(pool({ a1: extraWithout, a2: plan("a2", [HELD, NEW.id]) }))).toBe(false);
  });

  it("is yes once the plan's account has refused the model it lists", () => {
    const store = pool({ a1: plan("a1", [HELD, NEW.id]), key: KEY });
    expect(asked(store)).toBe(false);
    noteModelRefusedByAccount({ provider: "anthropic", modelId: NEW.id, profileId: "a1" });
    expect(asked(store)).toBe(true);
  });

  it.each([
    ["only a plan's accounts", { a1: plan("a1", [HELD]), a2: plan("a2", [HELD, NEW.id]) }],
    ["only a key", { key: KEY }],
    ["a plan's account that never served the one before", { a1: plan("a1", [OTHER]), key: KEY }],
  ])("is no with %s", (_name, profiles) => {
    expect(asked(pool(profiles))).toBe(false);
  });

  it("leaves out a key used only when picked, which takes no work by itself", () => {
    expect(asked(pool({ a1: plan("a1", [HELD]), key: KEY }, { key: "not_routable" }))).toBe(false);
  });

  describe("on work that runs on one account", () => {
    const KEY_BEHIND = { ...plan("k1", [HELD, NEW.id]), accountKind: "api" } as AuthProfileCredential;

    it("is yes where a key behind the same router would take over, now or at the account's limit", () => {
      expect(asked(pool({ a1: plan("a1", [HELD]), k1: KEY_BEHIND }), { onAccount: "a1" })).toBe(true);
      // Named with the new model on it: at its limit the router's next plan has only the one before, and the key both.
      const store = pool({ a1: plan("a1", [HELD, NEW.id]), a2: plan("a2", [HELD]), k1: KEY_BEHIND });
      expect(asked(store, { onAccount: "a1" })).toBe(true);
    });

    it("counts the account though the pool uses it only when it is picked", () => {
      const store = pool({ a1: plan("a1", [HELD]), key: KEY }, { a1: "not_routable" });
      expect(asked(store)).toBe(false);
      expect(asked(store, { onAccount: "a1" })).toBe(true);
    });

    it("is no on an account billed for every use, and with nothing dearer beside it", () => {
      const store = pool({ a1: plan("a1", [HELD]), key: KEY });
      expect(asked(store, { onAccount: "key" })).toBe(false);
      expect(asked(pool({ a1: plan("a1", [HELD]), a2: plan("a2", [HELD, NEW.id]) }), { onAccount: "a1" })).toBe(false);
    });
  });

  it("goes by the accounts that are on for the use it is asked about", () => {
    const store = pool({ a1: plan("a1", [HELD]), key: KEY }, { key: "not_routable" });
    store.accountKindPlaces = { key: { places: { "image-description": "routable" } } };
    expect(asked(store)).toBe(false);
    expect(asked(store, { kind: "image-description" })).toBe(true);
    const off = pool({ a1: plan("a1", [HELD]), key: KEY });
    off.accountKindPlaces = { key: { places: { "pdf-reading": "not_routable" } } };
    expect(asked(off, { kind: "pdf-reading" })).toBe(false);
    expect(asked(off)).toBe(true);
  });

  it("asks only about a model that took a place, or the one the caller names as held", () => {
    const store = pool({ a1: plan("a1", [HELD]), key: KEY });
    expect(asked(store, { modelId: OTHER })).toBe(false);
    expect(asked(store, { modelId: OTHER, held: HELD })).toBe(true);
  });
});

describe("newDefaultWouldMoveChat", () => {
  const chat = (store: AuthProfileStore, chatAccount: string, modelId = NEW.id) =>
    newDefaultWouldMoveChat({ cfg: {}, store, provider: "anthropic", modelId, chatAccount });
  const PICKED_ONLY = { a1: "not_routable" } as const;

  beforeEach(() => {
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    clearModelAccountRefusals();
  });

  it("is yes where a key would take the chat from the plan's account it is on", () => {
    expect(chat(pool({ a1: plan("a1", [HELD]), key: KEY }, PICKED_ONLY), "a1")).toBe(true);
    const refused = pool({ a1: plan("a1", [HELD, NEW.id]), key: KEY }, PICKED_ONLY);
    expect(chat(refused, "a1")).toBe(false);
    noteModelRefusedByAccount({ provider: "anthropic", modelId: NEW.id, profileId: "a1" });
    expect(chat(refused, "a1")).toBe(true);
  });

  it.each<[string, () => AuthProfileStore, string]>([
    ["the key itself", () => pool({ a1: plan("a1", [HELD]), key: KEY }, PICKED_ONLY), "key"],
    ["one no longer stored", () => pool({ a1: plan("a1", [HELD]), key: KEY }, PICKED_ONLY), "a9"],
    [
      "another provider's",
      () => pool({ kimi: { ...KEY, provider: "kimi" } as AuthProfileCredential, a1: plan("a1", [NEW.id]), key: KEY }),
      "kimi",
    ],
    [
      "one with nothing dearer beside it",
      () => pool({ a1: plan("a1", [HELD]), a2: plan("a2", [HELD, NEW.id]) }, PICKED_ONLY),
      "a1",
    ],
  ])("is no for a chat on %s", (_name, store, chatAccount) => {
    expect(chat(store(), chatAccount)).toBe(false);
  });

  it("leaves out an account the chat may no longer use", () => {
    const store = pool({ a1: plan("a1", [HELD]), key: KEY }, PICKED_ONLY);
    writeAccountPool({
      id: "default",
      name: "Default",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: ["key"],
    });
    expect(chat(store, "a1")).toBe(false);
    const off = pool({ a1: plan("a1", [HELD]), key: KEY }, PICKED_ONLY);
    off.arcUse = { ...off.arcUse, a1: { allowed: false, by: "operator", at } };
    expect(chat(off, "a1")).toBe(false);
  });
});
