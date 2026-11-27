/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A live call's browser traffic, against the policy the UI is served with (#903).
 *
 * On a Kubernetes tenant the voice-bot's public address is another origin
 * (`https://voice.<cluster domain>/voice-bot`), and the UI is served with
 * `connect-src 'self' ws: wss: blob:` (the gateway's own policy, which the UI
 * image's nginx sends too: `runtime/scripts/generate-ui-nginx-policy.ts`, pinned
 * by `platform-tests/unit/ui-image-security-headers.test.ts`). The orb used to
 * `fetch` the voice-bot's `/start` there; the browser refused it, and every
 * call ended a few hundred milliseconds after it started.
 *
 * This drives a real call start and end through the orb and the real
 * `voiceBotApi.ts`, records every request the page itself makes (fetch and
 * WebSocket), and checks each against that `connect-src`. Only the transport
 * edges are doubled: the runtime connection, and the socket's audio client.
 */

const VOICE_BOT_PUBLIC_URL = "https://voice.cluster.example/voice-bot";

const state = vi.hoisted(() => ({
  fetched: [] as string[],
  sockets: [] as string[],
  gatewayMethods: [] as string[],
}));

vi.mock("@/components/voice/wsClient", () => ({
  WebSocketVoiceClient: class WebSocketVoiceClient {
    private readonly callbacks: { onConnected?: () => void; onDisconnected?: () => void };

    constructor(callbacks: { onConnected?: () => void; onDisconnected?: () => void }) {
      this.callbacks = callbacks;
    }

    async connect(url: string) {
      state.sockets.push(url);
      this.callbacks.onConnected?.();
    }

    async disconnect() {
      this.callbacks.onDisconnected?.();
    }

    enableMic() {}
    sendReconnectNotice() {}
    sendInterruptedTextContext() {}
  },
}));

vi.mock("@/contexts/VoiceSettingsContext", () => ({
  useVoiceSettings: () => ({
    settings: {
      agentId: "main",
      sttProvider: "elevenlabs",
      sttModel: "scribe_v2_realtime",
      sttLanguage: "en",
      ttsProvider: "elevenlabs",
      ttsModel: "eleven_flash_v2_5",
      ttsVoiceId: "voice-1",
      ttsInstructions: "",
      ttsSpeed: 1,
    },
  }),
}));
vi.mock("@/contexts/VoiceSendContext", () => ({ useVoiceSendRef: () => ({ current: null }) }));
vi.mock("@/contexts/ChatModelContext", () => ({ useChatModelOptional: () => null }));
vi.mock("@/hooks/useVoiceConnections", () => ({
  useVoiceConnections: () => ({
    ready: true,
    refresh: async () => [{ provider: "elevenlabs", connected: true }],
  }),
}));
vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));

// The runtime, as the orb reaches it over its own connection. It answers the
// way the runtime does: the prepared call carries the voice-bot's public URL,
// and `voice.bot.start` answers with the voice-bot's session and socket path.
const call = { sessionKey: "agent:main:aa:connect-src", callId: "call-connect-src", instanceId: "attempt-connect-src" };
const gateway = {
  async request(method: string) {
    state.gatewayMethods.push(method);
    switch (method) {
      case "voice.config.get":
        return { ok: true, payload: { config: { ttsProvider: "elevenlabs", ttsVoiceId: "voice-1" } } };
      case "voice.session.start":
        return {
          ok: true,
          payload: { ...call, voiceBotUrl: VOICE_BOT_PUBLIC_URL, session: { sttProvider: "elevenlabs" } },
        };
      case "voice.bot.start":
        return { ok: true, payload: { ...call, sessionId: "vb-1", wsUrl: "/ws/vb-1" } };
      default:
        return { ok: true, payload: { ok: true } };
    }
  },
  on: () => () => {},
};
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));

import VoiceOrb from "@/components/voice/VoiceOrb";

/** The served `connect-src`, read from the one place both the gateway and the UI image take it. */
function servedConnectSrc(): string[] {
  const source = readFileSync(path.join(process.cwd(), "../runtime/src/gateway/control-ui-csp.ts"), "utf8");
  // The page's policy, not the 3D viewer worker's, which comes first in the file.
  const page = source.slice(source.indexOf("export function buildControlUiCspHeader"));
  // A template literal since the UI asset origin joined it (`${asset}`, empty unless one is configured and checked):
  // the policy read here is the one served without it, and with it the only addition is that one origin.
  const directive = /["`]connect-src ([^"`]+)["`]/u.exec(page)?.[1]?.replace(/\$\{[^}]*\}/gu, " ");
  if (!directive) throw new Error("connect-src not found in buildControlUiCspHeader in runtime/src/gateway/control-ui-csp.ts");
  return directive.trim().split(/\s+/u);
}

/** Whether one CSP source expression allows `target` from a page at `page` (the CSP Level 3 rules these sources use). */
function sourceAllows(source: string, target: URL, page: URL): boolean {
  if (source === "'none'") return false;
  if (source === "'self'") {
    if (target.host !== page.host) return false;
    const secure = page.protocol === "https:";
    return target.protocol === page.protocol || target.protocol === (secure ? "wss:" : "ws:")
      || (!secure && ["https:", "wss:"].includes(target.protocol));
  }
  if (source === "*") return !["blob:", "data:", "filesystem:"].includes(target.protocol);
  if (/^[a-z][a-z0-9+.-]*:$/iu.test(source)) {
    const scheme = source.toLowerCase();
    // A scheme source also admits its secure upgrade.
    return target.protocol === scheme
      || (scheme === "http:" && target.protocol === "https:")
      || (scheme === "ws:" && target.protocol === "wss:");
  }
  const host = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*|(?:\*\.)?[^/:]+)(?::(\d+|\*))?(\/.*)?$/iu.exec(source);
  if (!host) return false;
  const [, scheme, hostPattern, port, pathPrefix] = host;
  if (scheme && `${scheme.toLowerCase()}:` !== target.protocol
    && !(scheme === "http" && target.protocol === "https:")
    && !(scheme === "ws" && target.protocol === "wss:")) return false;
  const hostname = target.hostname.toLowerCase();
  const pattern = hostPattern.toLowerCase();
  const hostMatches = pattern === "*"
    || (pattern.startsWith("*.") ? hostname.endsWith(pattern.slice(1)) : hostname === pattern);
  if (!hostMatches) return false;
  if (port && port !== "*" && port !== (target.port || { "https:": "443", "wss:": "443", "http:": "80", "ws:": "80" }[target.protocol])) return false;
  return !pathPrefix || target.pathname.startsWith(pathPrefix);
}

function allowedByConnectSrc(url: string, sources: string[]): boolean {
  const page = new URL(window.location.href);
  const target = new URL(url, page);
  return sources.some((source) => sourceAllows(source, target, page));
}

describe("a live call and the UI's connect-src (#903)", () => {
  beforeEach(() => {
    state.fetched.length = 0;
    state.sockets.length = 0;
    state.gatewayMethods.length = 0;
    // The voice-bot, had the page asked it directly: answer as it would, so a
    // page that fetches it gets far enough to open the socket and be judged.
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      state.fetched.push(url);
      const body = url.endsWith("/start") ? { ...call, sessionId: "vb-1", wsUrl: "/ws/vb-1" } : { ok: true };
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reads the policy it means to", () => {
    // The voice-bot's host here is another origin, as on every Kubernetes tenant.
    expect(new URL(VOICE_BOT_PUBLIC_URL).origin).not.toBe(window.location.origin);
    expect(servedConnectSrc()).toContain("'self'");
    // The case the fix rests on: a cross-origin https request is not allowed,
    // a wss: socket is. If the policy is ever widened, revisit this test.
    expect(allowedByConnectSrc(`${VOICE_BOT_PUBLIC_URL}/start`, servedConnectSrc())).toBe(false);
    expect(allowedByConnectSrc("wss://voice.cluster.example/voice-bot/ws/vb-1", servedConnectSrc())).toBe(true);
  });

  it("starts and ends a call with requests the served connect-src allows", async () => {
    const onDisconnected = vi.fn();
    const view = render(
      <MemoryRouter>
        <VoiceOrb autoStart statusRight agentId="main" sessionKey={call.sessionKey} onDisconnected={onDisconnected} />
      </MemoryRouter>,
    );

    // The call really started: its audio socket opened.
    await waitFor(() => expect(state.sockets).toEqual(["wss://voice.cluster.example/voice-bot/ws/vb-1"]));
    view.unmount();
    await waitFor(() => expect(state.gatewayMethods).toContain("voice.session.end"));

    const connectSrc = servedConnectSrc();
    const refused = [...state.fetched, ...state.sockets].filter((url) => !allowedByConnectSrc(url, connectSrc));
    expect(refused).toEqual([]);
    // The runtime did the voice-bot's HTTP side of the call.
    expect(state.fetched).toEqual([]);
    expect(state.gatewayMethods).toEqual(expect.arrayContaining(["voice.bot.start", "voice.bot.end"]));
  });
});
