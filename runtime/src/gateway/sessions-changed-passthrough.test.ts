/**
 * A passthrough run must not put sessions.changed on operator sockets.
 *
 * Fold's file summaries execute as `agent:passthrough:*` through
 * /v1/chat/completions and write transcript messages like any other session, so
 * they reach the same broadcast the sidebar listens to. A capture on mai showed
 * four sessions.changed frames per passthrough call still going to every
 * connected client after the publisher-side fix, because that fix suppressed the
 * plugin's session_index events and these frames come from the runtime's own
 * transcript and lifecycle fan-out.
 *
 * Nobody can open one of these sessions -- server-methods/sessions.ts hides them
 * from every list -- so the frames are pure noise.
 *
 * Both halves are driven identically in one test on purpose. Asserting only
 * "passthrough sent nothing" would pass just as well if the fixture never
 * reached the emitter at all, so the ordinary session is counted in the same
 * run: it proves the path is live before the zero means anything.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { testState } from "./test-helpers.mocks.js";
import {
  connectOk,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  rpcReq,
  writeSessionStore,
} from "./test-helpers.server.js";

// Full boot: the passthrough suppression is a property of the transcript
// listener, which the minimal boot does not subscribe.
installGatewayTestHooks({ minimalGateway: false });

const NORMAL_KEY = "agent:main:main";
const PASSTHROUGH_KEY = "agent:passthrough:openai:probe";
// The operator's own passthrough chat: the `aa` scope, which only the chat UI
// mints. It is listed and opened like any other chat, so it is NOT noise.
const OPERATOR_KEY = "agent:passthrough:aa:614f32bc-40aa";
const cleanupDirs: string[] = [];

afterEach(async () => {
  await Promise.all(cleanupDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/** Count sessions.changed frames per session key over a settling window. */
type HarnessSocket = Awaited<ReturnType<Awaited<ReturnType<typeof createGatewaySuiteHarness>>["openWs"]>>;

function collectSessionsChanged(ws: HarnessSocket): Map<string, number> {
  const counts = new Map<string, number>();
  ws.on("message", (data: unknown) => {
    let message: { type?: string; event?: string; payload?: { sessionKey?: string } };
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    if (message.type !== "event" || message.event !== "sessions.changed") {
      return;
    }
    const key = message.payload?.sessionKey ?? "(none)";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  });
  return counts;
}

describe("sessions.changed passthrough suppression", () => {
  test("a passthrough transcript update reaches no socket, an ordinary one does", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sessions-changed-passthrough-"));
    cleanupDirs.push(dir);
    const storePath = path.join(dir, "sessions.json");
    testState.sessionStorePath = storePath;
    await writeSessionStore({
      entries: { main: { sessionId: "sess-main", updatedAt: Date.now() } },
      storePath,
    });
    // Only the ordinary session is seeded. The suppression is evaluated before
    // any session row is loaded, so a passthrough key needs no store entry to
    // exercise it -- and before this fix an unseeded key still broadcast, since
    // the row is optional in the payload and the handler returns early only when
    // there are no subscribers at all.
    const appended = await appendAssistantMessageToSessionTranscript({
      sessionKey: NORMAL_KEY,
      text: "probe",
      storePath,
    });
    expect(appended.ok, "ordinary transcript seed").toBe(true);
    if (!appended.ok) {
      throw new Error(`seed failed: ${appended.reason}`);
    }
    const seeded = appended;

    const harness = await createGatewaySuiteHarness();
    try {
      const ws = await harness.openWs();
      try {
        await connectOk(ws, { scopes: ["operator.read"] });
        await rpcReq(ws, "sessions.subscribe");
        const counts = collectSessionsChanged(ws);

        // Identical drive for both keys; only the key differs. The handler
        // uses the supplied sessionKey directly, and requires a durable message
        // (message + messageId) or it returns before any broadcast -- which is
        // why a bare key would make both counts zero and prove nothing.
        for (const sessionKey of [PASSTHROUGH_KEY, OPERATOR_KEY, NORMAL_KEY]) {
          emitSessionTranscriptUpdate({
            sessionFile: seeded.sessionFile,
            sessionKey,
            message: { role: "assistant", content: "probe" },
            messageId: `probe-${sessionKey}`,
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 500));

        const normal = counts.get(NORMAL_KEY) ?? 0;
        const passthrough = counts.get(PASSTHROUGH_KEY) ?? 0;
        const operator = counts.get(OPERATOR_KEY) ?? 0;

        // The ordinary session proves the fan-out is live and the fixture
        // reaches it. Without this, the zero below would be meaningless.
        expect(normal, "ordinary session must still broadcast").toBeGreaterThan(0);
        expect(passthrough, "an internal passthrough run must send nothing").toBe(0);
        // Driven through the same loop, on the same agent, differing only in the
        // scope segment -- so this cannot be broadcasting for some other reason.
        expect(operator, "the operator's own passthrough chat must broadcast").toBeGreaterThan(0);
      } finally {
        ws.close();
      }
    } finally {
      await harness.close();
    }
  });
});
