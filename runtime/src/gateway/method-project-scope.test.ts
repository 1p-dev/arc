import { describe, expect, it } from "vitest";
import { APP_REFUSED_METHODS, APP_REFUSED_PREFIXES } from "../apps/permissions/index.js";
import {
  INSTANCE_WIDE_FAMILIES,
  INSTANCE_WIDE_METHODS,
  PROJECT_SCOPED_METHODS,
} from "./method-project-scope-declarations.js";
import { isProjectScopedMethod, projectScopeOf } from "./method-project-scope.js";
import { isGatewayMethodClassified, listClassifiedGatewayMethods } from "./method-scopes.js";
import { listGatewayMethods } from "./server-methods-list.js";
import { coreGatewayHandlers } from "./server-methods.js";

/**
 * Every gateway method declares its project scope once, in the method registry (Frank, 24 Nov 2026): project-scoped,
 * with how it filters, or instance-wide. An app token reaches only the project-scoped ones, so a method that declares
 * nothing is refused to an app until someone reads it and declares it. This fails when a registered method has none.
 */

const registered = (): string[] =>
  [
    ...new Set([...listClassifiedGatewayMethods(), ...listGatewayMethods(), ...Object.keys(coreGatewayHandlers)]),
  ].toSorted();

describe("the method registry's project scope", () => {
  it("is declared for every registered method: a new method must say project-scoped or instance-wide", () => {
    const undeclared = registered().filter((method) => projectScopeOf(method) === undefined);
    expect(undeclared, "declare these in method-project-scope-declarations.ts").toEqual([]);
  });

  it("declares nothing for a method nobody registered, so it refuses an app token", () => {
    for (const method of [
      "someplugin.anything",
      "voicecall.initiate",
      "brand.new.method",
      "",
      "constructor",
      "__proto__",
    ]) {
      expect(projectScopeOf(method), JSON.stringify(method)).toBeUndefined();
      expect(isProjectScopedMethod(method), JSON.stringify(method)).toBe(false);
    }
  });

  it("holds no stale entry: every exact declaration names a registered method, and every family matches one", () => {
    const all = new Set(registered());
    const stale = [...Object.keys(PROJECT_SCOPED_METHODS), ...INSTANCE_WIDE_METHODS].filter(
      (method) => !all.has(method),
    );
    // `apps.session.context` is registered by the app session handlers and classified in the scope table.
    expect(stale).toEqual([]);
    const emptyFamilies = INSTANCE_WIDE_FAMILIES.filter(
      (prefix) => ![...all].some((method) => method.startsWith(prefix)),
    );
    expect(emptyFamilies).toEqual([]);
  });

  it("declares a method one way only, and project-scoped only by exact name, never by family", () => {
    for (const method of Object.keys(PROJECT_SCOPED_METHODS)) {
      expect(INSTANCE_WIDE_METHODS.has(method), method).toBe(false);
      expect(
        INSTANCE_WIDE_FAMILIES.some((prefix) => method.startsWith(prefix)),
        `${method} sits in an instance-wide family`,
      ).toBe(false);
    }
  });

  it("never makes a method project-scoped that an app is refused whatever it names", () => {
    for (const method of Object.keys(PROJECT_SCOPED_METHODS)) {
      expect(APP_REFUSED_METHODS.has(method), method).toBe(false);
      expect(
        APP_REFUSED_PREFIXES.some((prefix) => method.startsWith(prefix)),
        method,
      ).toBe(false);
      expect(isGatewayMethodClassified(method), method).toBe(true);
    }
  });

  it("declares how each project-scoped method filters", () => {
    expect(Object.keys(PROJECT_SCOPED_METHODS).length).toBeGreaterThan(40);
    for (const [method, scope] of Object.entries(PROJECT_SCOPED_METHODS)) {
      expect(scope.scope, method).toBe("project");
      if (scope.scope === "project" && scope.filter.by === "chat") {
        expect(scope.filter.params.length, method).toBeGreaterThan(0);
      }
    }
  });

  it("declares the methods the review named instance-wide: listings across projects, account-wide, and moves", () => {
    for (const method of [
      "sessions.list",
      "trash.list",
      "search.query",
      "job.operatorInbox",
      "job.clear",
      "project.link",
      "project.unlink",
      "session_index.setProjects",
      "session_index.setProject",
      "memory_accounts.set_place",
      "memory_accounts.copy_start",
      "health",
      "config.get",
    ]) {
      expect(projectScopeOf(method)?.scope, method).toBe("instance");
    }
    for (const method of [
      "arc.tree",
      "arc.waiting",
      "session_team.tree",
      "chat.send",
      "agent",
      "journal.query",
      "job.get",
    ]) {
      expect(projectScopeOf(method)?.scope, method).toBe("project");
    }
  });
});
