// The Sidekick side panel is a page of its own -- `/sidekick`,
// `/sidekick/<agentId>`, `/sidekick/<agentId>/<sessionId>` -- but it is a second
// BASE for the site's own chats, not a second chat (private-repo/1p/plans/sidekick/
// SIDEBAR.md). These are the two directions that has to hold in: a panel URL
// reads back as the chat route it is, and a chat URL the page builds for
// itself comes back onto the panel.

import { describe, expect, it } from "vitest";
import { NO_PRESENTATION, parsePresentation } from "@/lib/presentation";
import {
  browserUrlForSidekickRoute,
  chatPathForSidekickRoute,
  chatPathForSessionKey,
  isSidekickPath,
  isSidekickViewPath,
  parseChatRoute,
  parseSidekickRoute,
  sidekickAgentPath,
  sidekickNewChatPath,
  sidekickPathForChatPath,
  sidekickPathForSessionKey,
} from "@/lib/chat-routes";

const SESSION = "agent:mai:aa:8f0c2d1e";

describe("parseSidekickRoute", () => {
  it("reads the three routes the operator named", () => {
    expect(parseSidekickRoute("/sidekick")).toEqual({ kind: "root" });
    expect(parseSidekickRoute("/sidekick/mai")).toEqual({ kind: "agent", agentId: "mai" });
    expect(parseSidekickRoute("/sidekick/mai/8f0c2d1e")).toEqual({
      kind: "session",
      agentId: "mai",
      sessionKey: SESSION,
    });
  });

  it("gives a blank chat a URL of its own, because the bare agent route is the list", () => {
    expect(parseSidekickRoute("/sidekick/mai/new")).toEqual({ kind: "newChat", agentId: "mai" });
    expect(sidekickNewChatPath("mai")).toBe("/sidekick/mai/new");
    // Bare `/chat` composes for the default agent, so its panel form does too.
    expect(sidekickNewChatPath(null)).toBe("/sidekick/main/new");
  });

  it("is only the panel's own path", () => {
    for (const pathname of ["/chat/mai", "/sidekicks/mai", "/rider", "/rider/mai", "/rider/view", "/dashboard", "/"]) {
      expect(parseSidekickRoute(pathname)).toBeNull();
      expect(isSidekickPath(pathname)).toBe(false);
    }
    expect(isSidekickPath("/sidekick")).toBe(true);
  });

  it("decodes each segment inside the segment that owns it", () => {
    expect(parseSidekickRoute("/sidekick/team%2Flead")).toEqual({
      kind: "agent",
      agentId: "team/lead",
    });
    expect(sidekickAgentPath("team/lead")).toBe("/sidekick/team%2Flead");
  });
});

describe("a session key, on the panel and back", () => {
  it("round-trips the ordinary chat key through the short URL", () => {
    const path = sidekickPathForSessionKey(SESSION);
    expect(path).toBe("/sidekick/mai/8f0c2d1e");
    expect(parseSidekickRoute(path!)).toMatchObject({ sessionKey: SESSION });
  });

  it("round-trips a key that is not the ordinary shape by spelling it out", () => {
    const key = "agent:mai:telegram:44120";
    const path = sidekickPathForSessionKey(key);
    expect(path).toBe("/sidekick/mai/telegram/44120");
    expect(parseSidekickRoute(path!)).toMatchObject({ sessionKey: key });
  });

  it("round-trips the flow-edit key the chat builds when you switch agent", () => {
    const key = "agent:mai:aa:flow-edit-ws-a-b-c";
    const path = sidekickPathForSessionKey(key);
    expect(parseSidekickRoute(path!)).toMatchObject({ sessionKey: key });
  });

  it("spells a two-part key out behind the key marker, since the short URL would misread it", () => {
    // `/sidekick/main/flowdown-...` would read back as `agent:main:aa:flowdown-...`.
    // This is the shape of a named session, which is what a subagent's parent
    // chat often is; the parent avatar above the composer sent the panel back
    // where it was until it could be addressed (operator, 2026-09-13).
    const key = "agent:main:flowdown-realworld-postfix-20260730-174115";
    const path = sidekickPathForSessionKey(key);
    expect(path).toBe("/sidekick/main/key/flowdown-realworld-postfix-20260730-174115");
    expect(parseSidekickRoute(path!)).toMatchObject({ sessionKey: key });
    expect(sidekickPathForChatPath("/chat/agent/main/flowdown-realworld-postfix-20260730-174115")).toBe(path);
  });

  it("puts a key whose own third part is the marker behind the marker as well", () => {
    for (const key of ["agent:mai:key:44120", "agent:mai:key", "agent:mai:aa:key"]) {
      const path = sidekickPathForSessionKey(key);
      expect(parseSidekickRoute(path!)).toMatchObject({ sessionKey: key });
    }
    expect(sidekickPathForSessionKey("agent:mai:aa:key")).toBe("/sidekick/mai/key");
  });

  it("refuses a key that is not an agent's", () => {
    expect(sidekickPathForSessionKey("telegram:44120")).toBeNull();
    expect(sidekickPathForSessionKey("agent:main")).toBeNull();
  });
});

describe("parseChatRoute", () => {
  it("answers for the panel's base as well, so the chat page needs no idea which it is on", () => {
    expect(parseChatRoute("/sidekick/mai/8f0c2d1e")).toEqual({ kind: "session", sessionKey: SESSION });
    expect(parseChatRoute("/sidekick/mai/new")).toEqual({ kind: "newChat", agentId: "mai" });
    // The panel's LIST routes are not chat routes: no chat is open there, and
    // calling them blank chats would hand them the site's rule that a blank
    // chat drops out of All projects -- the panel's own default scope.
    expect(parseChatRoute("/sidekick")).toEqual({ kind: "outside" });
    expect(parseChatRoute("/sidekick/mai")).toEqual({ kind: "outside" });
    // And the site's own base is untouched.
    expect(parseChatRoute("/chat/agent/mai/aa/8f0c2d1e")).toEqual({
      kind: "session",
      sessionKey: SESSION,
    });
  });
});

describe("sidekickPathForChatPath", () => {
  it("brings every URL the chat page builds for itself back onto the panel", () => {
    expect(sidekickPathForChatPath(chatPathForSessionKey(SESSION))).toBe("/sidekick/mai/8f0c2d1e");
    expect(sidekickPathForChatPath("/chat/dina")).toBe("/sidekick/dina/new");
    expect(sidekickPathForChatPath("/chat")).toBe("/sidekick/main/new");
    expect(sidekickPathForChatPath("/")).toBe("/sidekick/main/new");
  });

  it("leaves a path that is already the panel's exactly as it is", () => {
    // The agent's list route must not be rewritten into its new-chat route.
    expect(sidekickPathForChatPath("/sidekick/mai")).toBe("/sidekick/mai");
    expect(sidekickPathForChatPath("/sidekick/mai/8f0c2d1e")).toBe("/sidekick/mai/8f0c2d1e");
  });

  it("has no opinion about a page that is not a chat", () => {
    expect(sidekickPathForChatPath("/admin/gateway")).toBeNull();
  });
});

describe("Open in browser", () => {
  it("opens the ordinary URL of what the panel has open, with no presentation flag", () => {
    expect(
      browserUrlForSidekickRoute("https://instance.example.com", {
        kind: "session",
        agentId: "mai",
        sessionKey: SESSION,
      }),
    ).toBe("https://instance.example.com/chat/agent/mai/aa/8f0c2d1e");
    expect(
      browserUrlForSidekickRoute("https://instance.example.com", { kind: "agent", agentId: "dina" }),
    ).toBe("https://instance.example.com/chat/dina");
    // main is the default agent, so it gets the bare chat URL, not /chat/main.
    expect(
      browserUrlForSidekickRoute("https://instance.example.com", { kind: "newChat", agentId: "main" }),
    ).toBe("https://instance.example.com/chat");
    expect(browserUrlForSidekickRoute("https://instance.example.com/", { kind: "root" })).toBe(
      "https://instance.example.com/chat",
    );
    expect(chatPathForSidekickRoute({ kind: "root" })).toBe("/chat");
  });
});

// The viewer window's route sits under `/sidekick`, one segment deep, where an
// agent's chat list lives. The panel must not read it as an agent called
// "view", and the shell matches this exact path to decide which new window is
// a native viewer (private-repo/1p/plans/sidekick/sections/24-side-panel.md, "Previews").
describe("the viewer window's route", () => {
  it("is `/sidekick/view` and nothing else", () => {
    expect(isSidekickViewPath("/sidekick/view")).toBe(true);
    expect(isSidekickViewPath("/sidekick/view/")).toBe(true);
    for (const pathname of ["/sidekick", "/sidekick/mai", "/sidekick/view/x", "/sidekick/mai/view", "/rider/view", "/view"]) {
      expect(isSidekickViewPath(pathname)).toBe(false);
    }
  });

  it("is still under the panel's base, which is what the gateway frames", () => {
    expect(isSidekickPath("/sidekick/view")).toBe(true);
  });

  it("is not an agent's chat list", () => {
    // Reading "view" as an agent id would have the panel open a list for
    // nobody behind the viewer window's own page.
    expect(parseSidekickRoute("/sidekick/view")).toBeNull();
    expect(parseSidekickRoute("/sidekick/mai")).toEqual({ kind: "agent", agentId: "mai" });
  });
});

describe("retired Easy Rider routes and surfaces", () => {
  it("ignores /rider routes and rider-* surfaces in parsePresentation", () => {
    expect(parsePresentation("/rider", "?presentation=sidebar&surface=rider-browser")).toEqual(NO_PRESENTATION);
    expect(parsePresentation("/rider/main/1f2e", "?presentation=sidebar&surface=rider-desktop")).toEqual(
      NO_PRESENTATION,
    );
    expect(parsePresentation("/rider/view", "?presentation=viewer&surface=rider-desktop")).toEqual(NO_PRESENTATION);
    expect(parsePresentation("/sidekick", "?presentation=sidebar&surface=rider-browser")).toMatchObject({
      sidebar: true,
      surface: null,
    });
    expect(parsePresentation("/chat/main", "?presentation=compact&surface=rider-desktop")).toMatchObject({
      compact: true,
      surface: null,
    });
  });
});
