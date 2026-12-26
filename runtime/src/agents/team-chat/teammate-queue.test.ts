import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { registerAgentRunContext, resetAgentRunContextForTest } from "../../infra/agent-events.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  buildHarnessSessionRemoteAuthor,
  MCP_HARNESS_CHANNEL,
  MCP_HARNESS_SOURCE_TOOL,
} from "../../sessions/remote-author.js";
import { createSessionInputQueueStore } from "../session-input/store.js";
import { canSeeTargetQueueSummary, runTeammateQueue } from "./teammate-queue.js";
import { closeTeamChatThreadStore, openTeamChatThread, setTeamChatDbPathForTests } from "./thread-store.js";

const MAI = "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96";
const OPS_LEAD = "agent:ops-manager:subagent:a2a-f4b40d95-8b98-4e10-b26d-cc39f65dc59f";
const ARC_LEAD = "agent:arc-manager:subagent:a2a-c43eb3df-9336-42fe-a2a1-3f20d7cf560e";
const ROLLER = "agent:daedalus:subagent:a2a-d92f021b-78d5-4116-b0fe-cba0a6d05934";
const HARNESS_CODER = "agent:agy-pc-d2:acp:cc36245e-1111-4222-8333-444455556666";
const UNRELATED = "agent:other:subagent:a2a-99999999-9999-4999-8999-999999999999";
const HOSTED = "agent:main:a2a:peer-1:chat-1";

const RUN_ORDINARY = "run-ordinary-1";
const RUN_REMOTE_PEER = "run-remote-peer-1";

const SENT_1134 = Date.parse("2026-12-02T10:34:11.520Z");
const SENT_1400 = Date.parse("2026-12-02T13:00:00.000Z");
const NOW_1404 = Date.parse("2026-12-02T13:04:11.520Z");

const cfg = {
  agents: {
    list: [
      { id: "main", default: true },
      { id: "ops-manager" },
      { id: "arc-manager" },
      { id: "daedalus" },
      { id: "agy-pc-d2" },
      { id: "other" },
    ],
  },
} as PlayerOneConfig;

const entries = new Map<string, Record<string, unknown>>([
  [MAI, { sessionId: "s-mai" }],
  [OPS_LEAD, { sessionId: "s-ops", spawnedBy: MAI, reportsTo: MAI }],
  [ARC_LEAD, { sessionId: "s-arc", spawnedBy: MAI, reportsTo: MAI }],
  [ROLLER, { sessionId: "s-roller", spawnedBy: OPS_LEAD, reportsTo: OPS_LEAD, label: "ops-roller" }],
  [HARNESS_CODER, { sessionId: "s-harness", spawnedBy: ROLLER, reportsTo: ROLLER, acp: { agent: "agy-pc-d2" } }],
  [UNRELATED, { sessionId: "s-other", spawnedBy: MAI, reportsTo: MAI }],
]);

const loadSessionEntry = (sessionKey: string) => ({
  cfg,
  store: {},
  entry: entries.get(sessionKey) as never,
  canonicalKey: sessionKey,
  legacyKey: undefined,
  requestedKey: sessionKey,
  storePath: "/tmp/sessions.json",
});

const readLineage = (sessionKey: string) =>
  entries.get(sessionKey) as { spawnedBy?: string; reportsTo?: string } | undefined;

let tmpDir = "";

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-teammate-queue-"));
  setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
  setTeamChatDbPathForTests(path.join(tmpDir, "team-chat.db"));
  resetAgentRunContextForTest();
  registerAgentRunContext(RUN_ORDINARY, {
    inputProvenance: { kind: "inter_session", sourceSessionKey: MAI, origin: "operator" },
  });
  registerAgentRunContext(RUN_REMOTE_PEER, {
    inputProvenance: { kind: "remote_peer", origin: "remote" },
  });

  const store = createSessionInputQueueStore(getPlayerOneDb());
  store.enqueue(
    {
      sessionKey: ROLLER,
      idempotencyKey: "teammate:ops-1134",
      steerMode: "interrupt",
      input: {
        kind: "user",
        text: "OPS SECRET ORDER",
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: OPS_LEAD,
          sourceTool: "teammate",
        },
      },
    },
    { now: SENT_1134, deliveryId: "del-ops" },
  );
  store.enqueue(
    {
      sessionKey: ROLLER,
      idempotencyKey: "teammate:arc-1400",
      steerMode: "interrupt",
      input: {
        kind: "user",
        text: "ARC SECRET ORDER",
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: ARC_LEAD,
          sourceTool: "teammate",
          origin: "operator",
        },
      },
    },
    { now: SENT_1400, deliveryId: "del-arc" },
  );
  openTeamChatThread({
    requesterAgentId: "arc-manager",
    requesterSessionKey: ARC_LEAD,
    targetAgentId: "daedalus",
    targetSessionKey: ROLLER,
    createdBy: ARC_LEAD,
  });
});

afterEach(() => {
  resetAgentRunContextForTest();
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("teammate action=queue authorization and scoping", () => {
  it("shows full queue metadata (count, age, origins, all items, no text) to the target's lead and grandparent", async () => {
    const directLead = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: OPS_LEAD, sandboxed: false, runId: RUN_ORDINARY, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(directLead).toMatchObject({
      status: "ok",
      action: "queue",
      viewerRole: "lead",
      sessionKey: ROLLER,
      count: 2,
      waitingCount: 2,
      oldestAge: "2 h 30 min",
      oldestSentAt: "2026-12-02T10:34:11.520Z",
      origins: { agent: 2 },
    });
    expect("items" in directLead && directLead.items).toHaveLength(2);
    expect(JSON.stringify(directLead)).not.toContain("SECRET ORDER");

    const grandparent = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: MAI, sandboxed: false, runId: RUN_ORDINARY, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(grandparent).toMatchObject({ status: "ok", viewerRole: "lead", count: 2 });
  });

  it("shows aggregate count/age/origins plus only its own items to a non-lead sender, even past the 50-row window", async () => {
    const result = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: ARC_LEAD, sandboxed: false, runId: RUN_ORDINARY, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(result).toMatchObject({
      status: "ok",
      action: "queue",
      viewerRole: "sender",
      sessionKey: ROLLER,
      count: 2,
      waitingCount: 2,
      otherCount: 1,
      oldestAge: "2 h 30 min",
      origins: { agent: 2 },
    });
    expect("items" in result && result.items).toHaveLength(1);
    expect("items" in result && result.items[0]).toMatchObject({
      deliveryId: "del-arc",
      origin: "agent",
      fromSessionKey: ARC_LEAD,
    });
    expect(JSON.stringify(result)).not.toContain(OPS_LEAD);
    expect(JSON.stringify(result)).not.toContain("SECRET ORDER");

    // Push 55 more rows from OPS_LEAD before a second ARC_LEAD row -> ARC_LEAD must still see both of its own rows.
    const store = createSessionInputQueueStore(getPlayerOneDb());
    for (let i = 0; i < 55; i += 1) {
      store.enqueue(
        {
          sessionKey: ROLLER,
          idempotencyKey: `teammate:ops-extra-${i}`,
          steerMode: "interrupt",
          input: {
            kind: "user",
            text: `EXTRA OPS SECRET ${i}`,
            inputProvenance: { kind: "inter_session", sourceSessionKey: OPS_LEAD, sourceTool: "teammate" },
          },
        },
        { now: SENT_1134 + (i + 1) * 1_000, deliveryId: `del-ops-extra-${i}` },
      );
    }
    store.enqueue(
      {
        sessionKey: ROLLER,
        idempotencyKey: "teammate:arc-late",
        steerMode: "interrupt",
        input: {
          kind: "user",
          text: "ARC LATE SECRET",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: ARC_LEAD,
            sourceTool: "teammate",
            origin: "operator",
          },
        },
      },
      { now: SENT_1400 + 5_000, deliveryId: "del-arc-late" },
    );

    const deepBacklog = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: ARC_LEAD, sandboxed: false, runId: RUN_ORDINARY, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(deepBacklog).toMatchObject({
      status: "ok",
      viewerRole: "sender",
      count: 58,
      otherCount: 56,
      truncated: false,
    });
    expect("items" in deepBacklog && deepBacklog.items.map((item) => item.deliveryId)).toEqual([
      "del-arc",
      "del-arc-late",
    ]);
    expect("text" in deepBacklog && deepBacklog.text).toContain("(2 from you, 56 other)");
    expect(JSON.stringify(deepBacklog)).not.toContain(OPS_LEAD);
    expect(JSON.stringify(deepBacklog)).not.toContain("SECRET");
  });

  it("enforces resolveSubagentReach: remote_peer turn and missing runId clamp to direct children only (no grandchild, no sender)", async () => {
    // remote_peer turn on MAI inspecting grandchild ROLLER -> forbidden
    const remoteGrandchild = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: MAI, sandboxed: false, runId: RUN_REMOTE_PEER, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(remoteGrandchild).toMatchObject({ status: "forbidden" });

    // remote_peer turn on OPS_LEAD inspecting direct child ROLLER -> allowed as lead
    const remoteDirectChild = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: OPS_LEAD, sandboxed: false, runId: RUN_REMOTE_PEER, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(remoteDirectChild).toMatchObject({ status: "ok", viewerRole: "lead", count: 2 });

    // remote_peer turn on peer ARC_LEAD -> no sender role -> forbidden
    const remotePeerSender = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: ARC_LEAD, sandboxed: false, runId: RUN_REMOTE_PEER, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(remotePeerSender).toMatchObject({ status: "forbidden" });

    // Missing runId on MAI inspecting grandchild ROLLER -> forbidden
    const noRunGrandchild = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: MAI, sandboxed: false, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(noRunGrandchild).toMatchObject({ status: "forbidden" });

    // Missing runId on OPS_LEAD inspecting direct child ROLLER -> allowed as lead
    const noRunDirectChild = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: OPS_LEAD, sandboxed: false, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(noRunDirectChild).toMatchObject({ status: "ok", viewerRole: "lead", count: 2 });

    // Missing runId on peer ARC_LEAD -> no sender role -> forbidden
    const noRunPeerSender = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: ARC_LEAD, sandboxed: false, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(noRunPeerSender).toMatchObject({ status: "forbidden" });
  });

  it("allows a session to inspect its own queue when target is omitted", async () => {
    const result = await runTeammateQueue(
      {},
      { agentSessionKey: ROLLER, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(result).toMatchObject({
      status: "ok",
      action: "queue",
      viewerRole: "self",
      sessionKey: ROLLER,
      count: 2,
    });
  });

  it("refuses unrelated, sandboxed non-child, and hosted-chat callers fail-closed", async () => {
    const unrelated = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: UNRELATED, sandboxed: false, runId: RUN_ORDINARY, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(unrelated).toMatchObject({ status: "forbidden" });

    const sandboxedPeer = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: ARC_LEAD, sandboxed: true, runId: RUN_ORDINARY, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(sandboxedPeer).toMatchObject({ status: "forbidden" });

    const hosted = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: HOSTED, sandboxed: false, runId: RUN_ORDINARY, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(hosted).toMatchObject({ status: "forbidden" });

    // Target-queue send-summary gate follows the exact same reach rule.
    expect(canSeeTargetQueueSummary(ARC_LEAD, { sandboxed: false, runId: RUN_ORDINARY })).toBe(true);
    expect(canSeeTargetQueueSummary(ARC_LEAD, { sandboxed: true, runId: RUN_ORDINARY })).toBe(false);
    expect(canSeeTargetQueueSummary(ARC_LEAD, { sandboxed: false })).toBe(false);
    expect(canSeeTargetQueueSummary(ARC_LEAD, { sandboxed: false, runId: RUN_REMOTE_PEER })).toBe(false);
    expect(canSeeTargetQueueSummary(HOSTED, { sandboxed: false, runId: RUN_ORDINARY })).toBe(false);
  });

  it("shows a harness session caller as sender only its own remote_peer report when other senders are queued", async () => {
    const store = createSessionInputQueueStore(getPlayerOneDb());
    store.enqueue(
      {
        sessionKey: ROLLER,
        idempotencyKey: "mcp:harness-report-1",
        steerMode: "interrupt",
        input: {
          kind: "user",
          text: "HARNESS SECRET REPORT",
          inputProvenance: {
            kind: "remote_peer",
            sourceChannel: MCP_HARNESS_CHANNEL,
            sourceTool: MCP_HARNESS_SOURCE_TOOL,
            remoteAuthor: buildHarnessSessionRemoteAuthor({
              sessionKey: HARNESS_CODER,
              displayName: "Antigravity",
            }),
            origin: "operator",
          },
        },
      },
      { now: SENT_1400 + 2_000, deliveryId: "del-harness-report" },
    );

    const result = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: HARNESS_CODER, sandboxed: false, runId: RUN_ORDINARY, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(result).toMatchObject({
      status: "ok",
      action: "queue",
      viewerRole: "sender",
      sessionKey: ROLLER,
      count: 3,
      waitingCount: 3,
      otherCount: 2,
      origins: { agent: 3 },
    });
    expect("items" in result && result.items).toHaveLength(1);
    expect("items" in result && result.items[0]).toMatchObject({
      deliveryId: "del-harness-report",
      origin: "agent",
      fromSessionKey: HARNESS_CODER,
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(OPS_LEAD);
    expect(serialized).not.toContain(ARC_LEAD);
    expect(serialized).not.toContain("SECRET");
  });
});
