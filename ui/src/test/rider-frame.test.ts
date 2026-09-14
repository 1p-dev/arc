import { describe, expect, it } from "vitest";
import { NO_PRESENTATION, parsePresentation } from "@/lib/presentation";
import { defaultConfig } from "@/gateway/settings";
import {
  RIDER_FRAME_SIGN_IN,
  RIDER_FRAME_SIGN_OUT,
  isExtensionOrigin,
  isFramedRiderPanel,
  readHostMessage,
  riderFrameNeedsSignIn,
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

describe("isExtensionOrigin", () => {
  it("knows the extension schemes", () => {
    expect(isExtensionOrigin("chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb")).toBe(true);
    expect(isExtensionOrigin("moz-extension://3f1c2a0e-1234-4c5d-9e8f-0a1b2c3d4e5f")).toBe(true);
    expect(isExtensionOrigin("safari-web-extension://ABCDEF")).toBe(true);
    expect(isExtensionOrigin("https://host.example.com")).toBe(false);
    expect(isExtensionOrigin("chrome-extension://abc/evil")).toBe(false);
    expect(isExtensionOrigin("null")).toBe(false);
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

  it("ignores any other window, any web origin and any other shape", () => {
    expect(readHostMessage({ source: self, origin, data: seed }, parent)).toBeNull();
    expect(readHostMessage({ source: parent, origin: "https://host.example.com", data: seed }, parent)).toBeNull();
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

describe("seededGatewayConfig", () => {
  it("lays the host's gateway and bootstrap over what is stored, keeping the rest", () => {
    const current = { ...defaultConfig, sessionKey: "team-agent-finn", language: "Danish", url: "wss://old/ws" };
    const next = seededGatewayConfig(current, {
      type: RIDER_FRAME_SIGN_IN,
      url: "https://host.example.com/ws",
      bootstrapToken: "one-time",
    });
    expect(next.url).toBe("wss://host.example.com/ws");
    expect(next.bootstrapToken).toBe("one-time");
    expect(next.sessionKey).toBe("team-agent-finn");
    expect(next.language).toBe("Danish");
  });
});
