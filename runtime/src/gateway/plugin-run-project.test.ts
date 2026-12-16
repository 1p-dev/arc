/**
 * A plugin's run on a new chat key takes the project of the session it acts for, before its first turn.
 *
 * Real project, session-index and routing stores. The "started" chat is one whose index row already holds a turn.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createProjectPoolFixture,
  DEFAULT_POOL_ACCOUNT,
  LOCAL_POOL_ACCOUNT,
} from "../../test/helpers/project-pools.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { hasSessionProjectAssignment, setSessionProjectId } from "../projects/store.js";
import { filePluginRunSessionInCallerProject } from "./plugin-run-project.js";

const pools = createProjectPoolFixture();
beforeEach(() => pools.setUp());
afterEach(() => pools.tearDown());

const NEW_KEY = "agent:main:plugin-run-1";

describe("plugin run on a new key", () => {
  it("files a run for a G1-project chat on the Local pool", () => {
    setSessionProjectId("agent:main:caller", pools.pooledProjectId);
    filePluginRunSessionInCallerProject({
      sessionKey: NEW_KEY,
      inputProvenance: { sourceSessionKey: "agent:main:caller" },
    });
    expect(pools.accountsFor(NEW_KEY)).toContain(LOCAL_POOL_ACCOUNT);
    expect(pools.accountsFor(NEW_KEY)).not.toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("keeps a run for a Player One chat on Default", () => {
    setSessionProjectId("agent:main:caller", pools.playerOneProjectId);
    filePluginRunSessionInCallerProject({
      sessionKey: NEW_KEY,
      inputProvenance: { sourceSessionKey: "agent:main:caller" },
    });
    expect(pools.accountsFor(NEW_KEY)).toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("keeps host work, naming no calling session, on Default and files nothing", () => {
    filePluginRunSessionInCallerProject({ sessionKey: NEW_KEY, inputProvenance: undefined });
    expect(hasSessionProjectAssignment(NEW_KEY)).toBe(false);
    expect(pools.accountsFor(NEW_KEY)).toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("leaves a chat that is already filed where it is", () => {
    setSessionProjectId("agent:main:caller", pools.pooledProjectId);
    setSessionProjectId(NEW_KEY, pools.playerOneProjectId);
    filePluginRunSessionInCallerProject({
      sessionKey: NEW_KEY,
      inputProvenance: { sourceSessionKey: "agent:main:caller" },
    });
    expect(pools.accountsFor(NEW_KEY)).toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("never refiles the calling session itself", () => {
    setSessionProjectId("agent:main:caller", pools.pooledProjectId);
    filePluginRunSessionInCallerProject({
      sessionKey: "agent:main:caller",
      inputProvenance: { sourceSessionKey: "agent:main:caller" },
    });
    expect(pools.accountsFor("agent:main:caller")).toContain(LOCAL_POOL_ACCOUNT);
  });

  it("refuses the run when the calling session's project cannot be read", () => {
    setSessionProjectId("agent:main:caller", pools.pooledProjectId);
    getPlayerOneDb().exec("DROP TABLE session_projects");
    expect(() =>
      filePluginRunSessionInCallerProject({
        sessionKey: NEW_KEY,
        inputProvenance: { sourceSessionKey: "agent:main:caller" },
      }),
    ).toThrow();
  });
});
