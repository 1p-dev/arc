import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-events.js";
import { setSubagentsConfigOverride } from "./player-one-tools.subagents.test-harness.js";
import { resetSubagentRegistryForTests } from "./subagent-registry.js";
import { createSubagentsTool } from "./tools/subagents-tool.js";

/**
 * The tree tool's new reach (arc): `below` and `above` on `list`, and a
 * session's own status line. Without them the list is the run list it always
 * was; a sandboxed session and a turn another instance started keep the view
 * they had.
 */

const entries = new Map<string, SessionEntry>();

vi.mock("../config/sessions/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions/store.js")>();
  return {
    ...actual,
    getManySessionEntries: (_storePath: string, keys: readonly string[]) =>
      new Map(keys.flatMap((key) => (entries.has(key) ? [[key, entries.get(key)!] as const] : []))),
  };
});

const statusWrites: Array<{ sessionKey: string; statusLine: string | undefined }> = [];

vi.mock("./session-status-line.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-status-line.js")>();
  return {
    ...actual,
    writeSessionStatusLine: async (params: { sessionKey: string; statusLine: string | undefined }) => {
      statusWrites.push({ sessionKey: params.sessionKey, statusLine: params.statusLine });
      return true;
    },
  };
});

const MAIN = "agent:main:main";
const MANAGER = "agent:main:subagent:manager";
const WORKER = "agent:main:subagent:worker";
const HOSTED = "agent:main:a2a:0123456789abcdef";
const OTHER_ROOT = "agent:main:dashboard:other";
const OUTSIDER = "agent:main:subagent:outsider";
const SIBLING = "agent:main:subagent:sibling";
const NEPHEW = "agent:main:subagent:nephew";
/** What an embedded run says about itself: not sandboxed, and which run it is. */
const OWN_RUN = { sandboxed: false, runId: "run-own" } as const;

let directory = "";

beforeEach(() => {
  entries.clear();
  statusWrites.length = 0;
  resetSubagentRegistryForTests({ persist: false });
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-subagents-tree-"));
  const storePath = path.join(directory, "sessions.json");
  // The stored links the ancestry check reads; the catalogue rows below are
  // what the listing reads. OUTSIDER's link puts it in another tree.
  const links: Record<string, object> = {
    [MAIN]: {},
    [MANAGER]: { spawnedBy: MAIN },
    [WORKER]: { spawnedBy: MANAGER },
    [OTHER_ROOT]: {},
    [OUTSIDER]: { spawnedBy: OTHER_ROOT },
    [SIBLING]: { spawnedBy: MAIN },
    [NEPHEW]: { spawnedBy: SIBLING },
  };
  const rows = Object.fromEntries(
    Object.entries(links).map(([key, fields]) => [key, { sessionId: `sid-${key}`, updatedAt: 1, ...fields }]),
  );
  fs.writeFileSync(storePath, JSON.stringify(rows), "utf-8");
  setSubagentsConfigOverride({ session: { mainKey: "main", scope: "per-sender", store: storePath } });
  setChatCatalogDbPathForTests(path.join(directory, "1p.db"));
  seed(MAIN, null, 0);
  seed(MANAGER, MAIN, 1);
  seed(WORKER, MANAGER, 2);
  entries.set(MANAGER, {
    sessionId: "sid-manager",
    updatedAt: 1,
    label: "manager",
    description: "Run the auth work.",
    statusLine: "waiting on the worker",
  } as SessionEntry);
  entries.set(WORKER, { sessionId: "sid-worker", updatedAt: 1, label: "worker", status: "done" } as SessionEntry);
});

afterEach(() => {
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  resetSubagentRegistryForTests({ persist: false });
  fs.rmSync(directory, { recursive: true, force: true });
});

function seed(key: string, leadKey: string | null, depth: number): void {
  const stamp = "2026-11-10T00:00:00.000Z";
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, title, leadKey, rootKey, depth, messageCount,
          lastTextAt, createdAt, updatedAt, deletedAt)
       VALUES (?, ?, 'main', NULL, ?, ?, ?, 1, ?, ?, ?, NULL)`,
    )
    .run(key, `sid-${key}`, leadKey, MAIN, depth, stamp, stamp, stamp);
}

type ToolResult = Awaited<ReturnType<ReturnType<typeof createSubagentsTool>["execute"]>>;

function textOf(result: ToolResult): string {
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

describe("subagents list without below or above", () => {
  it("is the run list it always was, with nothing added", async () => {
    const result = await createSubagentsTool({ agentSessionKey: MAIN }).execute("call-list", { action: "list" });
    expect(Object.keys(result.details as object).toSorted()).toEqual(
      [
        "action",
        "active",
        "callerIsSubagent",
        "callerSessionKey",
        "recent",
        "requesterSessionKey",
        "status",
        "text",
        "total",
      ].toSorted(),
    );
    expect(textOf(result)).toBe(JSON.stringify(result.details, null, 2));
  });
});

describe("subagents list below and above", () => {
  it("below shows the tree under this session with kind, state, what each is for and what it says it is doing", async () => {
    const result = await createSubagentsTool({ agentSessionKey: MAIN, ...OWN_RUN }).execute("call-below", {
      action: "list",
      below: 2,
    });
    expect(textOf(result)).toBe(
      [
        "below (2 levels):",
        `- manager [subagent, idle] ${MANAGER} - Run the auth work. (now: waiting on the worker)`,
        `  - worker [subagent, done] ${WORKER}`,
      ].join("\n"),
    );
    expect(result.details).toMatchObject({
      status: "ok",
      action: "list",
      sessionKey: MAIN,
      below: { levels: 2, truncated: false },
    });
  });

  it("below draws each session under its own parent, not under the last one of the level above", async () => {
    seed(SIBLING, MAIN, 1);
    seed(NEPHEW, SIBLING, 2);

    const result = await createSubagentsTool({ agentSessionKey: MAIN, ...OWN_RUN }).execute("call-two-branches", {
      action: "list",
      below: 2,
    });

    expect(textOf(result).split("\n")).toEqual([
      "below (2 levels):",
      `- manager [subagent, idle] ${MANAGER} - Run the auth work. (now: waiting on the worker)`,
      `  - worker [subagent, done] ${WORKER}`,
      `- [subagent, idle] ${SIBLING}`,
      `  - [subagent, idle] ${NEPHEW}`,
    ]);
  });

  it("below shows no session the stored links do not put below, whatever a stale catalogue row says", async () => {
    seed(OUTSIDER, MANAGER, 2);
    entries.set(OUTSIDER, {
      sessionId: "sid-outsider",
      updatedAt: 1,
      label: "outsider",
      description: "Another tree's work.",
      statusLine: "reading the other tree's files",
    } as SessionEntry);

    const result = await createSubagentsTool({ agentSessionKey: MAIN, ...OWN_RUN }).execute("call-stale", {
      action: "list",
      below: 3,
    });

    expect(textOf(result)).not.toContain(OUTSIDER);
    expect(textOf(result)).not.toContain("Another tree's work.");
    expect(textOf(result)).toContain(WORKER);
  });

  it("above shows the sessions over this one, nearest first", async () => {
    const result = await createSubagentsTool({ agentSessionKey: WORKER, ...OWN_RUN }).execute("call-above", {
      action: "list",
      above: 2,
    });
    expect(textOf(result)).toBe(
      [
        "above (2 levels, nearest first):",
        `1. manager [subagent, idle] ${MANAGER} - Run the auth work. (now: waiting on the worker)`,
        `2. [chat, idle] ${MAIN}`,
      ].join("\n"),
    );
  });
});

describe("subagents list beside", () => {
  it("the beside view shows siblings and not others: not itself, not its own sessions, not a stale row", async () => {
    seed(SIBLING, MAIN, 1);
    seed(NEPHEW, SIBLING, 2);
    seed(OUTSIDER, MAIN, 1);
    entries.set(SIBLING, {
      sessionId: "sid-sibling",
      updatedAt: 1,
      label: "docs-lead",
      description: "Write the docs.",
      statusLine: "drafting the guide",
      arcTeam: "team-arc",
      role: "manager",
      arcTeamsLed: ["team-docs"],
    } as SessionEntry);
    entries.set(OUTSIDER, { sessionId: "sid-outsider", updatedAt: 1, label: "outsider" } as SessionEntry);

    const result = await createSubagentsTool({ agentSessionKey: MANAGER, ...OWN_RUN }).execute("call-beside", {
      action: "list",
      beside: true,
    });

    expect(textOf(result).split("\n")).toEqual([
      `beside (under ${MAIN}):`,
      `- docs-lead [subagent, idle, manager in team-arc, leads team-docs] ${SIBLING} - Write the docs. (now: drafting the guide)`,
    ]);
    expect(result.details).toMatchObject({
      status: "ok",
      beside: {
        managerKey: MAIN,
        truncated: false,
        sessions: [{ key: SIBLING, label: "docs-lead", division: "team-arc", divisionsLed: ["team-docs"] }],
      },
    });
  });

  it("each row and the caller's own line show role and division", async () => {
    entries.set(WORKER, {
      sessionId: "sid-worker",
      updatedAt: 1,
      label: "worker",
      status: "done",
      arcTeam: "team-auth",
      role: "worker",
    } as SessionEntry);
    const result = await createSubagentsTool({ agentSessionKey: MANAGER, ...OWN_RUN }).execute("call-self", {
      action: "list",
      below: 1,
    });

    expect(textOf(result)).toContain(`- worker [subagent, done, worker in team-auth] ${WORKER}`);
    expect(result.details).toMatchObject({ self: { sessionKey: MANAGER, divisionsLed: [] } });
  });
});

describe("a session that keeps the narrow view", () => {
  it.each([
    ["more than one level below", { below: 2 }],
    ["anything above", { above: 1 }],
    ["beside it", { beside: true }],
  ])("a sandboxed session may not look %s", async (_name, extra) => {
    const result = await createSubagentsTool({ agentSessionKey: MAIN, sandboxed: true, runId: OWN_RUN.runId }).execute(
      "call-sandboxed",
      {
        action: "list",
        ...extra,
      },
    );
    expect(result.details).toMatchObject({ status: "forbidden", action: "list", maxBelow: 1 });
  });

  it("a sandboxed session still sees its own children with below=1", async () => {
    const result = await createSubagentsTool({ agentSessionKey: MAIN, sandboxed: true, runId: OWN_RUN.runId }).execute(
      "call-one",
      {
        action: "list",
        below: 1,
      },
    );
    expect(result.details).toMatchObject({ status: "ok", below: { levels: 1 } });
  });

  it("a turn a remote peer started may not look deeper, unless it is the operator's own harness", async () => {
    registerAgentRunContext("run-peer", { sessionKey: MAIN, inputProvenance: { kind: "remote_peer" } });
    try {
      const peer = await createSubagentsTool({ agentSessionKey: MAIN, sandboxed: false, runId: "run-peer" }).execute(
        "call-peer",
        {
          action: "list",
          below: 2,
        },
      );
      expect(peer.details).toMatchObject({ status: "forbidden" });

      const owner = await createSubagentsTool({
        agentSessionKey: MAIN,
        sandboxed: false,
        runId: "run-peer",
        senderIsOwner: true,
      }).execute("call-owner", { action: "list", below: 2 });
      expect(owner.details).toMatchObject({ status: "ok" });
    } finally {
      clearAgentRunContext("run-peer");
    }
  });

  it("a chat another instance opened may not look deeper", async () => {
    const result = await createSubagentsTool({ agentSessionKey: HOSTED, ...OWN_RUN }).execute("call-hosted", {
      action: "list",
      below: 2,
    });
    expect(result.details).toMatchObject({ status: "forbidden" });
  });
});

describe("subagents action=status", () => {
  it("writes the caller's own line, whatever target it names", async () => {
    const result = await createSubagentsTool({ agentSessionKey: WORKER }).execute("call-status", {
      action: "status",
      target: MANAGER,
      message: "running the auth tests",
    });
    expect(statusWrites).toEqual([{ sessionKey: WORKER, statusLine: "running the auth tests" }]);
    expect(result.details).toEqual({
      status: "ok",
      action: "status",
      sessionKey: WORKER,
      statusLine: "running the auth tests",
    });
  });

  it("an empty message clears the line", async () => {
    const result = await createSubagentsTool({ agentSessionKey: WORKER }).execute("call-clear", {
      action: "status",
      message: "",
    });
    expect(statusWrites).toEqual([{ sessionKey: WORKER, statusLine: undefined }]);
    expect(result.details).toMatchObject({ status: "ok", cleared: true });
  });

  it("a status with no message writes nothing", async () => {
    const result = await createSubagentsTool({ agentSessionKey: WORKER }).execute("call-none", { action: "status" });
    expect(statusWrites).toEqual([]);
    expect(result.details).toMatchObject({ status: "error", action: "status" });
  });
});
