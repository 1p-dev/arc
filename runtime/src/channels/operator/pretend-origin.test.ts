import { beforeEach, describe, expect, it } from "vitest";
import { anyPretendProject, type PretendOriginDeps, pretendOriginOf } from "./pretend-origin.js";

/** Whether a request was raised by a chat filed in a pretend project, from the config and the project store. */

type Config = ReturnType<PretendOriginDeps["config"]>;

let config: () => Config;
let projectOf: Record<string, string>;
let projectsAsked: string[];
let warned: number;

const deps = (): PretendOriginDeps => ({
  config: () => config(),
  projectOfChat: (key) => {
    projectsAsked.push(key);
    return projectOf[key] ?? "default-project";
  },
  warn: () => {
    warned += 1;
  },
});

const check = (source: Parameters<typeof pretendOriginOf>[0]) => pretendOriginOf(source, deps());

beforeEach(() => {
  config = () => ({ arc: { pretendProjectIds: ["test-project"] } });
  projectOf = { "agent:main:aa:test": "test-project", "agent:main:aa:real": "real-project" };
  projectsAsked = [];
  warned = 0;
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

  it("is not pretend when the config cannot be read, and never throws: the operator's own asks and lists go on", () => {
    config = () => {
      throw new Error("the config is unreadable");
    };
    expect(check({ kind: "agent", agentId: "main", sessionKey: "agent:main:aa:test" })).toBe(false);
  });

  it("is not pretend when the project store cannot be read either", () => {
    const broken: PretendOriginDeps = {
      config: () => ({ arc: { pretendProjectIds: ["test-project"] } }),
      projectOfChat: () => {
        throw new Error("the store is unavailable");
      },
    };
    expect(pretendOriginOf({ kind: "agent", agentId: "main", sessionKey: "agent:main:aa:test" }, broken)).toBe(false);
  });

  it("says so once for an outage, and again only after the check has run well in between", () => {
    const source = { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:test" } as const;
    const good = () => ({ arc: { pretendProjectIds: ["test-project"] } });
    const bad = () => {
      throw new Error("the config is unreadable");
    };
    config = good;
    expect(check(source)).toBe(true);
    config = bad;
    for (let i = 0; i < 5; i += 1) {
      check(source);
      anyPretendProject(deps());
    }
    expect(warned).toBe(1);
    config = good;
    expect(check(source)).toBe(true);
    config = bad;
    check(source);
    expect(warned).toBe(2);
  });
});

describe("whether any project is pretend", () => {
  it("is true when the config names one, with no store read", () => {
    expect(anyPretendProject(deps())).toBe(true);
    expect(projectsAsked).toEqual([]);
  });

  it("is false when it names none, or the section is missing", () => {
    config = () => ({});
    expect(anyPretendProject(deps())).toBe(false);
    config = () => ({ arc: { pretendProjectIds: [] } });
    expect(anyPretendProject(deps())).toBe(false);
  });

  it("is false, with a warning, when the config cannot be read", () => {
    config = () => {
      throw new Error("the config is unreadable");
    };
    expect(anyPretendProject(deps())).toBe(false);
    expect(warned).toBe(1);
  });
});
