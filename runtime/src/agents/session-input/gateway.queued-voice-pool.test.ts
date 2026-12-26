/**
 * The turn a queued voice note is transcribed in: which account pool pays, and whether it is the owner's turn. A note
 * recorded in the composer waits in the queue as a reference, and the queue transcribes it before the note's own turn
 * starts, so a pool picked for a new chat is still only on the queued row. Real queue store, drain and pool rule; the
 * transcription is doubled and records the turn it runs in.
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
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import { captureEnv } from "../../test-utils/env.js";
import { resetSessionLastTurnsForTests } from "../pi-embedded-runner/run/session-last-turn.js";
import { resetRoutingDbDegradedWarnForTests } from "../routing/pool-fence-seen.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";
import { resetRunTurnOriginsForTest } from "../turn-origin.js";
import { currentTurnUseScope } from "../turn-use-scope.js";
import { createGatewaySessionInputDeliveryService } from "./gateway.js";
import { createSessionInputQueueStore } from "./store.js";

const CHAT = "agent:main:aa:a8a053d2-0000-4000-8000-000000000002";
const cfg = { agents: { list: [{ id: "main", default: true }] } } as PlayerOneConfig;

const fixture = vi.hoisted(() => ({ sessions: new Map<string, Record<string, unknown>>(), dir: "" }));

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

/** The owner's stamp, as `chat.queue.enqueue` writes it for the owner's own connection. */
const OWNER_STAMP: InputProvenance = { kind: "external_user", sourceChannel: "webchat", origin: "operator" };

type NoteRow = { ownerStamp: boolean; pickedPool?: string; poolStamp?: boolean };

/** Queue one recorded note: every turn a transcription of it ran in, the runs it started, and the queue afterwards. */
async function deliverNote(row: NoteRow) {
  const turns: Array<TurnUseContext | undefined> = [];
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const runFromStoredAuthority = vi.fn(async (params: SubagentRunParams) => ({
    runId: params.idempotencyKey ?? "run-dispatched",
  }));
  const service = createGatewaySessionInputDeliveryService({
    store,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority,
    prepareAttachments: (async () => {
      turns.push(currentTurnUseScope());
      return { message: "transcribed", attachments: [] };
    }) as never,
    completeAttachmentPreparation: (async () => undefined) as never,
  });
  try {
    service.enqueueComposerMessage({
      delivery: {
        sessionKey: CHAT,
        idempotencyKey: "voice-note",
        input: {
          kind: "user",
          text: "",
          ...(row.pickedPool ? { sessionOverrides: { poolId: row.pickedPool } } : {}),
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
        },
        steerMode: "defer",
      },
      steerMode: "defer",
      ...(row.poolStamp ? { poolOverrideAuthorized: true as const } : {}),
      ...(row.ownerStamp ? { steerProvenance: OWNER_STAMP } : {}),
    });
    service.start();
    await service.drainNow();
    await service.waitForIdle();
  } finally {
    service.stop();
  }
  return { turns, runs: runFromStoredAuthority.mock.calls.length, queue: store.readComposerSnapshot(CHAT) };
}

async function transcriptionTurnsOf(row: NoteRow) {
  const { turns } = await deliverNote(row);
  expect(turns.length).toBeGreaterThan(0);
  return turns;
}

describe("the turn a queued voice note is transcribed in", () => {
  let env: ReturnType<typeof captureEnv> | undefined;

  beforeEach(() => {
    env = captureEnv(["PLAYER_ONE_STATE_DIR"]);
    fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-queued-voice-pool-"));
    process.env.PLAYER_ONE_STATE_DIR = fixture.dir;
    setPlayerOneDbPathForTests(path.join(fixture.dir, "1p.db"));
    setRoutingDbPathForTests(path.join(fixture.dir, "routing.db"));
    for (const id of ["default", "g1"]) {
      writeAccountPool({
        id,
        name: id,
        isDefault: id === "default",
        accountOrder: [`openai:${id}`],
        strategy: { kind: "inherit" },
      });
    }
    fixture.sessions.clear();
    fixture.sessions.set(CHAT, { sessionId: "s-voice", ownerAuthority: true });
    resetSessionLastTurnsForTests();
    resetRunTurnOriginsForTest();
    resetAllLanes();
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    resetRoutingDbDegradedWarnForTests();
    resetSessionLastTurnsForTests();
    resetRunTurnOriginsForTest();
    resetAllLanes();
    fixture.sessions.clear();
    env?.restore();
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  });

  it("the pool the owner picked for a new chat pays for its first note", async () => {
    for (const turn of await transcriptionTurnsOf({ ownerStamp: true, pickedPool: "g1", poolStamp: true })) {
      expect(turn).toMatchObject({ poolId: "g1" });
    }
  });

  it("the owner's own note is transcribed in the owner's turn", async () => {
    for (const turn of await transcriptionTurnsOf({ ownerStamp: true })) {
      expect(turn).toMatchObject({ outside: false, unattended: false, poolId: "default" });
    }
  });

  it("an owner's note whose picked pool carries no stamp is held before anyone pays to transcribe it", async () => {
    const { turns, runs, queue } = await deliverNote({ ownerStamp: true, pickedPool: "g1" });
    expect(turns).toEqual([]);
    expect(runs).toBe(0);
    expect(queue.paused).toBe(true);
    expect(queue.items).toHaveLength(1);
    expect(queue.items[0]?.deliveryIssue).toBe("account pool overrides are not authorized for this caller.");
  });

  it.each([true, false])("a stored chat's own pool pays (owner's stamp: %s)", async (ownerStamp) => {
    fixture.sessions.set(CHAT, { sessionId: "s-voice", poolId: "g1", poolAssignedBy: "operator" });
    for (const turn of await transcriptionTurnsOf({ ownerStamp })) {
      expect(turn).toMatchObject({ poolId: "g1" });
    }
  });

  it("a note without the owner's stamp stays an outsider's and gains no pool", async () => {
    for (const turn of await transcriptionTurnsOf({ ownerStamp: false, pickedPool: "g1" })) {
      expect(turn).toMatchObject({ outside: true, poolId: "default" });
    }
  });
});
