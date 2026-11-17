import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { closeJournalDb } from "../journal/database.js";
import { callGatewayMock, setSubagentsConfigOverride } from "./player-one-tools.subagents.test-harness.js";

/**
 * Arc's teams on the real path (review of arc teams: twice in one day a change
 * passed hand-built tests and failed for real). The `teammate` tool as the
 * tool set registers it, its argument check, the runtime's start, the session
 * store's own rows and the `journal` tool's stamp, with only the gateway's
 * session create and patch and the message delivery stood in for.
 */

vi.mock("../plugins/runtime/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/runtime/index.js")>();
  return {
    ...actual,
    createPluginRuntime: () => ({
      sessionInput: { deliver: async () => ({ deliveryId: "delivery-1", status: "queued" }) },
    }),
  };
});

const { createPlayerOneTools } = await import("./player-one-tools.js");
const { createJournalTool } = await import("./tools/journal-tool.js");
const { findArcTeamLeadInTree } = await import("../sessions/arc-team-store.js");
const { readSessionTeam, readSessionTeamTree } = await import("../chat-catalog/session-team.js");
const { prepareCheckedToolArguments } = await import("./tools/tool-arguments.js");
const { __testing: teamChatTesting } = await import("./team-chat/runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./team-chat/thread-store.js");

const MAIN = "agent:main:main";
const TOP = "team-top-3f9a1c2e";
const UI = "team-ui-7c41d09e";

let directory = "";
let storePath = "";

/** The catalogue row the gateway projects for a session, which the tree reads. */
function project(key: string, leadKey: string | null, depth: number): void {
  const stamp = new Date().toISOString();
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, title, leadKey, rootKey, depth, messageCount,
          lastTextAt, createdAt, updatedAt, deletedAt)
       VALUES (?, ?, ?, NULL, ?, ?, ?, 1, ?, ?, ?, NULL)`,
    )
    .run(key, `sid-${key}`, key.split(":")[1], leadKey, MAIN, depth, stamp, stamp, stamp);
}

const depthOf = new Map<string, number>([[MAIN, 0]]);

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "arc-teams-real-"));
  setSessionsDbPathForTests(path.join(directory, "sessions.db"));
  storePath = path.join(directory, "agents", "main", "sessions", "sessions.json");
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  setChatCatalogDbPathForTests(path.join(directory, "1p.db"));
  setTeamChatDbPathForTests(path.join(directory, "team-chat.db"));
  setSubagentsConfigOverride({
    agents: { list: [{ id: "main" }, { id: "worker" }] },
    tools: { sessions: { visibility: "all" } },
    session: { mainKey: "main", scope: "per-sender", store: storePath, agentToAgent: { maxPingPongTurns: 7 } },
  } as never);
  teamChatTesting.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));
  depthOf.clear();
  depthOf.set(MAIN, 0);
  await SessionStore.upsert(storePath, MAIN, { sessionId: "main-session", updatedAt: 1 } as SessionEntry);
  project(MAIN, null, 0);
  // The gateway's sessions.create and sessions.patch, writing the store's own rows.
  callGatewayMock.mockImplementation(async (request: { method: string; params?: Record<string, unknown> }) => {
    const params = request.params ?? {};
    const key = typeof params.key === "string" ? params.key : "";
    if (request.method === "sessions.create") {
      const lead = String(params.parentSessionKey);
      await SessionStore.upsert(storePath, key, {
        sessionId: randomUUID(),
        updatedAt: Date.now(),
        label: params.label,
        parentSessionKey: lead,
      } as SessionEntry);
      depthOf.set(key, (depthOf.get(lead) ?? 0) + 1);
      project(key, lead, depthOf.get(key) ?? 1);
    } else if (request.method === "sessions.patch" && typeof params.spawnedBy === "string") {
      await SessionStore.update(storePath, key, async () => ({ spawnedBy: String(params.spawnedBy) }));
    }
    return { ok: true };
  });
});

afterEach(() => {
  callGatewayMock.mockReset();
  teamChatTesting.setAgentProjectScopeResolver();
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeJournalDb();
  fs.rmSync(directory, { recursive: true, force: true });
});

type StartAnswer = { status: string; sessionKey?: string; arcDivision?: string; role?: string; error?: string };

/** `teammate` start as the session `as`, through the registered tool, its own preparation and its argument check. */
async function start(as: string, extra: Record<string, unknown>) {
  const tool = createPlayerOneTools({ agentSessionKey: as, sandboxed: false, runId: `run-${randomUUID()}` }).find(
    (candidate) => candidate.name === "teammate",
  );
  if (!tool) {
    throw new Error("teammate is not in the tool set");
  }
  const sent = { action: "start", agentId: "worker", title: "Work", message: "Do the work.", ...extra };
  const args = prepareCheckedToolArguments(tool, sent) as Record<string, unknown>;
  const result = await tool.execute("call", args);
  return result.details as StartAnswer;
}

const row = (key: string) => SessionStore.get(storePath, key);

describe("arc teams through the registered tools and the session store", () => {
  // The protocol (Frank, 2026-11-17, after test 5): the manager of a division
  // is the session started to lead it, and a session above founds any number.
  it("the top chat founds two divisions, each led by the manager it starts; members join; an id is kept apart", async () => {
    const lead = await start(MAIN, { arcDivision: TOP, role: "manager", label: "arc1-top-lead" });
    expect(lead).toMatchObject({ status: "accepted", arcDivision: TOP, role: "manager" });
    const leadKey = String(lead.sessionKey);
    expect(row(MAIN)?.arcTeamsLed).toBeUndefined();
    // The row keeps the stored name, arcTeam, so an older build reads it.
    expect(row(leadKey)).toMatchObject({ arcTeam: TOP, role: "manager", arcTeamsLed: [TOP] });

    // A second division beside it: test 5's split, refused before.
    const second = await start(MAIN, { arcDivision: UI, label: "arc1-ui-lead" });
    expect(second).toMatchObject({ status: "accepted", arcDivision: UI, role: "manager" });
    const secondKey = String(second.sessionKey);
    expect(row(secondKey)).toMatchObject({ arcTeam: UI, role: "manager", arcTeamsLed: [UI] });
    expect(findArcTeamLeadInTree({ sessionKey: MAIN, team: TOP })).toBe(leadKey);
    expect(findArcTeamLeadInTree({ sessionKey: MAIN, team: UI })).toBe(secondKey);

    // Each manager's starts join the division it leads, as workers.
    const worker = await start(secondKey, {});
    expect(worker).toMatchObject({ status: "accepted", arcDivision: UI, role: "worker" });
    // arcTeam, the old name, still starts into the division: an arc built before divisions keeps working.
    expect(await start(leadKey, { arcTeam: TOP })).toMatchObject({ status: "accepted", arcDivision: TOP });

    // An id the tree already has is refused under any other session.
    expect(await start(leadKey, { arcDivision: UI })).toMatchObject({
      status: "error",
      error: expect.stringContaining(`${UI} is already the id of a division in this tree, led by ${secondKey}`),
    });

    // The journal stamps the worker's entry with its division, from the rows.
    const workerKey = String(worker.sessionKey);
    await createJournalTool({ sessionKey: workerKey }).execute("call-w", {
      action: "write",
      kind: "status",
      scale: "task",
      urgency: "routine",
      status: "active",
      note: "Building the form",
    });
    const read = await createJournalTool({ sessionKey: MAIN }).execute("call-r", { action: "read", division: UI });
    expect(read.details).toMatchObject({
      scope: "tree",
      entries: [{ session: workerKey, role: "worker", divisions: [UI] }],
    });
  });

  // The web UI says who is who from these rows and nothing else: the tree
  // panel reads `session_team.tree`, and the strip's `session_team.get` is
  // what a team-chat card knows its two sessions by.
  it("the team rows the web UI reads carry each session's label, role, team and the team it leads", async () => {
    const lead = await start(MAIN, { arcTeam: TOP, role: "manager", label: "arc1-ui-lead" });
    const leadKey = String(lead.sessionKey);
    const worker = await start(leadKey, { label: "arc1-ui-w1" });
    const workerKey = String(worker.sessionKey);

    const tree = new Map(readSessionTeamTree({ sessionKey: workerKey }).rows.map((entry) => [entry.key, entry]));
    // The top chat founded the division and leads none: its manager does.
    expect(tree.get(MAIN)).not.toHaveProperty("arcTeamsLed");
    expect(tree.get(MAIN)).not.toHaveProperty("sessionRole");
    expect(tree.get(leadKey)).toMatchObject({
      label: "arc1-ui-lead",
      sessionRole: "manager",
      arcTeam: TOP,
      arcTeamsLed: [TOP],
    });
    expect(tree.get(workerKey)).toMatchObject({ label: "arc1-ui-w1", sessionRole: "worker", arcTeam: TOP });
    expect(tree.get(workerKey)).not.toHaveProperty("arcTeamsLed");

    // The slice for the lead's own chat: the chain above it, the chat, its helpers.
    const team = readSessionTeam({ sessionKey: leadKey });
    expect(team.leads).toMatchObject([{ key: MAIN }]);
    expect(team.current).toMatchObject({ sessionRole: "manager", arcTeam: TOP, arcTeamsLed: [TOP] });
    expect(team.helpers.active).toMatchObject([{ key: workerKey, sessionRole: "worker", arcTeam: TOP }]);

    // The operator's go-ahead rides on the main chat's row, for its information panel.
    expect(tree.get(MAIN)).not.toHaveProperty("arcApprovedAt");
    await SessionStore.update(storePath, MAIN, async () => ({ arcApprovedAt: 1_763_100_000_000 }));
    expect(readSessionTeam({ sessionKey: MAIN }).current).toMatchObject({ arcApprovedAt: 1_763_100_000_000 });
  });
});
