/**
 * End to end below the door: a composer row the operator queued while a reply runs (`chat.queue.enqueue`
 * stamps `steerProvenance` from the connection, see `chat-queue.steer-provenance.test.ts`) joins that running reply,
 * through the real queue store, the gateway drain, the real steer (`agents/steering.ts`) and the real run gate
 * (`pi-embedded-runner/runs.ts`, `origin_mismatch`), as `chat.send`'s live steer does. A row with no stamp (an app's,
 * a hosted outsider's, a non-owner's) is still refused into the owner's turn and runs as its own turn. The stamp is
 * read by the steer only: the row's own idle turn is dispatched exactly as a row without it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { resetAllLanes } from "../../process/command-queue.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { captureEnv } from "../../test-utils/env.js";
import { readAbortReason } from "../abort-reason.js";
import { resetSessionLastTurnsForTests } from "../pi-embedded-runner/run/session-last-turn.js";
import { __testing as runsTesting, clearActiveEmbeddedRun, setActiveEmbeddedRun } from "../pi-embedded-runner/runs.js";
import { __testingPendingSteers } from "../steering-pending.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { createGatewaySessionInputDeliveryService } from "./gateway.js";
import { createSessionInputQueueStore } from "./store.js";
import type { SessionInputAttachmentReference } from "./types.js";

const OP_CHAT = "agent:main:aa:a8a053d2-0000-4000-8000-000000000001";
const OP_SESSION_ID = "s-op-chat";
const OP_RUN = "run-op-inside";

const cfg = { agents: { list: [{ id: "main", default: true }] } } as PlayerOneConfig;

const fixture = vi.hoisted(() => ({
  sessions: new Map<string, Record<string, unknown>>(),
  dir: "",
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: (sessionKey: string) => ({
    cfg,
    entry: fixture.sessions.get(sessionKey),
    canonicalKey: sessionKey,
    storePath: `${fixture.dir}/sessions.json`,
  }),
}));

vi.mock("../../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/store.js")>()),
  getSessionEntry: (_storePath: string, sessionKey: string) => fixture.sessions.get(sessionKey),
  loadSessionStore: () => Object.fromEntries(fixture.sessions.entries()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = fixture.sessions.get(sessionKey);
    return entry ? { entry, key: sessionKey } : undefined;
  },
}));

vi.mock("../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

/** What `chat.send` gives the operator's message steered live, and what `chat.queue.enqueue` now stamps. */
const OPERATOR_STEER_PROVENANCE: InputProvenance = {
  kind: "external_user",
  sourceChannel: "webchat",
  origin: "operator",
};

let envRestore: ReturnType<typeof captureEnv> | undefined;
const services: Array<{ stop(): void }> = [];

type Steered = { text: string; details?: Record<string, unknown> };

/** The operator's reply running in their own chat: an inside turn, held as the owner's. */
function startOperatorRun(): Steered[] {
  const steered: Steered[] = [];
  setActiveEmbeddedRun(
    OP_SESSION_ID,
    {
      queueMessage: async () => {},
      steerCustom: (message: { content?: unknown; details?: Record<string, unknown> }) => {
        steered.push({ text: typeof message.content === "string" ? message.content : "", details: message.details });
        return { role: "custom", ...message };
      },
      steerMessage: (message: unknown) => message,
      isStreaming: () => true,
      isCompacting: () => false,
      abort: () => {},
      ownerTurn: true,
      runId: OP_RUN,
    } as never,
    OP_CHAT,
    "main",
  );
  holdRunTurnOrigin(OP_RUN, { origin: "operator", passedOn: false }, OP_CHAT);
  return steered;
}

function startGateway(options?: { prepareAttachments?: (params: { message: string }) => Promise<unknown> }) {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const dispatched: SubagentRunParams[] = [];
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const service = createGatewaySessionInputDeliveryService({
    store,
    logger,
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority: vi.fn(async (params: SubagentRunParams) => {
      dispatched.push(params);
      return { runId: params.idempotencyKey ?? "run-dispatched" };
    }),
    ...(options?.prepareAttachments
      ? {
          prepareAttachments: options.prepareAttachments as never,
          completeAttachmentPreparation: (async () => undefined) as never,
        }
      : {}),
  });
  services.push(service);
  return { service, dispatched, logger };
}

function enqueueComposer(
  service: ReturnType<typeof startGateway>["service"],
  params: {
    idempotencyKey: string;
    text: string;
    inputProvenance?: InputProvenance;
    steerProvenance?: InputProvenance;
    attachments?: SessionInputAttachmentReference[];
  },
) {
  return service.enqueueComposerMessage({
    delivery: {
      sessionKey: OP_CHAT,
      idempotencyKey: params.idempotencyKey,
      input: {
        kind: "user",
        text: params.text,
        ...(params.inputProvenance ? { inputProvenance: params.inputProvenance } : {}),
        ...(params.attachments ? { attachments: params.attachments } : {}),
      },
      steerMode: "interrupt",
    },
    steerMode: "interrupt",
    ...(params.steerProvenance ? { steerProvenance: params.steerProvenance } : {}),
  });
}

async function settle(service: ReturnType<typeof startGateway>["service"]) {
  service.start();
  await service.drainNow();
  await service.waitForIdle();
}

/** A steered row settles only when the run reads it, which this stand-in run never does: wait for the push instead. */
async function settleSteer(service: ReturnType<typeof startGateway>["service"], steered: Steered[]) {
  service.start();
  void service.drainNow();
  await vi.waitFor(() => expect(steered).toHaveLength(1), { timeout: 10_000 });
}

function originMismatchLogged(logger: ReturnType<typeof startGateway>["logger"]): boolean {
  return [...logger.info.mock.calls, ...logger.debug.mock.calls].some(
    ([line]) => typeof line === "string" && line.includes("origin_mismatch"),
  );
}

beforeEach(() => {
  envRestore = captureEnv(["PLAYER_ONE_STATE_DIR"]);
  fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-composer-steer-provenance-"));
  process.env.PLAYER_ONE_STATE_DIR = fixture.dir;
  setPlayerOneDbPathForTests(path.join(fixture.dir, "1p.db"));
  fixture.sessions.clear();
  fixture.sessions.set(OP_CHAT, { sessionId: OP_SESSION_ID, ownerAuthority: true });
  resetSessionLastTurnsForTests();
  resetRunTurnOriginsForTest();
  resetAllLanes();
});

afterEach(() => {
  for (const service of services.splice(0)) {
    service.stop();
  }
  runsTesting.resetActiveEmbeddedRuns();
  __testingPendingSteers.reset();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  resetSessionLastTurnsForTests();
  resetRunTurnOriginsForTest();
  resetAllLanes();
  fixture.sessions.clear();
  envRestore?.restore();
  fs.rmSync(fixture.dir, { recursive: true, force: true });
});

describe("a composer row the operator queued joins their running reply", () => {
  it("operator queued text steers into the running inside turn, with chat.send's operator provenance", async () => {
    const steered = startOperatorRun();
    const { service, dispatched, logger } = startGateway();
    enqueueComposer(service, {
      idempotencyKey: "op-text",
      text: "and BANANA",
      steerProvenance: OPERATOR_STEER_PROVENANCE,
    });
    await settleSteer(service, steered);

    expect(steered[0]?.details?.inputProvenance).toEqual(OPERATOR_STEER_PROVENANCE);
    expect(dispatched).toHaveLength(0);
    expect(originMismatchLogged(logger)).toBe(false);
  });

  it("operator queued voice steers once transcribed", async () => {
    const steered = startOperatorRun();
    const prepareAttachments = vi.fn(async () => ({ message: "transcribed: and BANANA", attachments: [] }));
    const { service, dispatched } = startGateway({ prepareAttachments });
    enqueueComposer(service, {
      idempotencyKey: "op-voice",
      text: "",
      steerProvenance: OPERATOR_STEER_PROVENANCE,
      attachments: [
        {
          workspaceId: "ws-1",
          path: "uploads/voice-1.webm",
          fileName: "voice-1.webm",
          mimeType: "audio/webm",
          size: 2048,
          origin: "voice-recorder",
        },
      ],
    });
    await settleSteer(service, steered);

    expect(prepareAttachments).toHaveBeenCalledTimes(1);
    // The transcript is the text steered in, not the row's empty text.
    expect(steered[0]?.text).toContain("transcribed: and BANANA");
    expect(steered[0]?.details?.inputProvenance).toEqual(OPERATOR_STEER_PROVENANCE);
    expect(dispatched).toHaveLength(0);
  });

  const unstamped: Array<[string, InputProvenance | undefined]> = [
    ["a non-owner connection's row (no provenance, no stamp)", undefined],
    ["an app's row", { kind: "external_user", sourceChannel: "arc-app", origin: "api" }],
    ["a hosted chat's row", { kind: "external_user", sourceChannel: "webchat", localAuthor: { kind: "owner" } }],
  ];
  for (const [name, inputProvenance] of unstamped) {
    it(`${name} is still refused into the owner's turn and runs as a turn of its own`, async () => {
      const steered = startOperatorRun();
      const { service, dispatched, logger } = startGateway();
      enqueueComposer(service, {
        idempotencyKey: `other-${name}`,
        text: "hello",
        ...(inputProvenance ? { inputProvenance } : {}),
      });
      await settle(service);

      expect(steered).toHaveLength(0);
      expect(originMismatchLogged(logger)).toBe(true);
      expect(dispatched).toHaveLength(1);
    });
  }

  it("a stamp on a row that states its own provenance is not durable: the store refuses to read it as stamped", async () => {
    // The store's read check (`hasTrustedSteerProvenance`): a stamp only beside an input with no provenance of its own.
    const steered = startOperatorRun();
    const { service, dispatched } = startGateway();
    enqueueComposer(service, {
      idempotencyKey: "app-forged",
      text: "hello",
      inputProvenance: { kind: "external_user", sourceChannel: "arc-app", origin: "api" },
      steerProvenance: OPERATOR_STEER_PROVENANCE,
    });
    await settle(service);

    expect(steered).toHaveLength(0);
    expect(dispatched.every((run) => run.inputProvenance?.origin !== "operator")).toBe(true);
  });
});

describe("the stamp is read by the steer only: the row's own turn is unchanged", () => {
  it("an operator queued row with no run to join is dispatched exactly as an unstamped row: no declared provenance, same lane", async () => {
    const { service, dispatched } = startGateway();
    enqueueComposer(service, {
      idempotencyKey: "idle-stamped",
      text: "hello",
      steerProvenance: OPERATOR_STEER_PROVENANCE,
    });
    await settle(service);
    enqueueComposer(service, { idempotencyKey: "idle-plain", text: "hello" });
    await settle(service);

    expect(dispatched).toHaveLength(2);
    const [stamped, plain] = dispatched;
    // No declared `inputProvenance` reaches the `agent` method, so its session-stamp owner arm (`agent.ts`,
    // `senderIsExternalUser`) and owner tools are as on main, and the turn lane (`operatorTyped`) is the same.
    expect(stamped?.inputProvenance).toBeUndefined();
    const strip = (run: SubagentRunParams | undefined) => {
      const { idempotencyKey: _id, clientMessageId: _cm, ...rest } = run ?? ({} as SubagentRunParams);
      return rest;
    };
    expect(strip(stamped)).toEqual(strip(plain));
  });
});

describe("a reply the operator's queued message may not join", () => {
  /** A running reply that notes why it was stopped, and is gone then. */
  function startReply(held: { origin: MessageOrigin; closedToSteering?: string }) {
    const steered: string[] = [];
    const stoppedFor: string[] = [];
    const handle = {
      queueMessage: async () => {},
      steerCustom: (message: { content?: unknown }) => {
        steered.push(String(message.content));
        return { role: "custom", ...message };
      },
      steerMessage: (message: unknown) => message,
      isStreaming: () => true,
      isCompacting: () => false,
      abort: (reason: unknown) => {
        stoppedFor.push(readAbortReason(reason));
        clearActiveEmbeddedRun(OP_SESSION_ID, handle, OP_CHAT);
      },
      runId: OP_RUN,
      ...(held.closedToSteering ? { closedToSteering: held.closedToSteering } : {}),
    } as never;
    setActiveEmbeddedRun(OP_SESSION_ID, handle, OP_CHAT, "main");
    holdRunTurnOrigin(OP_RUN, { origin: held.origin, passedOn: false }, OP_CHAT);
    return { steered, stoppedFor };
  }

  function operatorWrites(service: ReturnType<typeof startGateway>["service"], ownerAuthority = true) {
    service.enqueueComposerMessage({
      delivery: {
        sessionKey: OP_CHAT,
        idempotencyKey: "op-refused",
        input: { kind: "user", text: "stop that, please" },
        steerMode: "interrupt",
      },
      steerMode: "interrupt",
      steerProvenance: OPERATOR_STEER_PROVENANCE,
      operatorConnection: true,
      composerAuthor: { ownerAuthority },
    });
  }

  it.each([
    ["one a contact started", { origin: "contact" as const }],
    ["a scheduled task's", { origin: "operator" as const, closedToSteering: "scheduled-task" }],
  ])("is stopped, and the message runs as a turn of its own: %s", async (_name, held) => {
    const reply = startReply(held);
    const { service, dispatched } = startGateway();
    operatorWrites(service);
    await settle(service);

    expect(reply.stoppedFor).toEqual(["superseded"]);
    expect(reply.steered).toEqual([]);
    expect(dispatched.map((run) => run.clientMessageId)).toEqual(["op-refused"]);
  });

  it.each([
    ["a run that only compacts", { origin: "operator" as const, closedToSteering: "compaction" }, true],
    ["another instance's owner turn", { origin: "operator" as const, closedToSteering: "owner-turn" }, true],
    ["any, when the writer does not act for the owner", { origin: "contact" as const }, false],
  ])("is not stopped: %s", async (_name, held, ownerAuthority) => {
    const reply = startReply(held);
    const { service } = startGateway();
    operatorWrites(service, ownerAuthority);
    await settle(service);

    expect(reply.stoppedFor).toEqual([]);
    expect(reply.steered).toEqual([]);
  });
});
