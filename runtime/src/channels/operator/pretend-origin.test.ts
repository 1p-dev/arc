import { beforeEach, describe, expect, it } from "vitest";
import { type PretendOriginDeps, pretendOriginOf } from "./pretend-origin.js";

/** Whether a request was raised by a chat filed in a pretend project, from the config and the project store. */

type Config = ReturnType<PretendOriginDeps["config"]>;

let config: () => Config;
let projectOf: Record<string, string>;
let projectsAsked: string[];

const deps = (): PretendOriginDeps => ({
  config: () => config(),
  projectOfChat: (key) => {
    projectsAsked.push(key);
    return projectOf[key] ?? "default-project";
  },
});

const check = (source: Parameters<typeof pretendOriginOf>[0]) => pretendOriginOf(source, deps());

beforeEach(() => {
  config = () => ({ arc: { pretendProjectIds: ["test-project"] } });
  projectOf = { "agent:main:aa:test": "test-project", "agent:main:aa:real": "real-project" };
  projectsAsked = [];
});

describe("a request raised by a chat of a pretend project", () => {
  it("is pretend when its chat is filed in a project the config names", () => {
    expect(check({ kind: "agent", agentId: "main", sessionKey: "agent:main:aa:test" })).toBe(true);
    expect(check({ kind: "agent", agentId: "main", sessionKey: "  agent:main:aa:test " })).toBe(true);
  });

  it("is not when its chat is in any other project, or in none (the default project)", () => {
    expect(check({ kind: "agent", agentId: "main", sessionKey: "agent:main:aa:real" })).toBe(false);
    expect(check({ kind: "agent", agentId: "main", sessionKey: "agent:main:aa:unfiled" })).toBe(false);
  });

  it("is not when it came from no chat, whatever else it carries", () => {
    expect(check({ kind: "agent", agentId: "main" })).toBe(false);
    expect(check({ kind: "agent", agentId: "main", sessionKey: "  " })).toBe(false);
    expect(check({ kind: "job", jobId: "agent:main:aa:test" })).toBe(false);
    expect(check({ kind: "harness", contactId: "agent:main:aa:test", displayName: "x" })).toBe(false);
    expect(projectsAsked).toEqual([]);
  });

  it("is not when the config names no project, and the project store is not asked", () => {
    config = () => ({});
    expect(check({ kind: "agent", agentId: "main", sessionKey: "agent:main:aa:test" })).toBe(false);
    config = () => ({ arc: { pretendProjectIds: [] } });
    expect(check({ kind: "agent", agentId: "main", sessionKey: "agent:main:aa:test" })).toBe(false);
    expect(projectsAsked).toEqual([]);
  });

  it("throws when the config cannot be read, so the ask fails closed", () => {
    config = () => {
      throw new Error("the config is unreadable");
    };
    expect(() => check({ kind: "agent", agentId: "main", sessionKey: "agent:main:aa:test" })).toThrow("unreadable");
  });
});
