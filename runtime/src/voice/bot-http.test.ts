import { describe, expect, it } from "vitest";
import { voiceBotHttpUrlFromTunnelUrl } from "./bot-http.js";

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
