import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentCommand, installGatewayTestHooks, withGatewayServer } from "./test-helpers.js";

/**
 * The caller's live camera on a call (the voice-bot's camera.py): a request that says so has its still go to the
 * model with that turn only, marked so the transcript never holds it (sessions/transient-images.ts).
 */
const { extractImageContentFromSource } = vi.hoisted(() => ({
  extractImageContentFromSource: vi.fn(async () => ({ type: "image", data: "QUJDRA==", mimeType: "image/jpeg" })),
}));
vi.mock("../media/input-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media/input-files.js")>()),
  extractImageContentFromSource,
}));

installGatewayTestHooks({ scope: "test" });

const OPENAI_SERVER_OPTIONS = {
  host: "127.0.0.1",
  auth: { mode: "token" as const, token: "secret" },
  controlUiEnabled: false,
  openAiChatCompletionsEnabled: true,
};

async function post(headers: Record<string, string>) {
  let status = 0;
  await withGatewayServer(
    async ({ port }) => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer secret", ...headers },
        body: JSON.stringify({
          model: "player-one",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "What is this?" },
                { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJDRA==" } },
              ],
            },
          ],
        }),
      });
      status = res.status;
      await res.text();
    },
    { serverOptions: OPENAI_SERVER_OPTIONS },
  );
  return status;
}

describe("a still from the caller's camera", () => {
  beforeEach(() => {
    agentCommand.mockReset();
    agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }] } as never);
  });

  it("goes with the turn marked transient when the voice-bot says it is the camera", async () => {
    expect(await post({ "x-player-one-voice-camera": "1" })).toBe(200);
    const input = agentCommand.mock.calls[0]?.[0] as { images?: unknown[] };
    expect(input.images).toEqual([{ type: "image", data: "QUJDRA==", mimeType: "image/jpeg", transient: true }]);
  });

  it("leaves an image the caller sent as it was", async () => {
    expect(await post({})).toBe(200);
    const input = agentCommand.mock.calls[0]?.[0] as { images?: unknown[] };
    expect(input.images).toEqual([{ type: "image", data: "QUJDRA==", mimeType: "image/jpeg" }]);
  });
});
