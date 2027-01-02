import { describe, expect, it } from "vitest";
import { NO_PRESENTATION, parsePresentation } from "@/lib/presentation";
import { defaultConfig } from "@/gateway/settings";
import {
  SIDEKICK_EXTENSION_ORIGINS,
  SIDEKICK_FRAME_CLOSE_PANEL,
  SIDEKICK_FRAME_SIGN_IN,
  SIDEKICK_FRAME_SIGN_OUT,
  gatewayHostOf,
  isOwnGateway,
  isSidekickExtensionOrigin,
  isFramedSidekickPanel,
  readHostMessage,
  sidekickFrameNeedsSignIn,
  sidekickRequestFrameClose,
  seededGatewayConfig,
} from "@/lib/sidekick-frame";

const sidebar = parsePresentation("/sidekick", "?presentation=sidebar&surface=sidekick-browser");
const parent = { name: "host" };
const self = { name: "page" };

describe("isFramedSidekickPanel", () => {
  it("is the side panel inside another document, and nothing else", () => {
    expect(isFramedSidekickPanel(sidebar, { parent, self })).toBe(true);
    expect(isFramedSidekickPanel(sidebar, { parent: self, self })).toBe(false);
    expect(isFramedSidekickPanel(NO_PRESENTATION, { parent, self })).toBe(false);
    const compact = parsePresentation("/chat/main", "?presentation=compact");
    expect(isFramedSidekickPanel(compact, { parent, self })).toBe(false);
  });
});

describe("sidekickRequestFrameClose", () => {
  it("asks the parent, and only the parent, to close the side panel", () => {
    const sent: Array<{ message: unknown; targetOrigin: string }> = [];
    sidekickRequestFrameClose({ parent: { postMessage: (message, targetOrigin) => sent.push({ message, targetOrigin }) } });
    expect(sent).toEqual([{ message: { type: SIDEKICK_FRAME_CLOSE_PANEL }, targetOrigin: "*" }]);
    expect(SIDEKICK_FRAME_CLOSE_PANEL).toBe("sidekick:close-panel");
  });
});

describe("isSidekickExtensionOrigin", () => {
  it("accepts the Sidekick extension by its pinned id and no other extension", () => {
    expect(SIDEKICK_EXTENSION_ORIGINS).toContain("chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb");
    expect(isSidekickExtensionOrigin("chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb")).toBe(true);
    expect(isSidekickExtensionOrigin("chrome-extension://ecdpgfpopkcokiccodcgangjmopnppnp")).toBe(true);
    expect(isSidekickExtensionOrigin("chrome-extension://flnabefpklgfgenlnjgkibgiieliholn")).toBe(false);
    expect(isSidekickExtensionOrigin("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(false);
    expect(isSidekickExtensionOrigin("moz-extension://3f1c2a0e-1234-4c5d-9e8f-0a1b2c3d4e5f")).toBe(false);
    expect(isSidekickExtensionOrigin("https://instance.example.com")).toBe(false);
    expect(isSidekickExtensionOrigin("chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb/evil")).toBe(false);
    expect(isSidekickExtensionOrigin("null")).toBe(false);
  });
});

describe("readHostMessage", () => {
  const origin = "chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb";
  const seed = { type: SIDEKICK_FRAME_SIGN_IN, url: "wss://instance.example.com/ws", bootstrapToken: "one-time" };

  it("takes a seed and a sign out from the parent extension", () => {
    expect(readHostMessage({ source: parent, origin, data: seed }, parent)).toEqual(seed);
    expect(readHostMessage({ source: parent, origin, data: { ...seed, refresh: true } }, parent)).toEqual({
      ...seed,
      refresh: true,
    });
    expect(readHostMessage({ source: parent, origin, data: { ...seed, refresh: "yes" } }, parent)).toBeNull();
    expect(readHostMessage({ source: parent, origin, data: { type: SIDEKICK_FRAME_SIGN_OUT } }, parent)).toEqual({
      type: SIDEKICK_FRAME_SIGN_OUT,
    });
  });

  it("ignores any other window, any other origin and any other shape", () => {
    expect(readHostMessage({ source: self, origin, data: seed }, parent)).toBeNull();
    expect(readHostMessage({ source: parent, origin: "https://instance.example.com", data: seed }, parent)).toBeNull();
    expect(
      readHostMessage({ source: parent, origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", data: seed }, parent),
    ).toBeNull();
    expect(readHostMessage({ source: parent, origin, data: { type: SIDEKICK_FRAME_SIGN_IN, url: "" } }, parent)).toBeNull();
    expect(readHostMessage({ source: parent, origin, data: { type: "sidekick:signed-in" } }, parent)).toBeNull();
    expect(readHostMessage({ source: parent, origin, data: "sidekick:sign-out" }, parent)).toBeNull();
    // Retired Easy Rider frame messages are ignored.
    expect(
      readHostMessage(
        { source: parent, origin, data: { type: "easy-rider:sign-in", url: "wss://instance.example.com/ws", bootstrapToken: "one-time" } },
        parent,
      ),
    ).toBeNull();
    expect(readHostMessage({ source: parent, origin, data: { type: "easy-rider:sign-out" } }, parent)).toBeNull();
    expect(
      readHostMessage({ source: parent, origin, data: { type: "easy-rider:front-tab", site: { host: "a.b", title: "A" } } }, parent),
    ).toBeNull();
    expect(
      readHostMessage({ source: parent, origin, data: { type: "easy-rider:show-chat", path: "/sidekick/main" } }, parent),
    ).toBeNull();
  });
});

describe("sidekickFrameNeedsSignIn", () => {
  it("asks when there are no credentials or the gateway wants the device approved", () => {
    expect(sidekickFrameNeedsSignIn("disconnected", false)).toBe(true);
    expect(sidekickFrameNeedsSignIn("pairing-required", true)).toBe(true);
    expect(sidekickFrameNeedsSignIn("connecting", true)).toBe(false);
    expect(sidekickFrameNeedsSignIn("reconnecting", true)).toBe(false);
    expect(sidekickFrameNeedsSignIn("connected", true)).toBe(false);
  });
});

describe("isOwnGateway", () => {
  it("is one of the instance's own hosts over a socket scheme", () => {
    expect(isOwnGateway("wss://instance.example.com/ws", ["instance.example.com"])).toBe(true);
    expect(isOwnGateway("https://INSTANCE.EXAMPLE.COM", ["instance.example.com"])).toBe(true);
    expect(isOwnGateway("instance.example.com", ["instance.example.com"])).toBe(true);
    expect(isOwnGateway("ws://localhost:3248/ws", ["localhost:3248"])).toBe(true);
    // A tenant: the site on an alias, the gateway on the host it publishes.
    expect(isOwnGateway("wss://x.agent.example.com", ["tenant-1a2b3c4e", "x.agent.example.com"])).toBe(true);
  });

  it("refuses another host, another port and anything that is not a URL", () => {
    expect(isOwnGateway("wss://evil.example/ws", ["instance.example.com"])).toBe(false);
    expect(isOwnGateway("wss://instance.example.com.evil.example/ws", ["instance.example.com"])).toBe(false);
    expect(isOwnGateway("wss://instance.example.com:8443/ws", ["instance.example.com"])).toBe(false);
    expect(isOwnGateway("", ["instance.example.com"])).toBe(false);
    expect(isOwnGateway("wss://", ["instance.example.com"])).toBe(false);
    expect(isOwnGateway("wss://instance.example.com/ws", [])).toBe(false);
  });
});

describe("gatewayHostOf", () => {
  it("reads the host out of what the instance publishes, or nothing", () => {
    expect(gatewayHostOf("wss://x.agent.example.com")).toBe("x.agent.example.com");
    expect(gatewayHostOf("https://Instance.example.com/ws")).toBe("instance.example.com");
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
      { type: SIDEKICK_FRAME_SIGN_IN, url: "https://instance.example.com/ws", bootstrapToken: "one-time" },
      ["instance.example.com"],
    );
    expect(next?.url).toBe("wss://instance.example.com/ws");
    expect(next?.bootstrapToken).toBe("one-time");
    expect(next?.sessionKey).toBe("team-agent-finn");
    expect(next?.language).toBe("Danish");
  });

  it("refuses a seed for another gateway whole, bootstrap included", () => {
    expect(
      seededGatewayConfig(
        current,
        { type: SIDEKICK_FRAME_SIGN_IN, url: "wss://evil.example/ws", bootstrapToken: "one-time" },
        ["instance.example.com", "gw.instance.example.com"],
      ),
    ).toBeNull();
  });

  it("clears any stored shared or session token when refresh is true, while keeping them otherwise", () => {
    const withCreds = {
      ...current,
      token: "old-shared",
      sidecarToken: "old-session",
      sidecarIssuedAtMs: 1_000,
      sidecarExpiresAtMs: 2_000,
    };
    const refreshed = seededGatewayConfig(
      withCreds,
      { type: SIDEKICK_FRAME_SIGN_IN, url: "wss://instance.example.com/ws", bootstrapToken: "fresh-boot", refresh: true },
      ["instance.example.com"],
    );
    expect(refreshed?.token).toBe("");
    expect(refreshed?.sidecarToken).toBe("");
    expect(refreshed?.sidecarIssuedAtMs).toBeUndefined();
    expect(refreshed?.sidecarExpiresAtMs).toBeUndefined();
    expect(refreshed?.bootstrapToken).toBe("fresh-boot");

    const plain = seededGatewayConfig(
      withCreds,
      { type: SIDEKICK_FRAME_SIGN_IN, url: "wss://instance.example.com/ws", bootstrapToken: "fresh-boot" },
      ["instance.example.com"],
    );
    expect(plain?.token).toBe("old-shared");
    expect(plain?.sidecarToken).toBe("old-session");
    expect(plain?.sidecarIssuedAtMs).toBe(1_000);
    expect(plain?.sidecarExpiresAtMs).toBe(2_000);
  });
});
