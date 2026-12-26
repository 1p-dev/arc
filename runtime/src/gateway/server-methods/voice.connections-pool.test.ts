/**
 * The call button's check (`voice.connections`) names its chat (`sessionKey`), so its answer is read for that chat's
 * turn and account pool, as the call's start reads it: a chat whose pool holds no voice account is not told voice is
 * ready. Without a chat (the Voice pages) the answer is the connection's own, as before.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { resolveDictationTurnUseContext, voiceConnectionStatuses } = vi.hoisted(() => ({
  resolveDictationTurnUseContext: vi.fn(),
  voiceConnectionStatuses: vi.fn(),
}));

vi.mock("./voice-dictation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./voice-dictation.js")>()),
  resolveDictationTurnUseContext,
}));
vi.mock("../../voice/connection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../voice/connection.js")>()),
  voiceConnectionStatuses,
}));

const { voiceHandlers } = await import("./voice.js");

async function connections(params: Record<string, unknown>) {
  let answer: { ok: boolean; payload?: unknown } | undefined;
  await voiceHandlers["voice.connections"]({
    params,
    client: { connId: "conn-1" },
    respond(ok: boolean, payload?: unknown) {
      answer = { ok, payload };
    },
  } as never);
  return answer;
}

describe("voice.connections for a call button's chat", () => {
  beforeEach(() => {
    resolveDictationTurnUseContext
      .mockReset()
      .mockImplementation(({ sessionKey }: { sessionKey?: string }) =>
        sessionKey ? { outside: false, unattended: false, poolId: "g1" } : { outside: false, unattended: false },
      );
    voiceConnectionStatuses.mockReset().mockReturnValue([]);
  });

  it("reads the answer for the chat it names, so its pool applies", async () => {
    voiceConnectionStatuses.mockReturnValue([
      { provider: "elevenlabs", connected: false, reason: "not-in-pool", message: "x", poolName: "G1" },
    ]);
    await expect(connections({ sessionKey: "agent:main:aa:chat" })).resolves.toMatchObject({
      ok: true,
      payload: { providers: [{ provider: "elevenlabs", reason: "not-in-pool", poolName: "G1" }] },
    });
    expect(resolveDictationTurnUseContext).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: "agent:main:aa:chat" }),
    );
    expect(voiceConnectionStatuses).toHaveBeenCalledWith({
      turnContext: { outside: false, unattended: false, poolId: "g1" },
    });
  });

  it("reads the connection's own answer when no chat is named", async () => {
    await connections({});
    expect(resolveDictationTurnUseContext).toHaveBeenCalledWith(
      expect.not.objectContaining({ sessionKey: expect.anything() }),
    );
    expect(voiceConnectionStatuses).toHaveBeenCalledWith({ turnContext: { outside: false, unattended: false } });
  });
});
