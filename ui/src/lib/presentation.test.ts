// The compact presentation is a query flag on the existing chat routes, not a
// route of its own, so every chat deep link keeps working and one URL serves
// both Sidekick surfaces (private-repo/1p/plans/sidekick/sections/04-native-integration.md, EXTENSION.md).
// The gateway reads the same rule for `frame-ancestors`
// (runtime/src/gateway/control-ui-routing.ts).

import { describe, expect, it } from "vitest";
import {
  isSidekickPresentation,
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
    expect(parsePresentation("/chat/main", "?presentation=compact&surface=sidekick-desktop").surface).toBe(
      "sidekick-desktop",
    );
    expect(parsePresentation("/chat/main", "?presentation=compact&surface=sidekick-browser").surface).toBe(
      "sidekick-browser",
    );
    // A URL cannot register the window as the panel, a channel or a typo.
    for (const surface of ["site-assist", "webchat", "telegram", "sidekick", ""]) {
      expect(
        parsePresentation("/chat/main", `?presentation=compact&surface=${surface}`).surface,
      ).toBeNull();
    }
    expect(parsePresentation("/chat/main", "?presentation=compact").surface).toBeNull();
  });

  it("reads the eight environment identifiers and nothing else", () => {
    const { env } = parsePresentation(
      "/chat/main",
      "?presentation=compact&surface=sidekick-desktop" +
        "&os=Windows&osVersion=11&device=WORKSTATION-1" +
        "&hardware=Dell%20XPS%2015%209530%2C%20Intel%20Core%20i7-13700H%2C%2032%20GB" +
        "&app=Sidekick%20desktop&appVersion=1.2.0" +
        "&browser=Chrome&browserVersion=140" +
        "&token=secret&userAgent=Mozilla",
    );
    expect(env).toEqual({
      os: "Windows",
      osVersion: "11",
      device: "WORKSTATION-1",
      hardware: "Dell XPS 15 9530, Intel Core i7-13700H, 32 GB",
      app: "Sidekick desktop",
      appVersion: "1.2.0",
      browser: "Chrome",
      browserVersion: "140",
    });
  });

  it("caps the hardware phrase, so a silly URL never travels", () => {
    // The runtime caps again on receipt; this one stops it at the window.
    const long = "M".repeat(PRESENTATION_ENV_VALUE_MAX + 40);
    const { env } = parsePresentation("/chat/main", `?presentation=compact&hardware=${long}`);
    expect(env).toEqual({ hardware: "M".repeat(PRESENTATION_ENV_VALUE_MAX) });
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
    expect(parsePresentation("/chat/main", "?surface=sidekick-desktop&os=Windows")).toEqual({
      compact: false,
      sidebar: false,
      viewer: false,
      desktop: false,
      surface: null,
      env: null,
    });
  });
});

// The side panel is the second presentation: the same identifiers and the same
// framing rule, on a page of its own (private-repo/1p/plans/sidekick/sections/24-side-panel.md).
describe("parsePresentation, the side panel", () => {
  it("reads the flag on the panel's own routes", () => {
    for (const pathname of ["/sidekick", "/sidekick/mai", "/sidekick/mai/new", "/sidekick/mai/8f0c"]) {
      expect(parsePresentation(pathname, "?presentation=sidebar").sidebar).toBe(true);
    }
  });

  it("is not the compact presentation, and compact is not it", () => {
    expect(parsePresentation("/sidekick/mai", "?presentation=sidebar").compact).toBe(false);
    expect(parsePresentation("/chat/main", "?presentation=compact").sidebar).toBe(false);
  });

  it("applies to the panel's page and to nothing else", () => {
    // The panel draws a header, a chat list and the pickers AROUND the chat;
    // the flag on a chat route or on Admin would mean nothing there.
    for (const pathname of ["/chat/main", "/chat", "/", "/admin/gateway", "/sidekicks/mai"]) {
      expect(parsePresentation(pathname, "?presentation=sidebar").sidebar).toBe(false);
    }
    // And the compact flag does not strip the shell off the panel's page.
    expect(parsePresentation("/sidekick/mai", "?presentation=compact").compact).toBe(false);
  });

  it("carries the same surface and environment identifiers", () => {
    expect(
      parsePresentation(
        "/sidekick/mai/8f0c",
        "?presentation=sidebar&surface=sidekick-desktop&os=Windows&osVersion=11" +
          "&device=WORKSTATION-1&app=Sidekick%20desktop&appVersion=1.2.0&token=secret",
      ),
    ).toEqual({
      compact: false,
      sidebar: true,
      viewer: false,
      desktop: false,
      surface: "sidekick-desktop",
      env: {
        os: "Windows",
        osVersion: "11",
        device: "WORKSTATION-1",
        app: "Sidekick desktop",
        appVersion: "1.2.0",
      },
    });
  });
});

// One file on its own, in a window the companion makes native. The flag is what
// the shell matches on, alongside the path, to tell a viewer window from a
// destination that should leave for the default browser
// (private-repo/1p/plans/sidekick/sections/24-side-panel.md, "Previews").
describe("parsePresentation, the viewer window", () => {
  it("reads the flag on the viewer's own route", () => {
    const presentation = parsePresentation(
      "/sidekick/view",
      "?kind=workspace&workspaceId=ws-1&path=a.pdf&presentation=viewer",
    );
    expect(presentation.viewer).toBe(true);
    expect(presentation.compact).toBe(false);
    expect(presentation.sidebar).toBe(false);
  });

  it("applies to that one path and to nothing else", () => {
    // Not the panel, not a chat, and not a deeper path that merely starts the
    // same way: the companion turns exactly `/sidekick/view` into a native window.
    for (const pathname of ["/sidekick", "/sidekick/mai", "/sidekick/view/x", "/chat/main", "/"]) {
      expect(parsePresentation(pathname, "?presentation=viewer").viewer).toBe(false);
    }
    // And the panel's flag does not wrap a viewer window in a chat panel.
    expect(parsePresentation("/sidekick/view", "?presentation=sidebar").sidebar).toBe(true);
    expect(parsePresentation("/sidekick/view", "?presentation=sidebar").viewer).toBe(false);
  });

  it("carries the surface and environment, so the window wears the host's face", () => {
    const presentation = parsePresentation(
      "/sidekick/view",
      "?presentation=viewer&surface=sidekick-desktop&os=macOS&appVersion=1.2.0",
    );
    expect(presentation.surface).toBe("sidekick-desktop");
    expect(presentation.env).toEqual({ os: "macOS", appVersion: "1.2.0" });
  });

  it("is a Sidekick presentation, like the other two", () => {
    // Every Sidekick window reports its own surface and keeps every destination
    // but its own out of its web view.
    expect(isSidekickPresentation(parsePresentation("/sidekick/view", "?presentation=viewer"))).toBe(true);
    expect(isSidekickPresentation(parsePresentation("/sidekick", "?presentation=sidebar"))).toBe(true);
    expect(isSidekickPresentation(parsePresentation("/chat/main", "?presentation=compact"))).toBe(true);
    expect(isSidekickPresentation(parsePresentation("/chat/main", ""))).toBe(false);
  });

  it("is not carried onto a next URL -- the window navigates nowhere", () => {
    expect(withPresentationSearch("/chat/main", "?presentation=viewer&os=macOS")).toBe("/chat/main");
  });
});

describe("parsePresentation, the desktop window", () => {
  it("reads presentation=desktop on every route with surface and env", () => {
    for (const pathname of ["/", "/chat/main", "/chat/agent/main/aa/1f2e", "/inbox", "/dashboard", "/admin/gateway", "/search"]) {
      const parsed = parsePresentation(
        pathname,
        "?presentation=desktop&surface=sidekick-desktop&os=macOS&osVersion=15&device=Studio&app=Sidekick%20desktop",
      );
      expect(parsed, pathname).toEqual({
        compact: false,
        sidebar: false,
        viewer: false,
        desktop: true,
        surface: "sidekick-desktop",
        env: {
          os: "macOS",
          osVersion: "15",
          device: "Studio",
          app: "Sidekick desktop",
        },
      });
      expect(isSidekickPresentation(parsed)).toBe(true);
    }
  });

  it("carries desktop presentation parameters across in-app chat rewrites without rebasing", () => {
    const search = "?presentation=desktop&surface=sidekick-desktop&os=Windows";
    expect(withPresentationSearch("/chat/agent/main/aa/1f2e", search)).toBe(
      "/chat/agent/main/aa/1f2e?presentation=desktop&surface=sidekick-desktop&os=Windows",
    );
    expect(withPresentationSearch("/", search)).toBe(
      "/?presentation=desktop&surface=sidekick-desktop&os=Windows",
    );
  });
});

// The chat rewrites its own URL as you use it, and every one of those rewrites
// replaces the history entry. A compact window's parameters ride along, so a
// reload or a copied link opens the same window again -- and so the gateway,
// which reads the flag off the document request, still sees it.
describe("withPresentationSearch", () => {
  const sidekickSearch =
    "?presentation=compact&surface=sidekick-desktop&os=Windows&osVersion=11&device=WORKSTATION-1";

  it("carries the hardware too, so a reload keeps the machine on the URL", () => {
    expect(
      withPresentationSearch("/chat", "?presentation=compact&device=Frank%27s%20Mac&hardware=Apple%20M3%2C%2016%20GB"),
    ).toBe("/chat?presentation=compact&device=Frank%27s+Mac&hardware=Apple+M3%2C+16+GB");
  });

  it("carries the flag, the surface and the environment onto the next chat URL", () => {
    expect(withPresentationSearch("/chat", sidekickSearch)).toBe(
      "/chat?presentation=compact&surface=sidekick-desktop&os=Windows&osVersion=11&device=WORKSTATION-1",
    );
    expect(
      withPresentationSearch("/chat/agent/main/aa/1f2e", sidekickSearch),
    ).toBe(
      "/chat/agent/main/aa/1f2e?presentation=compact&surface=sidekick-desktop&os=Windows&osVersion=11&device=WORKSTATION-1",
    );
  });

  it("keeps a query the target already built, and adds to it", () => {
    // The first-message move carries ?forge=gallery of its own.
    expect(withPresentationSearch("/chat/agent/main/aa/1f2e?forge=gallery", sidekickSearch)).toBe(
      "/chat/agent/main/aa/1f2e?forge=gallery&presentation=compact&surface=sidekick-desktop&os=Windows&osVersion=11&device=WORKSTATION-1",
    );
    // A value the target set itself wins; the old URL never overwrites it.
    expect(withPresentationSearch("/chat?surface=sidekick-browser", sidekickSearch)).toBe(
      "/chat?surface=sidekick-browser&presentation=compact&os=Windows&osVersion=11&device=WORKSTATION-1",
    );
  });

  it("carries the presentation only, not the rest of the query", () => {
    // forge, flowEdit and kickoff each have their own rules about surviving a
    // navigation; this helper must not decide them.
    expect(
      withPresentationSearch(
        "/chat",
        "?presentation=compact&surface=sidekick-desktop&forge=gallery&flowEdit=a.yaml&at=42",
      ),
    ).toBe("/chat?presentation=compact&surface=sidekick-desktop");
  });

  it("brings the side panel's own URL rewrites back onto the panel", () => {
    // The panel's web view has exactly one allowed destination, its own page,
    // so a chat URL the page builds for itself is rebased rather than
    // followed off the panel (SIDEBAR.md, "Navigation policy").
    const panelSearch = "?presentation=sidebar&surface=sidekick-desktop&os=Windows";
    expect(withPresentationSearch("/chat/agent/mai/aa/8f0c", panelSearch)).toBe(
      "/sidekick/mai/8f0c?presentation=sidebar&surface=sidekick-desktop&os=Windows",
    );
    expect(withPresentationSearch("/chat/dina", panelSearch)).toBe(
      "/sidekick/dina/new?presentation=sidebar&surface=sidekick-desktop&os=Windows",
    );
    expect(withPresentationSearch("/", panelSearch)).toBe(
      "/sidekick/main/new?presentation=sidebar&surface=sidekick-desktop&os=Windows",
    );
    // A panel URL the page built itself is left exactly as it is.
    expect(withPresentationSearch("/sidekick/mai", panelSearch)).toBe(
      "/sidekick/mai?presentation=sidebar&surface=sidekick-desktop&os=Windows",
    );
    // And a compact window is unaffected: its base is the chat routes.
    expect(withPresentationSearch("/chat/dina", "?presentation=compact")).toBe(
      "/chat/dina?presentation=compact",
    );
  });

  it("leaves an ordinary in-app navigation exactly as it was", () => {
    expect(withPresentationSearch("/chat", "?forge=gallery")).toBe("/chat");
    expect(withPresentationSearch("/chat", "")).toBe("/chat");
    // A stray surface or environment parameter without the flag is not a
    // presentation, so nothing travels.
    expect(withPresentationSearch("/chat", "?surface=sidekick-desktop&os=Windows")).toBe("/chat");
    expect(withPresentationSearch("/chat", "?presentation=full")).toBe("/chat");
  });
});
