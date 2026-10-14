import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FAKE_FAIL_MODES,
  isMidStreamFailMode,
  parseFailDirective,
  pickRandomFailMode,
  resolveStreamFailAfterChunks,
} from "./failure-modes.js";
import { createDevFakeServer } from "./server.js";

/**
 * Mid-stream failure: partial content, then the provider dies.
 *
 * Every other failure mode refuses BEFORE producing anything, which makes them
 * useless for the case that matters -- a turn interrupted after it has already
 * answered part way, which the runner then continues on a different model. The
 * assertions below are about what is ABSENT after the failure (no usage frame,
 * no `[DONE]`), because that absence is the whole shape: a provider that dies
 * mid-stream never reaches the final chunk that carries usage, so a client
 * cannot know what the partial answer cost.
 */

let server: ReturnType<typeof createDevFakeServer>;
let baseUrl = "";

beforeEach(async () => {
  server = createDevFakeServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function streamRequest(fail: string, body?: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-dev-fake-fail": fail },
    body: JSON.stringify({
      model: "echo-16k",
      stream: true,
      messages: [{ role: "user", content: "one two three four five six" }],
      ...body,
    }),
  });
  // Read incrementally and KEEP what arrived: stream-drop kills the socket
  // mid-body, so awaiting the whole body would throw away the partial answer
  // that is the thing under test.
  let text = "";
  let aborted = false;
  const reader = res.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        text += decoder.decode(value, { stream: true });
      }
    } catch {
      aborted = true;
    }
  }
  const frames = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice("data: ".length));
  return { res, frames, aborted, raw: text };
}

function contentOf(frames: string[]): string[] {
  return frames.flatMap((f) => {
    if (f === "[DONE]") {
      return [];
    }
    try {
      const parsed = JSON.parse(f) as {
        choices?: Array<{ delta?: { content?: string } }>;
      };
      const content = parsed.choices?.[0]?.delta?.content;
      return typeof content === "string" && content.trim() ? [content] : [];
    } catch {
      return [];
    }
  });
}

function hasUsageFrame(frames: string[]): boolean {
  return frames.some((f) => {
    if (f === "[DONE]") {
      return false;
    }
    try {
      return Boolean((JSON.parse(f) as { usage?: unknown }).usage);
    } catch {
      return false;
    }
  });
}

describe("mid-stream failure modes", () => {
  it("stream-error emits real content, then an error frame, and NEVER a usage frame", async () => {
    const { res, frames } = await streamRequest("stream-error");

    // The response opened normally: a client is already committed to it.
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    // Real partial output reached the client before the failure.
    expect(contentOf(frames).length).toBeGreaterThan(0);

    // The failure is on the data channel, classified so the runtime's matchers
    // see an overload rather than an unknown shape.
    const errorFrame = frames.find((f) => f.includes('"error"'));
    expect(errorFrame, "expected an error frame after the partial content").toBeTruthy();
    expect(errorFrame).toContain("overloaded_error");

    // The two absences that make this the case we could not construct before.
    expect(hasUsageFrame(frames), "a dying stream must not report usage").toBe(false);
    expect(frames).not.toContain("[DONE]");
  });

  it("stream-drop emits real content, then dies without a word", async () => {
    const { frames } = await streamRequest("stream-drop");

    expect(contentOf(frames).length).toBeGreaterThan(0);
    expect(hasUsageFrame(frames)).toBe(false);
    expect(frames).not.toContain("[DONE]");
    // No error frame either: the socket simply goes away.
    expect(frames.some((f) => f.includes('"error"'))).toBe(false);
  });

  it("stops after the configured number of content frames", async () => {
    const previous = process.env.PLAYER_ONE_DEV_FAKE_PROVIDER_STREAM_FAIL_AFTER;
    process.env.PLAYER_ONE_DEV_FAKE_PROVIDER_STREAM_FAIL_AFTER = "1";
    try {
      const { frames } = await streamRequest("stream-error");
      expect(contentOf(frames)).toHaveLength(1);
    } finally {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_DEV_FAKE_PROVIDER_STREAM_FAIL_AFTER;
      } else {
        process.env.PLAYER_ONE_DEV_FAKE_PROVIDER_STREAM_FAIL_AFTER = previous;
      }
    }
  });

  it("degrades to an ordinary pre-output error when the request is not streaming", async () => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-dev-fake-fail": "stream-error" },
      body: JSON.stringify({
        model: "echo-16k",
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    expect(res.status).toBe(529);
    const body = (await res.json()) as { error?: { type?: string } };
    expect(body.error?.type).toBe("overloaded_error");
  });

  it("a pre-output mode still refuses before any content, as before", async () => {
    const { res, frames } = await streamRequest("overloaded");
    expect(res.status).toBe(529);
    expect(contentOf(frames)).toHaveLength(0);
  });
});

describe("mid-stream failure vocabulary", () => {
  it("classifies only the stream modes as mid-stream", () => {
    expect(isMidStreamFailMode("stream-error")).toBe(true);
    expect(isMidStreamFailMode("stream-drop")).toBe(true);
    for (const mode of ["rate-limit", "overloaded", "auth", "billing", "timeout", "transport", "server"]) {
      expect(isMidStreamFailMode(mode), `${mode} is a pre-output failure`).toBe(false);
    }
    expect(isMidStreamFailMode("nonsense")).toBe(false);
    expect(isMidStreamFailMode(undefined)).toBe(false);
  });

  it("keeps mid-stream modes out of the random pool, so existing drills are unchanged", () => {
    // Every rng position must land on a pre-output mode.
    for (let i = 0; i < FAKE_FAIL_MODES.length * 2; i += 1) {
      const picked = pickRandomFailMode(() => i / (FAKE_FAIL_MODES.length * 2));
      expect(isMidStreamFailMode(picked), `random picked ${picked}`).toBe(false);
    }
  });

  it("is reachable by name through the in-band directive", () => {
    expect(parseFailDirective("fail stream-error")).toBe("stream-error");
    expect(parseFailDirective("error stream-drop")).toBe("stream-drop");
  });

  it("defaults to two content frames, and honors an override", () => {
    expect(resolveStreamFailAfterChunks({})).toBe(2);
    expect(resolveStreamFailAfterChunks({ PLAYER_ONE_DEV_FAKE_PROVIDER_STREAM_FAIL_AFTER: "5" })).toBe(5);
    for (const bad of ["0", "-1", "nonsense", ""]) {
      expect(resolveStreamFailAfterChunks({ PLAYER_ONE_DEV_FAKE_PROVIDER_STREAM_FAIL_AFTER: bad })).toBe(2);
    }
  });
});
