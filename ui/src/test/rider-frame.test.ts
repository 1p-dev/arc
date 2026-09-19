import { describe, expect, it } from "vitest";
import { NO_PRESENTATION, parsePresentation } from "@/lib/presentation";
import { defaultConfig } from "@/gateway/settings";
import {
  RIDER_EXTENSION_ORIGINS,
  RIDER_FRAME_CLOSE_PANEL,
  RIDER_FRAME_SIGN_IN,
  RIDER_FRAME_SIGN_OUT,
  gatewayHostOf,
  isOwnGateway,
  isRiderExtensionOrigin,
  isFramedRiderPanel,
  readHostMessage,
  riderFrameNeedsSignIn,
  riderRequestFrameClose,
  seededGatewayConfig,
} from "@/lib/rider-frame";

const sidebar = parsePresentation("/rider", "?presentation=sidebar&surface=rider-browser");
const parent = { name: "host" };
const self = { name: "page" };

describe("isFramedRiderPanel", () => {
  it("is the side panel inside another document, and nothing else", () => {
    expect(isFramedRiderPanel(sidebar, { parent, self })).toBe(true);
    expect(isFramedRiderPanel(sidebar, { parent: self, self })).toBe(false);
    expect(isFramedRiderPanel(NO_PRESENTATION, { parent, self })).toBe(false);
    const compact = parsePresentation("/chat/main", "?presentation=compact");
    expect(isFramedRiderPanel(compact, { parent, self })).toBe(false);
  });
});

describe("riderRequestFrameClose", () => {
  it("asks the parent, and only the parent, to close the side panel", () => {
    const sent: Array<{ message: unknown; targetOrigin: string }> = [];
    riderRequestFrameClose({ parent: { postMessage: (message, targetOrigin) => sent.push({ message, targetOrigin }) } });
    expect(sent).toEqual([{ message: { type: RIDER_FRAME_CLOSE_PANEL }, targetOrigin: "*" }]);
    expect(RIDER_FRAME_CLOSE_PANEL).toBe("easy-rider:close-panel");
  });
});

describe("isRiderExtensionOrigin", () => {
  it("accepts the Rider extension by its pinned id and no other extension", () => {
    expect(RIDER_EXTENSION_ORIGINS).toContain("chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb");
    expect(isRiderExtensionOrigin("chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb")).toBe(true);
    expect(isRiderExtensionOrigin("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(false);
    expect(isRiderExtensionOrigin("moz-extension://3f1c2a0e-1234-4c5d-9e8f-0a1b2c3d4e5f")).toBe(false);
    expect(isRiderExtensionOrigin("https://host.example.com")).toBe(false);
    expect(isRiderExtensionOrigin("chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb/evil")).toBe(false);
    expect(isRiderExtensionOrigin("null")).toBe(false);
  });
});

describe("readHostMessage", () => {
  const origin = "chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb";
  const seed = { type: RIDER_FRAME_SIGN_IN, url: "wss://host.example.com/ws", bootstrapToken: "one-time" };

  it("takes a seed and a sign out from the parent extension", () => {
    expect(readHostMessage({ source: parent, origin, data: seed }, parent)).toEqual(seed);
    expect(readHostMessage({ source: parent, origin, data: { type: RIDER_FRAME_SIGN_OUT } }, parent)).toEqual({
      type: RIDER_FRAME_SIGN_OUT,
    });
  });

  it("ignores any other window, any other origin and any other shape", () => {
    expect(readHostMessage({ source: self, origin, data: seed }, parent)).toBeNull();
    expect(readHostMessage({ source: parent, origin: "https://host.example.com", data: seed }, parent)).toBeNull();
    expect(
      readHostMessage({ source: parent, origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", data: seed }, parent),
    ).toBeNull();
    expect(readHostMessage({ source: parent, origin, data: { type: RIDER_FRAME_SIGN_IN, url: "" } }, parent)).toBeNull();
    expect(readHostMessage({ source: parent, origin, data: { type: "easy-rider:signed-in" } }, parent)).toBeNull();
    expect(readHostMessage({ source: parent, origin, data: "easy-rider:sign-out" }, parent)).toBeNull();
  });
});

describe("riderFrameNeedsSignIn", () => {
  it("asks when there are no credentials or the gateway wants the device approved", () => {
    expect(riderFrameNeedsSignIn("disconnected", false)).toBe(true);
    expect(riderFrameNeedsSignIn("pairing-required", true)).toBe(true);
    expect(riderFrameNeedsSignIn("connecting", true)).toBe(false);
    expect(riderFrameNeedsSignIn("reconnecting", true)).toBe(false);
    expect(riderFrameNeedsSignIn("connected", true)).toBe(false);
  });
});

describe("isOwnGateway", () => {
  it("is one of the instance's own hosts over a socket scheme", () => {
    expect(isOwnGateway("wss://host.example.com/ws", ["host.example.com"])).toBe(true);
    expect(isOwnGateway("https://host.example.com", ["host.example.com"])).toBe(true);
    expect(isOwnGateway("host.example.com", ["host.example.com"])).toBe(true);
    expect(isOwnGateway("ws://localhost:3248/ws", ["localhost:3248"])).toBe(true);
    // A tenant: the site on an alias, the gateway on the host it publishes.
    expect(isOwnGateway("wss://host.example.com", ["ai.host.example.com", "host.example.com"])).toBe(true);
  });

  it("refuses another host, another port and anything that is not a URL", () => {
    expect(isOwnGateway("wss://evil.example/ws", ["host.example.com"])).toBe(false);
    expect(isOwnGateway("wss://host.example.com.evil.example/ws", ["host.example.com"])).toBe(false);
    expect(isOwnGateway("wss://host.example.com:8443/ws", ["host.example.com"])).toBe(false);
    expect(isOwnGateway("", ["host.example.com"])).toBe(false);
    expect(isOwnGateway("wss://", ["host.example.com"])).toBe(false);
    expect(isOwnGateway("wss://host.example.com/ws", [])).toBe(false);
  });
});

describe("gatewayHostOf", () => {
  it("reads the host out of what the instance publishes, or nothing", () => {
    expect(gatewayHostOf("wss://host.example.com")).toBe("host.example.com");
    expect(gatewayHostOf("https://host.example.com/ws")).toBe("host.example.com");
    expect(gatewayHostOf("")).toBeNull();
    expect(gatewayHostOf(undefined)).toBeNull();
    expect(gatewayHostOf("wss://")).toBeNull();
  });
});

describe("seededGatewayConfig", () => {
  const current = { ...defaultConfig, sessionKey: "team-agent-finn", language: "Danish", url: "wss://old/ws" };

  it("lays the host's gateway and bootstrap over what is stored, keeping the rest", () => {
    const next = seededGatewayConfig(
      current,
      { type: RIDER_FRAME_SIGN_IN, url: "https://host.example.com/ws", bootstrapToken: "one-time" },
      ["host.example.com"],
    );
    expect(next?.url).toBe("wss://host.example.com/ws");
    expect(next?.bootstrapToken).toBe("one-time");
    expect(next?.sessionKey).toBe("team-agent-finn");
    expect(next?.language).toBe("Danish");
  });

  it("refuses a seed for another gateway whole, bootstrap included", () => {
    expect(
      seededGatewayConfig(
        current,
        { type: RIDER_FRAME_SIGN_IN, url: "wss://evil.example/ws", bootstrapToken: "one-time" },
        ["host.example.com", "gw.host.example.com"],
      ),
    ).toBeNull();
  });
});
