/**
 * Whether a command-line run may start for turns read from their run's fields (`cliRunRefusalForTurn`,
 * `agents/cli-owner-turn.ts`), with the session stores stated by the test: a heartbeat in its own session, scheduled
 * jobs as the scheduler builds their turn (`cron/isolated-agent/run.ts`), the owner in a group, and a phone call.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageOrigin } from "../sessions/message-origin.js";

const hoisted = vi.hoisted(() => ({
  origins: new Map<string, string>(),
  sharedChats: new Set<string>(),
  hosted: new Set<string>(),
}));

/** The readers that return a yes or no; every other reader returns nothing. */
const BOOLEAN_READERS = new Set(["readSessionAgentCreated", "readSessionSharedChat", "readSessionLastTurnRecorded"]);

vi.mock("../sessions/session-origin.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const stubbed: Record<string, unknown> = { ...actual };
  for (const [name, value] of Object.entries(actual)) {
    if (typeof value !== "function" || !name.startsWith("read")) {
      continue;
    }
    stubbed[name] = BOOLEAN_READERS.has(name) ? () => false : () => undefined;
  }
  stubbed.readSessionOrigin = (sessionKey: string) => hoisted.origins.get(sessionKey);
  stubbed.readSessionSharedChat = (sessionKey: string) => hoisted.sharedChats.has(sessionKey);
  return stubbed;
});
vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey && hoisted.hosted.has(sessionKey) ? { context: null } : null,
}));
vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));

const { cliRunRefusalForTurn } = await import("./cli-owner-turn.js");
const { markCliOwnerRun, resetCliOwnerRunsForTest } = await import("./cli-owner-runs.js");

type Turn = Parameters<typeof cliRunRefusalForTurn>[0]["turn"];

const MAIN = "agent:main:main";
const SENTRY = "agent:main:main:sentry";
const CRON = "agent:main:cron:job-1";
const GROUP = "agent:main:telegram:group:-1001";

let runCount = 0;
const nextRunId = () => `run-${++runCount}`;

const refusalFor = (turn: Turn, sessionKey: string, runId = nextRunId()) =>
  cliRunRefusalForTurn({ turn, sessionKey, runId, agentId: "main", cfg: {} });

beforeEach(() => {
  hoisted.origins.clear();
  hoisted.sharedChats.clear();
  hoisted.hosted.clear();
  resetCliOwnerRunsForTest();
});

describe("a heartbeat in its own session", () => {
  const HEARTBEAT: Turn = {
    run: {
      trigger: "heartbeat",
      inputProvenance: { kind: "internal_system", sourceChannel: "heartbeat", sourceTool: "sentry.heartbeat" },
    },
  };

  const withHeartbeatMark = <T>(runId: string, forSessionKey: string, body: () => T): T => {
    const release = markCliOwnerRun(runId, { kind: "isolated-heartbeat", forSessionKey });
    try {
      return body();
    } finally {
      release();
    }
  };

  it("is refused without the heartbeat mark", () => {
    hoisted.origins.set(MAIN, "operator");
    expect(refusalFor(HEARTBEAT, SENTRY)).toBe("not-owners");
  });

  it("is refused on an isolated :SENTRY key without the isolated-heartbeat mark, even under another door mark", () => {
    hoisted.origins.set(MAIN, "operator");
    expect(refusalFor(HEARTBEAT, `${MAIN}:SENTRY`)).toBe("not-owners");
    const runId = nextRunId();
    const release = markCliOwnerRun(runId, { kind: "browser-voice" });
    try {
      expect(refusalFor(HEARTBEAT, SENTRY, runId)).toBe("not-owners");
    } finally {
      release();
    }
  });

  it("is allowed with the mark, judged as a heartbeat of the owner's session it is for", () => {
    hoisted.origins.set(MAIN, "operator");
    const runId = nextRunId();
    expect(withHeartbeatMark(runId, MAIN, () => refusalFor(HEARTBEAT, SENTRY, runId))).toBeUndefined();
    // The mark ends with the run.
    expect(refusalFor(HEARTBEAT, SENTRY, runId)).toBe("not-owners");
  });

  it("is refused with the mark when the session it is for is a contact's", () => {
    hoisted.origins.set(MAIN, "contact");
    const runId = nextRunId();
    expect(withHeartbeatMark(runId, MAIN, () => refusalFor(HEARTBEAT, SENTRY, runId))).toBe("not-owners");
  });

  it("is refused with the mark when the session it is for is a channel's direct chat that records no origin", () => {
    const runId = nextRunId();
    expect(withHeartbeatMark(runId, "agent:main:telegram:direct:5", () => refusalFor(HEARTBEAT, SENTRY, runId))).toBe(
      "not-owners",
    );
  });

  it("is refused with the mark when the events that woke it carry a contact's origin", () => {
    hoisted.origins.set(MAIN, "operator");
    const turn: Turn = {
      run: {
        trigger: "heartbeat",
        inputProvenance: { kind: "internal_system", sourceTool: "scheduled-event", origin: "contact" },
      },
    };
    const runId = nextRunId();
    expect(withHeartbeatMark(runId, MAIN, () => refusalFor(turn, SENTRY, runId))).toBe("not-owners");
  });

  it("is allowed with the mark when the events that woke it carry the owner's origin", () => {
    hoisted.origins.set(MAIN, "operator");
    const turn: Turn = {
      run: {
        trigger: "heartbeat",
        inputProvenance: { kind: "internal_system", sourceTool: "scheduled-event", origin: "operator" },
      },
    };
    const runId = nextRunId();
    expect(withHeartbeatMark(runId, MAIN, () => refusalFor(turn, SENTRY, runId))).toBeUndefined();
  });

  it("is refused with the mark when the session it is for is a shared chat", () => {
    const sharedKey = "agent:main:shared-room";
    hoisted.origins.set(sharedKey, "operator");
    hoisted.sharedChats.add(sharedKey);
    const runId = nextRunId();
    expect(withHeartbeatMark(runId, sharedKey, () => refusalFor(HEARTBEAT, `${sharedKey}:sentry`, runId))).toBe(
      "others-chat",
    );
  });

  it("is refused with the mark when the session it is for is hosted for another", () => {
    const hostedKey = "agent:main:hosted-chat";
    hoisted.origins.set(hostedKey, "operator");
    hoisted.hosted.add(hostedKey);
    const runId = nextRunId();
    expect(withHeartbeatMark(runId, hostedKey, () => refusalFor(HEARTBEAT, `${hostedKey}:sentry`, runId))).toBe(
      "others-chat",
    );
  });

  it("is allowed in the owner's own session without any mark", () => {
    hoisted.origins.set(MAIN, "operator");
    expect(refusalFor(HEARTBEAT, MAIN)).toBeUndefined();
  });
});

describe("a scheduled job's run, built as the scheduler builds it", () => {
  /** The turn `runCronIsolatedAgentTurn` gives `runCliAgent` for a job. */
  const scheduledTurn = (origin: MessageOrigin): Turn => ({
    run: {
      trigger: "cron",
      messageOrigin: origin,
      inputProvenance: {
        kind: "internal_system",
        sourceChannel: "cron",
        sourceTool: "cron.isolated_agent",
        origin,
      },
      scheduledJobs: ["job-1"],
      senderIsOwner: origin === "operator",
      messageChannel: "telegram",
    },
  });

  it("is allowed for the owner's own job", () => {
    expect(refusalFor(scheduledTurn("operator"), CRON)).toBeUndefined();
  });

  it("is refused for a hook's run", () => {
    const turn: Turn = {
      run: {
        trigger: "cron",
        messageOrigin: "hook",
        hookSourceId: "whk_test",
        inputProvenance: {
          kind: "internal_system",
          sourceChannel: "hook",
          sourceTool: "gateway.hooks.agent",
          origin: "hook",
        },
        senderIsOwner: false,
        messageChannel: "telegram",
      },
    };
    expect(refusalFor(turn, CRON)).toBe("not-owners");
  });

  it("is refused for a job made from outside", () => {
    expect(refusalFor(scheduledTurn("cron"), CRON)).toBe("not-owners");
  });

  it("is refused for the owner's job in a session a contact's turn started", () => {
    hoisted.origins.set(CRON, "contact");
    expect(refusalFor(scheduledTurn("operator"), CRON)).toBe("not-owners");
  });
});

describe("the owner's turn in a group", () => {
  const OWNER_ORIGIN = { origin: "operator", passedOn: false } as const;

  it("is allowed when the turn holds his words alone", () => {
    expect(refusalFor({ origin: OWNER_ORIGIN, ownersWordsOnly: true }, GROUP)).toBeUndefined();
  });

  it("is refused as a chat where others write when it does not", () => {
    expect(refusalFor({ origin: OWNER_ORIGIN }, GROUP)).toBe("others-chat");
    expect(refusalFor({ origin: OWNER_ORIGIN, ownersWordsOnly: false }, GROUP)).toBe("others-chat");
  });

  it("is refused when the words are not the owner's, his words alone or not", () => {
    expect(refusalFor({ origin: { origin: "group", passedOn: false }, ownersWordsOnly: true }, GROUP)).toBe(
      "not-owners",
    );
  });
});

describe("a phone call", () => {
  it("is refused as not the owner's, even from his own number with owner authority", () => {
    const turn: Turn = {
      run: { trigger: "user", senderIsOwner: true, ownerAuthoritySource: "connection", telephonyTurn: true },
    };
    expect(refusalFor(turn, MAIN)).toBe("not-owners");
  });

  it("differs from the owner's own dashboard turn only by being a call", () => {
    const turn: Turn = { run: { trigger: "user", senderIsOwner: true, ownerAuthoritySource: "connection" } };
    expect(refusalFor(turn, MAIN)).toBeUndefined();
  });
});
