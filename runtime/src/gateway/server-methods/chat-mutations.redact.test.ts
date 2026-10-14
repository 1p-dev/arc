import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { updateChat } from "../../chat-catalog/store.js";
import { clearConfigCache } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { resetKnownCredentialsForTests } from "../../infra/exec-output-redaction.js";
import { chatMutationHandlers } from "./chat-mutations.js";

const publishSessionIndexUpdated = vi.hoisted(() => vi.fn());
vi.mock("../../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitSessionIndexUpdated: publishSessionIndexUpdated,
}));

/**
 * local-ai #7: `chat.redactCredentials` remediates a transcript that holds one
 * of the gateway's own credential values. Dry run by default, apply on request,
 * and the value never appears in the answer.
 */
const KEY = "agent:main:aa:leaky-chat";
const SESSION_ID = "leaky-session-id";
const SECRET = "sk-platform-0123456789abcdef"; // secret-scan-ok -- fixture

function message(id: string, parentId: string | null, role: string, text: string) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-10-08T10:00:00.000Z",
    message: { role, content: [{ type: "text", text }], timestamp: 1_791_000_000_000 },
  };
}

let root = "";
let storePath = "";
let transcriptPath = "";
let previousStateDir: string | undefined;
const savedEnv = process.env.LLM_PROVIDER_PLAYER_ONE_API_KEY;

async function invoke(method: "chat.redactCredentials", params: Record<string, unknown>) {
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
  root = mkdtempSync(join(tmpdir(), "chat-redact-"));
  const sessionsDir = join(root, "state", "agents", "main", "sessions");
  storePath = join(sessionsDir, "sessions.json");
  transcriptPath = join(sessionsDir, `${SESSION_ID}.jsonl`);
  mkdirSync(sessionsDir, { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = join(root, "state");
  clearConfigCache();
  setSessionsDbPathForTests(join(root, "sessions.db"));
  setPlayerOneDbPathForTests(join(root, "1p.db"));
  process.env.LLM_PROVIDER_PLAYER_ONE_API_KEY = SECRET;
  resetKnownCredentialsForTests();

  const lines = [
    { type: "session", version: 3, id: SESSION_ID, playerOneSessionVersion: 1 },
    message("entry-1", null, "user", "print the env"),
    message("entry-2", "entry-1", "toolResult", `LLM_PROVIDER_PLAYER_ONE_API_KEY=${SECRET}`),
    message("entry-3", "entry-2", "assistant", "done"),
  ];
  writeFileSync(transcriptPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  await SessionStore.upsert(storePath, KEY, {
    sessionId: SESSION_ID,
    sessionFile: transcriptPath,
    playerOneSessionVersion: 1,
    updatedAt: Date.now(),
  });
  updateChat(KEY, { messageCount: 3, updatedAt: "2026-10-08T10:00:00.000Z" });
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
  if (savedEnv === undefined) {
    delete process.env.LLM_PROVIDER_PLAYER_ONE_API_KEY;
  } else {
    process.env.LLM_PROVIDER_PLAYER_ONE_API_KEY = savedEnv;
  }
  resetKnownCredentialsForTests();
  clearConfigCache();
  rmSync(root, { recursive: true, force: true });
});

describe("chat.redactCredentials", () => {
  it("dry-runs by default: names the entry and the variable, changes nothing, never carries the value", async () => {
    const before = readFileSync(transcriptPath, "utf8");
    const response = await invoke("chat.redactCredentials", { sessionKey: KEY });
    expect(response?.ok).toBe(true);
    expect(response?.payload).toMatchObject({
      dryRun: true,
      rewritten: false,
      matchedEntries: 1,
      countsByName: { LLM_PROVIDER_PLAYER_ONE_API_KEY: 1 },
      entries: [{ id: "entry-2", line: 2, names: ["LLM_PROVIDER_PLAYER_ONE_API_KEY"] }],
    });
    expect(JSON.stringify(response)).not.toContain(SECRET);
    expect(readFileSync(transcriptPath, "utf8")).toBe(before);
    expect(publishSessionIndexUpdated).not.toHaveBeenCalled();
  });

  it("applies on request: rewrites the entry with the marker, keeps the rest, and tells the catalogue", async () => {
    const response = await invoke("chat.redactCredentials", { sessionKey: KEY, apply: true });
    expect(response?.ok).toBe(true);
    expect(response?.payload).toMatchObject({ dryRun: false, rewritten: true, matchedEntries: 1 });
    expect(JSON.stringify(response)).not.toContain(SECRET);
    const after = readFileSync(transcriptPath, "utf8");
    expect(after).not.toContain(SECRET);
    const lines = after
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines).toHaveLength(4);
    expect(lines[2]).toMatchObject({
      id: "entry-2",
      parentId: "entry-1",
      message: { content: [{ text: "LLM_PROVIDER_PLAYER_ONE_API_KEY=[REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY]" }] },
    });
    expect(lines[3]).toMatchObject({ id: "entry-3", message: { content: [{ text: "done" }] } });
    expect(publishSessionIndexUpdated).toHaveBeenCalledWith(KEY, { action: "message_redact" });
  });

  it("refuses a chat it cannot locate and a request without a key", async () => {
    expect((await invoke("chat.redactCredentials", { sessionKey: "agent:main:aa:no-such-chat" }))?.ok).toBe(false);
    expect((await invoke("chat.redactCredentials", {}))?.ok).toBe(false);
  });
});
