/**
 * The two lists of a kind that is not chat, over the routing RPCs (routable
 * model lists plan, phase 4): the page writes both lists whole, reset returns
 * the kind to its default order, and a kind with no lists is refused. Real
 * handlers over a real routing store.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  saveAuthProfileStore,
} from "../../agents/auth-profiles.js";
import { readAccountPlace, readAccountYes, storedAccountPlace } from "../../agents/auth-profiles/routability.js";
import {
  closeRoutingStore,
  readKindLists,
  readModelSwitches,
  setModelSwitch,
  setRoutingDbPathForTests,
} from "../../agents/routing/store.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";

const billingSpy = vi.hoisted(() => ({
  override: undefined as ((provider: string, kind: string, modelId?: string) => string | undefined) | undefined,
  switchError: undefined as Error | undefined,
}));

vi.mock("../../agents/routing/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/routing/store.js")>();
  return {
    ...actual,
    setModelSwitch: (...args: Parameters<typeof actual.setModelSwitch>) => {
      if (billingSpy.switchError) {
        throw billingSpy.switchError;
      }
      return actual.setModelSwitch(...args);
    },
  };
});

vi.mock("../../agents/model-billing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-billing.js")>();
  return {
    ...actual,
    billingPhraseServingKind: (
      provider: string,
      kind: Parameters<typeof actual.billingPhraseServingKind>[1],
      modelId?: string,
      opts?: Parameters<typeof actual.billingPhraseServingKind>[3],
    ) =>
      (billingSpy.override?.(provider, kind, modelId) as
        | ReturnType<typeof actual.billingPhraseServingKind>
        | undefined) ?? actual.billingPhraseServingKind(provider, kind, modelId, opts),
  };
});

import { routingKindListsHandlers } from "./routing-kind-lists.js";

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));

type Reply = [
  boolean,
  Record<string, unknown>?,
  { message?: string; details?: { reason?: string; indexes?: unknown[] } }?,
];

// The Providers and model pages' own connection: lifting a block, which a reset does, is the operator's.
const operatorUi = {
  connect: {
    client: { id: "player-one-control-ui", displayName: "Player One", version: "1", platform: "test", mode: "ui" },
  },
} as never;

async function call(method: keyof typeof routingKindListsHandlers, params: unknown): Promise<Reply> {
  const respond = vi.fn();
  await routingKindListsHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: operatorUi,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  } as never);
  return respond.mock.calls[0] as Reply;
}

describe("a kind's two lists over the routing RPCs", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-kind-lists-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("writes both lists whole, in order, and reset returns the kind to its default order", async () => {
    const set = await call("routing.kind.set", {
      kind: "judgement",
      routable: ["b/2", "a/1"],
      notRoutable: ["c/3"],
    });
    expect(set[0]).toBe(true);
    expect(readKindLists("judgement")).toEqual({ routable: ["b/2", "a/1"], notRoutable: ["c/3"] });
    const reset = await call("routing.kind.reset", { kind: "judgement" });
    expect(reset[0]).toBe(true);
    expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [] });
  });

  it("takes the media kinds' lists, keeping each apart", async () => {
    for (const kind of [
      "image-generation",
      "image-description",
      "video-description",
      "transcription",
      "spoken-replies",
    ]) {
      const set = await call("routing.kind.set", { kind, routable: [`${kind}/row`], notRoutable: [] });
      expect(set[0], kind).toBe(true);
      expect(readKindLists(kind).routable).toEqual([`${kind}/row`]);
    }
    expect((await call("routing.kind.reset", { kind: "transcription" }))[0]).toBe(true);
    expect(readKindLists("transcription")).toEqual({ routable: [], notRoutable: [] });
    expect(readKindLists("image-generation").routable).toEqual(["image-generation/row"]);
  });

  it("writes the embeddings lists like any other kind's: no index stands on them to ask about", async () => {
    const set = await call("routing.kind.set", { kind: "embedding", routable: ["gemini/b"], notRoutable: [] });
    expect(set[0]).toBe(true);
    expect(readKindLists("embedding").routable).toEqual(["gemini/b"]);
    expect((await call("routing.kind.reset", { kind: "embedding" }))[0]).toBe(true);
    expect(readKindLists("embedding")).toEqual({ routable: [], notRoutable: [] });
  });

  it("keeps each kind's lists apart", async () => {
    await call("routing.kind.set", { kind: "web-search", routable: ["brave"], notRoutable: [] });
    expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [] });
    expect(readKindLists("web-search").routable).toEqual(["brave"]);
  });

  it("refuses a kind that has no lists, and params that are not row keys", async () => {
    const unknownKind = await call("routing.kind.set", { kind: "speech", routable: [], notRoutable: [] });
    expect(unknownKind[0]).toBe(false);
    expect(unknownKind[2]?.message).toContain("no routable lists");
    expect((await call("routing.kind.reset", { kind: "chat" }))[0]).toBe(false);
    expect((await call("routing.kind.set", { kind: "judgement", routable: [""], notRoutable: [] }))[0]).toBe(false);
    expect((await call("routing.kind.set", { kind: "judgement", routable: [] }))[0]).toBe(false);
    expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [] });
  });

  it("refuses routing.model.setSwitch without writing the account or switch when no account matches the row phrase", async () => {
    await withStateDirEnv("routing-kind-lists-refusal-", async () => {
      saveAuthProfileStore({
        version: 1,
        profiles: {
          "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
        },
        accountPlace: { "anthropic:key": "not_routable" },
      });
      billingSpy.override = () => "in_your_plan";
      try {
        const [ok, , err] = await call("routing.model.setSwitch", {
          kind: "chat",
          modelKey: "anthropic/claude-sonnet-4-6",
          switch: "always",
        });
        expect(ok).toBe(false);
        expect(err?.message).toBe(
          "No Claude account bills the way this model is shown, so nothing was switched on. To use one anyway, switch it on in Accounts & Pools, where you can see how each account bills.",
        );
      } finally {
        billingSpy.override = undefined;
      }
      expect(readModelSwitches("chat").allowed).toEqual([]);
      clearRuntimeAuthProfileStoreSnapshots();
      const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      expect(readAccountPlace(store, "anthropic:key", "chat")).toBe("not_routable");
    });
  });

  it("restores the account's earlier place and yes without clearing other allowed models when setModelSwitch throws", async () => {
    await withStateDirEnv("routing-kind-lists-rollback-", async () => {
      const now = Date.now();
      setModelSwitch("chat", "anthropic/claude-opus-4-6", "always");
      saveAuthProfileStore({
        version: 1,
        accountYesSince: now - 3_600_000,
        profiles: {
          "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
        },
        // No place stored (undefined), held only because accountYesSince is set and no yes is recorded.
      });
      billingSpy.switchError = new Error("routing store unavailable");
      try {
        const [ok] = await call("routing.model.setSwitch", {
          kind: "chat",
          modelKey: "anthropic/claude-sonnet-4-6",
          switch: "always",
        });
        expect(ok).toBe(false);
      } finally {
        billingSpy.switchError = undefined;
      }
      expect(readModelSwitches("chat").allowed).toEqual(["anthropic/claude-opus-4-6"]);
      clearRuntimeAuthProfileStoreSnapshots();
      const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      expect(storedAccountPlace(store, "anthropic:key", "chat")).toBeUndefined();
      expect(readAccountYes(store, "anthropic:key", "chat")).toBeUndefined();
      expect(readAccountPlace(store, "anthropic:key", "chat")).toBe("not_routable");
    });
  });
});
