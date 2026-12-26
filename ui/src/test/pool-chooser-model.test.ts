import { describe, expect, it } from "vitest";
import { createFallbackDefaultPool, parseAccountPool, type AccountPool } from "@/gateway/accountPools";
import {
  NO_POOL_CONTEXT,
  isActivePoolUnreadable,
  parsePoolContext,
  type ActivePoolInfo,
  type ProjectPoolPolicy,
} from "@/gateway/poolContext";
import {
  appliesToWords,
  buildPoolRows,
  chipPresentation,
  inForceSentence,
  isOutsideProject,
  pickTarget,
  poolCountWords,
  poolHarnessRefusal,
  sourceLabel,
  withPoolDraft,
} from "@/components/pools/pool-chooser-model";

// The pools of mai, by name: Default Pool, G1 and Claude Code.
function pool(id: string, name: string, extra: Partial<AccountPool> = {}): AccountPool {
  return {
    id,
    name,
    isDefault: id === "default",
    accountOrder: [],
    strategy: { kind: "inherit" },
    accountCount: 3,
    readyCount: 3,
    ...extra,
  };
}

const DEFAULT = pool("default", "Default Pool", { accountCount: 19, readyCount: 19 });
const G1 = pool("g1", "G1", { accountCount: 1, readyCount: 1, payerSummary: "G1 (g1)" });
const CLAUDE_CODE = pool("claude-code", "Claude Code", { accountCount: 5, readyCount: 5 });
const POOLS = [DEFAULT, G1, CLAUDE_CODE];

const ONLY_DEFAULT: ProjectPoolPolicy = {
  projectId: "p1",
  projectName: "Example Org",
  defaultPoolId: null,
  allowedPools: [],
  effectiveAllowedPools: ["default"],
};

function active(overrides: Partial<ActivePoolInfo> = {}): ActivePoolInfo {
  return {
    id: "default",
    name: "Default Pool",
    source: "default",
    exists: true,
    payerSummary: "Default Pool (instance default accounts)",
    inheritedFallback: null,
    ...overrides,
  };
}

describe("the words of the pool chooser", () => {
  it("names every tier, and the chip tags all but Default", () => {
    expect(sourceLabel("session_explicit")).toBe("This chat");
    expect(sourceLabel("session_inherited")).toBe("Inherited");
    expect(sourceLabel("agent")).toBe("Agent");
    expect(sourceLabel("project")).toBe("Project");
    expect(sourceLabel("default")).toBe("Default");
    expect(chipPresentation(active())).toEqual({ name: "Default", tag: null, quiet: true });
    expect(chipPresentation(active({ id: "g1", name: "G1", source: "session_explicit" }))).toEqual({
      name: "G1",
      tag: "Chat",
      quiet: false,
    });
    expect(chipPresentation(active({ id: "g1", name: "G1", source: "project" })).tag).toBe("Project");
    expect(chipPresentation(active({ id: "g1", name: "G1", source: "agent" })).tag).toBe("Agent");
    expect(chipPresentation(active({ id: "g1", name: "G1", source: "session_inherited" })).tag).toBe("Inherited");
  });

  it("stays quiet on the Default Pool when the project allows only that, and not when the chat or agent set it", () => {
    expect(chipPresentation(active({ source: "project" }))).toEqual({ name: "Default", tag: null, quiet: true });
    expect(chipPresentation(active({ source: "session_explicit" }))).toEqual({
      name: "Default Pool",
      tag: "Chat",
      quiet: false,
    });
    expect(chipPresentation(active({ source: "agent" }))).toEqual({ name: "Default Pool", tag: "Agent", quiet: false });
    expect(chipPresentation(active({ id: "g1", name: "G1", source: "project" })).quiet).toBe(false);
  });

  it("stays quiet before the route answers, and says Deleted for a pool that is gone", () => {
    expect(chipPresentation(null)).toEqual({ name: "Default", tag: null, quiet: true });
    expect(chipPresentation(active({ id: "gone", name: "gone", source: "session_explicit", exists: false }))).toEqual({
      name: "gone",
      tag: "Deleted",
      quiet: false,
    });
  });

  it("says why each pool is in force, and never calls a deleted pool Default", () => {
    expect(inForceSentence(active({ id: "g1", name: "G1", source: "session_explicit" }))).toBe(
      "G1 is in force: set on this chat.",
    );
    expect(inForceSentence(active({ id: "g1", name: "G1", source: "project" }))).toBe(
      "G1 is in force: this project's pool.",
    );
    expect(inForceSentence(active())).toBe("Default Pool is in force: no chat, agent or project pool is set.");
    expect(inForceSentence(active({ id: "gone", name: "gone", source: "agent", exists: false }))).toContain("was deleted");
  });

  it("reports unreadable pool settings instead of no pool or deleted, for cases A, B and C", () => {
    const fencedA = "The account pool settings couldn't be read, so this chat can't use your connected accounts until that's fixed. Accounts that need no sign-in still work.";
    const pausedBC = "The account pool settings couldn't be read, so this chat is paused until that's fixed.";
    const expectedChip = { name: "Account pools", tag: "Unavailable", quiet: false };

    // A with source default
    const caseADefault = active({ id: "default", name: "Default Pool", source: "default", exists: true, storeUnavailableFenced: true });
    expect(inForceSentence(caseADefault)).toBe(fencedA);
    expect(chipPresentation(caseADefault)).toEqual(expectedChip);

    // A with another source
    const caseAAgent = active({ id: "default", name: "Default Pool", source: "agent", exists: true, storeUnavailableFenced: true });
    expect(inForceSentence(caseAAgent)).toBe(fencedA);
    expect(chipPresentation(caseAAgent)).toEqual(expectedChip);

    // B: sentinel __unreadable__ without flag
    const caseB = active({ id: "__unreadable__", name: "__unreadable__", source: "default", exists: false });
    expect(inForceSentence(caseB)).toBe(pausedBC);
    expect(chipPresentation(caseB)).toEqual(expectedChip);

    // C: chat's own pool id with exists: false and flag
    const caseC = active({ id: "g1", name: "g1", source: "session_explicit", exists: false, storeUnavailableFenced: true });
    expect(inForceSentence(caseC)).toBe(pausedBC);
    expect(chipPresentation(caseC)).toEqual(expectedChip);

    // Real deleted pool stays unchanged
    const deleted = active({ id: "gone", name: "gone", source: "session_explicit", exists: false });
    expect(inForceSentence(deleted)).toBe("The account pool set here (gone) was deleted, so nothing runs on it.");
    expect(chipPresentation(deleted)).toEqual({ name: "gone", tag: "Deleted", quiet: false });
  });

  it("counts accounts the way the rows read", () => {
    expect(poolCountWords(DEFAULT)).toBe("19 ready");
    expect(poolCountWords(pool("x", "X", { accountCount: 0, readyCount: 0 }))).toBe("No accounts yet");
    expect(poolCountWords(pool("x", "X", { accountCount: 2, readyCount: 0 }))).toBe("None ready");
    expect(poolCountWords(pool("x", "X", { accountCount: 2, readyCount: undefined }))).toBe("2 accounts");
    expect(poolCountWords(pool("x", "X", { accountCount: 1, readyCount: undefined }))).toBe("1 account");
  });

  it("uses one phrase for what a pick covers", () => {
    expect(appliesToWords(true)).toBe("This chat and helpers it starts");
    expect(appliesToWords(false)).toBe("This chat only");
  });
});

describe("which pools are outside the project", () => {
  it("is decided by the runtime's effective list, and by nothing when there is none", () => {
    expect(isOutsideProject(ONLY_DEFAULT, "g1")).toBe(true);
    expect(isOutsideProject(ONLY_DEFAULT, "default")).toBe(false);
    expect(isOutsideProject(ONLY_DEFAULT, " G1 ")).toBe(true);
    expect(isOutsideProject(null, "g1")).toBe(false);
    expect(isOutsideProject({ ...ONLY_DEFAULT, effectiveAllowedPools: [] }, "g1")).toBe(false);
  });

  it("checks what clearing the chat's own pool would fall back to", () => {
    expect(pickTarget("g1", null)).toEqual({ id: "g1" });
    expect(pickTarget(null, { id: "claude-code", name: "Claude Code", source: "agent" })).toEqual({ id: "claude-code" });
    expect(pickTarget(null, null)).toBeNull();
  });
});

describe("the rows", () => {
  it("marks the pool in force, the pools outside the project, and what each says", () => {
    const rows = buildPoolRows({ pools: POOLS, inForceId: "g1", policy: ONLY_DEFAULT });
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(rows.map((row) => row.id)).toEqual(["default", "g1", "claude-code"]);
    expect(byId.default).toMatchObject({ inForce: false, outsideProject: false, detail: "19 ready · Allowed by project" });
    expect(byId.g1).toMatchObject({ inForce: true, outsideProject: true, detail: "1 ready · Outside project" });
    expect(byId["claude-code"]).toMatchObject({ outsideProject: true, detail: "5 ready · Outside project" });
  });

  it("says nothing about a project when the chat has none", () => {
    const rows = buildPoolRows({ pools: POOLS, inForceId: null, policy: null });
    expect(rows.map((row) => row.detail)).toEqual(["19 ready", "1 ready", "5 ready"]);
  });

  it("does not offer a pool with Chat switched off", () => {
    const off = pool("tts", "Voice only", { disabledKinds: { chat: true } });
    expect(buildPoolRows({ pools: [...POOLS, off], policy: ONLY_DEFAULT }).map((row) => row.id)).toEqual([
      "default",
      "g1",
      "claude-code",
    ]);
  });

  it("lists a Chat-off pool only while the setting holds it or runs on it, with the reason", () => {
    const off = pool("tts", "Voice only", { disabledKinds: { chat: true } });
    const held = buildPoolRows({ pools: [...POOLS, off], policy: ONLY_DEFAULT, keepIds: ["tts"] });
    expect(held.find((row) => row.id === "tts")).toMatchObject({ chatOff: true, detail: "Chat is off in this pool" });
    expect(held.map((row) => row.id)).toEqual(["default", "g1", "claude-code", "tts"]);
    expect(buildPoolRows({ pools: [...POOLS, off], keepIds: [null, undefined] }).map((row) => row.id)).not.toContain("tts");
  });

  it("leaves out a pool that doesn't allow the chat's harness, unless the chat is on it, and says why", () => {
    const codexOnly = pool("codex-only", "Codex only", {
      allowedHarnessesPolicy: { mode: "restricted", harnesses: ["codex"] },
    });
    const damaged = pool("damaged", "Damaged", { allowedHarnessesPolicy: { mode: "invalid", reason: "Can't be read." } });
    const any = pool("any", "Any", { allowedHarnessesPolicy: { mode: "all-compatible" } });
    const pools = [DEFAULT, codexOnly, damaged, any];
    const ids = (harness: string | null, keepIds?: string[]) =>
      buildPoolRows({ pools, policy: ONLY_DEFAULT, harness, keepIds }).map((row) => row.id);
    expect(ids("claude")).toEqual(["default", "any"]);
    expect(ids("codex")).toEqual(["default", "codex-only", "any"]);
    expect(ids(null)).toEqual(["default", "codex-only", "damaged", "any"]);
    expect(ids("claude", ["codex-only"])).toEqual(["default", "codex-only", "any"]);
    const held = buildPoolRows({ pools, policy: ONLY_DEFAULT, harness: "claude", keepIds: ["codex-only"] });
    expect(held.find((row) => row.id === "codex-only")?.detail).toBe("Doesn't allow Claude Code");
    expect(poolHarnessRefusal(damaged, "claude")).toBe("Can't be read.");
    expect(poolHarnessRefusal(DEFAULT, "claude")).toBeNull();
  });

  it("flags an empty pool", () => {
    const [row] = buildPoolRows({ pools: [pool("e", "Empty", { accountCount: 0, readyCount: 0 })] });
    expect(row).toMatchObject({ empty: true, detail: "No accounts yet" });
  });
});

describe("a pool picked before the first message", () => {
  const before = {
    activePool: active(),
    sessionPool: null,
    projectPoolPolicy: ONLY_DEFAULT,
  };

  it("reads as the chat's own pool, with what the chat followed before as what clearing it falls back to", () => {
    const ctx = withPoolDraft(before, { poolId: "g1", coversChildren: true }, POOLS);
    expect(ctx.activePool).toMatchObject({
      id: "g1",
      name: "G1",
      source: "session_explicit",
      exists: true,
      payerSummary: "G1 (g1)",
      inheritedFallback: { id: "default", name: "Default Pool", source: "default" },
    });
    expect(ctx.sessionPool).toEqual({ poolId: "g1", assignedBy: "operator", coversChildren: true });
    expect(ctx.projectPoolPolicy).toBe(ONLY_DEFAULT);
  });

  it("is no change without a draft, and keeps an earlier fallback when the draft replaces another", () => {
    expect(withPoolDraft(before, null, POOLS)).toBe(before);
    const chosen = withPoolDraft(before, { poolId: "g1", coversChildren: true }, POOLS);
    const again = withPoolDraft(chosen, { poolId: "claude-code", coversChildren: false }, POOLS);
    expect(again.activePool?.inheritedFallback?.id).toBe("default");
    expect(again.sessionPool?.coversChildren).toBe(false);
  });

  it.each([
    ["fenced on the Default Pool", { storeUnavailableFenced: true as const }],
    ["the unreadable id", { id: "__unreadable__", name: "Account pools", exists: false }],
  ])("stays unreadable when the settings couldn't be read (%s), though the pool is in the list", (_name, unread) => {
    const ctx = withPoolDraft(
      { ...before, activePool: { ...active(), ...unread } },
      { poolId: "g1", coversChildren: true },
      POOLS,
    );
    expect(isActivePoolUnreadable(ctx.activePool)).toBe(true);
    expect(ctx.activePool?.exists).toBe(false);
    expect(chipPresentation(ctx.activePool)).toMatchObject({ tag: "Unavailable" });
    expect(isActivePoolUnreadable(withPoolDraft(before, { poolId: "g1", coversChildren: true }, POOLS).activePool)).toBe(false);
  });
});

describe("reading the runtime's pool facts", () => {
  it("reads routing.test's pool context as written", () => {
    const ctx = parsePoolContext({
      route: { poolId: "g1" },
      activePool: {
        id: "g1",
        name: "G1",
        source: "session_explicit",
        exists: true,
        payerSummary: "G1 (g1)",
        inheritedFallback: { id: "default", name: "Default Pool", source: "default" },
      },
      sessionPool: { poolId: "g1", assignedBy: "operator", coversChildren: false },
      projectPoolPolicy: {
        projectId: "p1",
        projectName: "Example Org",
        defaultPoolId: null,
        allowedPools: ["default"],
        effectiveAllowedPools: ["default"],
      },
    });
    expect(ctx.activePool?.inheritedFallback).toEqual({ id: "default", name: "Default Pool", source: "default" });
    expect(ctx.sessionPool).toEqual({ poolId: "g1", assignedBy: "operator", coversChildren: false });
    expect(ctx.projectPoolPolicy?.effectiveAllowedPools).toEqual(["default"]);
  });

  it("reads a runtime without the facts as nothing, and refuses a source it does not know", () => {
    expect(parsePoolContext(undefined)).toBe(NO_POOL_CONTEXT);
    expect(parsePoolContext({ route: {} })).toEqual(NO_POOL_CONTEXT);
    expect(parsePoolContext({ activePool: { id: "g1", name: "G1", source: "elsewhere", exists: true } }).activePool).toBeNull();
  });

  it("keeps a chat on only when its row says off", () => {
    expect(parsePoolContext({ sessionPool: { poolId: "g1" } }).sessionPool?.coversChildren).toBe(true);
    expect(parsePoolContext({ sessionPool: { poolId: "g1", coversChildren: false } }).sessionPool?.coversChildren).toBe(false);
  });

  it("reads pools.list's payer line, and none from a runtime that sends none", () => {
    expect(parseAccountPool({ id: "g1", name: "G1", accountOrder: [], payerSummary: " G1 (g1) " })?.payerSummary).toBe("G1 (g1)");
    expect(parseAccountPool({ id: "g1", name: "G1", accountOrder: [] })?.payerSummary).toBeUndefined();
    expect(createFallbackDefaultPool().payerSummary).toBeUndefined();
  });
});
