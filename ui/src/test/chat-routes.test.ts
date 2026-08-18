import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  isChatSessionPath,
  isNewChatPath,
  parseChatRoute,
  sessionKeyFromChatPath,
} from "@/lib/chat-routes";

describe("chat route classification", () => {
  it.each([
    "/",
    "/chat",
    "/chat/",
    "/chat/main",
    "/CHAT",
    "/ChAt/main",
    `/chat/${encodeURIComponent("agent/with/slash")}`,
    "/chat/%E0%A4%A",
    "/chat/Agent/main/aa/id",
  ])("treats %s as a blank chat", (pathname) => {
    expect(isNewChatPath(pathname)).toBe(true);
  });

  it.each([
    "/chat/agent/main/aa/123e4567-e89b-12d3-a456-426614174000",
    "/CHAT/agent/main/aa/id",
    "/chat/%61gent/main/aa/id",
    "/dashboard",
    "/project",
    "/reset",
  ])("does not treat %s as a blank chat", (pathname) => {
    expect(isNewChatPath(pathname)).toBe(false);
  });

  it("decodes each route segment without turning an encoded slash into structure", () => {
    expect(parseChatRoute("/chat/agent%2Fwith%2Fslash")).toEqual({
      kind: "newChat",
      agentId: "agent/with/slash",
    });
    expect(parseChatRoute("/chat/%61gent/main/aa/id")).toEqual({
      kind: "session",
      sessionKey: "agent:main:aa:id",
    });
    expect(sessionKeyFromChatPath("/chat/agent/team%2Flead/aa/id")).toBe(
      "agent:team/lead:aa:id",
    );
  });

  it("falls back safely for malformed segment encoding", () => {
    expect(parseChatRoute("/chat/%E0%A4%A")).toEqual({
      kind: "newChat",
      agentId: "%E0%A4%A",
    });
    expect(sessionKeyFromChatPath("/chat/%E0%A4%A/main/aa/id")).toBeNull();
  });

  it("matches the route prefix case-insensitively but keeps the session marker exact", () => {
    expect(isChatSessionPath("/CHAT/agent/main/aa/id")).toBe(true);
    expect(isChatSessionPath("/chat/Agent/main/aa/id")).toBe(false);
    expect(parseChatRoute("/DASHBOARD")).toEqual({ kind: "outside" });
  });

  it("keeps Index on the canonical raw-path parser", () => {
    const index = readFileSync("src/pages/Index.tsx", "utf8");
    expect(index).toContain("parseChatRoute(location.pathname)");
    expect(index).not.toContain("useParams");
  });
});
