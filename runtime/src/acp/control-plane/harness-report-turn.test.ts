/**
 * A coding harness's report to its starter (`manager_respond`) and its own `teammate` sends between Arc's prompts
 * carry one origin, the runtime's report on its work (`reportTurnFor`, `agents/turn-origin.ts`), the same the
 * parent-stream relay gives. The #176 re-check (Bram 13:44, P1): a copy of that rule kept the harness's last settled
 * turn and dropped the session's own origin, so a harness an outside turn started reported as the operator's after an
 * operator turn, and its manager could then drive it.
 *
 * Read by the real readers (`agents/turn-origin.ts`, `sessions/session-origin.ts`) over a stated store, through the
 * actor `manager_respond` and the send door ask (`mcp-server/session-actor.ts`).
 */
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  transcripts: new Map<string, string>(),
  unreadable: false,
}));

vi.mock("../../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/store.js")>()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    if (store.unreadable) {
      throw new Error("store will not read");
    }
    const entry = store.rows.get(sessionKey);
    return entry ? { key: sessionKey, entry } : undefined;
  },
}));

vi.mock("../../sessions/transcript-tail-text.js", () => ({
  readTranscriptTailText: (transcriptPath: string) => store.transcripts.get(path.basename(transcriptPath, ".jsonl")),
}));

vi.mock("../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

const { holdHarnessTurnOrigin, readHarnessReportTurn, resetHarnessTurnOriginsForTests } =
  await import("./harness-turn-origin.js");
const { reportTurnFor, resetRunTurnOriginsForTest } = await import("../../agents/turn-origin.js");
const { resetSessionLastTurnsForTests } = await import("../../agents/pi-embedded-runner/run/session-last-turn.js");
const { harnessSessionActor } = await import("../../mcp-server/session-actor.js");
const { insideTurnDrives } = await import("../../agents/tools/policy/operator-devices.js");
const { resolveTurnOrigin, turnIsInside, turnProvenanceStamp } = await import("../../sessions/message-origin.js");
type TurnOrigin = import("../../sessions/message-origin.js").TurnOrigin;

const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const MANAGER = "agent:arc-manager:subagent:lead-1";
const OPERATOR: TurnOrigin = { origin: "operator", passedOn: false };
const LOCAL = { isHosted: () => false, isLocalAgent: () => true, isSharedChat: () => false, isContactsChat: () => false };

/** The harness session's row: the origin it was started with, and optionally its latest turn's start. */
function harnessRow(started: "operator" | "contact" | undefined, latest?: "operator" | "contact" | "none") {
  const turnStartId = "turn-h1";
  if (latest) {
    store.transcripts.set(
      "s-h",
      JSON.stringify({
        type: "message",
        id: "m-h",
        message: { role: "user", content: [{ type: "text", text: "work" }], playerOneTurnStart: turnStartId },
      }),
    );
  }
  store.rows.set(HARNESS, {
    sessionId: "s-h",
    spawnedBy: MANAGER,
    ...(started ? { messageOrigin: started } : {}),
    ...(latest
      ? { lastTurnStart: { sessionId: "s-h", turnStartId, ...(latest === "none" ? {} : { origin: latest }) } }
      : {}),
  });
}

/** A turn of the harness, held as Arc delivers its prompt, then settled. */
function settledTurn(runId: string, origin: TurnOrigin): void {
  holdHarnessTurnOrigin({ sessionKey: HARNESS, runId, origin })();
}

/** What `manager_respond` stamps the report with, through the real actor. */
function report(): { runId?: string; origin: TurnOrigin } {
  const actor = harnessSessionActor({
    sessionKey: HARNESS,
    starterSessionKey: MANAGER,
    agentId: "claude",
    credentialId: "hs_test",
  } as Parameters<typeof harnessSessionActor>[0]);
  const turn = actor.reportTurn?.();
  if (!turn) {
    throw new Error("a harness actor reports");
  }
  return turn;
}

/** The manager's turn the report wakes: one session's message to another, carrying the report's stamp. */
function wokenManagerTurn(reported: TurnOrigin): TurnOrigin {
  return resolveTurnOrigin({
    messageOrigin: turnProvenanceStamp(reported).origin,
    fromAnotherSession: true,
    systemEntry: false,
    entry: { provenanceKind: "inter_session" },
  });
}

afterEach(() => {
  store.rows.clear();
  store.transcripts.clear();
  store.unreadable = false;
  resetHarnessTurnOriginsForTests();
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
});

describe("a harness report carries one origin (the #176 re-check)", () => {
  it("a harness an outside turn started, whose last settled turn was the operator's, reports as outside", () => {
    harnessRow("contact");
    settledTurn("run-operator", OPERATOR);
    const reported = report().origin;
    expect(reported.origin).toBe("contact");
    expect(turnIsInside(reported)).toBe(false);
    // And its manager, woken by it, may not start, message or steer a harness, nor reach the PC.
    const woken = wokenManagerTurn(reported);
    expect(insideTurnDrives({ sessionKey: MANAGER, turn: woken }, LOCAL)).toBe(false);
  });

  it("gives the answer the parent-stream relay gives (`reportTurnFor`), so both report paths agree", () => {
    harnessRow("contact");
    settledTurn("run-operator", OPERATOR);
    expect(report().origin).toEqual(reportTurnFor({ sessionKey: HARNESS }));
  });

  it("while a turn runs: its run, still narrowed by the session's own origin", () => {
    harnessRow("contact");
    const release = holdHarnessTurnOrigin({ sessionKey: HARNESS, runId: "run-now", origin: OPERATOR });
    const turn = report();
    expect(turn.runId).toBe("run-now");
    expect(turn.origin.origin).toBe("contact");
    release();
  });

  it("control: an operator-started harness after an operator turn reports inside, and its manager may drive it", () => {
    harnessRow("operator");
    settledTurn("run-operator", OPERATOR);
    const reported = report().origin;
    expect(reported.origin).toBe("operator");
    expect(insideTurnDrives({ sessionKey: MANAGER, turn: wokenManagerTurn(reported) }, LOCAL)).toBe(true);
  });

  it("an operator-started harness whose last turn a contact's message started reports as the contact's", () => {
    harnessRow("operator");
    settledTurn("run-contact", { origin: "contact", passedOn: true });
    expect(report().origin.origin).toBe("contact");
  });

  it("a session whose latest recorded turn had no origin reports outside, whatever this process held", () => {
    harnessRow("operator", "none");
    settledTurn("run-operator", OPERATOR);
    expect(report().origin.origin).toBeUndefined();
  });

  it("a store that will not read reports outside, marked unreadable", () => {
    harnessRow("operator");
    settledTurn("run-operator", OPERATOR);
    store.unreadable = true;
    const reported = report().origin;
    expect(reported.origin).toBeUndefined();
    expect(reported.unreadable).toBe(true);
  });

  it("a turn the inside rule refused for its door-default mark never reports as inside", () => {
    harnessRow(undefined);
    settledTurn("run-door", { origin: "operator", passedOn: false, doorDefault: true });
    const reported = report().origin;
    expect(reported.origin).toBeUndefined();
    expect(turnIsInside(wokenManagerTurn(reported))).toBe(false);
  });
});

describe("after a restart (no run this process knows of)", () => {
  it("takes the latest turn's outside origin over the row's operator one", () => {
    harnessRow("operator", "contact");
    expect(report().origin.origin).toBe("contact");
  });

  it("an outside-started harness stays outside", () => {
    harnessRow("contact", "operator");
    expect(report().origin.origin).toBe("contact");
  });

  it("control: an operator-started harness whose latest turn was the operator's reports inside", () => {
    harnessRow("operator", "operator");
    expect(report().origin.origin).toBe("operator");
  });

  it("a harness whose row records nothing reports outside", () => {
    harnessRow(undefined);
    expect(report().origin.origin).toBeUndefined();
  });
});
