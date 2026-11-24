import { describe, expect, it } from "vitest";
import { eventProjectScopeOf, listDeclaredEvents } from "./event-project-scope.js";
import { GATEWAY_EVENTS } from "./server-methods-list.js";

/**
 * Every event the gateway advertises declares what it is to an app, once (Frank, 24 Nov 2026; a minimal set): about
 * one chat, ambient, or instance-wide. An event that declares nothing is withheld from an app.
 */

describe("the events registry's project scope", () => {
  it("is declared for every advertised event: a new event must say chat-keyed, ambient or instance-wide", () => {
    const undeclared = [...GATEWAY_EVENTS].filter((event) => eventProjectScopeOf(event) === undefined);
    expect(undeclared, "declare these in event-project-scope.ts").toEqual([]);
  });

  it("declares nothing for an event nobody wrote down, so it is withheld from an app", () => {
    for (const event of ["a.new.event", "", "constructor", "__proto__", "SENTRY", "tick "]) {
      expect(eventProjectScopeOf(event), JSON.stringify(event)).toBeUndefined();
    }
  });

  it("holds no stale entry beyond the events the gateway broadcasts", () => {
    const advertised = new Set<string>(GATEWAY_EVENTS);
    // Broadcast but not advertised to clients' event lists.
    const extra = new Set([
      "chat.side_result",
      "projects.updated",
      "config.changed",
      "cooldowns.changed",
      "apikeys.changed",
    ]);
    expect(listDeclaredEvents().filter((event) => !advertised.has(event) && !extra.has(event))).toEqual([]);
  });

  it("declares the events the review named: sentry and the teams are instance-wide, the chat events are chat-keyed", () => {
    for (const event of [
      "sentry",
      "teams.changed",
      "shares.changed",
      "contacts.changed",
      "routing.event",
      "config.changed",
      "projects.updated",
    ]) {
      expect(eventProjectScopeOf(event), event).toBe("instance");
    }
    for (const event of ["agent", "chat", "session.message", "sessions.changed", "arc.changed", "panels.changed"]) {
      expect(eventProjectScopeOf(event), event).toBe("chat");
    }
    expect(eventProjectScopeOf("tick")).toBe("ambient");
  });
});
