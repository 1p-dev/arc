import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

const gateway = vi.hoisted(() => ({
  request: vi.fn(),
}));
const events = vi.hoisted(() => ({
  emitSessionIndexUpdated: vi.fn(),
}));

vi.mock("../../runtime/src/agents/tools/sessions/trash-turn-gate.js", () => ({
  // The turn gate has its own suite (trash-turn-gate.test.ts); here every call is the operator's own.
  trashTurnRefusal: () => null,
}));

vi.mock("../../runtime/src/gateway/loopback/client.js", async (importOriginal) => ({
  // importOriginal plus one override: oc_sessions_adopt runs through the
  // sanctioned restore seam without touching the loopback gateway.
  ...(await importOriginal<Record<string, unknown>>()),
  withLoopbackGateway: async (run: (client: { request: typeof gateway.request }) => unknown) =>
    run({ request: gateway.request }),
}));

vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  // importOriginal plus overrides: the seam carries the whole bus, the
  // publishers and the store, and a factory naming only what this file stubs
  // would blank the rest for every other importer in the graph.
  ...(await importOriginal<Record<string, unknown>>()),
  ...events,
}));

import { resolveSessionTranscriptPath, SessionStore } from "../../runtime/src/config/sessions.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { sessionIndexGet } from "../../runtime/src/chat-catalog/session-index.js";
import { createSessionsAdoptTool } from "../../runtime/src/agents/tools/sessions/session-recovery.js";
import { sessionStorePathForAgent } from "../../runtime/src/sessions/session-restore.js";

let stateDir = "";
let previousStateDir: string | undefined;
let testNo = 0;

beforeAll(() => {
  stateDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "session-adopt-index-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
});

afterAll(() => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  nodeFs.rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(() => {
  testNo += 1;
  setDbPathForTests(nodePath.join(stateDir, `orchestration-${testNo}.db`));
  vi.clearAllMocks();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

/** The operator's own chat on main, which the gate (mocked above) lets through. */
const INSIDE = { agentId: "main", sessionKey: "agent:main:main" };

describe("oc_sessions_adopt session index integration", () => {
  it("imports the adopted transcript metadata into session_index via the restore seam without loopback RPCs", async () => {
    const key = `agent:main:aa:imported-session-${testNo}`;
    const sessionId = `imported-session-${testNo}`;
    const transcriptPath = resolveSessionTranscriptPath(sessionId, "main");
    nodeFs.mkdirSync(nodePath.dirname(transcriptPath), { recursive: true });
    nodeFs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-07-15T10:00:00.000Z", cwd: "/w" }),
        JSON.stringify({ type: "message", message: { role: "user", content: "Imported conversation" } }),
        JSON.stringify({ type: "message", message: { role: "assistant", content: "First reply" } }),
        JSON.stringify({ type: "message", message: { role: "user", content: "Follow up" } }),
        JSON.stringify({ type: "message", message: { role: "assistant", content: "The final imported reply" } }),
      ].join("\n") + "\n",
      "utf8",
    );

    const tool = createSessionsAdoptTool(INSIDE);
    const result = await tool.execute("call-adopt", {
      key,
      sessionId,
    });

    expect(result).toMatchObject({
      status: "ok",
      created: true,
      indexed: true,
      messageCount: 4,
      title: "Imported conversation",
      kind: "direct",
    });
    expect(gateway.request).not.toHaveBeenCalled();

    expect(SessionStore.get(sessionStorePathForAgent("main"), key)).toMatchObject({
      sessionId,
    });
    expect(sessionIndexGet(key)).toMatchObject({
      sessionId,
      agentId: "main",
      title: "Imported conversation",
      titleSource: "derived",
      kind: "direct",
      firstText: "Imported conversation",
      lastText: "The final imported reply",
      messageCount: 4,
    });
    expect(events.emitSessionIndexUpdated).toHaveBeenCalledWith(
      key,
      expect.objectContaining({ action: "adopt", messageCount: 4 }),
    );
  });
});
