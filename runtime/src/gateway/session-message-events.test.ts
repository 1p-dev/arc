import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { loadGatewaySessionRow } from "./session-utils.js";
import { testState } from "./test-helpers.mocks.js";
import {
  connectOk,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  onceMessage,
  rpcReq,
  writeSessionStore,
} from "./test-helpers.server.js";

// Full boot: every case here asserts on the transcript listener, which the
// minimal boot does not subscribe.
installGatewayTestHooks({ minimalGateway: false });

const cleanupDirs: string[] = [];
const PLAYER_ONE_META_KEY = "__playerOne" as const;

async function resetHostResourceSubsystems(): Promise<void> {
  // Import lazily so test-helpers.mocks.ts installs its config mock before
  // these modules evaluate their `../config/config.js` imports.
  const [{ resetResourceGovernorForTests }, { resetResourceMonitorForTests }] = await Promise.all([
    import("../infra/resource-governor.js"),
    import("../infra/resource-monitor.js"),
  ]);
  resetResourceGovernorForTests();
  resetResourceMonitorForTests();
}

// Full boot starts the real resource monitor and load governor against the host
// container's live memory and disk readings. Under crowded runner load those
// append durable `resource-pressure` system entries into `agent:main:main`,
// shifting raw `messageSeq` slots on pre-seeded transcripts. Reset and disable
// both so these tests observe only the transcript events they trigger.
beforeEach(async () => {
  await resetHostResourceSubsystems();
  const configPath = process.env.PLAYER_ONE_CONFIG_PATH;
  if (!configPath) {
    throw new Error("PLAYER_ONE_CONFIG_PATH is not set");
  }
  await fs.writeFile(
    configPath,
    `${JSON.stringify({ resources: { enabled: false, governor: { enabled: false } } }, null, 2)}\n`,
    "utf-8",
  );
});

afterEach(async () => {
  await resetHostResourceSubsystems();
  await Promise.all(cleanupDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function createSessionStoreFile(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-message-"));
  cleanupDirs.push(dir);
  const storePath = path.join(dir, "sessions.json");
  testState.sessionStorePath = storePath;
  return storePath;
}

async function expectNoMessageWithin(params: {
  action?: () => Promise<void> | void;
  watch: () => Promise<unknown>;
  timeoutMs?: number;
}): Promise<void> {
  const timeoutMs = params.timeoutMs ?? 300;
  vi.useFakeTimers();
  try {
    const outcome = params
      .watch()
      .then(() => "received")
      .catch(() => "timeout");
    await params.action?.();
    await vi.advanceTimersByTimeAsync(timeoutMs);
    await expect(outcome).resolves.toBe("timeout");
  } finally {
    vi.useRealTimers();
  }
}

describe("session.message websocket events", () => {
  test("sends message bodies only to targeted subscribers while preserving broad metadata", async () => {
    const storePath = await createSessionStoreFile();
    const largeSessionSentinel = Array.from({ length: 100 }, (_, index) => `do-not-broadcast-${index}`);
    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-main",
          updatedAt: Date.now(),
          totalTokens: 23,
          totalTokensFresh: true,
          contextTokens: 100,
          modelProvider: "openai",
          model: "gpt-5.4",
          loadedSkills: largeSessionSentinel,
        },
        worker: {
          sessionId: "sess-worker",
          updatedAt: Date.now(),
        },
      },
      storePath,
    });
    const seeded = await appendAssistantMessageToSessionTranscript({
      sessionKey: "agent:main:main",
      text: "seed",
      storePath,
    });
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) {
      throw new Error(`append failed: ${seeded.reason}`);
    }
    const transcriptPath = seeded.sessionFile;

    const harness = await createGatewaySuiteHarness();
    try {
      expect(loadGatewaySessionRow("agent:main:main")?.loadedSkills).toEqual(largeSessionSentinel);
      const broadWs = await harness.openWs();
      const firstTargetedWs = await harness.openWs();
      const secondTargetedWs = await harness.openWs();
      const otherSessionWs = await harness.openWs();
      try {
        await connectOk(broadWs, { scopes: ["operator.read"] });
        await rpcReq(broadWs, "sessions.subscribe");
        await connectOk(firstTargetedWs, { scopes: ["operator.read"] });
        await rpcReq(firstTargetedWs, "sessions.messages.subscribe", {
          key: "agent:main:main",
        });
        await connectOk(secondTargetedWs, { scopes: ["operator.read"] });
        await rpcReq(secondTargetedWs, "sessions.messages.subscribe", {
          key: "agent:main:main",
        });
        await connectOk(otherSessionWs, { scopes: ["operator.read"] });
        await rpcReq(otherSessionWs, "sessions.messages.subscribe", {
          key: "agent:main:worker",
        });

        const firstTargetedEvent = onceMessage(
          firstTargetedWs,
          (message) =>
            message.type === "event" &&
            message.event === "session.message" &&
            (message.payload as { sessionKey?: string } | undefined)?.sessionKey === "agent:main:main",
        );
        const secondTargetedEvent = onceMessage(
          secondTargetedWs,
          (message) =>
            message.type === "event" &&
            message.event === "session.message" &&
            (message.payload as { sessionKey?: string } | undefined)?.sessionKey === "agent:main:main",
        );
        const metadataEvent = onceMessage(
          broadWs,
          (message) =>
            message.type === "event" &&
            message.event === "sessions.changed" &&
            (message.payload as { phase?: string; sessionKey?: string } | undefined)?.phase === "message" &&
            (message.payload as { sessionKey?: string } | undefined)?.sessionKey === "agent:main:main",
        );

        const broadBodyEvent = onceMessage(
          broadWs,
          (message) => message.type === "event" && message.event === "session.message",
          300,
        );
        const otherSessionBodyEvent = onceMessage(
          otherSessionWs,
          (message) => message.type === "event" && message.event === "session.message",
          300,
        );
        emitSessionTranscriptUpdate({
          sessionFile: transcriptPath,
          sessionKey: "agent:main:main",
          message: { role: "assistant", content: "targeted only" },
          messageId: "targeted-only",
          messageSeq: 1,
        });
        const [firstTargetedMessage, secondTargetedMessage, metadataMessage] = await Promise.all([
          firstTargetedEvent,
          secondTargetedEvent,
          metadataEvent,
        ]);
        expect(metadataMessage.payload).not.toHaveProperty("message");
        for (const event of [firstTargetedMessage, secondTargetedMessage, metadataMessage]) {
          expect(JSON.stringify(event.payload)).not.toContain("do-not-broadcast-");
        }
        await expect(broadBodyEvent).rejects.toThrow();
        await expect(otherSessionBodyEvent).rejects.toThrow();

        const firstTargetedClosed = new Promise<void>((resolve) => {
          firstTargetedWs.once("close", () => resolve());
        });
        firstTargetedWs.close();
        await firstTargetedClosed;

        const survivingTargetEvent = onceMessage(
          secondTargetedWs,
          (message) =>
            message.type === "event" &&
            message.event === "session.message" &&
            (message.payload as { messageId?: string } | undefined)?.messageId === "after-peer-disconnect",
        );
        const survivingMetadataEvent = onceMessage(
          broadWs,
          (message) =>
            message.type === "event" &&
            message.event === "sessions.changed" &&
            (message.payload as { messageId?: string } | undefined)?.messageId === "after-peer-disconnect",
        );
        emitSessionTranscriptUpdate({
          sessionFile: transcriptPath,
          sessionKey: "agent:main:main",
          message: { role: "assistant", content: "still subscribed" },
          messageId: "after-peer-disconnect",
          messageSeq: 2,
        });
        const [survivingTargetMessage, survivingMetadataMessage] = await Promise.all([
          survivingTargetEvent,
          survivingMetadataEvent,
        ]);
        expect(survivingMetadataMessage.payload).not.toHaveProperty("message");
        expect(survivingTargetMessage.payload).toMatchObject({
          messageId: "after-peer-disconnect",
        });
      } finally {
        broadWs.close();
        firstTargetedWs.close();
        secondTargetedWs.close();
        otherSessionWs.close();
      }
    } finally {
      await harness.close();
    }
  });

  test("broadcasts appended transcript messages with the session key", async () => {
    const storePath = await createSessionStoreFile();
    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-main",
          updatedAt: Date.now(),
        },
      },
      storePath,
    });

    const harness = await createGatewaySuiteHarness();
    try {
      const ws = await harness.openWs();
      try {
        await connectOk(ws, { scopes: ["operator.read"] });
        await rpcReq(ws, "sessions.messages.subscribe", {
          key: "agent:main:main",
        });

        const appendPromise = appendAssistantMessageToSessionTranscript({
          sessionKey: "agent:main:main",
          text: "live websocket message",
          storePath,
        });
        const eventPromise = onceMessage(
          ws,
          (message) =>
            message.type === "event" &&
            message.event === "session.message" &&
            (message.payload as { sessionKey?: string } | undefined)?.sessionKey === "agent:main:main",
        );

        const [appended, event] = await Promise.all([appendPromise, eventPromise]);
        expect(appended.ok).toBe(true);
        if (!appended.ok) {
          throw new Error(`append failed: ${appended.reason}`);
        }
        expect(
          (event.payload as { message?: { content?: Array<{ text?: string }> } }).message?.content?.[0]?.text,
        ).toBe("live websocket message");
        expect((event.payload as { messageSeq?: number }).messageSeq).toBe(1);
        expect(
          (
            event.payload as {
              message?: { [PLAYER_ONE_META_KEY]?: { id?: string; seq?: number } };
            }
          ).message?.[PLAYER_ONE_META_KEY],
        ).toMatchObject({
          id: appended.ok ? appended.messageId : undefined,
          seq: 1,
        });
      } finally {
        ws.close();
      }
    } finally {
      await harness.close();
    }
  });

  test("uses raw sequence slots when suppressed markers precede a visible append", async () => {
    const storePath = await createSessionStoreFile();
    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-main",
          updatedAt: Date.now(),
        },
      },
      storePath,
    });
    const transcriptPath = path.join(path.dirname(storePath), "sess-main.jsonl");
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({ type: "session", version: 3, id: "sess-main" }),
        JSON.stringify({
          type: "custom",
          customType: "model-snapshot",
          id: "model-marker",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: { provider: "openai", modelId: "gpt-5.4" },
        }),
        JSON.stringify({
          type: "custom",
          customType: "thinking-snapshot",
          id: "thinking-marker",
          parentId: "model-marker",
          timestamp: new Date().toISOString(),
          data: { thinkingLevel: "high" },
        }),
      ].join("\n") + "\n",
      "utf-8",
    );

    const harness = await createGatewaySuiteHarness();
    try {
      const ws = await harness.openWs();
      try {
        await connectOk(ws, { scopes: ["operator.read"] });
        await rpcReq(ws, "sessions.messages.subscribe", {
          key: "agent:main:main",
        });

        const eventPromise = onceMessage(
          ws,
          (message) =>
            message.type === "event" &&
            message.event === "session.message" &&
            (message.payload as { sessionKey?: string } | undefined)?.sessionKey === "agent:main:main",
        );
        const appended = await appendAssistantMessageToSessionTranscript({
          sessionKey: "agent:main:main",
          text: "after suppressed markers",
          storePath,
        });
        expect(appended.ok).toBe(true);

        const event = await eventPromise;
        expect((event.payload as { messageSeq?: number }).messageSeq).toBe(3);
        expect(
          (event.payload as { message?: { [PLAYER_ONE_META_KEY]?: { seq?: number } } }).message?.[PLAYER_ONE_META_KEY]
            ?.seq,
        ).toBe(3);
      } finally {
        ws.close();
      }
    } finally {
      await harness.close();
    }
  });

  test("strips injected inbound metadata from the live session.message broadcast (#128)", async () => {
    const storePath = await createSessionStoreFile();
    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-main",
          updatedAt: Date.now(),
        },
      },
      storePath,
    });

    const harness = await createGatewaySuiteHarness();
    try {
      const ws = await harness.openWs();
      try {
        await connectOk(ws, { scopes: ["operator.read"] });
        await rpcReq(ws, "sessions.messages.subscribe", {
          key: "agent:main:main",
        });

        const eventPromise = onceMessage(
          ws,
          (message) =>
            message.type === "event" &&
            message.event === "session.message" &&
            (message.payload as { sessionKey?: string } | undefined)?.sessionKey === "agent:main:main",
        );

        // The stored inbound user turn carries the AI-facing metadata block that
        // buildInboundUserContextPrefix injects (Conversation info / Sender). The
        // live broadcast must strip it, the way chat.history does, so it never
        // reaches the chat bubble. See #128.
        const userText = [
          "Conversation info (untrusted metadata):",
          "```json",
          '{"channel":"telegram","chatId":"12345"}',
          "```",
          "Sender (untrusted metadata):",
          "```json",
          '{"id":"6789","label":"Elias"}',
          "```",
          "",
          "hello from telegram",
        ].join("\n");

        emitSessionTranscriptUpdate({
          sessionFile: storePath,
          sessionKey: "agent:main:main",
          message: { role: "user", content: userText },
          messageId: "msg-inbound-1",
        });

        const event = await eventPromise;
        const message = (event.payload as { message?: { content?: unknown } }).message;
        const content = typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");
        expect(content).toContain("hello from telegram");
        expect(content).not.toContain("untrusted metadata");
        expect(content).not.toContain("Conversation info");
        expect(content).not.toContain("6789");
      } finally {
        ws.close();
      }
    } finally {
      await harness.close();
    }
  });

  test("does not publish an id-less transcript notification as a durable message", async () => {
    const storePath = await createSessionStoreFile();
    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-main",
          updatedAt: Date.now(),
        },
      },
      storePath,
    });
    const seeded = await appendAssistantMessageToSessionTranscript({
      sessionKey: "agent:main:main",
      text: "seed",
      storePath,
    });
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) {
      throw new Error(`append failed: ${seeded.reason}`);
    }

    const harness = await createGatewaySuiteHarness();
    try {
      const ws = await harness.openWs();
      try {
        await connectOk(ws, { scopes: ["operator.read"] });
        await rpcReq(ws, "sessions.messages.subscribe", {
          key: "agent:main:main",
        });

        await expectNoMessageWithin({
          watch: () =>
            onceMessage(ws, (message) => message.type === "event" && message.event === "session.message", 300),
          action: () => {
            emitSessionTranscriptUpdate({
              sessionFile: seeded.sessionFile,
              sessionKey: "agent:main:main",
              message: { role: "user", content: "legacy synthetic notification" },
            });
          },
        });
      } finally {
        ws.close();
      }
    } finally {
      await harness.close();
    }
  });

  test("includes live usage metadata on session.message and sessions.changed transcript events", async () => {
    const storePath = await createSessionStoreFile();
    const largeUsageSentinel = Array.from({ length: 100 }, (_, index) => `usage-do-not-broadcast-${index}`);
    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-main",
          playerOneSessionVersion: 1,
          updatedAt: Date.now(),
          modelProvider: "openai",
          model: "gpt-5.4",
          contextTokens: 123_456,
          totalTokens: 0,
          totalTokensFresh: false,
          status: "running",
          startedAt: 123,
          loadedSkills: largeUsageSentinel,
        },
      },
      storePath,
    });
    const transcriptPath = path.join(path.dirname(storePath), "sess-main.jsonl");
    const transcriptMessage = {
      role: "assistant",
      content: [{ type: "text", text: "usage snapshot" }],
      provider: "openai",
      model: "gpt-5.4",
      usage: {
        input: 2_000,
        output: 400,
        cacheRead: 300,
        cacheWrite: 100,
        cost: { total: 0.0042 },
      },
      timestamp: Date.now(),
    };
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({ type: "session", version: 1, id: "sess-main" }),
        JSON.stringify({ id: "msg-usage", message: transcriptMessage }),
      ].join("\n"),
      "utf-8",
    );

    const harness = await createGatewaySuiteHarness();
    try {
      const ws = await harness.openWs();
      try {
        await connectOk(ws, { scopes: ["operator.read"] });
        await rpcReq(ws, "sessions.subscribe");
        await rpcReq(ws, "sessions.messages.subscribe", {
          key: "agent:main:main",
        });

        const messageEventPromise = onceMessage(
          ws,
          (message) =>
            message.type === "event" &&
            message.event === "session.message" &&
            (message.payload as { sessionKey?: string } | undefined)?.sessionKey === "agent:main:main",
        );
        const changedEventPromise = onceMessage(
          ws,
          (message) =>
            message.type === "event" &&
            message.event === "sessions.changed" &&
            (message.payload as { phase?: string; sessionKey?: string } | undefined)?.phase === "message" &&
            (message.payload as { sessionKey?: string } | undefined)?.sessionKey === "agent:main:main",
        );

        emitSessionTranscriptUpdate({
          sessionFile: transcriptPath,
          sessionKey: "agent:main:main",
          message: transcriptMessage,
          messageId: "msg-usage",
          messageSeq: 1,
        });

        const [messageEvent, changedEvent] = await Promise.all([messageEventPromise, changedEventPromise]);
        expect(messageEvent.payload).toMatchObject({
          sessionKey: "agent:main:main",
          messageId: "msg-usage",
          messageSeq: 1,
          playerOneSessionVersion: 1,
          totalTokens: 2_400,
          totalTokensFresh: true,
          contextTokens: 123_456,
          estimatedCostUsd: 0.0042,
          modelProvider: "openai",
          model: "gpt-5.4",
          status: "running",
          startedAt: 123,
          session: {
            playerOneSessionVersion: 1,
            totalTokens: 2_400,
            contextTokens: 123_456,
            modelProvider: "openai",
            model: "gpt-5.4",
            status: "running",
            startedAt: 123,
          },
        });
        expect(changedEvent.payload).toMatchObject({
          sessionKey: "agent:main:main",
          phase: "message",
          messageId: "msg-usage",
          messageSeq: 1,
          playerOneSessionVersion: 1,
          totalTokens: 2_400,
          totalTokensFresh: true,
          contextTokens: 123_456,
          estimatedCostUsd: 0.0042,
          modelProvider: "openai",
          model: "gpt-5.4",
          status: "running",
          startedAt: 123,
          session: {
            playerOneSessionVersion: 1,
            totalTokens: 2_400,
            contextTokens: 123_456,
            modelProvider: "openai",
            model: "gpt-5.4",
            status: "running",
            startedAt: 123,
          },
        });
        for (const event of [messageEvent, changedEvent]) {
          expect(JSON.stringify(event.payload)).not.toContain("usage-do-not-broadcast-");
          expect((event.payload as { session?: unknown }).session).not.toHaveProperty("loadedSkills");
        }
      } finally {
        ws.close();
      }
    } finally {
      await harness.close();
    }
  });

  test("sessions.messages.subscribe only delivers transcript events for the requested session", async () => {
    const storePath = await createSessionStoreFile();
    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-main",
          updatedAt: Date.now(),
        },
        worker: {
          sessionId: "sess-worker",
          updatedAt: Date.now(),
        },
      },
      storePath,
    });

    const harness = await createGatewaySuiteHarness();
    try {
      const ws = await harness.openWs();
      try {
        await connectOk(ws, { scopes: ["operator.read"] });
        // A field this runtime does not know is refused in words the web UI reads, to go on without it on an older one.
        const refused = await rpcReq(ws, "sessions.messages.subscribe", { key: "agent:main:main", notAField: true });
        expect(refused.error).toMatchObject({
          code: "INVALID_REQUEST",
          message: expect.stringContaining("unexpected property 'notAField'"),
        });
        // As the window of one card or to-do list subscribes: it gets the chat's messages like any other.
        const subscribeRes = await rpcReq(ws, "sessions.messages.subscribe", {
          key: "agent:main:main",
          itemWindow: true,
        });
        expect(subscribeRes.ok).toBe(true);
        expect(subscribeRes.payload?.subscribed).toBe(true);
        expect(subscribeRes.payload?.key).toBe("agent:main:main");

        const mainEvent = onceMessage(
          ws,
          (message) =>
            message.type === "event" &&
            message.event === "session.message" &&
            (message.payload as { sessionKey?: string } | undefined)?.sessionKey === "agent:main:main",
        );
        const [mainAppend] = await Promise.all([
          appendAssistantMessageToSessionTranscript({
            sessionKey: "agent:main:main",
            text: "main only",
            storePath,
          }),
          mainEvent,
        ]);
        expect(mainAppend.ok).toBe(true);

        await expectNoMessageWithin({
          watch: () =>
            onceMessage(
              ws,
              (message) =>
                message.type === "event" &&
                message.event === "session.message" &&
                (message.payload as { sessionKey?: string } | undefined)?.sessionKey === "agent:main:worker",
              300,
            ),
          action: async () => {
            const workerAppend = await appendAssistantMessageToSessionTranscript({
              sessionKey: "agent:main:worker",
              text: "worker hidden",
              storePath,
            });
            expect(workerAppend.ok).toBe(true);
          },
        });

        const unsubscribeRes = await rpcReq(ws, "sessions.messages.unsubscribe", {
          key: "agent:main:main",
        });
        expect(unsubscribeRes.ok).toBe(true);
        expect(unsubscribeRes.payload?.subscribed).toBe(false);

        await expectNoMessageWithin({
          watch: () =>
            onceMessage(
              ws,
              (message) =>
                message.type === "event" &&
                message.event === "session.message" &&
                (message.payload as { sessionKey?: string } | undefined)?.sessionKey === "agent:main:main",
              300,
            ),
          action: async () => {
            emitSessionTranscriptUpdate({
              sessionFile: storePath,
              sessionKey: "agent:main:main",
              message: { role: "assistant", content: "hidden after unsubscribe" },
              messageId: "hidden-after-unsubscribe",
              messageSeq: 3,
            });
          },
        });
      } finally {
        ws.close();
      }
    } finally {
      await harness.close();
    }
  });
});
