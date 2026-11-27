import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  config: { arc: { pretendProjectIds: ["test-project"] } } as unknown,
  projectOf: {} as Record<string, string>,
}));
vi.mock("../../config/config.js", () => ({
  loadConfig: () => (typeof store.config === "function" ? (store.config as () => unknown)() : store.config),
}));
vi.mock("../../projects/store.js", () => ({
  getSessionProjectId: (key: string) => store.projectOf[key] ?? "default-project",
}));

import { pretendOriginOf } from "./pretend-origin.js";

/** Whether a request was raised by a chat filed in a pretend project, from the config and the project store. */

beforeEach(() => {
  store.config = { arc: { pretendProjectIds: ["test-project"] } };
  store.projectOf = { "agent:main:aa:test": "test-project", "agent:main:aa:real": "real-project" };
});

describe("a request raised by a chat of a pretend project", () => {
  it("is pretend when its chat is filed in a project the config names", () => {
    expect(pretendOriginOf({ kind: "agent", agentId: "main", sessionKey: "agent:main:aa:test" })).toBe(true);
    expect(pretendOriginOf({ kind: "agent", agentId: "main", sessionKey: "  agent:main:aa:test " })).toBe(true);
  });

  it("is not when its chat is in any other project, or in none (the default project)", () => {
    expect(pretendOriginOf({ kind: "agent", agentId: "main", sessionKey: "agent:main:aa:real" })).toBe(false);
    expect(pretendOriginOf({ kind: "agent", agentId: "main", sessionKey: "agent:main:aa:unfiled" })).toBe(false);
  });

  it("is not when it came from no chat, whatever else it carries", () => {
    expect(pretendOriginOf({ kind: "agent", agentId: "main" })).toBe(false);
    expect(pretendOriginOf({ kind: "agent", agentId: "main", sessionKey: "  " })).toBe(false);
    expect(pretendOriginOf({ kind: "job", jobId: "agent:main:aa:test" })).toBe(false);
    expect(pretendOriginOf({ kind: "harness", contactId: "agent:main:aa:test", displayName: "x" })).toBe(false);
  });

  it("is not when the config names no project, and the project store is not asked", () => {
    store.config = {};
    expect(pretendOriginOf({ kind: "agent", agentId: "main", sessionKey: "agent:main:aa:test" })).toBe(false);
    store.config = { arc: { pretendProjectIds: [] } };
    expect(pretendOriginOf({ kind: "agent", agentId: "main", sessionKey: "agent:main:aa:test" })).toBe(false);
  });

  it("throws when the config cannot be read, so the ask fails closed", () => {
    store.config = () => {
      throw new Error("the config is unreadable");
    };
    expect(() => pretendOriginOf({ kind: "agent", agentId: "main", sessionKey: "agent:main:aa:test" })).toThrow(
      "unreadable",
    );
  });
});
