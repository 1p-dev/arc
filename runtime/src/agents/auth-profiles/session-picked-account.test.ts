import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { AuthProfileStore } from "./types.js";

const rows = vi.hoisted(() => ({ parent: undefined as SessionEntry | undefined }));
const signIn = { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: 4_102_444_800_000 }; // secret-scan-ok: inert fixture
/** One account used only when picked, and one that is on for chat. */
const STORE = {
  version: 1,
  profiles: { "anthropic:kept": signIn, "anthropic:on": signIn },
  accountPlace: { "anthropic:kept": "not_routable", "anthropic:on": "routable" },
} as unknown as AuthProfileStore;

vi.mock("../../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions.js")>()),
  getSessionEntry: () => rows.parent,
}));
vi.mock("./store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.js")>()),
  ensureAuthProfileStore: () => STORE,
}));

const { sessionPickedAccountId } = await import("./session-picked-account.js");

const row = (over: Partial<SessionEntry> = {}): SessionEntry => ({ sessionId: "s", updatedAt: 1, ...over });
const picked = (profileId: string, over: Partial<SessionEntry> = {}) =>
  row({
    providerOverride: "anthropic",
    modelOverride: "claude-opus-5-5",
    authProfileOverride: profileId,
    authProfileOverrideSource: "user",
    ...over,
  });
const pickOf = (entry: SessionEntry, sessionKey = "agent:main:main", lastTurnPick?: string) =>
  sessionPickedAccountId({
    entry,
    sessionKey,
    storePath: "/tmp/sessions.json",
    agentDir: "/tmp/agent",
    turn: {},
    ...(lastTurnPick ? { lastTurnPick } : {}),
  });
const THREAD = "agent:main:main:thread:7";

describe("the account a person picked for a chat", () => {
  beforeEach(() => {
    rows.parent = undefined;
  });

  it("is the one a person picked, also one used only when picked", () => {
    expect(pickOf(picked("anthropic:kept"))).toBe("anthropic:kept");
  });

  it("is none for one an agent named that only a person may pick, in the chat and in its thread", () => {
    const byAgent = picked("anthropic:kept", { modelInitiatedBy: "agent" });
    expect(pickOf(byAgent)).toBeUndefined();
    rows.parent = byAgent;
    expect(pickOf(row(), THREAD)).toBeUndefined();
  });

  it("is one an agent named when the account is on for chat", () => {
    expect(pickOf(picked("anthropic:on", { modelInitiatedBy: "agent" }))).toBe("anthropic:on");
  });

  it("is the parent's in a thread with no model of its own, only beside a model", () => {
    rows.parent = picked("anthropic:kept");
    expect(pickOf(row(), THREAD)).toBe("anthropic:kept");
    expect(pickOf(row({ modelOverride: "claude-opus-5-5" }), THREAD)).toBeUndefined();
    rows.parent = row({ authProfileOverride: "anthropic:kept", authProfileOverrideSource: "user" });
    expect(pickOf(row(), THREAD)).toBeUndefined();
  });

  it("is the last turn's where neither the chat nor a parent shows one", () => {
    expect(pickOf(row(), "agent:main:main", "anthropic:on")).toBe("anthropic:on");
    expect(pickOf(row())).toBeUndefined();
  });
});
