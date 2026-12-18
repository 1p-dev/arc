import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";

// What the agent-use rule reads of a harness agent's account (A-1127-11): the account on its computer for a harness
// whose sign-in hook declares the switch (not found reads as off), its pool's accounts otherwise, and nothing for a
// hook that declares none.

const world = vi.hoisted(() => ({
  row: undefined as undefined | { harness: string; machine: string | null },
  store: { version: 1, profiles: {} } as AuthProfileStore,
  storeFails: false,
  list: [] as Array<{ profileId: string; needsOk?: true }>,
  hook: undefined as undefined | Record<string, unknown>,
  asked: [] as Array<Record<string, unknown>>,
}));

vi.mock("../agent-harness/store.js", () => ({ getAgentHarness: () => world.row }));
vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  loadAuthProfileStore: () => {
    if (world.storeFails) {
      throw new Error("store fault");
    }
    return world.store;
  },
}));
vi.mock("../harnesses/sign-in.js", () => ({
  harnessSignIn: (harness: string) => (harness === "own-sign-in" ? world.hook : undefined),
  harnessSignIns: () => (world.hook ? [["own-sign-in", world.hook]] : []),
}));
vi.mock("../../machines/store.js", () => ({
  readMachine: (name: string) =>
    name === "Studio" ? { name: "Studio", kind: "sidekick", nodeId: "node-1" } : undefined,
}));
vi.mock("../../config/config.js", () => ({ loadConfig: () => ({}) }));
vi.mock("../../gateway/harness-pool/list-store.js", () => ({
  readHarnessPoolList: (params: Record<string, unknown>) => {
    world.asked.push(params);
    return world.list;
  },
}));

const { readHarnessAgentUseFacts } = await import("./agent-use-facts.runtime.js");

const HOOK = {
  provider: "google-antigravity",
  accountWords: "Google Antigravity account",
  agentUseSwitch: { default: "off" },
};
const machineAccount = {
  type: "machine",
  provider: "google-antigravity",
  nodeId: "node-1",
  status: "signed-in",
  statusAt: 1,
} as const;

describe("readHarnessAgentUseFacts", () => {
  beforeEach(() => {
    world.row = undefined;
    world.store = { version: 1, profiles: {} };
    world.list = [];
    world.hook = HOOK;
    world.storeFails = false;
    world.asked = [];
  });

  it("reads a harness agent's own account it cannot read as off: no pool stands behind it", async () => {
    world.row = { harness: "own-sign-in", machine: "Studio" };
    world.storeFails = true;
    expect(await readHarnessAgentUseFacts("gem")).toEqual({
      kind: "fixed",
      accountWords: "Google Antigravity account",
      computer: "Studio",
      allowed: false,
    });
  });

  it("is untouched for an agent that is no harness agent", async () => {
    expect(await readHarnessAgentUseFacts("main")).toEqual({ kind: "untouched" });
  });

  it("reads the account on the agent's computer: on by its default, off once set", async () => {
    world.row = { harness: "own-sign-in", machine: "Studio" };
    world.store = { version: 1, profiles: { "google-antigravity:node-1": machineAccount } };
    expect(await readHarnessAgentUseFacts("gem")).toEqual({
      kind: "fixed",
      accountWords: "Google Antigravity account",
      computer: "Studio",
      allowed: true,
    });
    world.store = {
      ...world.store,
      agentUse: { "google-antigravity:node-1": { allowed: false, by: "operator", at: "2026-12-14T22:15:00.000Z" } },
    };
    expect(await readHarnessAgentUseFacts("gem")).toMatchObject({ kind: "fixed", allowed: false });
  });

  it("reads an account it cannot find as off", async () => {
    world.row = { harness: "own-sign-in", machine: "Studio" };
    expect(await readHarnessAgentUseFacts("gem")).toMatchObject({ kind: "fixed", allowed: false });
    world.row = { harness: "own-sign-in", machine: "Gone" };
    expect(await readHarnessAgentUseFacts("gem")).toMatchObject({ kind: "fixed", computer: "Gone", allowed: false });
  });

  it("leaves a harness whose sign-in hook declares no switch untouched", async () => {
    world.hook = { provider: "google-antigravity", accountWords: "Google Antigravity account" };
    world.row = { harness: "own-sign-in", machine: "Studio" };
    expect(await readHarnessAgentUseFacts("gem")).toEqual({ kind: "untouched" });
  });

  it("reads a pooled harness's list: any account agents may use, never one waiting for the operator's OK", async () => {
    world.row = { harness: "kimi", machine: null };
    world.store = {
      version: 1,
      profiles: {
        "kimi:plan": { type: "oauth", provider: "kimi", expires: 0 },
        "kimi:key": { type: "api_key", provider: "kimi" },
      },
    };
    world.list = [{ profileId: "kimi:plan" }, { profileId: "kimi:key", needsOk: true }];
    // The bundled catalogue gives Kimi's sign-ins off.
    expect(await readHarnessAgentUseFacts("coder")).toEqual({
      kind: "pooled",
      harness: "Kimi Code",
      anyAllowed: false,
    });
    world.list = [{ profileId: "kimi:plan" }, { profileId: "kimi:key" }];
    expect(await readHarnessAgentUseFacts("coder")).toMatchObject({ kind: "pooled", anyAllowed: true });
    // Read across every pool: a session's pool may be its project's, and the pool checks the switch there too.
    expect(world.asked.every((params) => params.anyPool === true)).toBe(true);
    expect(world.asked.length).toBeGreaterThan(0);
  });

  it("is untouched for a pooled harness with nothing in its list", async () => {
    world.row = { harness: "kimi", machine: null };
    expect(await readHarnessAgentUseFacts("coder")).toEqual({ kind: "untouched" });
  });
});
