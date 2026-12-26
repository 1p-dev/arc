/**
 * Which saved program session a command-line run resumes (`cliSessionToResume`, `agents/cli-owner-turn.ts`): where a
 * chat resumes only sessions this runtime started itself (`chatResumesOnlyMarkedSessions`), an unmarked one starts
 * fresh and the owner is told once per chat; a heartbeat in its own session always starts fresh.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { CliSessionResumeDeps } from "./cli-owner-turn.js";

const hoisted = vi.hoisted(() => ({
  notifyOperator: vi.fn(async (_params: { message: string }) => undefined),
  titles: new Map<string, string>(),
}));

vi.mock("../channels/operator/registry.js", () => ({ notifyOperator: hoisted.notifyOperator }));
vi.mock("./agent-name.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-name.js")>()),
  resolveAgentName: (_cfg: unknown, agentId: string) => (agentId === "main" ? "Ada" : agentId),
}));
vi.mock("../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: (sessionKey: string) => ({
    entry: hoisted.titles.has(sessionKey) ? { title: hoisted.titles.get(sessionKey) } : undefined,
  }),
}));

const { chatResumesOnlyMarkedSessions, cliFreshStartNotice, cliSessionToResume, resetCliTurnNoticesForTest } =
  await import("./cli-owner-turn.js");
const { markCliOwnerRun, resetCliOwnerRunsForTest } = await import("./cli-owner-runs.js");

const GROUP = "agent:main:telegram:group:-1001";
const MAIN = "agent:main:main";
const SHARED_ROW = "agent:main:dashboard:shared-row";
const FILES = "agent:main:dashboard:files";

/** The stores as a test states them; the config is the install's when no cfg is passed. */
function deps(
  options: { config?: PlayerOneConfig; sharedRows?: string[]; filesShares?: string[] } = {},
): CliSessionResumeDeps {
  return {
    filesSharesOf: (sessionKey) =>
      options.filesShares?.includes(sessionKey) ? [{ kind: "files", status: "active" }] : [],
    isSharedChat: (sessionKey) => options.sharedRows?.includes(sessionKey) ?? false,
    loadConfig: () => options.config ?? ({} as PlayerOneConfig),
  };
}

const CLOSED: PlayerOneConfig = {} as PlayerOneConfig;
const HOOKS_ON = { hooks: { enabled: true } } as PlayerOneConfig;
const CHAT_COMPLETIONS_ON = {
  gateway: { http: { endpoints: { chatCompletions: { enabled: true } } } },
} as PlayerOneConfig;
const RESPONSES_ON = { gateway: { http: { endpoints: { responses: { enabled: true } } } } } as PlayerOneConfig;

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  hoisted.notifyOperator.mockClear();
  hoisted.titles.clear();
  resetCliTurnNoticesForTest();
  resetCliOwnerRunsForTest();
});

afterEach(() => {
  resetCliOwnerRunsForTest();
});

describe("chatResumesOnlyMarkedSessions", () => {
  it("says yes for a group chat by its key", () => {
    expect(chatResumesOnlyMarkedSessions(GROUP, CLOSED, deps())).toBe(true);
  });

  it("says yes for a chat whose row is a shared chat", () => {
    expect(chatResumesOnlyMarkedSessions(SHARED_ROW, CLOSED, deps({ sharedRows: [SHARED_ROW] }))).toBe(true);
  });

  it("says yes for a chat with a files share", () => {
    expect(chatResumesOnlyMarkedSessions(FILES, CLOSED, deps({ filesShares: [FILES] }))).toBe(true);
  });

  it.each([
    ["webhooks on", HOOKS_ON],
    ["the chat completions endpoint on", CHAT_COMPLETIONS_ON],
    ["the responses endpoint on", RESPONSES_ON],
  ])("says yes for an ordinary chat on an install with %s", (_, cfg) => {
    expect(chatResumesOnlyMarkedSessions(MAIN, cfg, deps())).toBe(true);
  });

  it("reads the install's config when none is passed", () => {
    expect(chatResumesOnlyMarkedSessions(MAIN, undefined, deps({ config: HOOKS_ON }))).toBe(true);
    expect(chatResumesOnlyMarkedSessions(MAIN, undefined, deps({ config: CLOSED }))).toBe(false);
  });

  it("says no for an ordinary chat on an install that takes no messages from outside", () => {
    expect(chatResumesOnlyMarkedSessions(MAIN, CLOSED, deps())).toBe(false);
    expect(
      chatResumesOnlyMarkedSessions(
        MAIN,
        { hooks: { enabled: false }, gateway: { http: { endpoints: { responses: { enabled: false } } } } } as never,
        deps(),
      ),
    ).toBe(false);
  });

  it.each([
    [
      "the shares",
      {
        ...deps(),
        filesSharesOf: () => {
          throw new Error("store unreadable");
        },
      },
    ],
    [
      "the chat's row",
      {
        ...deps(),
        isSharedChat: () => {
          throw new Error("store unreadable");
        },
      },
    ],
    [
      "the config",
      {
        ...deps(),
        loadConfig: () => {
          throw new Error("config unreadable");
        },
      },
    ],
  ])("says yes when %s cannot be read", (_, throwing) => {
    expect(chatResumesOnlyMarkedSessions(MAIN, undefined, throwing)).toBe(true);
  });
});

describe("cliSessionToResume", () => {
  const resume = (params: {
    sessionKey?: string;
    marked?: boolean;
    cfg?: PlayerOneConfig;
    deps?: CliSessionResumeDeps;
    runId?: string;
    cliSessionId?: string | undefined;
  }) =>
    cliSessionToResume({
      cliSessionId: "cliSessionId" in params ? params.cliSessionId : "thread-123",
      marked: params.marked ?? false,
      sessionKey: params.sessionKey ?? MAIN,
      runId: params.runId ?? "run-1",
      agentId: "main",
      cfg: params.cfg ?? CLOSED,
      deps: params.deps ?? deps(),
    });

  it("resumes a marked session, wherever the chat is", async () => {
    expect(resume({ marked: true, sessionKey: GROUP })).toBe("thread-123");
    expect(resume({ marked: true, sessionKey: FILES, deps: deps({ filesShares: [FILES] }) })).toBe("thread-123");
    expect(resume({ marked: true, cfg: HOOKS_ON })).toBe("thread-123");
    await flush();
    expect(hoisted.notifyOperator).not.toHaveBeenCalled();
  });

  it("resumes an unmarked session in an ordinary chat on a closed install", async () => {
    expect(resume({ marked: false })).toBe("thread-123");
    await flush();
    expect(hoisted.notifyOperator).not.toHaveBeenCalled();
  });

  it.each([
    ["a group", { sessionKey: GROUP }],
    ["a chat with a files share", { sessionKey: FILES, deps: deps({ filesShares: [FILES] }) }],
    ["an ordinary chat on an install with webhooks on", { cfg: HOOKS_ON }],
    ["an ordinary chat on an install with the responses endpoint on", { cfg: RESPONSES_ON }],
  ])("starts an unmarked session fresh in %s, and tells the owner once", async (_, options) => {
    expect(resume({ marked: false, ...options })).toBeUndefined();
    await vi.waitFor(() => expect(hoisted.notifyOperator).toHaveBeenCalledTimes(1));
    expect(hoisted.notifyOperator.mock.calls[0]?.[0]).toMatchObject({
      source: { kind: "agent", agentId: "system" },
      urgency: "normal",
    });
  });

  it("tells the owner in the fresh-start notice's words, naming the agent and the chat by its title", async () => {
    hoisted.titles.set(GROUP, "Family");
    expect(resume({ marked: false, sessionKey: GROUP })).toBeUndefined();
    await vi.waitFor(() => expect(hoisted.notifyOperator).toHaveBeenCalledTimes(1));
    const message = hoisted.notifyOperator.mock.calls[0]?.[0]?.message ?? "";
    expect(message).toBe(cliFreshStartNotice({ agentName: "Ada", chatTitle: "Family" }));
    expect(message).toContain("Ada");
    expect(message).toContain('in the chat "Family"');
    expect(message).toContain("Your files, your settings and the chat itself are unchanged.");
    expect(message).not.toContain(GROUP);
    expect(message).not.toContain("agent:main:");
    expect(message).not.toContain("thread-123");
  });

  it("leaves the chat unnamed in the notice when it has no title", async () => {
    resume({ marked: false, sessionKey: GROUP });
    await vi.waitFor(() => expect(hoisted.notifyOperator).toHaveBeenCalledTimes(1));
    const message = hoisted.notifyOperator.mock.calls[0]?.[0]?.message ?? "";
    expect(message).toBe(cliFreshStartNotice({ agentName: "Ada" }));
    expect(message).not.toContain("in the chat");
    expect(message).not.toContain("agent:main:");
  });

  it("tells the owner once per chat, however many unmarked runs follow", async () => {
    expect(resume({ marked: false, sessionKey: GROUP, runId: "run-1" })).toBeUndefined();
    await vi.waitFor(() => expect(hoisted.notifyOperator).toHaveBeenCalledTimes(1));
    expect(resume({ marked: false, sessionKey: GROUP, runId: "run-2" })).toBeUndefined();
    expect(resume({ marked: false, sessionKey: GROUP, runId: "run-3", cliSessionId: "thread-456" })).toBeUndefined();
    await flush();
    expect(hoisted.notifyOperator).toHaveBeenCalledTimes(1);

    // Another chat is told on its own.
    const other = "agent:main:telegram:group:-1002";
    expect(resume({ marked: false, sessionKey: other })).toBeUndefined();
    await vi.waitFor(() => expect(hoisted.notifyOperator).toHaveBeenCalledTimes(2));
  });

  it("tells the owner again after the notices are reset", async () => {
    resume({ marked: false, sessionKey: GROUP });
    await vi.waitFor(() => expect(hoisted.notifyOperator).toHaveBeenCalledTimes(1));
    resetCliTurnNoticesForTest();
    resume({ marked: false, sessionKey: GROUP });
    await vi.waitFor(() => expect(hoisted.notifyOperator).toHaveBeenCalledTimes(2));
  });

  it("never resumes for a heartbeat in its own session, marked or not, and tells nobody", async () => {
    const release = markCliOwnerRun("heartbeat-run", { kind: "isolated-heartbeat", forSessionKey: MAIN });
    try {
      expect(resume({ runId: "heartbeat-run", sessionKey: "agent:main:main:sentry", marked: true })).toBeUndefined();
      expect(resume({ runId: "heartbeat-run", sessionKey: "agent:main:main:sentry", marked: false })).toBeUndefined();
      expect(resume({ runId: "heartbeat-run", sessionKey: GROUP, marked: false })).toBeUndefined();
    } finally {
      release();
    }
    await flush();
    expect(hoisted.notifyOperator).not.toHaveBeenCalled();
  });

  it("resumes for a run another door marked, by the chat's own rule", () => {
    const release = markCliOwnerRun("local-run", { kind: "local-command" });
    try {
      expect(resume({ runId: "local-run", marked: false })).toBe("thread-123");
    } finally {
      release();
    }
  });

  it("has nothing to resume without an id", async () => {
    expect(resume({ cliSessionId: undefined, marked: true })).toBeUndefined();
    expect(resume({ cliSessionId: "   ", marked: false, sessionKey: GROUP })).toBeUndefined();
    await flush();
    expect(hoisted.notifyOperator).not.toHaveBeenCalled();
  });

  it("returns the trimmed id", () => {
    expect(resume({ cliSessionId: "  thread-123  ", marked: true })).toBe("thread-123");
  });

  it("starts fresh when the stores cannot be read", async () => {
    const throwing: CliSessionResumeDeps = {
      ...deps(),
      filesSharesOf: () => {
        throw new Error("store unreadable");
      },
    };
    expect(resume({ marked: false, deps: throwing })).toBeUndefined();
    await vi.waitFor(() => expect(hoisted.notifyOperator).toHaveBeenCalledTimes(1));
  });
});
