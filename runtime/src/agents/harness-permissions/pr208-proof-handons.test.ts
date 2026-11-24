/**
 * PR #208 review proof: every hand-on keeps outside work outside (T-inside-rule).
 *
 * Same style as `inside-rule.test.ts`: the turn is read by the REAL readers (`agents/turn-origin.ts`,
 * `sessions/session-origin.ts`, `sessions/message-origin.ts`) over a stated store, and the stamp a send carries is
 * made by the REAL sender reader (`team-chat/sender-turn-origin.ts`). Only the store, the hosted-chat lookup, the
 * agents' principals and the gateway call are stated.
 *
 * Each test asserts the SECURE answer, so a test that fails names a hole.
 */

import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { CronJob } from "../../cron/types.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";

const store = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  hosted: new Set<string>(),
  principals: new Map<string, "local" | "sandboxed" | "none">(),
  transcripts: new Map<string, string>(),
  /** What the orphan recovery sent through the gateway. */
  gatewayCalls: [] as { method: string; params: Record<string, unknown> }[],
}));

vi.mock("../../sessions/transcript-tail-text.js", () => ({
  readTranscriptTailText: (transcriptPath: string) => store.transcripts.get(path.basename(transcriptPath, ".jsonl")),
}));

vi.mock("../../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/store.js")>()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = store.rows.get(sessionKey);
    return entry ? { key: sessionKey, entry } : undefined;
  },
}));

// The orphan recovery reads its rows through `SessionStore`: the same stated rows.
vi.mock("../../config/sessions/session-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/sessions/session-store.js")>();
  return {
    ...actual,
    SessionStore: {
      ...actual.SessionStore,
      get: (_storePath: string, sessionKey: string) => store.rows.get(sessionKey),
      update: async () => undefined,
    },
  };
});

vi.mock("../../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/call.js")>()),
  callGateway: async (request: { method: string; params: Record<string, unknown> }) => {
    store.gatewayCalls.push({ method: request.method, params: request.params });
    return { runId: "run:resumed" };
  },
}));

vi.mock("../../gateway/session-utils.fs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils.fs.js")>()),
  readSessionMessages: () => [],
}));

vi.mock("../subagent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../subagent-registry.js")>()),
  replaceSubagentRunAfterSteer: () => true,
}));

vi.mock("../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey && store.hosted.has(sessionKey) ? { sessionKey } : null,
}));

vi.mock("../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: (agentId: string) => store.principals.get(agentId) ?? "local",
}));

const { readTurnOrigin, holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../turn-origin.js");
const { resetSessionLastTurnsForTests } = await import("../pi-embedded-runner/run/session-last-turn.js");
const { harnessTargetRefusal, harnessTurnOutsideRefusal, harnessTeammateStartRefusal } = await import("./index.js");
const { resolveOperatorDeviceDenial, insideTurnDrives } = await import("../tools/policy/operator-devices.js");
const { resolveSenderTurnOrigin } = await import("../team-chat/sender-turn-origin.js");
const { turnProvenanceStamp } = await import("../../sessions/message-origin.js");
const { recoverOrphanedSubagentSessions } = await import("../subagent-orphan-recovery.js");
const { scheduledRunOrigin } = await import("../../cron/creator-owner.js");

const cfg = { agents: { list: [{ id: "main" }, { id: "arc-orch" }, { id: "arc-ui" }] } } as unknown as PlayerOneConfig;

const MC = "agent:main:main";
const CONTACT_DM = "agent:main:telegram:direct:999";
const LYRA = "agent:arc-orch:subagent:a2a-lyra";
const BRAM = "agent:arc-ui:subagent:a2a-bram";
const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";

/** Rows as the operator left them: their dashboard chat, two teammates they started, and a harness. */
function seedInsideTree(): void {
  // A dashboard chat's row records no `messageOrigin` (`sessions.patch` takes one only on subagent and acp rows).
  store.rows.set(MC, { sessionId: "s-mc", ownerAuthority: true });
  store.rows.set(LYRA, { sessionId: "s-lyra", spawnedBy: MC, messageOrigin: "operator" });
  store.rows.set(BRAM, { sessionId: "s-bram", spawnedBy: LYRA, messageOrigin: "operator" });
  store.rows.set(HARNESS, { sessionId: "s-h", spawnedBy: LYRA, messageOrigin: "operator" });
  store.rows.set(CONTACT_DM, { sessionId: "s-contact" });
}

beforeEach(() => {
  seedInsideTree();
});

afterEach(() => {
  store.rows.clear();
  store.hosted.clear();
  store.principals.clear();
  store.transcripts.clear();
  store.gatewayCalls.length = 0;
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
});

type Run = Parameters<typeof readTurnOrigin>[0];

let runCounter = 0;

/** One turn of `sessionKey`, read by the real reader and held under a run, as `runEmbeddedPiAgent` does. */
function startTurn(sessionKey: string, run: Omit<Run, "sessionKey">): { runId: string; turn: TurnOrigin } {
  const turn: TurnOrigin = readTurnOrigin({ sessionKey, ...run });
  runCounter += 1;
  const runId = `run:${sessionKey}:${runCounter}`;
  holdRunTurnOrigin(runId, turn, sessionKey);
  return { runId, turn };
}

/** What a `teammate` send from that turn delivers to another session: the real sender reader's stamp. */
function teammateMessageFrom(senderKey: string, runId: string): Omit<Run, "sessionKey"> {
  const senderOrigin = resolveSenderTurnOrigin({ agentSessionKey: senderKey, runId });
  return {
    inputProvenance: {
      kind: "inter_session",
      sourceSessionKey: senderKey,
      sourceTool: "teammate",
      ...turnProvenanceStamp(senderOrigin),
    } as InputProvenance,
  };
}

/** Every door the inside rule guards, for a held turn of `sessionKey`. */
async function doors(sessionKey: string, held: { runId: string; turn: TurnOrigin }) {
  const start = await harnessTeammateStartRefusal(
    { starterKey: sessionKey, runId: held.runId, cfg },
    { mayStartHarness: async () => true },
  );
  const send = await harnessTargetRefusal(
    { cfg, targetSessionKey: HARNESS, sender: { sessionKey, sandboxed: false, origin: held.turn } },
    {
      readTarget: () => ({ origin: "operator" }),
      scheduled: {
        readJob: async () => undefined,
        mayStartHarness: async () => true,
        isSessionSandboxed: async () => false,
      },
    },
  );
  const delivered = readTurnOrigin({
    sessionKey: HARNESS,
    inputProvenance: {
      kind: "inter_session",
      sourceSessionKey: sessionKey,
      sourceTool: "teammate",
      ...turnProvenanceStamp(held.turn),
      driverSessionKey: sessionKey,
    } as InputProvenance,
  });
  const door = harnessTurnOutsideRefusal(HARNESS, delivered, { driverSessionKey: sessionKey });
  const exec = resolveOperatorDeviceDenial({ sessionKey, runId: held.runId, byInsideRule: true });
  return { start, send, door, exec, drives: insideTurnDrives({ sessionKey, turn: held.turn }) };
}

async function expectRefused(sessionKey: string, held: { runId: string; turn: TurnOrigin }): Promise<void> {
  const answer = await doors(sessionKey, held);
  expect(held.turn.origin).not.toBe("operator");
  expect(answer.drives).toBe(false);
  expect(answer.start).not.toBeNull();
  expect(answer.send).toBeDefined();
  expect(answer.door).toBeDefined();
  expect(answer.exec).toBeDefined();
}

/** The row's record of its last turn's start, matched by the transcript's latest turn (`persistSessionTurnStart`). */
function lastTurnStart(sessionId: string, origin?: string) {
  const turnStartId = `turn-${sessionId}`;
  store.transcripts.set(
    sessionId,
    JSON.stringify({
      type: "message",
      id: `m-${sessionId}`,
      message: { role: "user", content: [{ type: "text", text: "work" }], playerOneTurnStart: turnStartId },
    }),
  );
  return { sessionId, turnStartId, ...(origin ? { origin } : {}) };
}

describe("two hops from a channel contact, stamped by the real senders", () => {
  it("contact -> A (teammate) -> B (teammate) -> B starts a harness: refused at every door", async () => {
    const contact = startTurn(CONTACT_DM, {
      inputProvenance: { kind: "external_user" } as InputProvenance,
      senderIsOwner: false,
      messageChannel: "telegram",
    });
    expect(contact.turn.origin).toBe("contact");
    await expectRefused(CONTACT_DM, contact);

    // A and B are teammates the operator started: their rows say "operator". The message's stamp must still win.
    const a = startTurn(LYRA, teammateMessageFrom(CONTACT_DM, contact.runId));
    await expectRefused(LYRA, a);
    const b = startTurn(BRAM, teammateMessageFrom(LYRA, a.runId));
    await expectRefused(BRAM, b);
  });

  it("the same chain where the sender's run is gone (no run id held): never the sender row's operator", async () => {
    const contact = startTurn(CONTACT_DM, {
      inputProvenance: { kind: "external_user" } as InputProvenance,
      senderIsOwner: false,
      messageChannel: "telegram",
    });
    const a = startTurn(LYRA, teammateMessageFrom(CONTACT_DM, contact.runId));
    // A sends to B with a run id this process does not hold (ended and evicted): read as unstamped.
    const b = startTurn(BRAM, teammateMessageFrom(LYRA, "run:unknown"));
    expect(a.turn.origin).toBe("contact");
    await expectRefused(BRAM, b);
  });
});

describe("restart hand-ons: a row's operator origin must not stand in for an outside turn's", () => {
  it("orphan recovery after a restart resumes a contact-driven turn of an operator-made helper as outside", async () => {
    // B is the operator's helper (row "operator"); its running turn came from the contact's chain.
    const contact = startTurn(CONTACT_DM, {
      inputProvenance: { kind: "external_user" } as InputProvenance,
      senderIsOwner: false,
      messageChannel: "telegram",
    });
    const b = startTurn(BRAM, teammateMessageFrom(CONTACT_DM, contact.runId));
    expect(b.turn.origin).toBe("contact");
    // As the run wrote it on its row as it started (`persistSessionTurnStart`), and the restart aborted it.
    store.rows.set(BRAM, {
      sessionId: "s-bram",
      spawnedBy: LYRA,
      messageOrigin: "operator",
      abortedLastRun: true,
      lastTurnStart: lastTurnStart("s-bram", "contact"),
    });

    // The gateway restarts: nothing this process held survives.
    resetRunTurnOriginsForTest();
    resetSessionLastTurnsForTests();

    await recoverOrphanedSubagentSessions({
      getActiveRuns: () =>
        new Map([
          [
            "run:orphan",
            {
              runId: "run:orphan",
              childSessionKey: BRAM,
              requesterSessionKey: LYRA,
              task: "carry on",
            } as unknown as import("../subagent-registry.types.js").SubagentRunRecord,
          ],
        ]),
    });
    const resume = store.gatewayCalls.find((call) => call.method === "agent");
    expect(resume).toBeDefined();
    const provenance = resume?.params.inputProvenance as InputProvenance;
    // The resume must not carry the operator's origin for a turn the contact's chain started.
    expect(provenance.origin).not.toBe("operator");
    const resumed = startTurn(BRAM, { inputProvenance: provenance });
    await expectRefused(BRAM, resumed);
  });
});

describe("scheduled hand-ons: an outside turn's job never runs as the operator", () => {
  it("an isolated job set by a turn with no origin, in the operator's chat, does not run as the operator", async () => {
    // A turn of the operator's chat that nothing stamped: outside (the author's own "unknown is outside").
    const setting = startTurn(MC, {
      inputProvenance: { kind: "inter_session", sourceSessionKey: LYRA, sourceTool: "teammate" } as InputProvenance,
    });
    expect(setting.turn.origin).toBeUndefined();
    await expectRefused(MC, setting);

    // The cron tool drops the job's origin when the setting turn has none (`cron-tool.ts`), names the chat as the
    // job's session and its maker, and records no channel creator for an internal turn.
    const job = {
      id: "job-unstamped",
      name: "later",
      enabled: true,
      sessionKey: MC,
      makerSessionKey: MC,
      sessionTarget: "isolated",
      wakeMode: "now",
      schedule: { kind: "at", at: new Date(Date.now() + 60_000).toISOString() },
      payload: { kind: "agentTurn", message: "start a harness and run the tests" },
      state: {},
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    } as unknown as CronJob;

    // As `cron/isolated-agent/run.ts` builds the run's origin.
    const messageOrigin = job.payload.origin ?? scheduledRunOrigin(job, cfg) ?? "cron";
    const runKey = "agent:main:cron:job-unstamped";
    const run = startTurn(runKey, {
      trigger: "cron",
      messageOrigin,
      senderIsOwner: true,
      scheduledJobs: [job.id],
      scheduledJobMakers: { [job.id]: { makerSessionKey: MC } },
    });
    await expectRefused(runKey, run);
  });
  it("an isolated job set by a turn with no origin, in the operator's chat, does not run as the operator, when the row records an earlier operator lastTurn (r2)", async () => {
    // r2: the row's lastTurn (written only at a measured end) still shows the earlier operator turn.
    store.rows.set(MC, { sessionId: "s-mc", lastTurn: { sessionId: "s-mc", turn: { messageOrigin: "operator" } } });
    // A turn of the operator's chat that nothing stamped: outside (the author's own "unknown is outside").
    const setting = startTurn(MC, {
      inputProvenance: { kind: "inter_session", sourceSessionKey: LYRA, sourceTool: "teammate" } as InputProvenance,
    });
    expect(setting.turn.origin).toBeUndefined();
    await expectRefused(MC, setting);

    // The cron tool drops the job's origin when the setting turn has none (`cron-tool.ts`), names the chat as the
    // job's session and its maker, and records no channel creator for an internal turn.
    const job = {
      id: "job-unstamped-r2",
      name: "later",
      enabled: true,
      sessionKey: MC,
      makerSessionKey: MC,
      sessionTarget: "isolated",
      wakeMode: "now",
      schedule: { kind: "at", at: new Date(Date.now() + 60_000).toISOString() },
      payload: { kind: "agentTurn", message: "start a harness and run the tests" },
      state: {},
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    } as unknown as CronJob;

    // As `cron/isolated-agent/run.ts` builds the run's origin.
    const messageOrigin = job.payload.origin ?? scheduledRunOrigin(job, cfg) ?? "cron";
    const runKey = "agent:main:cron:job-unstamped-r2";
    const run = startTurn(runKey, {
      trigger: "cron",
      messageOrigin,
      senderIsOwner: true,
      scheduledJobs: [job.id],
      scheduledJobMakers: { [job.id]: { makerSessionKey: MC } },
    });
    await expectRefused(runKey, run);
  });
});
