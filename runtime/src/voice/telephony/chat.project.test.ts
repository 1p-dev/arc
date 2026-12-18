/**
 * A telephone call's new chat is filed under its line's project before any turn is queued for it.
 *
 * The line's project fed only the vault; its per-call and per-caller chats were made in no project and so paid from the
 * Default pool. Real project and routing stores; the catalogue row and the store entry are doubles that record when
 * they ran and which pool the chat paid from at that moment.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createProjectPoolFixture,
  DEFAULT_POOL_ACCOUNT,
  LOCAL_POOL_ACCOUNT,
} from "../../../test/helpers/project-pools.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { createProject, deleteProject, hasSessionProjectAssignment } from "../../projects/store.js";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (...args: Parameters<typeof actual.createSubsystemLogger>) => {
      const real = actual.createSubsystemLogger(...args);
      return args[0] === "phone-lines" ? Object.assign(Object.create(real), { warn }) : real;
    },
  };
});

const { ensureTelephonyChat } = await import("./chat.js");

const pools = createProjectPoolFixture();
beforeEach(() => {
  warn.mockClear();
  pools.setUp();
});
afterEach(() => pools.tearDown());

const KEY = "agent:main:voice:call-9";

function deps(order: string[]) {
  return {
    loadSessionEntry: (() => ({ entry: undefined })) as never,
    recordExternalUserActivity: (async () => {
      order.push("row");
      return "chat-9";
    }) as never,
    ensureSessionInputTarget: (async (input: { sessionKey: string }) => {
      order.push(`target:${pools.accountsFor(input.sessionKey).join(",")}`);
      return { sessionKey: input.sessionKey, sessionId: "new-9" };
    }) as never,
  };
}

describe("ensureTelephonyChat and the line's project", () => {
  it("files a G1-project line's new chat on the Local pool before the chat is bound for turns", async () => {
    const order: string[] = [];
    await ensureTelephonyChat({ sessionKey: KEY, agentId: "main", projectId: pools.pooledProjectId }, deps(order));
    expect(order).toEqual(["row", `target:${LOCAL_POOL_ACCOUNT}`]);
    expect(pools.accountsFor(KEY)).not.toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("keeps a Player One line's chat on Default", async () => {
    const order: string[] = [];
    await ensureTelephonyChat({ sessionKey: KEY, agentId: "main", projectId: pools.playerOneProjectId }, deps(order));
    expect(order).toEqual(["row", `target:${DEFAULT_POOL_ACCOUNT}`]);
  });

  it("keeps a line with no project on Default and files nothing", async () => {
    const order: string[] = [];
    await ensureTelephonyChat({ sessionKey: KEY, agentId: "main" }, deps(order));
    expect(order).toEqual(["row", `target:${DEFAULT_POOL_ACCOUNT}`]);
    expect(hasSessionProjectAssignment(KEY)).toBe(false);
  });

  it("answers a line whose project was deleted on Default, with a log line", async () => {
    const goneId = createProject({ name: "Gone" }).id;
    deleteProject(goneId);
    const order: string[] = [];
    await expect(
      ensureTelephonyChat({ sessionKey: KEY, agentId: "main", projectId: goneId }, deps(order)),
    ).resolves.toEqual({ created: true, sessionId: "new-9" });
    expect(order).toEqual(["row", `target:${DEFAULT_POOL_ACCOUNT}`]);
    expect(hasSessionProjectAssignment(KEY)).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(`evt=telephony.line-project-missing session=${KEY} project=${goneId} fallback=default`),
    );
  });

  it("answers on Default, with a log line, when the project store cannot be read", async () => {
    const order: string[] = [];
    await expect(
      ensureTelephonyChat(
        { sessionKey: KEY, agentId: "main", projectId: pools.pooledProjectId },
        {
          ...deps(order),
          getProject: () => {
            throw new Error("database is locked");
          },
        },
      ),
    ).resolves.toEqual({ created: true, sessionId: "new-9" });
    expect(order).toEqual(["row", `target:${DEFAULT_POOL_ACCOUNT}`]);
    expect(hasSessionProjectAssignment(KEY)).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/evt=telephony\.line-project-unreadable .*fallback=default error=database is locked/),
    );
  });

  it("still binds the chat when the session filing cannot be written, so the call is answered", async () => {
    getPlayerOneDb().exec("DROP TABLE session_projects");
    const order: string[] = [];
    const bound: string[] = [];
    await expect(
      ensureTelephonyChat(
        { sessionKey: KEY, agentId: "main", projectId: pools.pooledProjectId },
        {
          ...deps(order),
          ensureSessionInputTarget: (async (input: { sessionKey: string }) => {
            bound.push(input.sessionKey);
            return { sessionKey: input.sessionKey, sessionId: "new-9" };
          }) as never,
        },
      ),
    ).resolves.toEqual({ created: true, sessionId: "new-9" });
    expect(order).toEqual(["row"]);
    expect(bound).toEqual([KEY]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("evt=telephony.line-project-unreadable"));
  });
});
