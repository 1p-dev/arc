import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { testState } from "./test-helpers.mocks.js";
import {
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  writeSessionStore,
} from "./test-helpers.server.js";

installGatewayTestHooks();

const AUTH_HEADER = { Authorization: "Bearer test-gateway-token-1234567890" };
const cleanupDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    cleanupDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

async function createSessionStoreFile(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-session-history-"));
  cleanupDirs.push(dir);
  const storePath = path.join(dir, "sessions.json");
  testState.sessionStorePath = storePath;
  return storePath;
}

async function seedSession(params?: { text?: string }) {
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
  let sessionFile: string | undefined;
  if (params?.text) {
    const appended = await appendAssistantMessageToSessionTranscript({
      sessionKey: "agent:main:main",
      text: params.text,
      storePath,
    });
    expect(appended.ok).toBe(true);
    if (appended.ok) {
      sessionFile = appended.sessionFile;
    }
  }
  return { storePath, sessionFile };
}

async function readSseEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  state: { buffer: string },
): Promise<{ event: string; data: unknown }> {
  const decoder = new TextDecoder();
  while (true) {
    const boundary = state.buffer.indexOf("\n\n");
    if (boundary >= 0) {
      const rawEvent = state.buffer.slice(0, boundary);
      state.buffer = state.buffer.slice(boundary + 2);
      const lines = rawEvent.split("\n");
      const event =
        lines
          .find((line) => line.startsWith("event:"))
          ?.slice("event:".length)
          .trim() ?? "message";
      const data = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trim())
        .join("\n");
      if (!data) {
        continue;
      }
      return { event, data: JSON.parse(data) };
    }
    const chunk = await reader.read();
    if (chunk.done) {
      throw new Error("SSE stream ended before next event");
    }
    state.buffer += decoder.decode(chunk.value, { stream: true });
  }
}

describe("session history HTTP endpoints", () => {
  test("returns session history over direct REST", async () => {
    await seedSession({ text: "hello from history" });

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history`,
        {
          headers: AUTH_HEADER,
        },
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        sessionKey?: string;
        messages?: Array<{ content?: Array<{ text?: string }> }>;
      };
      expect(body.sessionKey).toBe("agent:main:main");
      expect(body.messages).toHaveLength(1);
      expect(body.messages?.[0]?.content?.[0]?.text).toBe("hello from history");
      expect(
        (
          body.messages?.[0] as {
            __openclaw?: { id?: string; seq?: number };
          }
        )?.__openclaw,
      ).toMatchObject({
        seq: 1,
      });
    } finally {
      await harness.close();
    }
  });

  test("returns 404 for unknown sessions", async () => {
    await createSessionStoreFile();

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:missing")}/history`,
        {
          headers: AUTH_HEADER,
        },
      );

      expect(res.status).toBe(404);
      await expect(res.json()).resolves.toMatchObject({
        ok: false,
        error: {
          type: "not_found",
          message: "Session not found: agent:main:missing",
        },
      });
    } finally {
      await harness.close();
    }
  });

  test("supports cursor pagination over direct REST while preserving the messages field", async () => {
    const { storePath } = await seedSession({ text: "first message" });
    const second = await appendAssistantMessageToSessionTranscript({
      sessionKey: "agent:main:main",
      text: "second message",
      storePath,
    });
    expect(second.ok).toBe(true);
    const third = await appendAssistantMessageToSessionTranscript({
      sessionKey: "agent:main:main",
      text: "third message",
      storePath,
    });
    expect(third.ok).toBe(true);

    const harness = await createGatewaySuiteHarness();
    try {
      const firstPage = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history?limit=2`,
        {
          headers: AUTH_HEADER,
        },
      );
      expect(firstPage.status).toBe(200);
      const firstBody = (await firstPage.json()) as {
        sessionKey?: string;
        items?: Array<{ content?: Array<{ text?: string }>; __openclaw?: { seq?: number } }>;
        messages?: Array<{ content?: Array<{ text?: string }>; __openclaw?: { seq?: number } }>;
        nextCursor?: string;
        hasMore?: boolean;
      };
      expect(firstBody.sessionKey).toBe("agent:main:main");
      expect(firstBody.items?.map((message) => message.content?.[0]?.text)).toEqual([
        "second message",
        "third message",
      ]);
      expect(firstBody.messages?.map((message) => message.__openclaw?.seq)).toEqual([2, 3]);
      expect(firstBody.hasMore).toBe(true);
      expect(firstBody.nextCursor).toBe("2");

      const secondPage = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history?limit=2&cursor=${encodeURIComponent(firstBody.nextCursor ?? "")}`,
        {
          headers: AUTH_HEADER,
        },
      );
      expect(secondPage.status).toBe(200);
      const secondBody = (await secondPage.json()) as {
        items?: Array<{ content?: Array<{ text?: string }>; __openclaw?: { seq?: number } }>;
        messages?: Array<{ __openclaw?: { seq?: number } }>;
        nextCursor?: string;
        hasMore?: boolean;
      };
      expect(secondBody.items?.map((message) => message.content?.[0]?.text)).toEqual([
        "first message",
      ]);
      expect(secondBody.messages?.map((message) => message.__openclaw?.seq)).toEqual([1]);
      expect(secondBody.hasMore).toBe(false);
      expect(secondBody.nextCursor).toBeUndefined();
    } finally {
      await harness.close();
    }
  });

  test("caps an omitted limit at the 1000-message compatibility window", async () => {
    const { storePath } = await seedSession();
    const seeded = await appendAssistantMessageToSessionTranscript({
      sessionKey: "agent:main:main",
      text: "bootstrap",
      storePath,
    });
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) {
      throw new Error(`append failed: ${seeded.reason}`);
    }

    const entries = Array.from({ length: 1001 }, (_, index) => {
      const seq = index + 1;
      return {
        type: "message",
        id: `message-${seq}`,
        parentId: index === 0 ? null : `message-${seq - 1}`,
        timestamp: "2026-07-13T10:00:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `message ${seq}` }],
          timestamp: "2026-07-13T10:00:00.000Z",
        },
      };
    });
    await fs.writeFile(
      seeded.sessionFile,
      `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      "utf8",
    );

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history`,
        { headers: AUTH_HEADER },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items?: Array<{ content?: Array<{ text?: string }>; __openclaw?: { seq?: number } }>;
        messages?: Array<{ __openclaw?: { seq?: number } }>;
        nextCursor?: string;
        hasMore?: boolean;
      };
      expect(body.items).toHaveLength(1000);
      expect(body.messages).toHaveLength(1000);
      expect(body.items?.[0]?.content?.[0]?.text).toBe("message 2");
      expect(body.messages?.at(-1)?.__openclaw?.seq).toBe(1001);
      expect(body.hasMore).toBe(true);
      expect(body.nextCursor).toBe("2");
    } finally {
      await harness.close();
    }
  });

  test("streams bounded history windows over SSE", async () => {
    const { storePath } = await seedSession({ text: "first message" });
    const second = await appendAssistantMessageToSessionTranscript({
      sessionKey: "agent:main:main",
      text: "second message",
      storePath,
    });
    expect(second.ok).toBe(true);

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history?limit=1`,
        {
          headers: {
            ...AUTH_HEADER,
            Accept: "text/event-stream",
          },
        },
      );

      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      expect(reader).toBeTruthy();
      const streamState = { buffer: "" };
      const historyEvent = await readSseEvent(reader!, streamState);
      expect(historyEvent.event).toBe("history");
      expect(
        (historyEvent.data as { messages?: Array<{ content?: Array<{ text?: string }> }> })
          .messages?.[0]?.content?.[0]?.text,
      ).toBe("second message");

      const appended = await appendAssistantMessageToSessionTranscript({
        sessionKey: "agent:main:main",
        text: "third message",
        storePath,
      });
      expect(appended.ok).toBe(true);

      const nextEvent = await readSseEvent(reader!, streamState);
      expect(nextEvent.event).toBe("history");
      expect(
        (nextEvent.data as { messages?: Array<{ content?: Array<{ text?: string }> }> })
          .messages?.[0]?.content?.[0]?.text,
      ).toBe("third message");

      await reader?.cancel();
    } finally {
      await harness.close();
    }
  });

  test("rereads structural SSE updates through the indexed history window", async () => {
    const { sessionFile } = await seedSession({ text: "before rewrite" });
    expect(sessionFile).toBeTruthy();
    if (!sessionFile) {
      throw new Error("seeded session did not resolve a transcript");
    }

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history?limit=1`,
        {
          headers: {
            ...AUTH_HEADER,
            Accept: "text/event-stream",
          },
        },
      );
      const reader = res.body?.getReader();
      expect(reader).toBeTruthy();
      const streamState = { buffer: "" };
      const initial = await readSseEvent(reader!, streamState);
      expect(initial.event).toBe("history");

      const transcript = await fs.readFile(sessionFile, "utf8");
      await fs.writeFile(
        sessionFile,
        transcript.replace("before rewrite", "after structural rewrite"),
        "utf8",
      );
      emitSessionTranscriptUpdate({
        sessionFile,
        sessionKey: "agent:main:main",
      });

      const rewritten = await readSseEvent(reader!, streamState);
      expect(rewritten.event).toBe("history");
      expect(
        (rewritten.data as { messages?: Array<{ content?: Array<{ text?: string }> }> })
          .messages?.[0]?.content?.[0]?.text,
      ).toBe("after structural rewrite");

      await reader?.cancel();
    } finally {
      await harness.close();
    }
  });

  test("streams session history updates over SSE", async () => {
    const { storePath } = await seedSession({ text: "first message" });

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history`,
        {
          headers: {
            ...AUTH_HEADER,
            Accept: "text/event-stream",
          },
        },
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
      const reader = res.body?.getReader();
      expect(reader).toBeTruthy();
      const streamState = { buffer: "" };
      const historyEvent = await readSseEvent(reader!, streamState);
      expect(historyEvent.event).toBe("history");
      expect(
        (historyEvent.data as { messages?: Array<{ content?: Array<{ text?: string }> }> })
          .messages?.[0]?.content?.[0]?.text,
      ).toBe("first message");

      const appended = await appendAssistantMessageToSessionTranscript({
        sessionKey: "agent:main:main",
        text: "second message",
        storePath,
      });
      expect(appended.ok).toBe(true);

      const messageEvent = await readSseEvent(reader!, streamState);
      expect(messageEvent.event).toBe("message");
      expect(
        (
          messageEvent.data as {
            sessionKey?: string;
            message?: { content?: Array<{ text?: string }> };
          }
        ).sessionKey,
      ).toBe("agent:main:main");
      expect(
        (messageEvent.data as { message?: { content?: Array<{ text?: string }> } }).message
          ?.content?.[0]?.text,
      ).toBe("second message");
      expect((messageEvent.data as { messageSeq?: number }).messageSeq).toBe(2);
      if (!appended.ok) {
        throw new Error(`append failed: ${appended.reason}`);
      }
      expect(
        (
          messageEvent.data as {
            message?: { __openclaw?: { id?: string; seq?: number } };
          }
        ).message?.__openclaw,
      ).toMatchObject({
        id: appended.ok ? appended.messageId : undefined,
        seq: 2,
      });

      await reader?.cancel();
    } finally {
      await harness.close();
    }
  });

  test("treats an id-less message notification as an invalidation, not a message", async () => {
    const { sessionFile } = await seedSession({ text: "persisted row" });
    expect(sessionFile).toBeTruthy();
    if (!sessionFile) {
      throw new Error("seeded session did not resolve a transcript");
    }

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history`,
        {
          headers: {
            ...AUTH_HEADER,
            Accept: "text/event-stream",
          },
        },
      );
      const reader = res.body?.getReader();
      expect(reader).toBeTruthy();
      const streamState = { buffer: "" };
      await readSseEvent(reader!, streamState);

      emitSessionTranscriptUpdate({
        sessionFile,
        sessionKey: "agent:main:main",
        message: { role: "user", content: "legacy synthetic notification" },
      });

      const update = await readSseEvent(reader!, streamState);
      expect(update.event).toBe("history");
      expect(
        (update.data as { messages?: Array<{ content?: Array<{ text?: string }> }> }).messages?.[0]
          ?.content?.[0]?.text,
      ).toBe("persisted row");

      await reader?.cancel();
    } finally {
      await harness.close();
    }
  });

  test("omits an unproven sequence from SSE message updates", async () => {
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
      text: "first message",
      storePath,
    });
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) {
      throw new Error(`append failed: ${seeded.reason}`);
    }

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history`,
        {
          headers: {
            ...AUTH_HEADER,
            Accept: "text/event-stream",
          },
        },
      );
      const reader = res.body?.getReader();
      expect(reader).toBeTruthy();
      const streamState = { buffer: "" };
      await readSseEvent(reader!, streamState);

      emitSessionTranscriptUpdate({
        sessionFile: seeded.sessionFile,
        sessionKey: "agent:main:main",
        messageId: "unproven-message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "unproven update" }],
        },
      });

      const messageEvent = await readSseEvent(reader!, streamState);
      expect(messageEvent.event).toBe("message");
      expect(messageEvent.data).not.toHaveProperty("messageSeq");
      const meta = (
        messageEvent.data as {
          message?: { __openclaw?: { id?: string; seq?: number } };
        }
      ).message?.__openclaw;
      expect(meta).toMatchObject({ id: "unproven-message" });
      expect(meta).not.toHaveProperty("seq");

      await reader?.cancel();
    } finally {
      await harness.close();
    }
  });
});
