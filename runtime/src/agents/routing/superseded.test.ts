/**
 * Superseded models in routing chains. These need real catalogue ids, because
 * the superseded map is keyed by them; every expected successor is read from
 * curatedSuccessor rather than written out, so a later catalogue move changes
 * the map, not this file.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { curatedSuccessor } from "../../catalog/curated-models.js";
import { setProvidersDbPathForTests } from "../providers/store.js";
import { flushRouterCaches, resolveRoute } from "./router.js";
import {
  compareAndSwapSessionRoute,
  getSessionRoute,
  readRoutingTable,
  setRoutingDbPathForTests,
  setSessionRoute,
  writeRoutingTable,
} from "./store.js";
import {
  migrateSupersededRoutingChains,
  persistSupersededSessionRoute,
  supersedeChain,
  supersedeChainEntry,
} from "./superseded.js";

const OLD_OPUS = "anthropic/claude-opus-5";
const NEW_OPUS = `anthropic/${curatedSuccessor("anthropic", "claude-opus-5")}`;
const OLD_GPT = "openai-codex/gpt-5.5";
const NEW_GPT = `openai-codex/${curatedSuccessor("openai-codex", "gpt-5.5")}`;
const CURRENT = "player-one-dev-fake/echo-32k";

function freshStore(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-superseded-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
}

afterEach(() => {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
});

describe("supersedeChainEntry", () => {
  it("moves the model and keeps the entry's own level and account", () => {
    expect(supersedeChainEntry(`${OLD_OPUS}[adaptive]`)).toBe(`${NEW_OPUS}[adaptive]`);
    expect(supersedeChainEntry(`${OLD_GPT}@work[high]`)).toBe(`${NEW_GPT}@work[high]`);
    expect(supersedeChainEntry(OLD_OPUS)).toBe(NEW_OPUS);
  });

  it("leaves current, unknown, unparseable and malformed entries alone", () => {
    expect(supersedeChainEntry(NEW_OPUS)).toBeUndefined();
    expect(supersedeChainEntry(CURRENT)).toBeUndefined();
    expect(supersedeChainEntry("claude-opus-5")).toBeUndefined();
    expect(supersedeChainEntry(`${OLD_OPUS}[loud]`)).toBeUndefined();
  });
});

describe("supersedeChain", () => {
  it("answers undefined for a chain with nothing superseded", () => {
    expect(supersedeChain([CURRENT, NEW_OPUS])).toBeUndefined();
  });

  it("drops the rewritten entry when its successor is already in the chain, first entry winning", () => {
    expect(supersedeChain([`${OLD_OPUS}[low]`, NEW_OPUS, CURRENT])).toEqual([`${NEW_OPUS}[low]`, CURRENT]);
    expect(supersedeChain([NEW_OPUS, OLD_OPUS])).toEqual([NEW_OPUS]);
  });

  it("keeps duplicates the operator wrote", () => {
    expect(supersedeChain([CURRENT, CURRENT, OLD_OPUS])).toEqual([CURRENT, CURRENT, NEW_OPUS]);
  });

  it("preserves harness preferences and keeps the same model on two distinct harnesses", () => {
    expect(supersedeChainEntry(`${OLD_OPUS}@work[high,harness=claude]`)).toBe(`${NEW_OPUS}@work[high,harness=claude]`);
    expect(supersedeChainEntry(`${OLD_OPUS}[harness=bogus]`)).toBeUndefined();
    expect(
      supersedeChain([
        `${OLD_OPUS}[high,harness=claude]`,
        `${OLD_OPUS}[low,harness=arc]`,
        `${NEW_OPUS}[medium,harness=claude]`,
      ]),
    ).toEqual([`${NEW_OPUS}[high,harness=claude]`, `${NEW_OPUS}[low,harness=arc]`]);
  });
});

describe("routing table migration", () => {
  function seed(): void {
    writeRoutingTable({
      default: { models: [`${OLD_GPT}[high]`, `${OLD_OPUS}[adaptive]`, CURRENT] },
      lists: { main: { models: [OLD_GPT] }, untouched: { models: [CURRENT] } },
      rules: [
        { id: "both-opus", when: [{ provider: "agent", value: "a" }], use: { models: [OLD_OPUS, NEW_OPUS] } },
        { id: "by-role", when: [{ provider: "agent", value: "b" }], use: { role: "coding" } },
        { id: "by-list", when: [{ provider: "agent", value: "c" }], use: { list: "main" } },
      ],
    });
  }

  it("rewrites the default, rules and lists and nothing else", async () => {
    freshStore();
    seed();
    expect(await migrateSupersededRoutingChains()).toBe(3);
    const table = readRoutingTable();
    expect(table.default).toEqual({ models: [`${NEW_GPT}[high]`, `${NEW_OPUS}[adaptive]`, CURRENT] });
    expect(table.lists?.main).toEqual({ models: [NEW_GPT] });
    expect(table.lists?.untouched).toEqual({ models: [CURRENT] });
    expect(table.rules?.find((r) => r.id === "both-opus")?.use).toEqual({ models: [NEW_OPUS] });
    expect(table.rules?.find((r) => r.id === "by-role")?.use).toEqual({ role: "coding" });
    expect(table.rules?.find((r) => r.id === "by-list")?.use).toEqual({ list: "main" });
  });

  it("is atomic and idempotent: concurrent triggers change the table once", async () => {
    freshStore();
    seed();
    // Two triggers in one process share a single run and see the same answer.
    const [first, second] = await Promise.all([migrateSupersededRoutingChains(), migrateSupersededRoutingChains()]);
    expect([first, second]).toEqual([3, 3]);
    // A later trigger finds nothing left to change.
    expect(await migrateSupersededRoutingChains()).toBe(0);
    expect(readRoutingTable().lists?.main).toEqual({ models: [NEW_GPT] });
  });

  it("never walks per-chat routes (they are repaired one chat at a time)", async () => {
    freshStore();
    seed();
    await setSessionRoute("agent:main:chat-1", { models: [OLD_OPUS] });
    await migrateSupersededRoutingChains();
    expect(getSessionRoute("agent:main:chat-1")).toEqual({ models: [OLD_OPUS] });
  });
});

describe("per-chat routes", () => {
  it("resolve to the successor at once, before anything is persisted", () => {
    freshStore();
    const route = resolveRoute({ cfg: {}, context: { sessionRouting: { models: [OLD_OPUS] } } });
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(NEW_OPUS);
  });

  it("are persisted for that chat alone when a turn reads them", async () => {
    freshStore();
    await setSessionRoute("agent:main:chat-1", { models: [`${OLD_OPUS}[max]`] });
    await setSessionRoute("agent:main:chat-2", { models: [OLD_GPT] });
    const route = resolveRoute({ cfg: {}, context: { sessionId: "agent:main:chat-1" } });
    expect(route.source).toBe("session");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(NEW_OPUS);
    await vi.waitFor(() => expect(getSessionRoute("agent:main:chat-1")).toEqual({ models: [`${NEW_OPUS}[max]`] }));
    expect(getSessionRoute("agent:main:chat-2")).toEqual({ models: [OLD_GPT] });
  });

  it("never overwrite a route the operator changed after it was read", async () => {
    freshStore();
    await setSessionRoute("agent:main:chat-1", { models: [OLD_OPUS] });
    await setSessionRoute("agent:main:chat-1", { models: [CURRENT] });
    expect(await compareAndSwapSessionRoute("agent:main:chat-1", { models: [OLD_OPUS] }, { models: [NEW_OPUS] })).toBe(
      false,
    );
    expect(getSessionRoute("agent:main:chat-1")).toEqual({ models: [CURRENT] });
  });

  it("leave a current route alone", () => {
    freshStore();
    expect(persistSupersededSessionRoute("agent:main:chat-1", { models: [CURRENT] })).toBeUndefined();
    expect(persistSupersededSessionRoute("agent:main:chat-1", { role: "coding" })).toBeUndefined();
  });
});
