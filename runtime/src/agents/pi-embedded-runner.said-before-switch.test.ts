/**
 * What a turn said before its model changed is in the turn's reply, once, whatever model ends the turn. The model call
 * is the only thing faked; the run that ends on the switch and the one that goes on are the real runner.
 */
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { EmbeddedRunAttemptResult } from "./pi-embedded-runner/run/types.js";
import {
  buildAssistant,
  installRefusingFetch,
  loadEmbeddedRunner,
  makeAttempt,
  makeConfig,
  resetHarnessMocks,
  runEmbeddedAttemptMock,
  runEmbeddedPiAgentInline,
  withAgentWorkspace,
  writeAuthStore,
} from "./test-helpers/embedded-rotation-harness.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const originalFetch = globalThis.fetch;

function says(text: string, over: Partial<EmbeddedRunAttemptResult> = {}) {
  runEmbeddedAttemptMock.mockImplementationOnce(async () =>
    makeAttempt({
      assistantTexts: text ? [text] : [],
      lastAssistant: buildAssistant({ stopReason: "stop", content: [{ type: "text", text }] }),
      ...over,
    }),
  );
}
const switches = { modelSwitchRequest: { provider: "openai", model: "mock-2" } };

describe("the reply of a turn whose model changes", () => {
  beforeAll(async () => {
    await loadEmbeddedRunner();
  });
  beforeEach(() => {
    resetHarnessMocks();
    globalThis.fetch = installRefusingFetch();
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  async function inTurn(
    body: (run: (resume?: boolean) => Promise<Awaited<ReturnType<typeof start>>>) => Promise<void>,
  ) {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      await body((resume = false) => start({ agentDir, workspaceDir, resume }));
    });
  }
  const start = (dirs: { agentDir: string; workspaceDir: string; resume: boolean }) =>
    runEmbeddedPiAgentInline({
      sessionId: "session:test",
      sessionKey: "agent:test:said-before-switch",
      sessionFile: path.join(dirs.workspaceDir, "session.jsonl"),
      workspaceDir: dirs.workspaceDir,
      agentDir: dirs.agentDir,
      config: makeConfig(),
      prompt: "hello",
      provider: "openai",
      model: "mock-1",
      timeoutMs: 5_000,
      runId: "run:said-before-switch",
      acceptsModelSwitch: true,
      ...(dirs.resume ? { resumeFailedTurn: true } : {}),
    });
  const texts = (result: Awaited<ReturnType<typeof start>>) => result.payloads?.map((payload) => payload.text);

  it("holds each answer once, in order, over one change and over two", async () => {
    await inTurn(async (run) => {
      says("first", switches);
      await expect(run()).rejects.toMatchObject({ name: "ModelSwitchRequest" });
      says("second", switches);
      await expect(run(true)).rejects.toMatchObject({ name: "ModelSwitchRequest" });
      says("third");
      expect(texts(await run(true))).toEqual(["first", "second", "third"]);
    });
  });

  it("holds only its own words with no change, and in the next turn on the same run id", async () => {
    await inTurn(async (run) => {
      says("alone");
      expect(texts(await run())).toEqual(["alone"]);

      says("cut off", switches);
      await expect(run()).rejects.toMatchObject({ name: "ModelSwitchRequest" });
      says("a new turn");
      expect(texts(await run())).toEqual(["a new turn"]);

      says("after a finished turn");
      expect(texts(await run(true))).toEqual(["after a finished turn"]);
    });
  });

  it("holds the first answer once when the next model is stopped before it says anything", async () => {
    await inTurn(async (run) => {
      const answer = (text: string, timestamp: number) => ({
        lastAssistant: { ...buildAssistant({ stopReason: "stop", content: [{ type: "text", text }] }), timestamp },
      });
      says("first", { ...switches, ...answer("first", 1_000) });
      await expect(run()).rejects.toMatchObject({ name: "ModelSwitchRequest" });
      says("", { aborted: true, ...answer("first", 1_000) });
      expect(texts(await run(true))).toEqual(["first"]);

      // The same words from the next model are an answer of its own.
      says("first", { ...switches, ...answer("first", 2_000) });
      await expect(run()).rejects.toMatchObject({ name: "ModelSwitchRequest" });
      says("", answer("first", 3_000));
      expect(texts(await run(true))).toEqual(["first", "first"]);
    });
  });

  it("carries what a messaging tool had sent, so that it is not sent again", async () => {
    await inTurn(async (run) => {
      says("sent by the tool", {
        ...switches,
        didSendViaMessagingTool: true,
        messagingToolSentTexts: ["sent by the tool"],
      });
      await expect(run()).rejects.toMatchObject({ name: "ModelSwitchRequest" });
      says("second", { messagingToolSentTexts: ["another"] });
      expect(await run(true)).toMatchObject({
        didSendViaMessagingTool: true,
        messagingToolSentTexts: ["sent by the tool", "another"],
      });
    });
  });
});
