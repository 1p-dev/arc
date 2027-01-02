import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importChats } from "../../chat-catalog/store.js";
import { clearConfigCache, type PlayerOneConfig } from "../../config/config.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { createProject, setSessionProjectId } from "../../projects/store.js";
import { markPublicChat } from "../../sessions/public-chat-marks.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { type ChatPictureToolOptions, createChatPictureTool } from "./chat-picture-tool.js";
import { checkOutsideTurnToolCall } from "./policy/outside-turn-gate.js";

/** Whose picture `chat_picture` sets: the chat the agent is in, or another it can see. */
const OWN = "agent:writer:aa:own";
const SIBLING = "agent:writer:aa:sibling";
const COLLEAGUE = "agent:colleague:aa:chat";
const ELSEWHERE = "agent:colleague:aa:elsewhere";
const VISITOR = "agent:colleague:aa:visitor";
const MEMORY = "agent:engram:aa:chat";
const MISSING = "agent:colleague:aa:missing";
const AT = "2026-11-01T12:00:00.000Z";
const LETTERS = { avatarKind: null, avatarValue: null };
const ZAP = { avatarKind: "icon", avatarValue: "lucide:zap" };
const NOT_NOW = "You can't set another chat's picture in this turn.";
let root = "";

const row = (sessionKey: string) =>
  getPlayerOneDb().prepare("SELECT avatarKind, avatarValue FROM session_index WHERE sessionKey = ?").get(sessionKey);

function set(sessionKey: string | undefined, picture: object = {}, options: ChatPictureToolOptions = {}) {
  const tool = createChatPictureTool({
    agentSessionKey: OWN,
    agentId: "writer",
    sandboxed: false,
    runId: "run-operator",
    ...options,
  });
  const body = Object.keys(picture).length === 0 ? { kind: "icon", value: "lucide:zap" } : picture;
  return tool.execute("call-1", { ...body, sessionKey });
}

const refusalOf = (asked: Promise<unknown>) =>
  asked.then(
    () => "not refused",
    (error: Error) => error.message,
  );

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-picture-target-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", root);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", path.join(root, "1p.json"));
  clearConfigCache();
  resetRunTurnOriginsForTest();
  setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
  importChats(
    [OWN, SIBLING, COLLEAGUE, ELSEWHERE, VISITOR, MEMORY].map((sessionKey) => ({
      sessionKey,
      sessionId: "s1",
      agentId: sessionKey.split(":")[1],
      messageCount: 2,
      createdAt: AT,
      updatedAt: AT,
    })),
  );
  setSessionProjectId(ELSEWHERE, createProject({ name: "Another" }).id);
  holdRunTurnOrigin("run-operator", { origin: "operator", passedOn: false }, OWN);
  holdRunTurnOrigin("run-contact", { origin: "direct", passedOn: false }, OWN);
});

afterEach(() => {
  resetRunTurnOriginsForTest();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  vi.unstubAllEnvs();
  clearConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the chat whose picture is set", () => {
  it("is the agent's own unless it names one", async () => {
    await set(undefined);
    expect(row(OWN)).toEqual(ZAP);
    expect(row(SIBLING)).toEqual(LETTERS);
  });

  it.each([
    ["the same project", SIBLING],
    ["the same project, of another agent", COLLEAGUE],
    ["another project, where the agent can see it", ELSEWHERE],
  ])("can be another one in %s, and its letters can be given back", async (_where, sessionKey) => {
    await set(sessionKey);
    expect(row(sessionKey)).toEqual(ZAP);
    expect(row(OWN)).toEqual(LETTERS);
    await set(sessionKey, { kind: "initials" });
    expect(row(sessionKey)).toEqual(LETTERS);
  });

  it("is never one the agent can't see, which is refused like one that does not exist", async () => {
    const missing = await refusalOf(set(MISSING));
    expect(missing).toBe("There is no such chat.");
    markPublicChat({ sessionKey: VISITOR, agentId: "colleague" });
    expect(await refusalOf(set(VISITOR))).toBe(missing);
    expect(await refusalOf(set(MEMORY))).toBe(missing);

    const narrowed: Array<[PlayerOneConfig, string[]]> = [
      [{ tools: { sessions: { visibility: "self" } } }, [SIBLING, COLLEAGUE, ELSEWHERE]],
      [{ tools: { sessions: { visibility: "agent" } } }, [COLLEAGUE, ELSEWHERE]],
      [{ tools: { agentToAgent: { enabled: false } } }, [COLLEAGUE, ELSEWHERE]],
    ];
    for (const [config, hidden] of narrowed) {
      for (const sessionKey of hidden) {
        expect(await refusalOf(set(sessionKey, {}, { config })), sessionKey).toBe(missing);
      }
      // The agent's own chat stays its own to dress.
      await expect(set(OWN, { kind: "initials" }, { config })).resolves.toBeDefined();
    }
    for (const sessionKey of [SIBLING, COLLEAGUE, ELSEWHERE, VISITOR, MEMORY]) {
      expect(row(sessionKey), sessionKey).toEqual(LETTERS);
    }
  });
});

describe("another chat's picture", () => {
  it("is not a sandboxed agent's to set", async () => {
    expect(await refusalOf(set(SIBLING, {}, { sandboxed: true }))).toBe(NOT_NOW);
    // Nor when the caller does not say so and only the agent's registration does.
    const config = { agents: { list: [{ id: "writer", sandbox: { mode: "all" } }] } };
    fs.writeFileSync(path.join(root, "1p.json"), JSON.stringify(config));
    clearConfigCache();
    expect(await refusalOf(set(SIBLING, {}, { sandboxed: undefined }))).toBe(NOT_NOW);
    expect(row(SIBLING)).toEqual(LETTERS);
  });

  it("is not set in a turn an outsider started, nor in one nobody can tell", async () => {
    for (const runId of ["run-contact", "run-nobody-holds", undefined]) {
      for (const sessionKey of [SIBLING, ELSEWHERE, MISSING]) {
        expect(await refusalOf(set(sessionKey, {}, { runId })), `${runId} ${sessionKey}`).toBe(NOT_NOW);
      }
    }
    expect(row(SIBLING)).toEqual(LETTERS);
    // Such a turn does not get as far as the tool, for its own chat either.
    const atTheGate = checkOutsideTurnToolCall({ toolName: "chat_picture", runId: "run-contact", sandboxed: false });
    expect(atTheGate.allowed).toBe(false);
  });
});
