import { describe, expect, it } from "vitest";
import {
  formatWsClientClosedLine,
  formatWsClientConnectedLine,
  sanitizeLogValue,
  type WsClientLogFields,
} from "./ws-connection-log.js";

const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const sidekickPanel: WsClientLogFields = {
  connId: "6f1c2b9e-0d4a-4c5e-9b7a-2e8f3d1a0c55",
  webchat: false,
  clientId: "player-one-control-ui",
  displayName: "Sidekick panel",
  mode: "ui",
  version: "1.4.2",
  platform: "Win32",
  role: "operator",
  deviceId: "dev-abc123",
  userAgent: CHROME_UA,
  origin: "chrome-extension://abcdefghijklmnop",
};

describe("gateway connection log lines", () => {
  it("names the client, its kind, user agent and paired device on connect", () => {
    const line = formatWsClientConnectedLine(sidekickPanel);
    expect(line).toBe(
      `client connected conn=${sidekickPanel.connId} client=player-one-control-ui mode=ui v=1.4.2 platform=Win32 role=operator device=dev-abc123 name="Sidekick panel" origin=chrome-extension://abcdefghijklmnop ua=${JSON.stringify(CHROME_UA)}`,
    );
  });

  it("writes one close line with the same fields, plus code, reason, duration and cause", () => {
    const line = formatWsClientClosedLine({
      ...sidekickPanel,
      code: 1001,
      reason: "going away",
      durationMs: 4200,
      cause: "client-close",
    });
    expect(line.startsWith(`client disconnected code=1001 reason=going away conn=${sidekickPanel.connId} `)).toBe(true);
    expect(line).toContain(" durationMs=4200 cause=client-close ");
    expect(line).toContain(" device=dev-abc123 ");
    expect(line).toContain(` ua=${JSON.stringify(CHROME_UA)}`);
  });

  it("keeps the webchat wording ops already search for", () => {
    const webchat = { ...sidekickPanel, webchat: true, clientId: "webchat-ui", mode: "webchat" };
    expect(formatWsClientConnectedLine(webchat)).toMatch(/^webchat connected conn=\S+ client=webchat-ui mode=webchat /);
    expect(formatWsClientClosedLine({ ...webchat, code: 1006, reason: undefined, durationMs: 10 })).toMatch(
      new RegExp(`^webchat disconnected code=1006 reason=n/a conn=${webchat.connId} `),
    );
  });

  it("marks what a client left out instead of dropping the key", () => {
    const line = formatWsClientConnectedLine({ connId: "c1", webchat: false });
    expect(line).toBe(
      "client connected conn=c1 client=? mode=? v=? platform=n/a role=n/a device=none origin=n/a ua=n/a",
    );
  });

  it("keeps a hostile user agent on one bounded line", () => {
    const hostile = `evil\r\n[gateway] forged line\u202e${"x".repeat(5000)}`;
    const line = formatWsClientConnectedLine({ ...sidekickPanel, userAgent: hostile, displayName: "a\nb" });
    expect(line).not.toMatch(/[\r\n\u202e]/);
    const ua = line.slice(line.indexOf(" ua=") + 4);
    expect((JSON.parse(ua) as string).length).toBeLessThanOrEqual(160);
    expect(line).toContain('name="a b"');
  });

  it("prints no address or credential even when a caller passes them", () => {
    const withExtras = {
      ...sidekickPanel,
      remoteAddr: "203.0.113.7",
      authValue: "not-for-the-log",
    } as WsClientLogFields;
    const line = formatWsClientConnectedLine(withExtras);
    expect(line).not.toContain("203.0.113.7");
    expect(line).not.toContain("not-for-the-log");
  });

  it("sanitizes values the same way the pre-connect line does", () => {
    expect(sanitizeLogValue("  a\tb  ")).toBe("a b");
    expect(sanitizeLogValue("\u0000\u200b")).toBeUndefined();
    expect(sanitizeLogValue("y".repeat(400))?.length).toBe(300);
  });
});
