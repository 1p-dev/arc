import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { GatewayRequestError } from "@/gateway/requestError";
import { prepareVoiceSession } from "@/gateway/voiceGatewayApi";
import { noVoiceAssignedText, VoiceRefusalError } from "@/gateway/voiceRefusal";

const prepare = (request: () => Promise<unknown>) =>
  prepareVoiceSession(
    { request: vi.fn(request) } as unknown as GatewayClient,
    { agentId: "main" } as never,
  ).then(
    () => undefined,
    (error: unknown) => error,
  );

describe("preparing a voice call", () => {
  it.each([
    "A phone call is live in this chat. Start a voice call here once it has ended.",
    "OpenAI is connected by a sign-in, and this needs an API key. Add an API key to OpenAI on the Accounts page (Admin → Accounts & Pools).",
    "OpenAI is connected through an address of its own, and live calls work only at OpenAI's public address. For calls, connect OpenAI without that address in Accounts & Pools.",
    "This chat's pool Authors has no voice account, so the call did not start. Switch the chat's pool, or add a voice account to Authors.",
  ])("gives the runtime's refusal in its own words: %s", async (message) => {
    const error = await prepare(async () => ({
      ok: false,
      error: { code: "voice_session_start_refused", message },
    }));
    expect(error).toBeInstanceOf(VoiceRefusalError);
    expect((error as Error).message).toBe(message);
  });

  const unexpected = async (message: string) => {
    const error = await prepare(async () => ({
      ok: false,
      error: { code: "voice_session_start_error", message },
    }));
    expect(error).not.toBeInstanceOf(VoiceRefusalError);
    return (error as Error).message;
  };

  it("takes an unexpected error of the runtime for no refusal", async () => {
    expect(await unexpected("database is locked")).toBe("database is locked");
  });

  it.each(["connect ECONNREFUSED 127.0.0.1:7860", "The request timed out"])(
    "says the voice service didn't answer, with no address: %s",
    async (message) => {
      expect(await unexpected(message)).toBe(
        "Arc's voice service didn't answer. Try again in a moment. If it goes on, whoever runs this Arc needs to restart the voice service.",
      );
    },
  );

  it("says an agent has no voice in the words of its card", async () => {
    expect(await unexpected("No voice is configured for this agent")).toBe(noVoiceAssignedText());
  });

  it("reads a refused key from whole words, not from a name that holds them", async () => {
    expect(await unexpected("401 Unauthorized")).toContain("The voice provider refused its key.");
    expect(await unexpected("The pool Authors could not be read")).toBe(
      "The pool Authors could not be read",
    );
  });

  it("takes neither a lost connection nor an empty answer for a refusal", async () => {
    const lost = new GatewayRequestError("Connection lost", "connection_lost");
    expect(await prepare(() => Promise.reject(lost))).toBe(lost);
    const empty = await prepare(async () => ({ ok: true }));
    expect(empty).toBeInstanceOf(Error);
    expect(empty).not.toBeInstanceOf(VoiceRefusalError);
  });
});
