import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The queued-message diagnostic names the chat, not only pi's session id.
 *
 * The 0.3.206 integration-2 probe sent a second message into a chat while its
 * first run was still working, and the line an operator would trace it with read
 * `message queued: sessionId=364207e5-... sessionKey=unknown
 * source=pi-embedded-runner queueDepth=1 sessionState=idle` (finding 8). The
 * behaviour was correct; the trail was not. A pi session id names a chat in no
 * surface an operator has -- not the sidebar, not `sessions.list`, not a session
 * key in a log line above it -- so the one line that says a turn was queued said
 * nothing about which conversation queued it.
 *
 * The runner holds the key already: `setActiveEmbeddedRun` records it beside the
 * handle, from the run's own params. These pin that the queue and steer paths
 * read it from there.
 */

const loggerMocks = vi.hoisted(() => ({
  lines: [] as string[],
  entries: [] as Array<{ level: string; line: string }>,
}));

// The diagnostic subsystem logger, recorded rather than rendered. `isEnabled`
// answers true because the line under test is a debug line and the assertion is
// about its text.
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  const createSubsystemLogger = (subsystem: string): unknown => {
    const record = (level: string) => (message: string) => {
      const line = `[${subsystem}] ${message}`;
      loggerMocks.lines.push(line);
      loggerMocks.entries.push({ level, line });
    };
    return {
      subsystem,
      isEnabled: () => true,
      trace: record("trace"),
      debug: record("debug"),
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
      fatal: record("fatal"),
      raw: record("raw"),
      child: (name: string) => createSubsystemLogger(`${subsystem}:${name}`),
    };
  };
  return { ...actual, createSubsystemLogger };
});

const { resetDiagnosticStateForTest } = await import("../../logging/diagnostic.js");
const { __testing, queueEmbeddedPiMessage, setActiveEmbeddedRun, steerCustomEmbeddedPiMessage } =
  await import("./runs.js");
const { __testing: gatewayTesting } = await import("../session-input/gateway.js");
const { holdRunTurnOrigin } = await import("../turn-origin.js");
type QueuedSessionInput = import("../session-input/types.js").QueuedSessionInput;

const SESSION_ID = "364207e5-1874-414d-b894-9d999809077f";
const SESSION_KEY = "agent:agent-test-1:probe-int2-b1-1788817397";

/** A run that is streaming and not compacting: the state a message queues into. */
function streamingHandle() {
  return {
    queueMessage: async () => undefined,
    steerCustom: (message: unknown) => message as object,
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => undefined,
  };
}

function queuedLines(): string[] {
  return loggerMocks.lines.filter((line) => line.includes("message queued:"));
}

function steerRefusalLines(): string[] {
  return loggerMocks.lines.filter((line) => line.includes("steer batch failed:"));
}

beforeEach(() => {
  loggerMocks.lines.length = 0;
  loggerMocks.entries.length = 0;
  __testing.resetActiveEmbeddedRuns();
  resetDiagnosticStateForTest();
});

afterEach(() => {
  __testing.resetActiveEmbeddedRuns();
  resetDiagnosticStateForTest();
});

describe("the queued-message diagnostic", () => {
  it("names the session key of the run the message was queued onto", () => {
    const handle = streamingHandle();
    setActiveEmbeddedRun(SESSION_ID, handle as never, SESSION_KEY, "agent-test-1");

    expect(queueEmbeddedPiMessage(SESSION_ID, "B-DONE please")).toBe(true);

    const lines = queuedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`sessionId=${SESSION_ID}`);
    expect(lines[0]).toContain(`sessionKey=${SESSION_KEY}`);
    expect(lines[0]).not.toContain("sessionKey=unknown");
    expect(lines[0]).toContain("source=pi-embedded-runner");
  });

  it("names it on the steer path too", () => {
    const handle = streamingHandle();
    setActiveEmbeddedRun(SESSION_ID, handle as never, SESSION_KEY, "agent-test-1");

    steerCustomEmbeddedPiMessage(SESSION_ID, { customType: "probe", content: "hello" });

    const lines = queuedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`sessionKey=${SESSION_KEY}`);
  });

  it("still says unknown when the run itself was registered without a key", () => {
    // The honest floor: the line reports what the runner holds, and a run
    // started with no session key has none to report. It does not invent one.
    const handle = streamingHandle();
    setActiveEmbeddedRun(SESSION_ID, handle as never, undefined, "agent-test-1");

    expect(queueEmbeddedPiMessage(SESSION_ID, "no key here")).toBe(true);

    expect(queuedLines()[0]).toContain("sessionKey=unknown");
  });
});

/**
 * The same defect, one function along.
 *
 * The 0.3.206 integration-3 probe re-read the queued line fixed above and found
 * its sibling untouched: `[diagnostic] steer batch failed: sessionId=01743a48-...
 * reason=no_active_run` (abnormality 4), which names a pi session id and nothing
 * else. `no_active_run` is the hard case for this line -- the run whose info
 * carried the key has already gone -- so the caller's own canonical key is the
 * first source and the run's recorded key the fallback.
 */
describe("the steer refusal diagnostic", () => {
  it("names the chat from the caller's key when the run has already ended", () => {
    // No active run at all: exactly the probe's line.
    steerCustomEmbeddedPiMessage(SESSION_ID, { customType: "probe", content: "hello" }, { sessionKey: SESSION_KEY });

    const lines = steerRefusalLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`sessionId=${SESSION_ID}`);
    expect(lines[0]).toContain(`sessionKey=${SESSION_KEY}`);
    expect(lines[0]).toContain("reason=no_active_run");
    expect(lines[0]).not.toContain("sessionKey=unknown");
  });

  it("falls back to the key the run itself registered", () => {
    const handle = { ...streamingHandle(), isStreaming: () => false };
    setActiveEmbeddedRun(SESSION_ID, handle as never, SESSION_KEY, "agent-test-1");

    // No caller key: the runner's own record answers instead.
    expect(steerCustomEmbeddedPiMessage(SESSION_ID, { customType: "probe", content: "hello" })).toBeNull();

    const lines = steerRefusalLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`sessionKey=${SESSION_KEY}`);
    expect(lines[0]).toContain("reason=not_streaming");
  });

  it("still says unknown when neither the caller nor the run holds a key", () => {
    // The honest floor, as on the queue path: it reports, it does not invent.
    steerCustomEmbeddedPiMessage(SESSION_ID, { customType: "probe", content: "hello" });

    expect(steerRefusalLines()[0]).toContain("sessionKey=unknown");
  });
});
/**
 * The caller, not only the formatter.
 *
 * The 0.3.206 integration-4 probe re-read the line the fix above added and
 * found it saying `sessionKey=unknown` on both routes it tried, `chat.send` and
 * the `agent` RPC (FAIL 1). The ladder was right and nothing climbed it: the one
 * user-message steer call site is the session-input drain, which holds the
 * canonical key -- it uses it two lines earlier for `nextRun.sessionKey` -- and
 * never passed it. These pin the caller.
 */
describe("the steer refusal diagnostic, from the drain that raised it", () => {
  function queuedUserInput(): QueuedSessionInput {
    return {
      deliveryId: "delivery-int4",
      sessionKey: SESSION_KEY,
      idempotencyKey: "probe-int4-second-message",
      inputKind: "user",
      payload: { version: 1, input: { kind: "user", text: "second message" } },
      attempts: 0,
      availableAt: 0,
      createdAt: 0,
      updatedAt: 0,
    };
  }

  function queuedSystemInput(): QueuedSessionInput {
    return {
      ...queuedUserInput(),
      deliveryId: "delivery-int4-system",
      inputKind: "system",
      payload: {
        version: 1,
        input: { kind: "system", type: "system-notice", text: "runtime event" },
      },
    };
  }

  it("names the chat when the user message finds no active run", () => {
    // The probe's exact shape: the first run ended between the queue and the
    // steer, so the runner holds no key and only the caller's does.
    expect(
      gatewayTesting.steerQueuedSessionInputIntoActiveRun({
        sessionId: SESSION_ID,
        sessionKey: SESSION_KEY,
        item: queuedUserInput(),
        callbacks: { onDrained: () => undefined, onLost: () => undefined },
      }),
    ).toBe(false);

    const lines = steerRefusalLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`sessionId=${SESSION_ID}`);
    expect(lines[0]).toContain(`sessionKey=${SESSION_KEY}`);
    expect(lines[0]).toContain("reason=no_active_run");
    expect(lines[0]).not.toContain("sessionKey=unknown");
  });

  it("names it for a typed system entry too", () => {
    expect(
      gatewayTesting.steerQueuedSessionInputIntoActiveRun({
        sessionId: SESSION_ID,
        sessionKey: SESSION_KEY,
        item: queuedSystemInput(),
        callbacks: { onDrained: () => undefined, onLost: () => undefined },
      }),
    ).toBe(false);

    const lines = steerRefusalLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`sessionKey=${SESSION_KEY}`);
    expect(lines[0]).not.toContain("sessionKey=unknown");
  });

  it("still steers into a live run that registered no key of its own", () => {
    // Naming the chat is a diagnostic, not an authority claim. The origin gate
    // compares two identified sources; a run with no recorded key and a caller
    // with no origin give it nothing to compare, so the steer goes through
    // exactly as it did before the key was supplied.
    // The steer that reaches a live run in production: a teammate's message, stamped with its sender's inside origin
    // (`team-chat/runtime.ts:508`, `turnProvenanceStamp`), into a run whose handle names its run (`attempt.ts`,
    // `queue-handle.ts`) and holds its inside origin (`run.ts`, `holdRunTurnOrigin`): the push-time check
    // (T-inside-rule) lets it in. A run with no key still steers.
    const steerCustom = vi.fn((message: unknown) => message as object);
    setActiveEmbeddedRun(
      SESSION_ID,
      { ...streamingHandle(), steerCustom, runId: "run-int4-inside" } as never,
      undefined,
      "agent-test-1",
    );
    const release = holdRunTurnOrigin("run-int4-inside", { origin: "operator", passedOn: false });
    const item = queuedUserInput();
    item.payload = {
      version: 1,
      input: {
        kind: "user",
        text: "second message",
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:lead:main",
          sourceTool: "teammate",
          origin: "operator",
        },
      },
    } as QueuedSessionInput["payload"];

    try {
      expect(
        gatewayTesting.steerQueuedSessionInputIntoActiveRun({
          sessionId: SESSION_ID,
          sessionKey: SESSION_KEY,
          item,
          callbacks: { onDrained: () => undefined, onLost: () => undefined },
        }),
      ).toBe(true);
    } finally {
      release();
    }

    expect(steerCustom).toHaveBeenCalledOnce();
    expect(steerRefusalLines()).toHaveLength(0);
  });

  it("logs active-run steer refusals at info once per delivery per reason, while keeping no_active_run and repeats at debug", () => {
    // 1. no_active_run stays at debug.
    steerCustomEmbeddedPiMessage(
      SESSION_ID,
      { customType: "probe", content: "idle" },
      { sessionKey: SESSION_KEY, steerId: "delivery-idle" },
    );
    expect(
      loggerMocks.entries.filter((e) => e.line.includes("steer batch failed:") && e.line.includes("no_active_run")),
    ).toEqual([expect.objectContaining({ level: "debug" })]);

    // 2. origin_mismatch (inside input into outside turn) logs at info on first refusal, debug on repeat for same delivery.
    const release = holdRunTurnOrigin("run-outside-webhook", { origin: "webhook", passedOn: false });
    try {
      setActiveEmbeddedRun(
        SESSION_ID,
        { ...streamingHandle(), runId: "run-outside-webhook" } as never,
        SESSION_KEY,
        "agent-test-1",
      );
      loggerMocks.entries.length = 0;
      const item = queuedUserInput();
      item.deliveryId = "delivery-origin-1";
      item.payload = {
        version: 1,
        input: {
          kind: "user",
          text: "pool order",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:ops-manager:subagent:lead",
            sourceTool: "teammate",
            origin: "operator",
          },
        },
      } as QueuedSessionInput["payload"];
      const refused: string[] = [];

      expect(
        gatewayTesting.steerQueuedSessionInputIntoActiveRun({
          sessionId: SESSION_ID,
          sessionKey: SESSION_KEY,
          item,
          callbacks: {
            onDrained: () => undefined,
            onLost: () => undefined,
            onRefused: (reason) => refused.push(reason),
          },
        }),
      ).toBe(false);
      // Second attempt for the same delivery and same reason downgrades to debug.
      expect(
        gatewayTesting.steerQueuedSessionInputIntoActiveRun({
          sessionId: SESSION_ID,
          sessionKey: SESSION_KEY,
          item,
          callbacks: {
            onDrained: () => undefined,
            onLost: () => undefined,
            onRefused: (reason) => refused.push(reason),
          },
        }),
      ).toBe(false);

      expect(refused).toEqual(["origin_mismatch", "origin_mismatch"]);
      const originLogs = loggerMocks.entries.filter((e) => e.line.includes("steer batch failed:"));
      expect(originLogs).toHaveLength(2);
      expect(originLogs[0]).toMatchObject({
        level: "info",
        line: expect.stringContaining("reason=origin_mismatch (inside input, outside turn)"),
      });
      expect(originLogs[1]).toMatchObject({
        level: "debug",
        line: expect.stringContaining("reason=origin_mismatch (inside input, outside turn)"),
      });

      // 3. A different refusal reason for the same delivery logs once at info again.
      loggerMocks.entries.length = 0;
      setActiveEmbeddedRun(
        SESSION_ID,
        { ...streamingHandle(), isStreaming: () => false } as never,
        SESSION_KEY,
        "agent-test-1",
      );
      steerCustomEmbeddedPiMessage(
        SESSION_ID,
        { customType: "probe", content: "busy" },
        { sessionKey: SESSION_KEY, steerId: "delivery-origin-1" },
      );
      expect(loggerMocks.entries.filter((e) => e.line.includes("steer batch failed:"))).toEqual([
        expect.objectContaining({ level: "info", line: expect.stringContaining("reason=not_streaming") }),
      ]);

      // 4. quietRefusal stays silent (never logs at info).
      loggerMocks.entries.length = 0;
      steerCustomEmbeddedPiMessage(
        SESSION_ID,
        { customType: "probe", content: "quiet" },
        { sessionKey: SESSION_KEY, steerId: "delivery-quiet", quietRefusal: true },
      );
      expect(loggerMocks.entries.filter((e) => e.line.includes("steer batch failed:"))).toHaveLength(0);
    } finally {
      release();
    }
  });
});
