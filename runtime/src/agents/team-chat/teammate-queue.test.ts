import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createSessionInputQueueStore } from "../session-input/store.js";
import { runTeammateQueue } from "./teammate-queue.js";
import { closeTeamChatThreadStore, openTeamChatThread, setTeamChatDbPathForTests } from "./thread-store.js";

const MAI = "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96";
const OPS_LEAD = "agent:ops-manager:subagent:a2a-f4b40d95-8b98-4e10-b26d-cc39f65dc59f";
const ARC_LEAD = "agent:arc-manager:subagent:a2a-c43eb3df-9336-42fe-a2a1-3f20d7cf560e";
const ROLLER = "agent:daedalus:subagent:a2a-d92f021b-78d5-4116-b0fe-cba0a6d05934";
const UNRELATED = "agent:other:subagent:a2a-99999999-9999-4999-8999-999999999999";
const HOSTED = "agent:main:a2a:peer-1:chat-1";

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
      { id: "other" },
    ],
  },
} as PlayerOneConfig;

const entries = new Map<string, Record<string, unknown>>([
  [MAI, { sessionId: "s-mai" }],
  [OPS_LEAD, { sessionId: "s-ops", spawnedBy: MAI, reportsTo: MAI }],
  [ARC_LEAD, { sessionId: "s-arc", spawnedBy: MAI, reportsTo: MAI }],
  [ROLLER, { sessionId: "s-roller", spawnedBy: OPS_LEAD, reportsTo: OPS_LEAD, label: "ops-roller" }],
  [UNRELATED, { sessionId: "s-other", spawnedBy: MAI, reportsTo: MAI }],
]);

const loadSessionEntry = (sessionKey: string) => ({
  cfg,
  store: {},
  entry: entries.get(sessionKey) as never,
  canonicalKey: sessionKey,
  legacyKey: undefined,
  storePath: "/tmp/sessions.json",
});

const readLineage = (sessionKey: string) =>
  entries.get(sessionKey) as { spawnedBy?: string; reportsTo?: string } | undefined;

let tmpDir = "";

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-teammate-queue-"));
  setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
  setTeamChatDbPathForTests(path.join(tmpDir, "team-chat.db"));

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
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("teammate action=queue authorization and scoping", () => {
  it("shows full queue metadata (count, age, origins, all items, no text) to the target's lead", async () => {
    const result = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: OPS_LEAD, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(result).toMatchObject({
      status: "ok",
      action: "queue",
      viewerRole: "lead",
      sessionKey: ROLLER,
      count: 2,
      waitingCount: 2,
      oldestAge: "2 h 30 min",
      oldestSentAt: "2026-12-02T10:34:11.520Z",
      origins: { none: 1, operator: 1 },
    });
    expect("items" in result && result.items).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain("SECRET ORDER");
  });

  it("shows aggregate count/age/origins plus only its own items to a non-lead sender", async () => {
    const result = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: ARC_LEAD, config: cfg, loadSessionEntry },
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
      origins: { none: 1, operator: 1 },
    });
    expect("items" in result && result.items).toHaveLength(1);
    expect("items" in result && result.items[0]).toMatchObject({
      deliveryId: "del-arc",
      origin: "operator",
      fromSessionKey: ARC_LEAD,
    });
    // Must not leak third-party sender key or message text.
    expect(JSON.stringify(result)).not.toContain(OPS_LEAD);
    expect(JSON.stringify(result)).not.toContain("SECRET ORDER");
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
      { agentSessionKey: UNRELATED, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(unrelated).toMatchObject({ status: "forbidden" });

    const sandboxedPeer = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: ARC_LEAD, sandboxed: true, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(sandboxedPeer).toMatchObject({ status: "forbidden" });

    const hosted = await runTeammateQueue(
      { sessionKey: ROLLER },
      { agentSessionKey: HOSTED, config: cfg, loadSessionEntry },
      { now: () => NOW_1404, readLineage },
    );
    expect(hosted).toMatchObject({ status: "forbidden" });
  });
});
