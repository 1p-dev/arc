/**
 * An honest refusal is not an error line.
 *
 * The 0.3.206 ai.host.example.com shakedown asked `channel_pairing` about a channel the
 * tenant does not have, and the runtime answered correctly:
 * `Invalid channel: telegram (expected one of: whatsapp, discord)`, an
 * `INVALID_REQUEST`. The tool did its job and the sentence names exactly what
 * was wrong -- and it still landed in the journal at error level, because the
 * universal tool boundary logged every failure that way. In a log census a
 * correct answer then reads as a fault (abnormality 5).
 *
 * The shape below is the one that was observed: the gateway refusal carried
 * back through `callGatewayTool` as an error with `gatewayCode`, through the
 * real tool and the real adapter.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCodes } from "../gateway/protocol/schema/error-codes.js";

const { callGatewayToolMock, logErrorMock, logWarnMock } = vi.hoisted(() => ({
  callGatewayToolMock: vi.fn(),
  logErrorMock: vi.fn(),
  logWarnMock: vi.fn(),
}));

vi.mock("./tools/gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tools/gateway.js")>()),
  callGatewayTool: (...args: unknown[]) => callGatewayToolMock(...args),
}));

vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logError: (message: string) => logErrorMock(message),
  logWarn: (message: string) => logWarnMock(message),
}));

const { createChannelPairingTool } = await import("./tools/channel-pairing-tool.js");
const { toToolDefinitions } = await import("./pi-tool-definition-adapter.js");

/** The message the shakedown read, twice, at error level. */
const REFUSAL = "Invalid channel: telegram (expected one of: whatsapp, discord)";

/** What a refused RPC throws back: the sentence, plus the code it was refused with. */
function gatewayRefusal(message: string, code: string): Error {
  const err = new Error(message);
  err.name = "GatewayClientRequestError";
  (err as Error & { gatewayCode?: string }).gatewayCode = code;
  return err;
}

async function runPairingList() {
  const [definition] = toToolDefinitions([createChannelPairingTool()]);
  if (!definition) {
    throw new Error("missing tool definition");
  }
  return await definition.execute(
    "call-1",
    { action: "list", channel: "telegram" },
    undefined,
    undefined,
    {} as Parameters<typeof definition.execute>[4],
  );
}

beforeEach(() => {
  callGatewayToolMock.mockReset();
  logErrorMock.mockReset();
  logWarnMock.mockReset();
});

describe("channel_pairing's invalid-argument refusal", () => {
  it("is logged at warn, with the message unchanged", async () => {
    callGatewayToolMock.mockRejectedValueOnce(gatewayRefusal(REFUSAL, ErrorCodes.INVALID_REQUEST));

    await runPairingList();

    expect(logErrorMock).not.toHaveBeenCalled();
    expect(logWarnMock).toHaveBeenCalledTimes(1);
    // Same line, so a text search still finds it and a census counting by level
    // stops reading it as a fault. The `tools:` prefix is what routes it to the
    // subsystem logger, which renders it back as `[tools] ...` on the console
    // and leaves ONE record rather than a console/file pair at two levels.
    expect(logWarnMock.mock.calls[0]?.[0]).toBe(`tools: channel_pairing failed: ${REFUSAL}`);
  });

  it("still reaches the model as the same refusal", async () => {
    callGatewayToolMock.mockRejectedValueOnce(gatewayRefusal(REFUSAL, ErrorCodes.INVALID_REQUEST));

    const result = await runPairingList();

    const text = (result.content as Array<{ text?: string }>).map((part) => part.text ?? "").join("");
    expect(text).toContain(REFUSAL);
    expect(text).toContain('"status": "error"');
  });

  it("leaves a genuine failure at error level", async () => {
    // Not the caller's argument: the runtime could not do the work. Nothing
    // about that reading changes.
    callGatewayToolMock.mockRejectedValueOnce(gatewayRefusal("pairing store unavailable", ErrorCodes.UNAVAILABLE));

    await runPairingList();

    expect(logWarnMock).not.toHaveBeenCalled();
    expect(logErrorMock).toHaveBeenCalledTimes(1);
    expect(logErrorMock.mock.calls[0]?.[0]).toBe("tools: channel_pairing failed: pairing store unavailable");
  });

  it("leaves a thrown bug at error level", async () => {
    callGatewayToolMock.mockRejectedValueOnce(new Error("boom"));

    await runPairingList();

    expect(logWarnMock).not.toHaveBeenCalled();
    expect(logErrorMock).toHaveBeenCalledTimes(1);
  });
});
