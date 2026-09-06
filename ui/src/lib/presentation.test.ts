// The compact presentation is a query flag on the existing chat routes, not a
// route of its own, so every chat deep link keeps working and one URL serves
// both Rider surfaces (planning/easy-rider/INTEGRATION.md, EXTENSION.md).
// The gateway reads the same rule for `frame-ancestors`
// (runtime/src/gateway/control-ui-routing.ts).

import { describe, expect, it } from "vitest";
import {
  parsePresentation,
  PRESENTATION_ENV_VALUE_MAX,
} from "@/lib/presentation";

describe("parsePresentation", () => {
  it("reads the flag on a blank agent chat and on an exact conversation", () => {
    expect(parsePresentation("/chat/main", "?presentation=compact").compact).toBe(true);
    expect(
      parsePresentation("/chat/agent/main/aa/1f2e", "?presentation=compact").compact,
    ).toBe(true);
    expect(parsePresentation("/chat", "?presentation=compact").compact).toBe(true);
  });

  it("is off without the flag, and for any other value", () => {
    expect(parsePresentation("/chat/main", "").compact).toBe(false);
    expect(parsePresentation("/chat/main", "?presentation=full").compact).toBe(false);
    expect(parsePresentation("/chat/main", "?presentation=COMPACT").compact).toBe(false);
  });

  it("ignores the flag away from the chat routes", () => {
    // The flag must never strip the shell off Admin or the dashboard: it says
    // "this window is one chat", and those pages are not one.
    for (const pathname of ["/admin/gateway", "/dashboard", "/workspaces", "/chatter"]) {
      expect(parsePresentation(pathname, "?presentation=compact").compact).toBe(false);
    }
    // `/` is a chat route in the router, but a compact window always opens at
    // an explicit `/chat/...` URL, which is also what the gateway matches when
    // it decides the response's frame-ancestors.
    expect(parsePresentation("/", "?presentation=compact").compact).toBe(false);
  });

  it("keeps only a known presence surface", () => {
    expect(parsePresentation("/chat/main", "?presentation=compact&surface=rider-desktop").surface).toBe(
      "rider-desktop",
    );
    expect(parsePresentation("/chat/main", "?presentation=compact&surface=rider-browser").surface).toBe(
      "rider-browser",
    );
    // A URL cannot register the window as the panel, a channel or a typo.
    for (const surface of ["site-assist", "webchat", "telegram", "rider", ""]) {
      expect(
        parsePresentation("/chat/main", `?presentation=compact&surface=${surface}`).surface,
      ).toBeNull();
    }
    expect(parsePresentation("/chat/main", "?presentation=compact").surface).toBeNull();
  });

  it("reads the seven environment identifiers and nothing else", () => {
    const { env } = parsePresentation(
      "/chat/main",
      "?presentation=compact&surface=rider-desktop" +
        "&os=Windows&osVersion=11&device=host.example.com" +
        "&app=Easy%20Rider%20desktop&appVersion=1.2.0" +
        "&browser=Chrome&browserVersion=140" +
        "&token=secret&userAgent=Mozilla",
    );
    expect(env).toEqual({
      os: "Windows",
      osVersion: "11",
      device: "host.example.com",
      app: "Easy Rider desktop",
      appVersion: "1.2.0",
      browser: "Chrome",
      browserVersion: "140",
    });
  });

  it("trims each value and caps its length", () => {
    const long = "d".repeat(PRESENTATION_ENV_VALUE_MAX + 40);
    const { env } = parsePresentation(
      "/chat/main",
      `?presentation=compact&os=%20%20Windows%20%20&device=${long}`,
    );
    expect(env).toEqual({
      os: "Windows",
      device: "d".repeat(PRESENTATION_ENV_VALUE_MAX),
    });
  });

  it("reports no environment when the URL described none", () => {
    expect(parsePresentation("/chat/main", "?presentation=compact").env).toBeNull();
    expect(parsePresentation("/chat/main", "?presentation=compact&os=%20%20").env).toBeNull();
  });

  it("reports nothing at all when the flag is absent", () => {
    expect(parsePresentation("/chat/main", "?surface=rider-desktop&os=Windows")).toEqual({
      compact: false,
      surface: null,
      env: null,
    });
  });
});
