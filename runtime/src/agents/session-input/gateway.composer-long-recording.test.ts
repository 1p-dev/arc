/**
 * A voice recording from the web chat whose transcript is too long for a message, through the real queue: its store,
 * the gateway drain, the real preparation and the file it writes. Only the length probe and the transcriber stand in.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  AUDIO_TRANSCRIPT_INLINE_MAX_BYTES,
  prepareWorkspaceAttachmentInput,
} from "../../media-understanding/workspace-attachment-preprocessor.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { resetAllLanes } from "../../process/command-queue.js";
import { appendAttachmentManifestToText } from "../../sessions/chat-attachment-manifest-codec.js";
import { captureEnv } from "../../test-utils/env.js";
import { __testing as runsTesting, setActiveEmbeddedRun } from "../pi-embedded-runner/runs.js";
import { __testingPendingSteers } from "../steering-pending.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { createGatewaySessionInputDeliveryService } from "./gateway.js";
import { createSessionInputQueueStore } from "./store.js";

const CHAT = "agent:main:aa:a8a053d2-0000-4000-8000-000000000001";
const SESSION_ID = "s-chat";

const fixture = vi.hoisted(() => ({
  sessions: new Map<string, Record<string, unknown>>(),
  dir: "",
  cfg: {} as Record<string, unknown>,
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: (sessionKey: string) => ({
    cfg: fixture.cfg,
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

const LONG = "é".repeat(AUDIO_TRANSCRIPT_INLINE_MAX_BYTES / 2 + 1);
const RECORDING = {
  workspaceId: "ws-1",
  path: "voice/recording.webm",
  fileName: "recording.webm",
  mimeType: "audio/webm",
  size: 5,
  origin: "voice-recorder" as const,
};
/** The recording as the web chat writes it into the message, which is what the chat draws its player from. */
const PLAYER = appendAttachmentManifestToText("", [RECORDING]);

let envRestore: ReturnType<typeof captureEnv> | undefined;
let workspace: string;
const services: Array<{ stop(): void }> = [];

/** Sends a recording the way the web chat's queue does; what its turn was started with, or steered into a reply. */
async function send(params: { typed: string; transcript: string; shown?: string; steered?: unknown[] }) {
  const turns: Array<{ run: SubagentRunParams; listed: string | undefined }> = [];
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const service = createGatewaySessionInputDeliveryService({
    store,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority: vi.fn(async (run: SubagentRunParams) => {
      const [row] = service.getComposerQueueSnapshot(CHAT).items;
      turns.push({ run, listed: row?.displayText });
      return { runId: run.idempotencyKey ?? "run" };
    }),
    prepareAttachments: async (input) =>
      await prepareWorkspaceAttachmentInput({
        ...input,
        dependencies: {
          resolveAuthorizedWorkspaceRoot: () => workspace,
          probeAudio: async () => ({ durationMs: 60_000 }),
          transcribeAudio: async () => ({ text: params.transcript }),
        },
      }),
  });
  services.push(service);
  service.enqueueComposerMessage({
    delivery: {
      sessionKey: CHAT,
      idempotencyKey: "recording-1",
      input: {
        kind: "user",
        text: appendAttachmentManifestToText(params.typed, [RECORDING]),
        ...(params.shown !== undefined ? { displayText: params.shown } : {}),
        attachments: [RECORDING],
      },
      steerMode: "interrupt",
    },
    ...(params.shown !== undefined ? { displayText: params.shown } : {}),
    steerMode: "interrupt",
    steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
  });
  service.start();
  if (params.steered) {
    void service.drainNow();
    await vi.waitFor(() => expect(params.steered).toHaveLength(1), { timeout: 10_000 });
  } else {
    await service.drainNow();
    await service.waitForIdle();
  }
  return turns;
}

/** The one saved transcript, as the path the agent is given and the text in it. */
function savedTranscript() {
  const folder = "attachments/transcripts";
  const [name, ...others] = fs.readdirSync(path.join(workspace, folder));
  expect(others).toEqual([]);
  return {
    path: `${folder}/${name}`,
    text: fs.readFileSync(path.join(workspace, folder, name ?? ""), "utf8").trimEnd(),
  };
}

beforeEach(() => {
  envRestore = captureEnv(["PLAYER_ONE_STATE_DIR"]);
  fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-composer-long-recording-"));
  process.env.PLAYER_ONE_STATE_DIR = fixture.dir;
  setPlayerOneDbPathForTests(path.join(fixture.dir, "1p.db"));
  workspace = path.join(fs.realpathSync(fixture.dir), "workspace");
  fs.mkdirSync(path.join(workspace, "voice"), { recursive: true });
  fs.writeFileSync(path.join(workspace, RECORDING.path), "audio");
  fixture.cfg = { agents: { list: [{ id: "main", default: true, workspace }] } } satisfies PlayerOneConfig;
  fixture.sessions.set(CHAT, { sessionId: SESSION_ID, ownerAuthority: true });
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
  resetRunTurnOriginsForTest();
  resetAllLanes();
  fixture.sessions.clear();
  envRestore?.restore();
  fs.rmSync(fixture.dir, { recursive: true, force: true });
});

describe("a recording whose transcript is too long for the message", () => {
  it("tells the agent what was typed and where the words are, in the sender's own turn", async () => {
    const [turn, ...others] = await send({ typed: "What did I promise?", transcript: LONG });
    expect(others).toEqual([]);
    const saved = savedTranscript();
    expect(saved.text).toBe(LONG);
    expect(turn?.run.message).toContain("What did I promise?");
    expect(turn?.run.message).toContain(`\`${saved.path}\` (10,242 UTF-8 bytes)`);
    expect(turn?.run.message).toContain("Use that file as the source for this request.");
    expect(turn?.run.message).toContain("`summarise_file`");
    expect(turn?.run.message).toContain(PLAYER);
    expect(turn?.run.message).not.toContain(LONG.slice(0, 100));
    // The sender's message, as the same row without a recording starts it, and not a system entry's turn.
    expect(turn?.run.inputSystemEntry).toBeUndefined();
    expect(turn?.run.inputProvenance).toBeUndefined();
    expect(turn?.listed).toBe("What did I promise?");
  });

  it("asks the agent to answer the transcript itself when nothing was typed", async () => {
    const [turn] = await send({ typed: "", transcript: LONG });
    expect(turn?.run.message).toContain(`\`${savedTranscript().path}\``);
    expect(turn?.run.message).toContain("The transcript is this message: read it and respond to it.");
    expect(turn?.run.message).not.toContain("this request");
    expect(turn?.listed).toBe("");
  });

  it("joins a running reply with the same words, and shows what was typed with the recording", async () => {
    const steered: Array<{ content?: unknown; details?: Record<string, unknown> }> = [];
    setActiveEmbeddedRun(
      SESSION_ID,
      {
        queueMessage: async () => {},
        steerCustom: (message: { content?: unknown; details?: Record<string, unknown> }) => {
          steered.push(message);
          return { role: "custom", ...message };
        },
        steerMessage: (message: unknown) => message,
        isStreaming: () => true,
        isCompacting: () => false,
        abort: () => {},
        ownerTurn: true,
        runId: "run-inside",
      } as never,
      CHAT,
      "main",
    );
    holdRunTurnOrigin("run-inside", { origin: "operator", passedOn: false }, CHAT);
    const turns = await send({ typed: "And this too", shown: "And this too", transcript: LONG, steered });
    expect(turns).toEqual([]);
    expect(steered[0]?.content).toContain(`\`${savedTranscript().path}\``);
    expect(steered[0]?.details?.displayText).toBe(`And this too\n\n${PLAYER}`);
  });

  it("puts a short recording's words in the message, as before", async () => {
    const [turn] = await send({ typed: "Please", transcript: "Ring me at nine." });
    expect(turn?.run.message).toBe(`Ring me at nine.\n\nPlease\n\n${PLAYER}`);
    expect(turn?.listed).toBe(turn?.run.message);
    expect(fs.existsSync(path.join(workspace, "attachments"))).toBe(false);
  });
});
