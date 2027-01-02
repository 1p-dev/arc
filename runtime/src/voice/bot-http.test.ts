import { afterEach, describe, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("./config.js", () => ({ getVoiceBotUrl: () => "ws://voice-bot.internal:7860/tunnel" }));

const { getVoiceBotCall, voiceBotHttpUrlFromTunnelUrl } = await import("./bot-http.js");

/**
 * Where the runtime reaches the voice-bot over HTTP to start and end a call for
 * the browser (#903): the tunnel's own service, with its scheme made HTTP.
 */
describe("the voice-bot's HTTP address, from the tunnel's", () => {
  it("drops /tunnel and makes a Kubernetes service address plain HTTP", () => {
    // The shape the admin chart gives every tenant on a regional cluster.
    expect(
      voiceBotHttpUrlFromTunnelUrl(
        "ws://player-one-cluster-agent-voice-bot.player-one-system.svc.cluster.local:7860/tunnel",
      ),
    ).toBe("http://player-one-cluster-agent-voice-bot.player-one-system.svc.cluster.local:7860");
    // A bare-metal install on the same host.
    expect(voiceBotHttpUrlFromTunnelUrl("ws://127.0.0.1:7860/tunnel")).toBe("http://127.0.0.1:7860");
  });

  it("keeps a reverse-proxy prefix and makes wss: https:", () => {
    expect(voiceBotHttpUrlFromTunnelUrl("wss://voice.example.com/voice-bot/tunnel/")).toBe(
      "https://voice.example.com/voice-bot",
    );
  });

  it("takes the address without /tunnel too, as the tunnel client does", () => {
    expect(voiceBotHttpUrlFromTunnelUrl("ws://voice-bot:7860")).toBe("http://voice-bot:7860");
    expect(voiceBotHttpUrlFromTunnelUrl(" http://voice-bot:7860/tunnel?probe=1 ")).toBe("http://voice-bot:7860");
  });

  it("refuses what is not a web address", () => {
    expect(voiceBotHttpUrlFromTunnelUrl("not a url")).toBeUndefined();
    expect(voiceBotHttpUrlFromTunnelUrl("ftp://voice-bot/tunnel")).toBeUndefined();
  });
});

describe("a voice service that doesn't answer", () => {
  it("leaves the error's own message out of the log, since it can quote an address with a password", async () => {
    const address = "http://bot:hunter2@voice-bot/calls/call-1"; // secret-scan-ok: a test fixture
    const quoted = new TypeError(`Request cannot be constructed from a URL that includes credentials: ${address}`);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(quoted));
    await getVoiceBotCall("call-1").catch(() => undefined);
    const logged = String(warn.mock.calls[0]?.[0]);
    expect(logged).toContain("cause=TypeError");
    expect(logged).not.toContain("hunter2");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    warn.mockClear();
  });

  it.each([
    [
      "refuses the connection",
      Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }),
      "ECONNREFUSED",
    ],
    ["gives no answer in time", Object.assign(new Error("aborted"), { name: "TimeoutError" }), "timeout"],
  ])("is said in plain words when it %s; the address and the cause go to the log", async (_label, failure, cause) => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(failure));
    const error = await getVoiceBotCall("call-1", "instance-secret").catch((thrown: unknown) => thrown);
    expect((error as Error).message).toBe(
      "Arc's voice service didn't answer. Try again in a moment. If it goes on, whoever runs this Arc needs to restart the voice service.",
    );
    const logged = String(warn.mock.calls[0]?.[0]);
    expect(logged).toContain("voice-bot.internal:7860");
    expect(logged).toContain(cause);
    expect(logged).toContain("VOICE_BOT_URL");
    // The call's instance id authorises it.
    expect(logged).not.toContain("instance-secret");
  });
});
