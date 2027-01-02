import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSessionLane } from "../../agents/pi-embedded-runner/lanes.js";
import { getChat, updateChat } from "../../chat-catalog/store.js";
import { clearConfigCache } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import { createProject, getSessionProjectId, setSessionProjectId } from "../../projects/store.js";
import { onSessionTranscriptMutation, type SessionTranscriptMutation } from "../../sessions/transcript-mutations.js";
import { chatMutationHandlers } from "./chat-mutations.js";

const publishSessionIndexUpdated = vi.hoisted(() => vi.fn());
vi.mock("../../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitSessionIndexUpdated: publishSessionIndexUpdated,
}));

const SOURCE_KEY = "agent:main:aa:source-chat";
const SOURCE_ID = "source-session-id";

let root: string;
let sessionsDir: string;
let storePath: string;
let transcriptPath: string;
let previousStateDir: string | undefined;

function message(id: string, parentId: string | null, role: string, text: string, usage?: Record<string, unknown>) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-08-02T10:00:00.000Z",
    message: {
      role,
      content: [{ type: "text", text }],
      timestamp: 1_775_296_800_000,
      ...(usage ? { usage } : {}),
    },
  };
}

function writeSourceTranscript(): void {
  const lines = [
    { type: "session", version: 3, id: SOURCE_ID, playerOneSessionVersion: 1 },
    message("entry-1", null, "user", "one"),
    message("entry-2", "entry-1", "assistant", "two"),
  ];
  writeFileSync(transcriptPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

function writeCompactionSiblingTranscript(): void {
  const lines = [
    { type: "session", version: 3, id: SOURCE_ID, playerOneSessionVersion: 1 },
    message("root", null, "user", "opening"),
    message("large", "root", "assistant", "large branch", {
      input: 3,
      output: 8,
      cacheRead: 149_635,
      cacheWrite: 4_211,
    }),
    {
      type: "compaction",
      id: "compact",
      parentId: "root",
      summary: "checkpoint",
    },
    message("small", "compact", "assistant", "small branch", {
      input: 27_384,
      output: 13,
      cacheRead: 0,
      cacheWrite: 0,
    }),
  ];
  writeFileSync(transcriptPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

function writeLargeRewoundTranscript(): void {
  const lines = [
    { type: "session", version: 3, id: SOURCE_ID, playerOneSessionVersion: 1 },
    message("root", null, "user", "opening"),
    message("large", "root", "assistant", "large branch", {
      input: 3,
      output: 8,
      cacheRead: 149_635,
      cacheWrite: 4_211,
    }),
  ];
  writeFileSync(transcriptPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

function writeMeasuredSiblingTranscript(): void {
  const lines = [
    { type: "session", version: 3, id: SOURCE_ID, playerOneSessionVersion: 1 },
    message("root", null, "user", "opening"),
    message("large", "root", "assistant", "large sibling", {
      input: 3,
      output: 8,
      cacheRead: 149_635,
      cacheWrite: 4_211,
    }),
    message("small", "root", "assistant", "small current branch", {
      input: 27_384,
      output: 13,
      cacheRead: 0,
      cacheWrite: 0,
    }),
  ];
  writeFileSync(transcriptPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

async function setPostCompactionUsage(): Promise<void> {
  await SessionStore.mutate(storePath, SOURCE_KEY, (entry) =>
    entry
      ? {
          ...entry,
          inputTokens: 27_384,
          outputTokens: 13,
          lastCallOutputTokens: 13,
          totalTokens: 27_384,
          totalTokensFresh: true,
          cacheRead: 0,
          cacheWrite: 0,
        }
      : undefined,
  );
}

async function invoke(method: keyof typeof chatMutationHandlers, params: Record<string, unknown>) {
  let response: { ok: boolean; payload: unknown } | undefined;
  await chatMutationHandlers[method]({
    params,
    respond(ok: boolean, payload?: unknown) {
      response = { ok, payload };
    },
  } as never);
  return response;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "chat-mutations-"));
  sessionsDir = join(root, "state", "agents", "main", "sessions");
  storePath = join(sessionsDir, "sessions.json");
  transcriptPath = join(sessionsDir, `${SOURCE_ID}.jsonl`);
  mkdirSync(sessionsDir, { recursive: true });

  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = join(root, "state");
  clearConfigCache();
  setSessionsDbPathForTests(join(root, "sessions.db"));
  setPlayerOneDbPathForTests(join(root, "1p.db"));

  writeSourceTranscript();
  await SessionStore.upsert(storePath, SOURCE_KEY, {
    sessionId: SOURCE_ID,
    sessionFile: transcriptPath,
    playerOneSessionVersion: 1,
    updatedAt: Date.now(),
    label: "Source label",
    inputTokens: 35_000,
    outputTokens: 2_000,
    lastCallOutputTokens: 750,
    totalTokens: 30_000,
    totalTokensFresh: true,
    cacheRead: 20_000,
    cacheWrite: 1_000,
    estimatedCostUsd: 1.25,
  });
  await SessionStore.setTitle(storePath, SOURCE_KEY, "Original chat", "system");
  updateChat(SOURCE_KEY, {
    messageCount: 2,
    lastTextAt: "2026-08-02T10:00:00.000Z",
    updatedAt: "2026-08-02T10:00:00.000Z",
    inputTokens: 35_000,
    outputTokens: 2_000,
    totalTokens: 37_000,
    lastTurnPromptTokens: 30_000,
    lastTurnInputTokens: 9_000,
    lastTurnOutputTokens: 750,
    lastTurnCacheReadTokens: 20_000,
    lastTurnCacheWriteTokens: 1_000,
    sinceCompactionInputTokens: 8_000,
    sinceCompactionOutputTokens: 700,
    sinceCompactionCacheReadTokens: 18_000,
    sinceCompactionCacheWriteTokens: 900,
    sinceCompactionTurnCount: 3,
  });
  publishSessionIndexUpdated.mockClear();
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  rmSync(root, { recursive: true, force: true });
});

describe("native chat transcript mutations", () => {
  it("rejects transcript mutations for a stale unregistered agent", async () => {
    const ghostKey = "agent:ghost:aa:stale-chat";
    const ghostSessionsDir = join(root, "state", "agents", "ghost", "sessions");
    const ghostStorePath = join(ghostSessionsDir, "sessions.json");
    const ghostTranscriptPath = join(ghostSessionsDir, "ghost-session.jsonl");
    mkdirSync(ghostSessionsDir, { recursive: true });
    writeFileSync(
      ghostTranscriptPath,
      `${JSON.stringify({ type: "session", version: 3, id: "ghost-session" })}\n${JSON.stringify(message("ghost-entry", null, "user", "stale"))}\n`,
    );
    await SessionStore.upsert(ghostStorePath, ghostKey, {
      sessionId: "ghost-session",
      sessionFile: ghostTranscriptPath,
      updatedAt: Date.now(),
    });
    const before = readFileSync(ghostTranscriptPath, "utf8");

    const responses = await Promise.all([
      invoke("chat.fork", { sourceSessionKey: ghostKey }),
      invoke("chat.deleteMessage", {
        sessionKey: ghostKey,
        transcriptSeqs: [1],
      }),
      invoke("chat.rewind", { sessionKey: ghostKey, transcriptSeq: 0 }),
    ]);

    expect(responses.every((response) => response?.ok === false)).toBe(true);
    expect(readFileSync(ghostTranscriptPath, "utf8")).toBe(before);
    expect(SessionStore.keys(ghostStorePath)).toEqual([ghostKey]);
  });

  it("forks through sessions.db title authority and the real Project/catalogue services", async () => {
    const project = createProject({ name: "Fork destination" });
    setSessionProjectId(SOURCE_KEY, project.id);
    const mutations: SessionTranscriptMutation[] = [];
    const unsubscribe = onSessionTranscriptMutation((mutation) => mutations.push(mutation));

    const response = await invoke("chat.fork", {
      sourceSessionKey: SOURCE_KEY,
    });
    unsubscribe();

    expect(response?.ok).toBe(true);
    expect(response?.payload).toMatchObject({
      projectId: project.id,
      title: "Fork of Original chat",
      messagesCopied: 2,
    });
    const payload = response!.payload as {
      sessionKey: string;
      sessionId: string;
      projectId: string;
      title: string;
      messagesCopied: number;
    };
    expect(Object.keys(payload).toSorted()).toEqual(
      ["messagesCopied", "projectId", "sessionId", "sessionKey", "title"].toSorted(),
    );
    const forkEntry = SessionStore.get(storePath, payload.sessionKey);
    expect(forkEntry).toMatchObject({
      sessionId: payload.sessionId,
      title: "Fork of Original chat",
      titleSource: "system",
      label: "Fork of Source label",
      totalTokens: 30_000,
      totalTokensFresh: true,
      lastCallOutputTokens: 750,
      cacheRead: 20_000,
      cacheWrite: 1_000,
    });
    expect(forkEntry?.estimatedCostUsd).toBeUndefined();
    expect(getSessionProjectId(payload.sessionKey)).toBe(project.id);
    expect(getChat(payload.sessionKey)).toMatchObject({
      projectId: project.id,
      messageCount: 2,
      title: "Fork of Original chat",
      inputTokens: 0,
      outputTokens: 0,
      lastTurnPromptTokens: 30_750,
    });
    const header = JSON.parse(readFileSync(forkEntry!.sessionFile!, "utf8").split("\n")[0]);
    expect(header).toMatchObject({
      id: payload.sessionId,
      parentSession: transcriptPath,
      playerOneSessionVersion: 1,
    });
    expect(mutations).toContainEqual(
      expect.objectContaining({
        kind: "invalidate",
        path: resolve(forkEntry!.sessionFile!),
        reason: "replace",
      }),
    );
    expect(publishSessionIndexUpdated).toHaveBeenCalledWith(payload.sessionKey, {
      action: "fork",
      projectId: project.id,
    });
    expect(publishSessionIndexUpdated).toHaveBeenCalledTimes(1);
  });

  it("uses separate display and conservative selected-path projections for a finite fork", async () => {
    const response = await invoke("chat.fork", {
      sourceSessionKey: SOURCE_KEY,
      transcriptSeq: 1,
    });

    expect(response?.ok).toBe(true);
    const payload = response!.payload as { sessionKey: string };
    const forkEntry = SessionStore.get(storePath, payload.sessionKey);
    expect(forkEntry?.totalTokens).toBeUndefined();
    expect(forkEntry?.totalTokensFresh).toBe(false);
    expect(forkEntry?.inputTokens).toBeGreaterThan(0);
    expect(forkEntry?.inputTokens).toBeLessThan(1_000);
    expect(forkEntry?.lastCallOutputTokens).toBeUndefined();
    expect(getChat(payload.sessionKey)?.lastTurnPromptTokens).toBeGreaterThan(0);
    expect(getChat(payload.sessionKey)!.lastTurnPromptTokens).toBeLessThanOrEqual(forkEntry!.inputTokens!);
  });

  it("uses the selected larger pre-compaction path measurement for a finite fork", async () => {
    writeCompactionSiblingTranscript();
    await setPostCompactionUsage();

    const response = await invoke("chat.fork", {
      sourceSessionKey: SOURCE_KEY,
      transcriptSeq: 2,
    });

    expect(response?.ok).toBe(true);
    const payload = response!.payload as { sessionKey: string };
    const forkEntry = SessionStore.get(storePath, payload.sessionKey);
    expect(forkEntry?.inputTokens).toBe(153_857);
    expect(forkEntry?.totalTokensFresh).toBe(false);
    expect(getChat(payload.sessionKey)?.lastTurnPromptTokens).toBe(153_857);
  });

  it("repairs a stale post-compaction snapshot on a full fork of the rewound path", async () => {
    writeLargeRewoundTranscript();
    await setPostCompactionUsage();

    const response = await invoke("chat.fork", {
      sourceSessionKey: SOURCE_KEY,
    });

    expect(response?.ok).toBe(true);
    const payload = response!.payload as { sessionKey: string };
    const forkEntry = SessionStore.get(storePath, payload.sessionKey);
    expect(forkEntry?.inputTokens).toBe(153_857);
    expect(forkEntry?.totalTokensFresh).toBe(false);
    expect(getChat(payload.sessionKey)?.lastTurnPromptTokens).toBe(153_857);
  });

  it("deletes the addressed entry and preserves the existing wire response", async () => {
    const mutations: SessionTranscriptMutation[] = [];
    const unsubscribe = onSessionTranscriptMutation((mutation) => mutations.push(mutation));

    const response = await invoke("chat.deleteMessage", {
      sessionKey: SOURCE_KEY,
      transcriptSeqs: [1],
    });
    unsubscribe();

    expect(response).toEqual({
      ok: true,
      payload: { ok: true, messagesRemaining: 1 },
    });
    expect(getChat(SOURCE_KEY)?.messageCount).toBe(1);
    const entry = SessionStore.get(storePath, SOURCE_KEY);
    expect(entry?.totalTokens).toBeUndefined();
    expect(entry?.totalTokensFresh).toBe(false);
    expect(entry?.inputTokens).toBeGreaterThan(0);
    expect(entry?.inputTokens).toBeLessThan(1_000);
    expect(getChat(SOURCE_KEY)).toMatchObject({
      inputTokens: 35_000,
      outputTokens: 2_000,
      lastTurnInputTokens: 9_000,
      sinceCompactionInputTokens: 8_000,
      sinceCompactionTurnCount: 3,
    });
    expect(getChat(SOURCE_KEY)!.lastTurnPromptTokens).toBeLessThanOrEqual(entry!.inputTokens!);
    expect(readFileSync(transcriptPath, "utf8")).not.toContain('"id":"entry-1"');
    expect(mutations).toContainEqual(
      expect.objectContaining({
        kind: "invalidate",
        path: resolve(transcriptPath),
        reason: "rewrite",
      }),
    );
    expect(publishSessionIndexUpdated).toHaveBeenCalledWith(SOURCE_KEY, {
      action: "message_delete",
    });
  });

  it("rejects deletion of a compaction boundary so an old prefix cannot be restored", async () => {
    writeCompactionSiblingTranscript();
    const before = readFileSync(transcriptPath, "utf8");

    const response = await invoke("chat.deleteMessage", {
      sessionKey: SOURCE_KEY,
      transcriptSeqs: [3],
    });

    expect(response).toEqual({
      ok: false,
      payload: expect.objectContaining({ error: "compaction_protected" }),
    });
    expect(readFileSync(transcriptPath, "utf8")).toBe(before);
  });

  it("rejects deletion of the retained-trail boundary referenced by compaction", async () => {
    const lines = [
      { type: "session", version: 3, id: SOURCE_ID, playerOneSessionVersion: 1 },
      message("discarded", null, "user", "old prefix"),
      message("kept", "discarded", "user", "retained trail"),
      {
        type: "compaction",
        id: "compact",
        parentId: "kept",
        firstKeptEntryId: "kept",
        summary: "checkpoint",
      },
      message("after", "compact", "assistant", "after compaction"),
    ];
    writeFileSync(transcriptPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    const before = readFileSync(transcriptPath, "utf8");

    const response = await invoke("chat.deleteMessage", {
      sessionKey: SOURCE_KEY,
      transcriptSeqs: [2],
    });

    expect(response).toEqual({
      ok: false,
      payload: expect.objectContaining({ error: "compaction_protected" }),
    });
    expect(readFileSync(transcriptPath, "utf8")).toBe(before);
  });

  it("selects the surviving sibling path after deleting the current leaf", async () => {
    writeMeasuredSiblingTranscript();
    await setPostCompactionUsage();

    const response = await invoke("chat.deleteMessage", {
      sessionKey: SOURCE_KEY,
      transcriptSeqs: [3],
    });

    expect(response).toEqual({
      ok: true,
      payload: { ok: true, messagesRemaining: 2 },
    });
    expect(SessionStore.get(storePath, SOURCE_KEY)?.inputTokens).toBe(153_857);
    expect(getChat(SOURCE_KEY)?.lastTurnPromptTokens).toBe(153_857);
    expect(readFileSync(transcriptPath, "utf8")).not.toContain('"id":"small"');
  });

  it("serializes rewind behind the live session lane", async () => {
    let releaseBlocker!: () => void;
    let blockerStarted!: () => void;
    const started = new Promise<void>((resolveStarted) => {
      blockerStarted = resolveStarted;
    });
    const release = new Promise<void>((resolveRelease) => {
      releaseBlocker = resolveRelease;
    });
    const blocker = enqueueCommandInLane(resolveSessionLane(SOURCE_KEY), async () => {
      blockerStarted();
      await release;
    });
    await started;

    let response: { ok: boolean; payload: unknown } | undefined;
    const rewind = chatMutationHandlers["chat.rewind"]({
      params: { sessionKey: SOURCE_KEY, transcriptSeq: 1 },
      respond(ok: boolean, payload?: unknown) {
        response = { ok, payload };
      },
    } as never);
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    expect(response).toBeUndefined();
    expect(readFileSync(transcriptPath, "utf8")).toContain('"id":"entry-2"');

    releaseBlocker();
    await blocker;
    await rewind;

    expect(response).toEqual({
      ok: true,
      payload: { ok: true, messagesRemoved: 1, messagesRemaining: 1 },
    });
    expect(getChat(SOURCE_KEY)?.messageCount).toBe(1);
    const entry = SessionStore.get(storePath, SOURCE_KEY);
    expect(entry?.totalTokens).toBeUndefined();
    expect(entry?.totalTokensFresh).toBe(false);
    expect(entry?.inputTokens).toBeGreaterThan(0);
    expect(entry?.inputTokens).toBeLessThan(1_000);
    expect(getChat(SOURCE_KEY)).toMatchObject({
      inputTokens: 35_000,
      outputTokens: 2_000,
      lastTurnInputTokens: 9_000,
      sinceCompactionInputTokens: 8_000,
      sinceCompactionTurnCount: 3,
    });
    expect(getChat(SOURCE_KEY)!.lastTurnPromptTokens).toBeLessThanOrEqual(entry!.inputTokens!);
    expect(readFileSync(transcriptPath, "utf8")).not.toContain('"id":"entry-2"');
  });

  it("restores the larger selected-path measurement when rewinding across compaction", async () => {
    writeCompactionSiblingTranscript();
    await setPostCompactionUsage();

    const response = await invoke("chat.rewind", {
      sessionKey: SOURCE_KEY,
      transcriptSeq: 2,
    });

    expect(response).toEqual({
      ok: true,
      payload: { ok: true, messagesRemoved: 1, messagesRemaining: 2 },
    });
    const entry = SessionStore.get(storePath, SOURCE_KEY);
    expect(entry?.inputTokens).toBe(153_857);
    expect(entry?.totalTokensFresh).toBe(false);
    expect(getChat(SOURCE_KEY)?.lastTurnPromptTokens).toBe(153_857);
    expect(readFileSync(transcriptPath, "utf8")).not.toContain('"id":"compact"');
    expect(readFileSync(transcriptPath, "utf8")).not.toContain('"id":"small"');
  });

  it("resets the projection when rewinding to the header", async () => {
    const response = await invoke("chat.rewind", {
      sessionKey: SOURCE_KEY,
      transcriptSeq: 0,
    });

    expect(response?.ok).toBe(true);
    const entry = SessionStore.get(storePath, SOURCE_KEY);
    expect(entry?.totalTokens).toBeUndefined();
    expect(entry?.totalTokensFresh).toBe(false);
    expect(entry?.inputTokens).toBe(0);
    expect(getChat(SOURCE_KEY)).toMatchObject({
      inputTokens: 35_000,
      outputTokens: 2_000,
      totalTokens: 37_000,
      lastTurnPromptTokens: 0,
      lastTurnInputTokens: 9_000,
      sinceCompactionInputTokens: 8_000,
      sinceCompactionTurnCount: 3,
    });
  });

  it("does not ratchet the prompt projection across repeated rewinds", async () => {
    const first = await invoke("chat.rewind", {
      sessionKey: SOURCE_KEY,
      transcriptSeq: 1,
    });
    expect(first?.ok).toBe(true);
    const firstBound = SessionStore.get(storePath, SOURCE_KEY)?.inputTokens ?? 0;
    const firstDisplay = getChat(SOURCE_KEY)?.lastTurnPromptTokens ?? 0;
    expect(firstBound).toBeGreaterThan(0);
    expect(firstBound).toBeLessThan(1_000);
    expect(firstDisplay).toBeGreaterThan(0);
    expect(firstDisplay).toBeLessThanOrEqual(firstBound);

    const second = await invoke("chat.rewind", {
      sessionKey: SOURCE_KEY,
      transcriptSeq: 0,
    });
    expect(second?.ok).toBe(true);
    expect(SessionStore.get(storePath, SOURCE_KEY)?.inputTokens).toBe(0);
    expect(getChat(SOURCE_KEY)?.lastTurnPromptTokens).toBe(0);
  });

  it("derives a selected-path estimate when no prior projection exists", async () => {
    await SessionStore.mutate(storePath, SOURCE_KEY, (entry) =>
      entry
        ? {
            ...entry,
            inputTokens: undefined,
            outputTokens: undefined,
            lastCallOutputTokens: undefined,
            totalTokens: undefined,
            totalTokensFresh: false,
            cacheRead: undefined,
            cacheWrite: undefined,
          }
        : undefined,
    );

    const response = await invoke("chat.rewind", {
      sessionKey: SOURCE_KEY,
      transcriptSeq: 1,
    });
    expect(response?.ok).toBe(true);

    const entry = SessionStore.get(storePath, SOURCE_KEY);
    expect(entry?.inputTokens).toBeGreaterThan(0);
    expect(entry?.inputTokens).toBeLessThan(1_000);
    expect(getChat(SOURCE_KEY)?.lastTurnPromptTokens).toBeGreaterThan(0);
    expect(getChat(SOURCE_KEY)!.lastTurnPromptTokens).toBeLessThanOrEqual(entry!.inputTokens!);
  });
});

describe("coding-harness chats keep their own context, so fork, rewind and delete message are refused there", () => {
  const HARNESS_KEY = "agent:main:acp:harness-chat";
  const HARNESS_ID = "harness-session-id";
  const refused = {
    "chat.fork": { sourceSessionKey: HARNESS_KEY },
    "chat.deleteMessage": { sessionKey: HARNESS_KEY, transcriptSeqs: [1] },
    "chat.rewind": { sessionKey: HARNESS_KEY, transcriptSeq: 0 },
  } as const;
  const allowed = {
    "chat.fork": { sourceSessionKey: SOURCE_KEY },
    "chat.deleteMessage": { sessionKey: SOURCE_KEY, transcriptSeqs: [1] },
    "chat.rewind": { sessionKey: SOURCE_KEY, transcriptSeq: 0 },
  } as const;
  const methods = Object.keys(refused) as Array<keyof typeof refused>;

  let harnessTranscriptPath: string;

  beforeEach(async () => {
    harnessTranscriptPath = join(sessionsDir, `${HARNESS_ID}.jsonl`);
    writeFileSync(harnessTranscriptPath, readFileSync(transcriptPath));
    await SessionStore.upsert(storePath, HARNESS_KEY, {
      sessionId: HARNESS_ID,
      sessionFile: harnessTranscriptPath,
      playerOneSessionVersion: 1,
      updatedAt: Date.now(),
    });
  });

  it.each(methods)("%s refuses a harness chat with one sentence and leaves the transcript alone", async (method) => {
    const before = readFileSync(harnessTranscriptPath, "utf8");
    const keysBefore = SessionStore.keys(storePath).toSorted();

    const response = await invoke(method, refused[method]);

    expect(response?.ok).toBe(false);
    expect(response?.payload).toEqual({
      error: "unsupported_session_kind",
      message: expect.stringMatching(/^Fork, rewind and delete message are off in coding-harness chats: [^.]+\.$/),
    });
    expect(readFileSync(harnessTranscriptPath, "utf8")).toBe(before);
    // A fork would have added a chat.
    expect(SessionStore.keys(storePath).toSorted()).toEqual(keysBefore);
  });

  it.each(methods)("%s still works on an ordinary chat with the same transcript", async (method) => {
    const response = await invoke(method, allowed[method]);

    expect(response?.ok).toBe(true);
  });

  it("refuses the harness key whatever its case, so a spelling cannot walk past it", async () => {
    const before = readFileSync(harnessTranscriptPath, "utf8");

    const response = await invoke("chat.deleteMessage", { sessionKey: HARNESS_KEY.toUpperCase(), transcriptSeqs: [1] });

    expect(response?.ok).toBe(false);
    expect(response?.payload).toMatchObject({ error: "unsupported_session_kind" });
    expect(readFileSync(harnessTranscriptPath, "utf8")).toBe(before);
  });

  it.each(methods)("%s refuses an ordinary-key chat carrying ACP metadata", async (method) => {
    const ordinaryHarnessKey = "agent:main:aa:ordinary-harness-chat";
    const ordinaryHarnessId = "ordinary-harness-session-id";
    const ordinaryHarnessPath = join(sessionsDir, `${ordinaryHarnessId}.jsonl`);
    writeFileSync(ordinaryHarnessPath, readFileSync(transcriptPath));
    await SessionStore.upsert(storePath, ordinaryHarnessKey, {
      sessionId: ordinaryHarnessId,
      sessionFile: ordinaryHarnessPath,
      playerOneSessionVersion: 1,
      updatedAt: Date.now(),
      acp: {
        backend: "acpx",
        agent: "claude",
        runtimeSessionName: "run-1",
        mode: "persistent",
        state: "idle",
        lastActivityAt: Date.now(),
      },
    });
    const before = readFileSync(ordinaryHarnessPath, "utf8");
    const params =
      method === "chat.fork"
        ? { sourceSessionKey: ordinaryHarnessKey }
        : method === "chat.deleteMessage"
          ? { sessionKey: ordinaryHarnessKey, transcriptSeqs: [1] }
          : { sessionKey: ordinaryHarnessKey, transcriptSeq: 0 };

    const response = await invoke(method, params);

    expect(response?.ok).toBe(false);
    expect(response?.payload).toMatchObject({ error: "unsupported_session_kind" });
    expect(readFileSync(ordinaryHarnessPath, "utf8")).toBe(before);
  });
});
