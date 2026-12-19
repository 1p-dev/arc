import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createProjectPoolFixture,
  DEFAULT_POOL_ACCOUNT,
  LOCAL_POOL_ACCOUNT,
  LOCAL_POOL_ID,
} from "../../test/helpers/project-pools.js";
import { fileStarterSession } from "./starter-session-project.js";
import { DEFAULT_PROJECT_ID, hasSessionProjectAssignment, setSessionProjectId } from "./store.js";

const pools = createProjectPoolFixture();
beforeEach(() => pools.setUp());
afterEach(() => pools.tearDown());

const KEY = "agent:main:subagent:starter-1";

describe("filing a started session under its project", () => {
  it("puts a G1-project session on the Local pool and not the Default one", () => {
    // Before: an unfiled session pays from Default.
    expect(pools.accountsFor(KEY)).toEqual([DEFAULT_POOL_ACCOUNT]);

    const filed = fileStarterSession({ sessionKey: KEY, projectId: pools.pooledProjectId });

    expect(filed).toEqual({ projectId: pools.pooledProjectId, filed: true });
    expect(pools.poolFor(KEY)).toBe(LOCAL_POOL_ID);
    expect(pools.accountsFor(KEY)).toEqual([LOCAL_POOL_ACCOUNT]);
    expect(pools.accountsFor(KEY)).not.toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("leaves a Player One session on Default, and writes no row for it", () => {
    fileStarterSession({ sessionKey: KEY, projectId: pools.playerOneProjectId });
    expect(pools.accountsFor(KEY)).toEqual([DEFAULT_POOL_ACCOUNT]);

    fileStarterSession({ sessionKey: "agent:main:subagent:starter-2", projectId: DEFAULT_PROJECT_ID });
    expect(hasSessionProjectAssignment("agent:main:subagent:starter-2")).toBe(false);
  });

  it("leaves a session with no project on Default and writes nothing", () => {
    expect(fileStarterSession({ sessionKey: KEY })).toEqual({ projectId: undefined, filed: false });
    expect(hasSessionProjectAssignment(KEY)).toBe(false);
    expect(pools.accountsFor(KEY)).toEqual([DEFAULT_POOL_ACCOUNT]);
  });

  it("takes the project of the session the work is done for", () => {
    const chat = "agent:main:chat-local";
    setSessionProjectId(chat, pools.pooledProjectId);

    fileStarterSession({ sessionKey: KEY, fromSessionKey: chat });
    expect(pools.accountsFor(KEY)).toEqual([LOCAL_POOL_ACCOUNT]);

    const defaultChat = "agent:main:chat-default";
    fileStarterSession({ sessionKey: "agent:main:subagent:starter-3", fromSessionKey: defaultChat });
    expect(pools.accountsFor("agent:main:subagent:starter-3")).toEqual([DEFAULT_POOL_ACCOUNT]);
  });

  it("keeps the project a chat already has", () => {
    setSessionProjectId(KEY, pools.playerOneProjectId);
    const filed = fileStarterSession({ sessionKey: KEY, projectId: pools.pooledProjectId });
    expect(filed.filed).toBe(false);
    expect(pools.accountsFor(KEY)).toEqual([DEFAULT_POOL_ACCOUNT]);
  });

  it("refuses a project that does not exist instead of falling back to another pool", () => {
    expect(() => fileStarterSession({ sessionKey: KEY, projectId: "no-such-project" })).toThrow();
    expect(hasSessionProjectAssignment(KEY)).toBe(false);
  });
});
