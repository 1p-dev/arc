/**
 * Replays the five real 2 Dec 2026 `mai` chain shapes (T-7cb0618d5c38 & T-4d8f2b6e1a93) end-to-end through the real
 * turn-origin, session-origin, turn-start-transcript, system-input-provenance, operator-devices, harness-permissions,
 * run-notice and compaction-tool modules, proving both directions:
 *
 * 1. Local chains stay `"operator"` across >256 KiB restart tool turns, local `teammate` hops, own timers, worker
 *    death notices, run notices, Mai relays, `nodes` calls and `compaction` reads.
 * 2. Outside chains (`contact`, `direct`, `group`, `phone`, `hook`, `cron`, `api`, `remote`) and unstamped / over-cap
 *    turns stay refused at every hop, including when an outside-origin worker dies under an operator lead.
 * 3. Refusals name the real reason (e.g. 8 MiB scan cap) and never surface as a false disconnect.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { CronJob } from "../cron/types.js";
import type { MessageOrigin, TurnOrigin } from "../sessions/message-origin.js";
import type { RunEmbeddedPiAgentParams } from "./pi-embedded-runner/run/params.js";

const store = vi.hoisted(() => new Map<string, Record<string, unknown>>());
const callGatewayMock = vi.hoisted(() => vi.fn(async () => ({ ok: true, key: "", effective: {} })));

vi.mock("../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/store.js")>()),
  getSessionEntry: (_storePath: string, sessionKey: string) => store.get(sessionKey),
  loadSessionStore: () => Object.fromEntries(store.entries()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = store.get(sessionKey);
    return entry ? { entry, key: sessionKey } : undefined;
  },
}));

vi.mock("../config/sessions/paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions/paths.js")>();
  return {
    ...actual,
    resolveSessionFilePath: (
      sessionId: string,
      entry?: { sessionFile?: string },
      opts?: Parameters<typeof actual.resolveSessionFilePath>[2],
    ) =>
      typeof entry?.sessionFile === "string"
        ? entry.sessionFile
        : actual.resolveSessionFilePath(sessionId, entry, opts),
  };
});

vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

vi.mock("../gateway/call.js", () => ({
  callGateway: callGatewayMock,
}));

vi.mock("./subagent-descendant-target.js", () => ({
  resolveDescendantSubagentTarget: ({ token }: { token: string }) =>
    store.has(token) ? { entry: { childSessionKey: token } } : {},
}));

const {
  holdRunTurnOrigin,
  narrowNoticeOriginForSession,
  readTurnOrigin,
  resetRunTurnOriginsForTest,
  sessionEndNoticeTurn,
} = await import("./turn-origin.js");
const { resetSessionLastTurnsForTests } = await import("./pi-embedded-runner/run/session-last-turn.js");
const { persistSessionTurnStart } = await import("./pi-embedded-runner/run/session-last-turn-store.js");
const { systemInputProvenance } = await import("./session-input/system-input-provenance.js");
const { stampInputProvenanceOrigin } = await import("../sessions/input-provenance.js");
const { originToRecord, turnIsInside, turnProvenanceStamp } = await import("../sessions/message-origin.js");
const { TRANSCRIPT_TURN_START_SCAN_MAX_BYTES } = await import("../sessions/transcript-tail-text.js");
const { mergeScheduledJobsCarriers } = await import("../sessions/turn-scheduled-jobs.js");
const { stampTurnStartOnUserMessage } = await import("../sessions/turn-start-stamp.js");
const { harnessTargetRefusal, harnessTurnOutsideRefusal } = await import("./harness-permissions/index.js");
const { resolveOperatorDeviceRefusal, UNVERIFIED_TURN_ORIGIN_NEXT_STEP } =
  await import("./tools/policy/operator-devices.js");
const { createCompactionTool } = await import("./tools/compaction-tool.js");
const { createTimerTool } = await import("./tools/timer-tool.js");
const { scheduledJobsOfRun } = await import("../cron/scheduled-lineage.js");
const { mintRunNoticeUrl, sessionNoticeProvenance } = await import("../run-notice/mint.js");
const { runNoticeExpiredDelivery, runResultDelivery } = await import("../run-notice/notice.js");
const { buildWaitEndedDelivery } = await import("./wait-wakes.js");
const { resetEmptyHarnessTurnState, tellOfHeldHarnessTurn } = await import("../acp/harness-held-notice.js");
const { resumeHeldMessage } = await import("../acp/runtime/resume-held.js");
const { emitAgentEvent } = await import("../infra/agent-events.js");
const { startAcpSpawnParentStreamRelay } = await import("./acp-spawn-parent-stream.js");
const { checkOutsideTurnToolCall } = await import("./tools/policy/outside-turn-gate.js");

const MAI = "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96";
const OPS_LEAD = "agent:ops-manager:subagent:a2a-f4b40d95-8b98-4e10-b26d-cc39f65dc59f";
const ARC_LEAD = "agent:arc-manager:subagent:a2a-c43eb3df-9336-42fe-a2a1-3f20d7cf560e";
const DAEDALUS_770 = "agent:daedalus:subagent:a2a-770d24dd-7da6-4374-9e6a-6ee79c87b4ca";
const DAEDALUS_D49 = "agent:daedalus:subagent:a2a-d49d3ed0-5af8-4dc6-b778-44f26ee47810";
const OPS_HELPER = "agent:daedalus:subagent:a2a-new-helper-0001";
const CODER_696 = "agent:agy-pc:acp:69620798-6047-4b3e-8084-744a6fac615c";
const CODER_4F7 = "agent:agy-pc:acp:4f739c14-8b2b-4624-9d9c-1570eb5a272e";
const OUTSIDE_WORKER = "agent:daedalus:subagent:a2a-outside-worker-0001";
const UNSTAMPED_WORKER = "agent:daedalus:subagent:a2a-unstamped-worker-0001";
const OUTSIDE_LEAD = "agent:arc-manager:subagent:a2a-outside-lead-0001";

const cfg = {
  agents: {
    defaults: { subagents: { maxSpawnDepth: 3 } },
    list: [{ id: "main" }, { id: "ops-manager" }, { id: "arc-manager" }, { id: "daedalus" }, { id: "agy-pc" }],
  },
} as PlayerOneConfig;

const tmpDirs: string[] = [];

function writeTranscript(sessionId: string, lines: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-chains-"));
  tmpDirs.push(dir);
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, lines.join("\n"), "utf8");
  return file;
}

function userLine(text: string, turnStartId?: string): string {
  return JSON.stringify({
    type: "message",
    id: `u-${turnStartId ?? "plain"}`,
    message: {
      role: "user",
      content: [{ type: "text", text }],
      ...(turnStartId ? { playerOneTurnStart: turnStartId } : {}),
    },
  });
}

function toolResultLine(bytes: number): string {
  return JSON.stringify({
    type: "message",
    id: "tr",
    message: { role: "toolResult", content: [{ type: "text", text: "x".repeat(bytes) }] },
  });
}

function seedMaiTopology(): void {
  store.set(MAI, {
    sessionId: "s-mai",
    chatType: "direct",
    channel: "webchat",
    origin: { provider: "webchat", surface: "webchat", chatType: "direct" },
  });
  store.set(OPS_LEAD, {
    sessionId: "s-ops",
    messageOrigin: "operator",
    spawnedBy: MAI,
    reportsTo: MAI,
  });
  store.set(ARC_LEAD, {
    sessionId: "s-arc",
    messageOrigin: "operator",
    spawnedBy: MAI,
    reportsTo: MAI,
  });
  store.set(DAEDALUS_770, {
    sessionId: "s-770",
    messageOrigin: "operator",
    spawnedBy: OPS_LEAD,
    reportsTo: OPS_LEAD,
  });
  store.set(DAEDALUS_D49, {
    sessionId: "s-d49",
    messageOrigin: "operator",
    spawnedBy: OPS_LEAD,
    reportsTo: OPS_LEAD,
  });
  store.set(OPS_HELPER, {
    sessionId: "s-helper",
    messageOrigin: "operator",
    spawnedBy: OPS_LEAD,
    reportsTo: OPS_LEAD,
  });
  store.set(CODER_696, {
    sessionId: "s-696",
    messageOrigin: "operator",
    spawnedBy: ARC_LEAD,
    reportsTo: ARC_LEAD,
  });
  store.set(CODER_4F7, {
    sessionId: "s-4f7",
    messageOrigin: "operator",
    spawnedBy: ARC_LEAD,
    reportsTo: ARC_LEAD,
  });
}

function teammateHop(fromSessionKey: string, fromTurn: TurnOrigin, toSessionKey: string) {
  return readTurnOrigin({
    sessionKey: toSessionKey,
    inputProvenance: {
      kind: "inter_session",
      sourceSessionKey: fromSessionKey,
      sourceTool: "teammate",
      ...turnProvenanceStamp(fromTurn),
    },
  });
}

beforeEach(() => {
  store.clear();
  callGatewayMock.mockClear();
  resetSessionLastTurnsForTests();
  resetRunTurnOriginsForTest();
  seedMaiTopology();
});

afterEach(() => {
  resetSessionLastTurnsForTests();
  resetRunTurnOriginsForTest();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("hard 8 MiB backward scan cap on post-restart turn-start verification", () => {
  it("keeps operator origin when the turn start is 1.4 MiB behind EOF (real 770d24dd restart shape)", async () => {
    const filler = Array.from({ length: 14 }, () => toolResultLine(100 * 1024));
    const file = writeTranscript("s-770", [userLine("resumed work", "ae630856"), ...filler]);
    store.set(DAEDALUS_770, {
      sessionId: "s-770",
      sessionFile: file,
      messageOrigin: "operator",
      spawnedBy: OPS_LEAD,
      lastTurnStart: { sessionId: "s-770", turnStartId: "ae630856", origin: "operator" },
    });

    const resumed = readTurnOrigin({
      sessionKey: DAEDALUS_770,
      inputSystemEntry: { type: "gateway-restart", text: "The gateway restarted again." },
    });
    expect(resumed).toMatchObject({ origin: "operator", passedOn: false });
    expect(turnIsInside(resumed)).toBe(true);
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: CODER_696,
        sender: { sessionKey: DAEDALUS_770, sandboxed: false, origin: resumed },
      }),
    ).toBeUndefined();
  });

  it("fails closed beyond the 8 MiB scan cap and names the scan cap in harness, device and compaction refusals", async () => {
    const filler = Array.from({ length: 17 }, () => toolResultLine(512 * 1024));
    const file = writeTranscript("s-770-huge", [userLine("too far back", "ae630856"), ...filler]);
    expect(fs.statSync(file).size).toBeGreaterThan(TRANSCRIPT_TURN_START_SCAN_MAX_BYTES);
    store.set(DAEDALUS_770, {
      sessionId: "s-770-huge",
      sessionFile: file,
      messageOrigin: "operator",
      spawnedBy: OPS_LEAD,
      lastTurnStart: { sessionId: "s-770-huge", turnStartId: "ae630856", origin: "operator" },
    });

    const resumed = readTurnOrigin({
      sessionKey: DAEDALUS_770,
      inputSystemEntry: { type: "gateway-restart", text: "The gateway restarted again." },
    });
    expect(resumed.origin).toBeUndefined();
    expect(resumed.unverifiedReason).toBe("turn-start-scan-cap");
    expect(turnIsInside(resumed)).toBe(false);
    // Defense in depth: even if an operator origin were somehow paired with an unverifiedReason, turnIsInside fails closed.
    expect(turnIsInside({ origin: "operator", passedOn: true, unverifiedReason: "turn-start-scan-cap" })).toBe(false);

    const harnessSendRefusal = await harnessTargetRefusal({
      cfg,
      targetSessionKey: CODER_696,
      sender: { sessionKey: DAEDALUS_770, sandboxed: false, origin: resumed },
    });
    expect(harnessSendRefusal).toContain("8 MiB transcript scan cap");
    expect(harnessSendRefusal).not.toContain("not connected");

    const doorRefusal = harnessTurnOutsideRefusal(CODER_696, resumed);
    expect(doorRefusal).toContain("8 MiB transcript scan cap");
    expect(doorRefusal).not.toContain("not connected");

    const deviceRefusal = resolveOperatorDeviceRefusal(
      { sessionKey: DAEDALUS_770, origin: resumed, turnAct: true },
      "computer",
    );
    expect(deviceRefusal).toContain("8 MiB transcript scan cap");

    const release = holdRunTurnOrigin("run-over-cap", resumed, DAEDALUS_770);
    try {
      const compaction = createCompactionTool({ sessionKey: DAEDALUS_770, runId: "run-over-cap", sandboxed: false });
      const res = (await compaction.execute("c1", { action: "read", target: DAEDALUS_770 })).details as {
        status: string;
        error: string;
      };
      expect(res.status).toBe("forbidden");
      expect(res.error).toContain("8 MiB transcript scan cap");
    } finally {
      release();
    }
  });
});

describe("five real 2 Dec mai chain shapes (local chains stay inside)", () => {
  it("1. Ops message -> Arc lead -> coder (originating from 770d24dd after 1.4 MiB restart)", async () => {
    const filler = Array.from({ length: 14 }, () => toolResultLine(100 * 1024));
    const file = writeTranscript("s-770", [userLine("work", "ae630856"), ...filler]);
    store.set(DAEDALUS_770, {
      sessionId: "s-770",
      sessionFile: file,
      messageOrigin: "operator",
      spawnedBy: OPS_LEAD,
      lastTurnStart: { sessionId: "s-770", turnStartId: "ae630856", origin: "operator" },
    });

    const daedalusTurn = readTurnOrigin({
      sessionKey: DAEDALUS_770,
      inputSystemEntry: { type: "gateway-restart", text: "The gateway restarted." },
    });
    const opsTurn = teammateHop(DAEDALUS_770, daedalusTurn, OPS_LEAD);
    const arcTurn = teammateHop(OPS_LEAD, opsTurn, ARC_LEAD);
    expect(arcTurn).toMatchObject({ origin: "operator", passedOn: true });
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: CODER_696,
        sender: { sessionKey: ARC_LEAD, sandboxed: false, origin: arcTurn },
      }),
    ).toBeUndefined();
  });

  it("2. Arc lead -> its own timer -> coder", async () => {
    const opsTurn: TurnOrigin = { origin: "operator", passedOn: true };
    const arcTurn = teammateHop(OPS_LEAD, opsTurn, ARC_LEAD);
    const timerOrigin = originToRecord(arcTurn);
    expect(timerOrigin).toBe("operator");

    const timerInput = {
      kind: "system" as const,
      type: "timer-callback" as const,
      origin: timerOrigin,
      text: "[system] 3s timer fired",
    };
    const callbackTurn = readTurnOrigin({
      sessionKey: ARC_LEAD,
      inputSystemEntry: timerInput,
      ...systemInputProvenance(timerInput),
    });
    expect(callbackTurn).toMatchObject({ origin: "operator" });
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: CODER_696,
        sender: { sessionKey: ARC_LEAD, sandboxed: false, origin: callbackTurn },
      }),
    ).toBeUndefined();
  });

  it("3. Worker death notice -> Arc lead -> coder (even after an unrelated tainted/outside prior turn on lead)", async () => {
    // Seed a stale outside/unstamped lastTurnStart on Arc lead: the death notice of an operator coder must NOT inherit it.
    const arcFile = writeTranscript("s-arc", [userLine("stale tainted timer", "t-tainted")]);
    store.set(ARC_LEAD, {
      sessionId: "s-arc",
      sessionFile: arcFile,
      messageOrigin: "operator",
      spawnedBy: MAI,
      lastTurnStart: { sessionId: "s-arc", turnStartId: "t-tainted" },
    });

    const noticeStamp = turnProvenanceStamp(
      sessionEndNoticeTurn({ childSessionKey: CODER_4F7, leadSessionKey: ARC_LEAD }),
    );
    expect(noticeStamp.origin).toBe("operator");

    const noticeInput = {
      kind: "system" as const,
      type: "session-end" as const,
      ...noticeStamp,
      text: `The session ${CODER_4F7}, below you, died.`,
    };
    const leadTurn = readTurnOrigin({
      sessionKey: ARC_LEAD,
      inputSystemEntry: noticeInput,
      ...systemInputProvenance(noticeInput),
    });
    expect(leadTurn).toMatchObject({ origin: "operator" });
    expect(turnIsInside(leadTurn)).toBe(true);
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: CODER_696,
        sender: { sessionKey: ARC_LEAD, sandboxed: false, origin: leadTurn },
      }),
    ).toBeUndefined();
  });

  it("4. Arc lead -> Mai -> coder and nodes call", async () => {
    const noticeStamp = turnProvenanceStamp(
      sessionEndNoticeTurn({ childSessionKey: CODER_4F7, leadSessionKey: ARC_LEAD }),
    );
    const noticeInput = {
      kind: "system" as const,
      type: "session-end" as const,
      ...noticeStamp,
      text: `The session ${CODER_4F7}, below you, died.`,
    };
    const leadTurn = readTurnOrigin({
      sessionKey: ARC_LEAD,
      inputSystemEntry: noticeInput,
      ...systemInputProvenance(noticeInput),
    });
    const maiTurn = teammateHop(ARC_LEAD, leadTurn, MAI);
    expect(maiTurn).toMatchObject({ origin: "operator", passedOn: true });
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: CODER_696,
        sender: { sessionKey: MAI, sandboxed: false, origin: maiTurn },
      }),
    ).toBeUndefined();
    expect(
      resolveOperatorDeviceRefusal({ sessionKey: MAI, origin: maiTurn, turnAct: true }, "computer"),
    ).toBeUndefined();
  });

  it("5. Ops worker -> Ops lead -> compaction read on its own helper", async () => {
    const filler = Array.from({ length: 14 }, () => toolResultLine(100 * 1024));
    const d49File = writeTranscript("s-d49", [userLine("merge work", "t-d49"), ...filler]);
    store.set(DAEDALUS_D49, {
      sessionId: "s-d49",
      sessionFile: d49File,
      messageOrigin: "operator",
      spawnedBy: OPS_LEAD,
      lastTurnStart: { sessionId: "s-d49", turnStartId: "t-d49", origin: "operator" },
    });
    const workerTurn = readTurnOrigin({
      sessionKey: DAEDALUS_D49,
      inputSystemEntry: { type: "gateway-restart", text: "The gateway restarted." },
    });
    const opsTurn = teammateHop(DAEDALUS_D49, workerTurn, OPS_LEAD);
    const release = holdRunTurnOrigin("run-ops-compaction", opsTurn, OPS_LEAD);
    try {
      const compaction = createCompactionTool({
        sessionKey: OPS_LEAD,
        runId: "run-ops-compaction",
        sandboxed: false,
        config: cfg,
      });
      const res = (await compaction.execute("c-read", { action: "read", target: OPS_HELPER })).details as {
        status?: string;
        error?: string;
      };
      expect(res.status).not.toBe("forbidden");
      expect(callGatewayMock).toHaveBeenCalledWith(
        expect.objectContaining({ method: "sessions.compaction.get", params: { key: OPS_HELPER } }),
      );
    } finally {
      release();
    }
  });
});

describe("outside-origin chains and notices stay refused at every hop", () => {
  it("outside-origin worker dies under an operator lead: notice turn must not reach coders, nodes or compaction", async () => {
    for (const outside of ["contact", "direct", "group", "phone", "hook", "cron", "api", "remote"] as MessageOrigin[]) {
      store.set(OUTSIDE_WORKER, {
        sessionId: `s-out-${outside}`,
        messageOrigin: outside,
        spawnedBy: ARC_LEAD,
        reportsTo: ARC_LEAD,
      });
      // Give the operator lead a clean operator lastTurnStart to prove the notice NEVER falls back to it.
      const arcFile = writeTranscript("s-arc-op", [userLine("from Frank", "t-op")]);
      store.set(ARC_LEAD, {
        sessionId: "s-arc-op",
        sessionFile: arcFile,
        messageOrigin: "operator",
        spawnedBy: MAI,
        lastTurnStart: { sessionId: "s-arc-op", turnStartId: "t-op", origin: "operator" },
      });

      const noticeTurn = sessionEndNoticeTurn({ childSessionKey: OUTSIDE_WORKER, leadSessionKey: ARC_LEAD });
      expect(noticeTurn.origin).toBe(outside);
      const stamp = turnProvenanceStamp(noticeTurn);
      const noticeInput = {
        kind: "system" as const,
        type: "session-end" as const,
        ...stamp,
        text: `The session ${OUTSIDE_WORKER}, below you, died.`,
      };
      const leadTurn = readTurnOrigin({
        sessionKey: ARC_LEAD,
        inputSystemEntry: noticeInput,
        ...systemInputProvenance(noticeInput),
      });
      expect(turnIsInside(leadTurn)).toBe(false);
      expect(leadTurn.origin).toBe(outside);
      expect(
        await harnessTargetRefusal({
          cfg,
          targetSessionKey: CODER_696,
          sender: { sessionKey: ARC_LEAD, sandboxed: false, origin: leadTurn },
        }),
      ).toBeDefined();
      expect(
        resolveOperatorDeviceRefusal({ sessionKey: ARC_LEAD, origin: leadTurn, turnAct: true }, "computer"),
      ).toBeDefined();
    }
  });

  it("unstamped worker dying under an operator lead fails closed and never inherits the lead's last operator turn", async () => {
    store.set(UNSTAMPED_WORKER, {
      sessionId: "s-unstamped",
      spawnedBy: ARC_LEAD,
      reportsTo: ARC_LEAD,
    });
    const arcFile = writeTranscript("s-arc-op2", [userLine("from Frank", "t-op2")]);
    store.set(ARC_LEAD, {
      sessionId: "s-arc-op2",
      sessionFile: arcFile,
      messageOrigin: "operator",
      spawnedBy: MAI,
      lastTurnStart: { sessionId: "s-arc-op2", turnStartId: "t-op2", origin: "operator" },
    });

    const stamp = turnProvenanceStamp(
      sessionEndNoticeTurn({ childSessionKey: UNSTAMPED_WORKER, leadSessionKey: ARC_LEAD }),
    );
    expect(stamp.origin).toBeUndefined();
    const noticeInput = {
      kind: "system" as const,
      type: "session-end" as const,
      ...stamp,
      text: `The session ${UNSTAMPED_WORKER}, below you, died.`,
    };
    const leadTurn = readTurnOrigin({
      sessionKey: ARC_LEAD,
      inputSystemEntry: noticeInput,
      ...systemInputProvenance(noticeInput),
    });
    expect(leadTurn.origin).toBeUndefined();
    expect(turnIsInside(leadTurn)).toBe(false);
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: CODER_696,
        sender: { sessionKey: ARC_LEAD, sandboxed: false, origin: leadTurn },
      }),
    ).toBeDefined();
  });

  it("operator worker dying under an outside-origin lead takes the lead's outside origin", () => {
    store.set(OUTSIDE_LEAD, {
      sessionId: "s-out-lead",
      messageOrigin: "contact",
      spawnedBy: MAI,
    });
    const turn = sessionEndNoticeTurn({ childSessionKey: CODER_4F7, leadSessionKey: OUTSIDE_LEAD });
    expect(turn.origin).toBe("contact");
  });

  it("outside-origin multi-hop chain (worker -> Ops -> Arc lead -> timer -> Mai) stays refused at every hop", async () => {
    const outsideOrigins: MessageOrigin[] = ["contact", "direct", "group", "phone", "hook", "cron", "api", "remote"];
    for (const origin of outsideOrigins) {
      const hop1 = teammateHop(DAEDALUS_770, { origin, passedOn: false }, OPS_LEAD);
      const hop2 = teammateHop(OPS_LEAD, hop1, ARC_LEAD);
      const timerInput = {
        kind: "system" as const,
        type: "timer-callback" as const,
        origin: originToRecord(hop2),
        text: "[system] timer",
      };
      const hop3 = readTurnOrigin({
        sessionKey: ARC_LEAD,
        inputSystemEntry: timerInput,
        ...systemInputProvenance(timerInput),
      });
      const hop4 = teammateHop(ARC_LEAD, hop3, MAI);

      for (const [sessionKey, turn] of [
        [OPS_LEAD, hop1],
        [ARC_LEAD, hop2],
        [ARC_LEAD, hop3],
        [MAI, hop4],
      ] as const) {
        expect(turnIsInside(turn)).toBe(false);
        expect(
          await harnessTargetRefusal({
            cfg,
            targetSessionKey: CODER_696,
            sender: { sessionKey, sandboxed: false, origin: turn },
          }),
        ).toBeDefined();
        expect(resolveOperatorDeviceRefusal({ sessionKey, origin: turn, turnAct: true }, "computer")).toBeDefined();
      }
    }
  });

  it("run-notice preserves creator origin across unrelated turns in both directions", () => {
    let storedTarget: Record<string, unknown> = {};
    const minted = mintRunNoticeUrl(
      { sessionKey: DAEDALUS_D49, agentId: "daedalus", originRecorded: true, origin: "contact" },
      {
        now: () => 1_000,
        publicBaseUrl: () => "https://instance.example.com",
        create: (input) => {
          storedTarget = input.target;
          return {
            id: "whk_outside",
            name: "tok-out",
            kind: input.kind,
            target: input.target,
            source: input.source,
            owner: input.owner ?? null,
            creator: input.creator ?? null,
            auth: input.auth ?? { mode: "path" },
            enabled: true,
            oneShot: true,
            contentTypes: ["application/json"],
            maxBytes: 4096,
            ipAllowlist: null,
            createdAt: 1_000,
            expiresAt: input.expiresAt ?? null,
            revokedAt: null,
            revokedReason: null,
            lastFiredAt: null,
            fireCount: 0,
            lastError: null,
          };
        },
      },
    );
    expect(minted.ok).toBe(true);
    const prov = sessionNoticeProvenance({ kind: "session_notice", target: storedTarget });
    expect(prov).toMatchObject({ originRecorded: true, origin: "contact" });

    // Even if DAEDALUS_D49 has a fresh operator lastTurnStart, the outside-minted run-notice stays outside.
    const d49File = writeTranscript("s-d49-op", [userLine("operator turn", "t-op")]);
    store.set(DAEDALUS_D49, {
      sessionId: "s-d49-op",
      sessionFile: d49File,
      messageOrigin: "operator",
      spawnedBy: OPS_LEAD,
      lastTurnStart: { sessionId: "s-d49-op", turnStartId: "t-op", origin: "operator" },
    });

    const narrowed = narrowNoticeOriginForSession({ sessionKey: DAEDALUS_D49, origin: prov.origin });
    const delivery = runResultDelivery({
      endpointId: "whk_outside",
      sessionKey: DAEDALUS_D49,
      result: { status: "pass" },
      originRecorded: true,
      ...narrowed,
    });
    const turn = readTurnOrigin({
      sessionKey: DAEDALUS_D49,
      inputSystemEntry: delivery.input,
      ...systemInputProvenance(delivery.input),
    });
    expect(turn.origin).toBe("contact");
    expect(turnIsInside(turn)).toBe(false);

    // An unstamped (originRecorded: true, origin: undefined) expired run-notice fails closed instead of inheriting lastTurn.
    const expired = runNoticeExpiredDelivery({
      endpointId: "whk_unstamped",
      sessionKey: DAEDALUS_D49,
      expiresAt: 2_000,
      originRecorded: true,
    });
    const expiredTurn = readTurnOrigin({
      sessionKey: DAEDALUS_D49,
      inputSystemEntry: expired.input,
      ...systemInputProvenance(expired.input),
    });
    expect(expiredTurn.origin).toBeUndefined();
    expect(turnIsInside(expiredTurn)).toBe(false);

    // Real 09:26 Malta d49d3ed0 run-result shape: an operator-minted run-notice wakes Daedalus as "operator" even if
    // an unrelated unstamped turn ran in between, so Ops' mid-turn operator steer matches inside/inside (no origin_mismatch).
    const opFile = writeTranscript("s-d49-unstamped", [userLine("unrelated unstamped", "t-unstamped")]);
    store.set(DAEDALUS_D49, {
      sessionId: "s-d49-unstamped",
      sessionFile: opFile,
      messageOrigin: "operator",
      spawnedBy: OPS_LEAD,
      lastTurnStart: { sessionId: "s-d49-unstamped", turnStartId: "t-unstamped" },
    });
    const opNarrowed = narrowNoticeOriginForSession({ sessionKey: DAEDALUS_D49, origin: "operator" });
    const opDelivery = runResultDelivery({
      endpointId: "whk_pool30",
      sessionKey: DAEDALUS_D49,
      result: { status: "pass", check: "pool 30 green" },
      originRecorded: true,
      ...opNarrowed,
    });
    const daedalusRunResultTurn = readTurnOrigin({
      sessionKey: DAEDALUS_D49,
      inputSystemEntry: opDelivery.input,
      ...systemInputProvenance(opDelivery.input),
    });
    expect(daedalusRunResultTurn.origin).toBe("operator");
    expect(turnIsInside(daedalusRunResultTurn)).toBe(true);
  });

  it("wait-ended notices take the more-outside origin of source and waiter, and provenance refusals never say not connected", async () => {
    const leadFile = writeTranscript("s-lead-wait", [userLine("operator turn", "t-op")]);
    store.set(ARC_LEAD, {
      sessionId: "s-lead-wait",
      sessionFile: leadFile,
      messageOrigin: "operator",
      lastTurnStart: { sessionId: "s-lead-wait", turnStartId: "t-op", origin: "operator" },
    });
    store.set(OUTSIDE_WORKER, {
      sessionId: "s-outside-waiter",
      messageOrigin: "contact",
      spawnedBy: ARC_LEAD,
    });

    const noticeTurn = sessionEndNoticeTurn({ childSessionKey: OUTSIDE_WORKER, leadSessionKey: ARC_LEAD });
    const stamp = turnProvenanceStamp(noticeTurn);
    const delivery = buildWaitEndedDelivery({
      wait: {
        entryId: 42,
        at: 1_000,
        sessionKey: ARC_LEAD,
        taskId: "T-wait",
        project: null,
        status: "waiting",
        waitsOn: { kind: "session", ref: OUTSIDE_WORKER },
        headline: null,
        note: "waiting on worker",
      },
      summary: "The session died.",
      ...stamp,
      originRecorded: true,
    });
    const wakeTurn = readTurnOrigin({
      sessionKey: ARC_LEAD,
      inputSystemEntry: delivery.input,
      ...systemInputProvenance(delivery.input),
    });
    expect(wakeTurn.origin).toBe("contact");
    expect(turnIsInside(wakeTurn)).toBe(false);

    const refusal = await harnessTargetRefusal({
      cfg,
      targetSessionKey: CODER_696,
      sender: { sessionKey: ARC_LEAD, sandboxed: false, origin: wakeTurn },
    });
    expect(refusal).toBeDefined();
    expect(refusal).not.toMatch(/not connected/i);
    const doorRefusal = harnessTurnOutsideRefusal(CODER_696, wakeTurn);
    expect(doorRefusal).toBeDefined();
    expect(doorRefusal).not.toMatch(/not connected/i);
    // Genuine outside work (reason 7) never appends the unverified-origin next-step sentence.
    expect(refusal).not.toContain(UNVERIFIED_TURN_ORIGIN_NEXT_STEP);
    expect(doorRefusal).not.toContain(UNVERIFIED_TURN_ORIGIN_NEXT_STEP);

    // Cleared wording (D-1202-turn-origin-refusal-lines-cleared):
    // - Reasons 1–5 (unverified / unreadable) append the next-step sentence once.
    const capTurn: TurnOrigin = { passedOn: true, unverifiedReason: "turn-start-scan-cap" };
    const capSend = await harnessTargetRefusal({
      cfg,
      targetSessionKey: CODER_696,
      sender: { sessionKey: ARC_LEAD, sandboxed: false, origin: capTurn },
    });
    expect(capSend).toContain("8 MiB transcript scan cap");
    expect(capSend).toContain(UNVERIFIED_TURN_ORIGIN_NEXT_STEP);
    const capDev = resolveOperatorDeviceRefusal({ sessionKey: ARC_LEAD, origin: capTurn, turnAct: true }, "computer");
    expect(capDev).toContain(UNVERIFIED_TURN_ORIGIN_NEXT_STEP);
    const unreadableTurn: TurnOrigin = { passedOn: true, unreadable: true };
    const unreadableDev = resolveOperatorDeviceRefusal(
      { sessionKey: ARC_LEAD, origin: unreadableTurn, turnAct: true },
      "computer",
    );
    expect(unreadableDev).toContain("the session or job origin record could not be read");
    expect(unreadableDev).toContain(UNVERIFIED_TURN_ORIGIN_NEXT_STEP);

    // - Reason 6 (door-default) uses the cleared wording (no internal word "door") and does NOT append next-step.
    const doorDefaultTurn: TurnOrigin = { origin: "operator", passedOn: false, doorDefault: true };
    const doorDefaultSend = await harnessTargetRefusal({
      cfg,
      targetSessionKey: CODER_696,
      sender: { sessionKey: ARC_LEAD, sandboxed: false, origin: doorDefaultTurn },
    });
    expect(doorDefaultSend).toContain(
      "this system notice carried no recorded origin, so it took the origin of the chat it arrived in",
    );
    expect(doorDefaultSend).not.toContain("door");
    expect(doorDefaultSend).not.toContain(UNVERIFIED_TURN_ORIGIN_NEXT_STEP);

    // Notices delivered into hosted, group, or unrecorded external-channel chats never keep "operator".
    for (const [key, expected] of [
      ["agent:main:a2a:deadbeef01234567", "remote"],
      ["agent:main:whatsapp:group:120363000@g.us", "group"],
      ["agent:main:telegram:default:direct:4242", undefined],
    ] as const) {
      store.set(key, { sessionId: `s-${key}` });
      const narrowed = narrowNoticeOriginForSession({ sessionKey: key, origin: "operator" });
      expect(narrowed.origin).toBe(expected);
      expect(turnIsInside({ ...(narrowed.origin ? { origin: narrowed.origin } : {}), passedOn: true })).toBe(false);
    }
  });
});

describe("roll 42 T-4d8f2b6e1a93 regression and post-#839 restart/timer deciding tests", () => {
  function mutateStore(params: {
    sessionKey: string;
    mutate: (existing: SessionEntry | undefined) => SessionEntry | undefined;
  }) {
    const existing = store.get(params.sessionKey) as SessionEntry | undefined;
    const next = params.mutate(existing);
    if (next) {
      store.set(params.sessionKey, next as unknown as Record<string, unknown>);
    }
    return Promise.resolve(next);
  }

  function stampedUserLine(text: string, turnStartId: string): string {
    const stamped = stampTurnStartOnUserMessage({ role: "user", content: [{ type: "text", text }] }, turnStartId);
    return JSON.stringify({ type: "message", id: `u-${turnStartId}`, message: stamped });
  }

  /** Mirrors `run.ts:468-490`: read turn origin, stamp run params, persist `lastTurnStart`, and write the stamped transcript line. */
  async function startAndPersistTurn(params: {
    sessionKey: string;
    sessionId: string;
    transcriptFile: string;
    turnStartId: string;
    text: string;
    inputSystemEntry?: unknown;
    inputProvenance?: RunEmbeddedPiAgentParams["inputProvenance"];
    messageOrigin?: MessageOrigin;
  }) {
    const turnOrigin = readTurnOrigin({
      sessionKey: params.sessionKey,
      ...(params.inputSystemEntry !== undefined ? { inputSystemEntry: params.inputSystemEntry } : {}),
      ...(params.inputProvenance ? { inputProvenance: params.inputProvenance } : {}),
      ...(params.messageOrigin ? { messageOrigin: params.messageOrigin } : {}),
    });
    const runParams = {
      config: cfg,
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      turnStartId: params.turnStartId,
      ...(params.inputProvenance
        ? {
            inputProvenance: {
              ...stampInputProvenanceOrigin(params.inputProvenance, turnOrigin.messageOrigin),
              ...mergeScheduledJobsCarriers(params.inputProvenance, turnOrigin),
            },
          }
        : turnOrigin.messageOrigin && !params.messageOrigin
          ? { messageOrigin: turnOrigin.messageOrigin }
          : params.messageOrigin
            ? { messageOrigin: params.messageOrigin }
            : {}),
    } as RunEmbeddedPiAgentParams;
    await persistSessionTurnStart(runParams, {
      mutateSessionStoreEntry: mutateStore as unknown as Parameters<typeof persistSessionTurnStart>[1] extends infer D
        ? D extends { mutateSessionStoreEntry: infer M }
          ? M
          : never
        : never,
    });
    fs.appendFileSync(params.transcriptFile, `${stampedUserLine(params.text, params.turnStartId)}\n`, "utf8");
    return turnOrigin;
  }

  it("worker -> Ops lead -> Arc lead -> coder stays operator across all hops, while pre-#839 stampless restart stays refused", async () => {
    const workerTurn: TurnOrigin = { origin: "operator", passedOn: true };
    const opsTurn = teammateHop(DAEDALUS_D49, workerTurn, OPS_LEAD);
    expect(opsTurn).toMatchObject({ origin: "operator", passedOn: true });
    const arcTurn = teammateHop(OPS_LEAD, opsTurn, ARC_LEAD);
    expect(arcTurn).toMatchObject({ origin: "operator", passedOn: true });
    expect(turnIsInside(arcTurn)).toBe(true);
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: CODER_696,
        sender: { sessionKey: ARC_LEAD, sandboxed: false, origin: arcTurn },
      }),
    ).toBeUndefined();

    // Contrast: exact roll-42 failure chain when d49d3ed0's pre-#839 lastTurnStart has no origin.
    const preRollFile = writeTranscript("s-d49-preroll", [stampedUserLine("pre-roll run-result", "805f7620")]);
    store.set(DAEDALUS_D49, {
      sessionId: "s-d49-preroll",
      sessionFile: preRollFile,
      messageOrigin: "operator",
      spawnedBy: OPS_LEAD,
      lastTurnStart: { sessionId: "s-d49-preroll", turnStartId: "805f7620" },
    });
    const staleRestartTurn = readTurnOrigin({
      sessionKey: DAEDALUS_D49,
      inputSystemEntry: { type: "gateway-restart", text: "The gateway restarted." },
    });
    expect(staleRestartTurn.origin).toBeUndefined();
    const staleOpsTurn = teammateHop(DAEDALUS_D49, staleRestartTurn, OPS_LEAD);
    const staleArcTurn = teammateHop(OPS_LEAD, staleOpsTurn, ARC_LEAD);
    const refusal = await harnessTargetRefusal({
      cfg,
      targetSessionKey: CODER_696,
      sender: { sessionKey: ARC_LEAD, sandboxed: false, origin: staleArcTurn },
    });
    expect(refusal).toContain("passed on from a turn that may not use them");
  });

  it("deciding test 1: a turn stamped after #839 keeps origin operator across consecutive gateway-restart resumes", async () => {
    const file = writeTranscript("s-d49-post839", []);
    store.set(DAEDALUS_D49, {
      sessionId: "s-d49-post839",
      sessionFile: file,
      messageOrigin: "operator",
      spawnedBy: OPS_LEAD,
      reportsTo: OPS_LEAD,
    });

    // Turn 1: post-#839 operator run-result wakes d49d3ed0 and persists lastTurnStart with origin "operator".
    const opNarrowed = narrowNoticeOriginForSession({ sessionKey: DAEDALUS_D49, origin: "operator" });
    const runResult = runResultDelivery({
      endpointId: "whk_post839",
      sessionKey: DAEDALUS_D49,
      result: { status: "pass", check: "pool green" },
      originRecorded: true,
      ...opNarrowed,
    });
    const turn1 = await startAndPersistTurn({
      sessionKey: DAEDALUS_D49,
      sessionId: "s-d49-post839",
      transcriptFile: file,
      turnStartId: "t1-post839",
      text: "pool green",
      inputSystemEntry: runResult.input,
      ...systemInputProvenance(runResult.input),
    });
    expect(turn1).toMatchObject({ origin: "operator", messageOrigin: "operator" });
    expect(store.get(DAEDALUS_D49)?.lastTurnStart).toMatchObject({
      sessionId: "s-d49-post839",
      turnStartId: "t1-post839",
      origin: "operator",
    });
    // Heavy tool output before restart (1.4 MiB, matching live d49d3ed0 / 770d24dd turns).
    for (let i = 0; i < 14; i++) {
      fs.appendFileSync(file, `${toolResultLine(100 * 1024)}\n`, "utf8");
    }

    // Restart 1 cuts Turn 1 and resumes it as Turn 2.
    resetSessionLastTurnsForTests();
    const restart1Input = { kind: "system" as const, type: "gateway-restart" as const, text: "The gateway restarted." };
    const turn2 = await startAndPersistTurn({
      sessionKey: DAEDALUS_D49,
      sessionId: "s-d49-post839",
      transcriptFile: file,
      turnStartId: "t2-restart1",
      text: "The gateway restarted.",
      inputSystemEntry: restart1Input,
      ...systemInputProvenance(restart1Input),
    });
    expect(turn2).toMatchObject({ origin: "operator", messageOrigin: "operator" });
    expect(turnIsInside(turn2)).toBe(true);
    expect(store.get(DAEDALUS_D49)?.lastTurnStart).toMatchObject({
      sessionId: "s-d49-post839",
      turnStartId: "t2-restart1",
      origin: "operator",
    });

    // Restart 2 cuts Turn 2 and resumes it as Turn 3 (proving persistence carries across multiple rolls).
    resetSessionLastTurnsForTests();
    const turn3 = await startAndPersistTurn({
      sessionKey: DAEDALUS_D49,
      sessionId: "s-d49-post839",
      transcriptFile: file,
      turnStartId: "t3-restart2",
      text: "The gateway restarted again.",
      inputSystemEntry: restart1Input,
      ...systemInputProvenance(restart1Input),
    });
    expect(turn3).toMatchObject({ origin: "operator", messageOrigin: "operator" });
    expect(turnIsInside(turn3)).toBe(true);

    // And the resumed worker's report flows Worker -> Ops lead -> Arc lead -> coder cleanly.
    const opsTurn = teammateHop(DAEDALUS_D49, turn3, OPS_LEAD);
    const arcTurn = teammateHop(OPS_LEAD, opsTurn, ARC_LEAD);
    expect(arcTurn).toMatchObject({ origin: "operator", passedOn: true });
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: CODER_696,
        sender: { sessionKey: ARC_LEAD, sandboxed: false, origin: arcTurn },
      }),
    ).toBeUndefined();
  });

  it("deciding test 2: a timer created inside a stamped (and restart-resumed) turn keeps origin operator when it fires", async () => {
    const arcFile = writeTranscript("s-arc-timer", [stampedUserLine("operator turn", "t-arc-op")]);
    store.set(ARC_LEAD, {
      sessionId: "s-arc-timer",
      sessionFile: arcFile,
      messageOrigin: "operator",
      spawnedBy: MAI,
      lastTurnStart: { sessionId: "s-arc-timer", turnStartId: "t-arc-op", origin: "operator" },
    });

    // Resume Arc lead after a gateway-restart, then create a one-shot timer via the real timer tool.
    resetSessionLastTurnsForTests();
    const resumedArcTurn = readTurnOrigin({
      sessionKey: ARC_LEAD,
      inputSystemEntry: { type: "gateway-restart", text: "The gateway restarted." },
    });
    expect(resumedArcTurn).toMatchObject({ origin: "operator", messageOrigin: "operator" });

    let capturedCronAdd: Record<string, unknown> | undefined;
    const release = holdRunTurnOrigin("run-arc-timer", resumedArcTurn, ARC_LEAD);
    try {
      const timerTool = createTimerTool(
        {
          agentSessionKey: ARC_LEAD,
          config: cfg,
          operatorDeviceTurn: { runId: "run-arc-timer" },
        },
        {
          nowMs: () => 1_700_000_000_000,
          callGatewayTool: (async (method: string, _opts: unknown, params?: unknown) => {
            if (method === "cron.add") {
              capturedCronAdd = params as Record<string, unknown>;
              return { id: "timer-post839", state: { nextRunAtMs: 1_700_000_005_000 } };
            }
            return {};
          }) as NonNullable<Parameters<typeof createTimerTool>[1]>["callGatewayTool"],
        },
      );
      await timerTool.execute("tc-timer", {
        action: "set",
        delay_seconds: 5,
        system_message: "Check coder progress",
        ui_message: "Checking coder",
      });
    } finally {
      release();
    }

    expect(capturedCronAdd).toBeDefined();
    expect(capturedCronAdd?.makerSessionKey).toBe(ARC_LEAD);
    const payload = capturedCronAdd?.payload as
      | { origin?: MessageOrigin; systemMessage?: string; uiMessage?: string; maxRuns?: number }
      | undefined;
    expect(payload?.origin).toBe("operator");

    // Even if an unrelated stampless turn runs on ARC_LEAD before the timer fires, the fired callback keeps operator.
    store.set(ARC_LEAD, {
      sessionId: "s-arc-timer",
      sessionFile: arcFile,
      messageOrigin: "operator",
      spawnedBy: MAI,
      lastTurnStart: { sessionId: "s-arc-timer", turnStartId: "t-unrelated-stampless" },
    });

    const job: Pick<CronJob, "id" | "parentJobs" | "parentJobMakers" | "writtenBy" | "makerSessionKey" | "payload"> = {
      id: "timer-post839",
      makerSessionKey: capturedCronAdd?.makerSessionKey as string,
      payload: {
        kind: "sessionInput",
        systemMessage: payload?.systemMessage ?? "Check coder progress",
        uiMessage: payload?.uiMessage ?? "Checking coder",
        maxRuns: payload?.maxRuns ?? 1,
        ...(payload?.origin ? { origin: payload.origin } : {}),
      },
    };
    const lineage = scheduledJobsOfRun(job);
    const callbackInput = {
      kind: "system" as const,
      type: "timer-callback" as const,
      text: "[system] timer fired",
      origin: payload?.origin,
      data: {
        source: "timer",
        timerId: job.id,
        makerSessionKey: job.makerSessionKey,
        scheduledJobMakers: lineage.scheduledJobMakers,
      },
    };
    const callbackTurn = readTurnOrigin({
      sessionKey: ARC_LEAD,
      inputSystemEntry: callbackInput,
      ...systemInputProvenance(callbackInput),
    });
    expect(callbackTurn).toMatchObject({
      origin: "operator",
      scheduledJobs: ["timer-post839"],
    });
    expect(turnIsInside(callbackTurn)).toBe(true);

    // One-shot timer is already deleted from the cron store (readJob returns undefined); maker stamp lets the send pass.
    expect(
      await harnessTargetRefusal(
        {
          cfg,
          targetSessionKey: CODER_696,
          sender: { sessionKey: ARC_LEAD, sandboxed: false, origin: callbackTurn },
        },
        {
          readTarget: () => ({ origin: "operator" }),
          scheduled: {
            readJob: async () => undefined,
            makerIsOwnAgent: () => true,
            isSessionSandboxed: async () => false,
          },
        },
      ),
    ).toBeUndefined();
  });
});

/**
 * A coding harness's failure notice, from the notice's own sender to the turn it wakes and the turn that one's message
 * wakes, on rows as an install keeps them: the operator's own dashboard chat records no origin, a lead and a harness
 * record the origin of the turn that started them, and a harness's row has no last turn.
 */
describe("a harness's failure notice and the message sent from the turn it wakes", () => {
  type Delivered = Parameters<NonNullable<NonNullable<Parameters<typeof tellOfHeldHarnessTurn>[1]>["deliver"]>>[0];
  const TOOLS = ["exec", "logs_query", "sessions_list", "subagents", "journal", "timer"];

  beforeEach(() => {
    resetEmptyHarnessTurnState();
  });

  function refusedTools(sessionKey: string, turn: TurnOrigin): string[] {
    const runId = `run-tools-${sessionKey}`;
    const release = holdRunTurnOrigin(runId, turn, sessionKey);
    try {
      return TOOLS.filter((toolName) => !checkOutsideTurnToolCall({ toolName, runId, sessionKey }).allowed);
    } finally {
      release();
    }
  }

  /** The turn a delivered notice starts, read as the queue's dispatch gives it to a run. */
  function noticeTurn(delivered: Delivered): TurnOrigin {
    const { input } = delivered;
    if (input.kind !== "system") {
      throw new Error("a harness notice is a system input");
    }
    return readTurnOrigin({
      sessionKey: delivered.sessionKey,
      inputSystemEntry: { type: input.type, text: input.text, data: input.data },
      ...systemInputProvenance(input),
    });
  }

  /** What each session is told when a message to the harness failed because its session could not be resumed. */
  async function heldNotices(spawnedBy: string, sender: string): Promise<Delivered[]> {
    const delivered: Delivered[] = [];
    await tellOfHeldHarnessTurn(
      {
        sessionKey: CODER_4F7,
        runId: "run-held",
        entry: { spawnedBy } as SessionEntry,
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: sender,
          sourceTool: "teammate",
          origin: "operator",
        },
        message: resumeHeldMessage("the model is not known"),
      },
      {
        deliver: async (params) => {
          delivered.push(params);
          return { deliveryId: `d-${delivered.length}`, status: "queued" };
        },
      },
    );
    return delivered;
  }

  it("a held notice to the operator's own chat keeps its tools, and so does the lead it then messages", async () => {
    const notices = await heldNotices(MAI, OPS_LEAD);
    expect(notices.map((notice) => notice.sessionKey)).toEqual([OPS_LEAD, MAI]);
    for (const notice of notices) {
      const turn = noticeTurn(notice);
      expect(turn).toMatchObject({ origin: "operator", passedOn: true });
      expect(refusedTools(notice.sessionKey, turn)).toEqual([]);
    }

    const ownerTurn = noticeTurn(notices[1]);
    const opsTurn = teammateHop(MAI, ownerTurn, OPS_LEAD);
    expect(opsTurn).toMatchObject({ origin: "operator", passedOn: true });
    expect(refusedTools(OPS_LEAD, opsTurn)).toEqual([]);
    const backToOwner = teammateHop(OPS_LEAD, opsTurn, MAI);
    expect(refusedTools(MAI, backToOwner)).toEqual([]);
  });

  it("a failed run's notice to a lead keeps its tools, and so do the lead it messages and the reply", () => {
    const delivered: Delivered[] = [];
    const relay = startAcpSpawnParentStreamRelay({
      runId: "run-failed",
      parentSessionKey: OPS_LEAD,
      childSessionKey: CODER_4F7,
      agentId: "agy-pc",
      deps: {
        deliverSystemSessionInput: async (params) => {
          delivered.push(params);
          return { deliveryId: "d-failed", status: "queued" };
        },
        hasRunningTurn: () => false,
        noteManagerTold: () => {},
      },
    });
    emitAgentEvent({ runId: "run-failed", stream: "lifecycle", data: { phase: "error", error: "not found" } });
    relay.dispose();
    expect(delivered).toHaveLength(1);

    const opsTurn = noticeTurn(delivered[0]);
    expect(refusedTools(OPS_LEAD, opsTurn)).toEqual([]);
    const arcTurn = teammateHop(OPS_LEAD, opsTurn, ARC_LEAD);
    expect(refusedTools(ARC_LEAD, arcTurn)).toEqual([]);
    expect(refusedTools(OPS_LEAD, teammateHop(ARC_LEAD, arcTurn, OPS_LEAD))).toEqual([]);
  });

  it.each<MessageOrigin>(["contact", "group", "phone", "hook", "cron", "api", "remote"])(
    "a harness a %s started gives neither the operator's chat nor the lead it messages any of them",
    async (messageOrigin) => {
      store.set(CODER_4F7, { sessionId: "s-4f7", messageOrigin, spawnedBy: MAI });
      const toOwner = (await heldNotices(MAI, OPS_LEAD)).find((notice) => notice.sessionKey === MAI);
      if (!toOwner) {
        throw new Error("the operator's chat was not told");
      }
      const ownerTurn = noticeTurn(toOwner);
      expect(turnIsInside(ownerTurn)).toBe(false);
      expect(refusedTools(MAI, ownerTurn)).toEqual(TOOLS);
      expect(refusedTools(OPS_LEAD, teammateHop(MAI, ownerTurn, OPS_LEAD))).toEqual(TOOLS);
    },
  );

  it("a harness whose row records no origin gives none either", async () => {
    store.set(CODER_4F7, { sessionId: "s-4f7", spawnedBy: MAI });
    const notices = await heldNotices(MAI, OPS_LEAD);
    expect(notices.map((notice) => notice.sessionKey)).toEqual([OPS_LEAD, MAI]);
    for (const notice of notices) {
      expect(refusedTools(notice.sessionKey, noticeTurn(notice))).toEqual(TOOLS);
    }
  });
});
