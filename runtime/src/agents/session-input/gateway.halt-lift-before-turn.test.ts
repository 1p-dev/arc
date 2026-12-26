import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { mutateSessionStoreEntry } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import type { DeliverSessionInputParams } from "./types.js";

/**
 * A message to a halted coding harness must lift the halt before its turn asks for an endpoint key, since a halted
 * session gets none. Here the turn asks for its key before its lifecycle start is saved, with the real queue, session
 * store, halt rule and seat-key check; only the run itself is played.
 */

const doubles = vi.hoisted(() => ({
  /** Called as a queued message is offered to the harness's running turn, of which there is none here. */
  onSteer: undefined as (() => Promise<void>) | undefined,
  /** How many of the next lifts fail, as a session store that cannot be written does. */
  failingLifts: 0,
  /** Called once the queue has read the halt and asked for its lift, before the lift reads or writes the row. */
  beforeLift: undefined as (() => Promise<void>) | undefined,
  /** Called when the lift has written the row, while the queue still awaits it. */
  duringLift: undefined as (() => void) | undefined,
  /** Called as a turn's preparation begins. */
  onPrepare: undefined as (() => void) | undefined,
  /** How many of the next turns are refused as they are dispatched, before anything of them is written. */
  refusedTurns: 0,
  /** The files prepared for a turn are let go: nothing will come back for them. */
  failAttachmentPreparation: vi.fn(async () => undefined),
  /** Called when a turn has its key, before its start is saved. */
  beforeStartSaved: undefined as (() => Promise<void>) | undefined,
  retryDelayMs: 1,
}));

vi.mock("../../arc-live/session-announce.js", () => ({ announceSessionRun: () => {} }));
vi.mock("../../journal/lifecycle-events.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../journal/lifecycle-events.js")>()),
  lifecycleEndOf: () => null,
  writeLifecycleTaskEvent: async () => {},
}));
vi.mock("../../acp/harness-steer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../acp/harness-steer.js")>()),
  harnessTurnIsComing: () => false,
  steerIntoHarnessTurnWhenItStarts: async () => {
    await doubles.onSteer?.();
    return "no-turn";
  },
}));
vi.mock("../../gateway/session-lifecycle-state.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../gateway/session-lifecycle-state.js")>();
  return {
    ...original,
    liftSessionHalt: async (params: Parameters<typeof original.liftSessionHalt>[0]) => {
      if (doubles.failingLifts > 0) {
        doubles.failingLifts -= 1;
        throw new Error("session store busy");
      }
      await doubles.beforeLift?.();
      const lifted = await original.liftSessionHalt(params);
      doubles.duringLift?.();
      return lifted;
    },
  };
});

const { persistGatewaySessionLifecycleEvent, resolveTurnSenderSession } =
  await import("../../gateway/session-lifecycle-state.js");
const { loadSessionEntry } = await import("../../gateway/session-utils.js");
const { resetHarnessSessionKeysForTests } = await import("../../seat-keys/harness-session-registry.js");
const { ensureHarnessSessionKey } = await import("../../seat-keys/harness-session.js");
const { fenceSessionForHalt, fenceSessionForRestart, liftHaltFence } = await import("../halt-fence.js");
const { createGatewaySessionInputDeliveryService } = await import("./gateway.js");
const { setResumedInputDelivery } = await import("./resumed-inputs.js");
const { createSessionInputQueueStore } = await import("./store.js");

const LEAD = "agent:main:subagent:arc-lead";
const OPS = "agent:main:subagent:ops-lead";
const CODER = "agent:codex:acp:6f1c2d3e-0000-4000-8000-000000000003";
const HALTED_AT = 5_000;

type Turn = { text: string; keyed: boolean };

let tempRoot = "";
let previousStateDir: string | undefined;
let turns: Turn[] = [];
let service: ReturnType<typeof createGatewaySessionInputDeliveryService>;
let unset: (() => void) | undefined;

/** One harness turn, in the order that lost the message: its key is asked for, then its start is saved. */
async function playTurn(
  params: SubagentRunParams,
  _runAuthority?: "owner",
  _modelOverrideAuthorized?: true,
  _ownerTurnAuthorized?: true,
  queuedAt?: number,
): Promise<{ runId: string }> {
  if (doubles.refusedTurns > 0) {
    doubles.refusedTurns -= 1;
    throw new Error("turn refused");
  }
  const runId = `run-${turns.length + 1}`;
  const key = await ensureHarnessSessionKey({
    sessionKey: CODER,
    harness: "codex",
    deps: { listenerPort: async () => 4321, inGateway: () => true },
  });
  turns.push({ text: params.message, keyed: key !== undefined });
  await doubles.beforeStartSaved?.();
  const turnFrom = resolveTurnSenderSession(params);
  const at = Date.now();
  await persistGatewaySessionLifecycleEvent({
    sessionKey: CODER,
    event: { runId, ts: at, data: { phase: "start", startedAt: at } },
    ...(turnFrom ? { turnFrom } : {}),
    ...(queuedAt !== undefined ? { queuedAt } : {}),
  });
  return { runId };
}

const haltedAt = () => loadSessionEntry(CODER).entry?.haltedAt;

async function patchRow(sessionKey: string, patch: Partial<SessionEntry>): Promise<void> {
  const { storePath, canonicalKey } = loadSessionEntry(sessionKey);
  await mutateSessionStoreEntry({
    storePath,
    sessionKey: canonicalKey,
    mutate: (entry) => ({ ...(entry as SessionEntry), ...patch }),
  });
}

/** A halt that lands now, after every message sent so far. Answers its time. */
async function haltAgain(): Promise<number> {
  const at = Date.now() + 60_000;
  await patchRow(CODER, { haltedAt: at, haltedBy: "operator" });
  return at;
}

/** A message from another session, as `teammate` sends it unless told otherwise. */
function messageFrom(
  sender: string,
  text: string,
  overrides: { sourceTool?: string; steerMode?: DeliverSessionInputParams["steerMode"] } = {},
): DeliverSessionInputParams {
  return {
    sessionKey: CODER,
    idempotencyKey: `message:${text}`,
    steerMode: overrides.steerMode ?? "interrupt",
    input: {
      kind: "user",
      text,
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: sender,
        sourceTool: overrides.sourceTool ?? "teammate",
        origin: "operator",
      },
    },
  };
}

function queueFromComposer(text: string, byOperator: boolean) {
  service.enqueueComposerMessage({
    delivery: {
      sessionKey: CODER,
      idempotencyKey: `composer:${text}`,
      steerMode: "interrupt",
      input: { kind: "user", text },
    },
    steerMode: "interrupt",
    ...(byOperator ? { steerProvenance: { kind: "external_user" as const, origin: "operator" as const } } : {}),
    composerAuthor: { ownerAuthority: byOperator },
  });
}

async function settle(): Promise<void> {
  await service.drainNow();
  await service.waitForIdle();
}

/** Run the queue until it has given the session this many turns, then once more, so one too many shows. */
async function settleTurns(count: number): Promise<void> {
  await vi.waitFor(
    async () => {
      await settle();
      expect(turns.length).toBeGreaterThanOrEqual(count);
    },
    { timeout: 10_000 },
  );
  await settle();
}

/** Run the queue until the halted row keeps this message, then once more, so a turn it should not get shows. */
async function settleKept(text: string): Promise<void> {
  await vi.waitFor(
    async () => {
      await settle();
      expect(loadSessionEntry(CODER).entry?.haltedInputs).toEqual([
        expect.objectContaining({ idempotencyKey: `message:${text}`, from: LEAD }),
      ]);
    },
    { timeout: 10_000 },
  );
  await settle();
}

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "halt-lift-before-turn-")));
  const stateDir = path.join(tempRoot, "state");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  clearConfigCache();
  await writeConfigFile({
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }, { id: "codex" }] },
  } as PlayerOneConfig);
  clearConfigCache();
  for (const [agentId, rows] of Object.entries({
    main: { [LEAD]: { sessionId: "s-lead", updatedAt: 1 }, [OPS]: { sessionId: "s-ops", updatedAt: 1 } },
    codex: {
      [CODER]: {
        sessionId: "s-coder",
        updatedAt: 1,
        spawnedBy: LEAD,
        haltedAt: HALTED_AT,
        haltedBy: LEAD,
        acp: {
          backend: "arc-harness",
          agent: "codex",
          runtimeSessionName: "coder",
          mode: "persistent",
          state: "idle",
          lastActivityAt: 1,
        },
      } satisfies Partial<SessionEntry>,
    },
  })) {
    const dir = path.join(stateDir, "agents", agentId, "sessions");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify(rows));
  }
  // The queue runs a tried row again only when it can read in the chat's transcript that the message is not there.
  fs.writeFileSync(
    path.join(stateDir, "agents", "codex", "sessions", "s-coder.jsonl"),
    `${JSON.stringify({ type: "session", version: 3, id: "s-coder", timestamp: new Date(0).toISOString(), cwd: "/tmp" })}\n`,
  );
  turns = [];
  service = createGatewaySessionInputDeliveryService({
    store: createSessionInputQueueStore(getPlayerOneDb()),
    logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority: playTurn,
    prepareAttachments: async ({ message }) => ({ message, attachments: [] }) as never,
    completeAttachmentPreparation: async () => undefined as never,
    failAttachmentPreparation: doubles.failAttachmentPreparation as never,
    retryDelayMs: () => doubles.retryDelayMs,
    beforeRunTurn: () => {
      doubles.onPrepare?.();
      return undefined;
    },
  });
  unset = setResumedInputDelivery(async (params) => await service.deliver(params));
  service.start();
});

afterEach(() => {
  service.stop();
  unset?.();
  doubles.onSteer = undefined;
  doubles.failingLifts = 0;
  doubles.beforeLift = undefined;
  doubles.duringLift = undefined;
  doubles.onPrepare = undefined;
  doubles.refusedTurns = 0;
  doubles.failAttachmentPreparation.mockClear();
  doubles.beforeStartSaved = undefined;
  doubles.retryDelayMs = 1;
  liftHaltFence(CODER);
  resetHarnessSessionKeysForTests();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  clearConfigCache();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("a queued message that lifts a coding harness's halt", () => {
  it("from its lead: the first turn gets its key, though it asks before the turn's start is saved", async () => {
    await service.deliver(messageFrom(LEAD, "Carry on."));
    await settleTurns(1);

    expect(turns).toEqual([{ text: expect.stringContaining("Carry on."), keyed: true }]);
    expect(haltedAt()).toBeUndefined();
  });

  it("from the operator's own connection, in the chat's queue: the same", async () => {
    queueFromComposer("Go ahead.", true);
    await settleTurns(1);

    expect(turns).toEqual([{ text: expect.stringContaining("Go ahead."), keyed: true }]);
    expect(haltedAt()).toBeUndefined();
  });

  it("gives it what others wrote meanwhile after that message, each once and in order", async () => {
    await service.deliver(messageFrom(OPS, "Is the build green?"));
    await service.deliver(messageFrom(OPS, "And the lint?"));
    await settle();
    expect(turns).toEqual([]);
    expect(haltedAt()).toBe(HALTED_AT);

    await service.deliver(messageFrom(LEAD, "Carry on."));
    await settleTurns(3);

    expect(turns).toEqual([
      { text: expect.stringContaining("Carry on."), keyed: true },
      { text: expect.stringContaining("Is the build green?"), keyed: true },
      { text: expect.stringContaining("And the lint?"), keyed: true },
    ]);
    expect(loadSessionEntry(CODER).entry?.haltedInputs).toBeUndefined();
  });

  it("is tried again when the halt could not be lifted, and is not lost", async () => {
    doubles.failingLifts = 1;
    await service.deliver(messageFrom(LEAD, "Carry on."));
    await settleTurns(1);

    expect(turns).toEqual([{ text: expect.stringContaining("Carry on."), keyed: true }]);
  });

  it("lifts it only once the turn is prepared", async () => {
    const haltedAtPreparation: Array<number | undefined> = [];
    doubles.onPrepare = () => {
      haltedAtPreparation.push(haltedAt());
      if (haltedAtPreparation.length === 1) {
        throw new Error("could not prepare the turn");
      }
    };
    await service.deliver(messageFrom(LEAD, "Carry on."));
    await settleTurns(1);

    expect(haltedAtPreparation).toEqual([HALTED_AT, HALTED_AT]);
    expect(turns).toEqual([{ text: expect.stringContaining("Carry on."), keyed: true }]);
    expect(haltedAt()).toBeUndefined();
  });

  it("from the operator's queue, tried again after the lift: what others wrote still comes after it", async () => {
    await service.deliver(messageFrom(OPS, "Is the build green?"));
    await service.deliver(messageFrom(OPS, "And the lint?"));
    await settle();
    // Long enough that the held messages are ready while the operator's waits for its second try.
    doubles.retryDelayMs = 300;
    doubles.refusedTurns = 1;

    queueFromComposer("Go ahead.", true);
    await settleTurns(3);

    expect(turns).toEqual([
      { text: expect.stringContaining("Go ahead."), keyed: true },
      { text: expect.stringContaining("Is the build green?"), keyed: true },
      { text: expect.stringContaining("And the lint?"), keyed: true },
    ]);
  });
});

describe("a halt newer than its lead's message", () => {
  it("stands when it lands between the queue's read of the row and the lift, and no turn runs", async () => {
    let newer: number | undefined;
    doubles.beforeLift = async () => {
      doubles.beforeLift = undefined;
      newer = await haltAgain();
    };
    await service.deliver(messageFrom(LEAD, "Carry on."));
    await settleKept("Carry on.");

    expect(turns).toEqual([]);
    expect(newer).toBeDefined();
    expect(haltedAt()).toBe(newer);
  });

  it("stands when its stop begins while the lift is awaited, and no turn runs", async () => {
    let stopping = false;
    doubles.duringLift = () => {
      doubles.duringLift = undefined;
      fenceSessionForHalt(CODER);
      stopping = true;
    };
    await service.deliver(messageFrom(LEAD, "Carry on."));
    await vi.waitFor(async () => {
      await settle();
      expect(stopping).toBe(true);
    });
    await settle();
    expect(turns).toEqual([]);

    // The stop writes its halt, and is done with the session.
    const newer = await haltAgain();
    liftHaltFence(CODER);
    await settleKept("Carry on.");

    expect(turns).toEqual([]);
    expect(haltedAt()).toBe(newer);
  });

  it("stays on the row when it lands after the dispatch, before the turn's start is saved", async () => {
    let newer: number | undefined;
    doubles.beforeStartSaved = async () => {
      doubles.beforeStartSaved = undefined;
      newer = await haltAgain();
    };
    await service.deliver(messageFrom(LEAD, "Carry on."));
    await settleTurns(1);

    expect(turns).toHaveLength(1);
    expect(newer).toBeDefined();
    expect(haltedAt()).toBe(newer);
  });
});

describe("a message with a recording, held just before its turn is dispatched", () => {
  const withRecording = (text: string): DeliverSessionInputParams => {
    const message = messageFrom(LEAD, text);
    const recording = { workspaceId: "w", path: "a/talk.m4a", fileName: "talk.m4a", mimeType: "audio/mp4", size: 9 };
    return { ...message, input: { ...message.input, attachments: [recording] } as DeliverSessionInputParams["input"] };
  };

  it("keeps what was prepared for it when a steer's restart holds it, and is delivered once that is done", async () => {
    let letGo: (() => void) | undefined;
    doubles.duringLift = () => {
      doubles.duringLift = undefined;
      letGo = fenceSessionForRestart(CODER);
    };
    await service.deliver(withRecording("Listen to this."));
    await vi.waitFor(async () => {
      await settle();
      expect(letGo).toBeDefined();
    });
    await settle();
    expect(turns).toEqual([]);

    letGo?.();
    await settleTurns(1);
    expect(turns).toEqual([expect.objectContaining({ text: expect.stringContaining("Listen to this.") })]);
    expect(doubles.failAttachmentPreparation).not.toHaveBeenCalled();
  });

  it("lets it go when a stop holds it, whose halt drops the message", async () => {
    doubles.duringLift = () => {
      doubles.duringLift = undefined;
      fenceSessionForHalt(CODER);
    };
    await service.deliver(withRecording("Listen to this."));
    await vi.waitFor(async () => {
      await settle();
      expect(doubles.failAttachmentPreparation).toHaveBeenCalledTimes(1);
    });
    expect(turns).toEqual([]);
  });
});

describe("a queued input that lifts no halt", () => {
  it("another session's message, which is held with no turn", async () => {
    await service.deliver(messageFrom(OPS, "Start the next one."));
    await settle();

    expect(turns).toEqual([]);
    expect(haltedAt()).toBe(HALTED_AT);
  });

  it("another session's input by any other tool, whose turn gets no key", async () => {
    await service.deliver(messageFrom(OPS, "Start the next one.", { sourceTool: "sessions_send" }));
    await settleTurns(1);

    expect(turns).toEqual([{ text: expect.stringContaining("Start the next one."), keyed: false }]);
    expect(haltedAt()).toBe(HALTED_AT);
  });

  it("its lead's message while that lead is itself halted", async () => {
    await patchRow(LEAD, { haltedAt: HALTED_AT, haltedBy: "operator" });
    await service.deliver(messageFrom(LEAD, "Carry on."));
    await settle();

    expect(turns).toEqual([]);
    expect(haltedAt()).toBe(HALTED_AT);
  });

  it("a timer's callback", async () => {
    await service.deliver({
      sessionKey: CODER,
      idempotencyKey: "timer-1",
      steerMode: "defer",
      input: { kind: "system", type: "timer-callback", text: "Check the build.", origin: "operator" },
    });
    await settleTurns(1);

    expect(turns).toEqual([{ text: expect.stringContaining("Check the build."), keyed: false }]);
    expect(haltedAt()).toBe(HALTED_AT);
  });

  it("a row queued in the chat by a connection that is not the operator's", async () => {
    queueFromComposer("Go ahead.", false);
    await settleTurns(1);

    expect(turns).toEqual([{ text: expect.stringContaining("Go ahead."), keyed: false }]);
    expect(haltedAt()).toBe(HALTED_AT);
  });

  it("its lead's message from before a halt that landed while the message was being delivered", async () => {
    let newer: number | undefined;
    doubles.onSteer = async () => {
      doubles.onSteer = undefined;
      newer = await haltAgain();
    };
    await service.deliver(messageFrom(LEAD, "Carry on.", { steerMode: "allow" }));
    await settleKept("Carry on.");

    expect(turns).toEqual([]);
    expect(newer).toBeDefined();
    expect(haltedAt()).toBe(newer);
  });
});
