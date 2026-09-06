// The compact presentation is a query flag on the existing chat routes, not a
// route of its own, so every chat deep link keeps working and one URL serves
// both Rider surfaces (planning/easy-rider/INTEGRATION.md, EXTENSION.md).
// The gateway reads the same rule for `frame-ancestors`
// (runtime/src/gateway/control-ui-routing.ts).

import { describe, expect, it } from "vitest";
import {
  parsePresentation,
  PRESENTATION_ENV_VALUE_MAX,
  withPresentationSearch,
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

// The chat rewrites its own URL as you use it, and every one of those rewrites
// replaces the history entry. A compact window's parameters ride along, so a
// reload or a copied link opens the same window again -- and so the gateway,
// which reads the flag off the document request, still sees it.
describe("withPresentationSearch", () => {
  const riderSearch =
    "?presentation=compact&surface=rider-desktop&os=Windows&osVersion=11&device=host.example.com";

  it("carries the flag, the surface and the environment onto the next chat URL", () => {
    expect(withPresentationSearch("/chat", riderSearch)).toBe(
      "/chat?presentation=compact&surface=rider-desktop&os=Windows&osVersion=11&device=host.example.com",
    );
    expect(
      withPresentationSearch("/chat/agent/main/aa/1f2e", riderSearch),
    ).toBe(
      "/chat/agent/main/aa/1f2e?presentation=compact&surface=rider-desktop&os=Windows&osVersion=11&device=host.example.com",
    );
  });

  it("keeps a query the target already built, and adds to it", () => {
    // The first-message move carries ?forge=gallery of its own.
    expect(withPresentationSearch("/chat/agent/main/aa/1f2e?forge=gallery", riderSearch)).toBe(
      "/chat/agent/main/aa/1f2e?forge=gallery&presentation=compact&surface=rider-desktop&os=Windows&osVersion=11&device=host.example.com",
    );
    // A value the target set itself wins; the old URL never overwrites it.
    expect(withPresentationSearch("/chat?surface=rider-browser", riderSearch)).toBe(
      "/chat?surface=rider-browser&presentation=compact&os=Windows&osVersion=11&device=host.example.com",
    );
  });

  it("carries the presentation only, not the rest of the query", () => {
    // forge, flowEdit and kickoff each have their own rules about surviving a
    // navigation; this helper must not decide them.
    expect(
      withPresentationSearch(
        "/chat",
        "?presentation=compact&surface=rider-desktop&forge=gallery&flowEdit=a.yaml&at=42",
      ),
    ).toBe("/chat?presentation=compact&surface=rider-desktop");
  });

  it("leaves an ordinary in-app navigation exactly as it was", () => {
    expect(withPresentationSearch("/chat", "?forge=gallery")).toBe("/chat");
    expect(withPresentationSearch("/chat", "")).toBe("/chat");
    // A stray surface or environment parameter without the flag is not a
    // presentation, so nothing travels.
    expect(withPresentationSearch("/chat", "?surface=rider-desktop&os=Windows")).toBe("/chat");
    expect(withPresentationSearch("/chat", "?presentation=full")).toBe("/chat");
  });
});
