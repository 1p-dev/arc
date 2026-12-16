import { describe, expect, it } from "vitest";
import { agentIdOfSessionKey, buildAppContext, type AppContextInputs } from "./app-context";

const BASE: AppContextInputs = {
  projectId: "proj-a",
  chat: null,
  pathname: "/apps/arc/arc-live",
  identity: { contactId: "contact-1", displayName: "Frank" },
  theme: "dark",
  locale: "en-GB",
};

describe("the page context an app is told", () => {
  it("is what Arc's own pages have: the project, the person, the theme and the language", () => {
    expect(buildAppContext(BASE)).toEqual({
      projectId: "proj-a",
      allProjects: false,
      projectName: null,
      agentId: null,
      sessionKey: null,
      person: { id: "contact-1", name: "Frank" },
      theme: "dark",
      locale: "en-GB",
    });
  });

  it("carries projectName for a concrete project and clears it when allProjects is true", () => {
    expect(buildAppContext({ ...BASE, projectName: " Home " })).toMatchObject({
      projectId: "proj-a",
      allProjects: false,
      projectName: "Home",
    });
    expect(buildAppContext({ ...BASE, allProjects: true, projectName: "Home" })).toMatchObject({
      projectId: "proj-a",
      allProjects: true,
      projectName: null,
    });
  });

  it("names the chat the host names, and that chat's agent, before the route's", () => {
    const context = buildAppContext({ ...BASE, chat: "agent:arc-coder:aa:1", pathname: "/chat/agent/main/main" });
    expect(context).toMatchObject({ sessionKey: "agent:arc-coder:aa:1", agentId: "arc-coder" });
  });

  it("falls back to the chat the route is on, or the agent a blank chat is for", () => {
    expect(buildAppContext({ ...BASE, pathname: "/chat/agent/main/main" })).toMatchObject({ sessionKey: "agent:main:main", agentId: "main" });
    expect(buildAppContext({ ...BASE, pathname: "/chat/arc-coder" })).toMatchObject({ sessionKey: null, agentId: "arc-coder" });
    expect(buildAppContext({ ...BASE, pathname: "/" })).toMatchObject({ sessionKey: null, agentId: null });
  });

  it("has no person until the operator's card has been read, and a language even when the browser names none", () => {
    expect(buildAppContext({ ...BASE, identity: { displayName: "Player One" } }).person).toBeNull();
    expect(buildAppContext({ ...BASE, locale: undefined }).locale).toBe("en");
  });

  it("reads an agent out of a session key and nothing else", () => {
    expect(agentIdOfSessionKey("agent:main:main")).toBe("main");
    expect(agentIdOfSessionKey(" Agent:arc-coder:aa:1 ")).toBe("arc-coder");
    for (const key of [null, "", "main", "agent::x", "agent:main", "chat:agent:main:x"]) expect(agentIdOfSessionKey(key)).toBeNull();
  });
});
