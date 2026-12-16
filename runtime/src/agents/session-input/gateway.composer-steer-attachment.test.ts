/**
 * A paperclip message the operator queued while a reply runs, steered into that reply, shows what the same message
 * shows when its own turn runs: the caption and its file tile. The composer sends the caption alone as display text
 * and the files only in the text's `<chat-attachments>` manifest (`chat.queue.enqueue`), and the chat draws the tile
 * from that manifest. Through the real queue store, the gateway drain and the real steer (`agents/steering.ts`); the
 * transcript reader (`readDisplayedMidTurnText`) is what both the live row and a reload read.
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
import { readDisplayedMidTurnText } from "../../sessions/transcript-records.js";
import { captureEnv } from "../../test-utils/env.js";
import { resetSessionLastTurnsForTests } from "../pi-embedded-runner/run/session-last-turn.js";
import { __testing as runsTesting, setActiveEmbeddedRun } from "../pi-embedded-runner/runs.js";
import { __testingPendingSteers } from "../steering-pending.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { createGatewaySessionInputDeliveryService } from "./gateway.js";
import { createSessionInputQueueStore } from "./store.js";

const OP_CHAT = "agent:main:aa:a8a053d2-0000-4000-8000-000000000002";
const OP_SESSION_ID = "s-op-chat-attach";
const OP_RUN = "run-op-inside-attach";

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

const OPERATOR_STEER_PROVENANCE: InputProvenance = {
  kind: "external_user",
  sourceChannel: "webchat",
  origin: "operator",
};

/** The manifest the composer appends (`appendAttachmentManifest`, ui/src/lib/chat-attachment-store.ts). */
const NOTE_MANIFEST =
  '<chat-attachments>[{"workspaceId":"ws-1","path":"uploads/note.txt","fileName":"note.txt","mimeType":"text/plain","size":12}]</chat-attachments>';
const CAPTION = "please read this note";

let envRestore: ReturnType<typeof captureEnv> | undefined;
const services: Array<{ stop(): void }> = [];

type Steered = { customType?: unknown; details?: Record<string, unknown> };

function startOperatorRun(): Steered[] {
  const steered: Steered[] = [];
  setActiveEmbeddedRun(
    OP_SESSION_ID,
    {
      queueMessage: async () => {},
      steerCustom: (message: { customType?: unknown; details?: Record<string, unknown> }) => {
        steered.push({ customType: message.customType, details: message.details });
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

function startGateway() {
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
  });
  services.push(service);
  return { service, dispatched };
}

/** As `chat.queue.enqueue` stores a composer row: the text with its manifest, the caption as display text. */
function enqueueComposer(
  service: ReturnType<typeof startGateway>["service"],
  params: { idempotencyKey: string; text: string; displayText?: string },
) {
  return service.enqueueComposerMessage({
    delivery: {
      sessionKey: OP_CHAT,
      idempotencyKey: params.idempotencyKey,
      input: {
        kind: "user",
        text: params.text,
        ...(params.displayText ? { displayText: params.displayText } : {}),
      },
      steerMode: "interrupt",
    },
    steerMode: "interrupt",
    ...(params.displayText ? { displayText: params.displayText } : {}),
    steerProvenance: OPERATOR_STEER_PROVENANCE,
  });
}

async function settle(service: ReturnType<typeof startGateway>["service"]) {
  service.start();
  await service.drainNow();
  await service.waitForIdle();
}

async function settleSteer(service: ReturnType<typeof startGateway>["service"], steered: Steered[]) {
  service.start();
  void service.drainNow();
  await vi.waitFor(() => expect(steered).toHaveLength(1), { timeout: 10_000 });
}

/** What a chat reader shows for the steered record, live and after reload. */
function shownText(record: Steered | undefined): string | null {
  return readDisplayedMidTurnText(record);
}

beforeEach(() => {
  envRestore = captureEnv(["PLAYER_ONE_STATE_DIR"]);
  fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-composer-steer-attachment-"));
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

describe("a steered paperclip message keeps its file tile", () => {
  it("shows the caption and its manifest, exactly as the same message's own turn writes it, and is delivered once", async () => {
    const text = `${CAPTION}\n\n${NOTE_MANIFEST}`;
    const { service, dispatched } = startGateway();
    // The same message with no reply running: its own turn writes its text.
    enqueueComposer(service, { idempotencyKey: "paperclip-idle", text, displayText: CAPTION });
    await settle(service);
    expect(dispatched).toHaveLength(1);
    const sentNormally = dispatched[0]?.message;
    expect(sentNormally).toBe(text);

    const steered = startOperatorRun();
    enqueueComposer(service, { idempotencyKey: "paperclip-steer", text, displayText: CAPTION });
    await settleSteer(service, steered);

    expect(shownText(steered[0])).toBe(sentNormally);
    expect(steered).toHaveLength(1);
    expect(dispatched).toHaveLength(1);
  });

  it("a file sent with no caption keeps its manifest", async () => {
    const steered = startOperatorRun();
    const { service, dispatched } = startGateway();
    enqueueComposer(service, { idempotencyKey: "paperclip-only", text: NOTE_MANIFEST });
    await settleSteer(service, steered);

    expect(shownText(steered[0])).toBe(NOTE_MANIFEST);
    expect(dispatched).toHaveLength(0);
  });

  it("a typed message's display text is unchanged", async () => {
    const steered = startOperatorRun();
    const { service } = startGateway();
    enqueueComposer(service, { idempotencyKey: "typed", text: "and BANANA", displayText: "and BANANA" });
    await settleSteer(service, steered);

    expect(shownText(steered[0])).toBe("and BANANA");
  });

  it("a display text that already carries its own manifest is not given a second one", async () => {
    const steered = startOperatorRun();
    const { service } = startGateway();
    const text = `${CAPTION}\n\n${NOTE_MANIFEST}`;
    enqueueComposer(service, { idempotencyKey: "own-manifest", text, displayText: text });
    await settleSteer(service, steered);

    expect(shownText(steered[0])).toBe(text);
  });
});
