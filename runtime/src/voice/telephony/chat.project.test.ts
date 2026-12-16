/**
 * A telephone call's new chat is filed under its line's project before any turn is queued for it.
 *
 * The line's project fed only the vault; its per-call and per-caller chats were made in no project and so paid from the
 * Default pool. Real project and routing stores; the catalogue row and the store entry are doubles that record when
 * they ran and which pool the chat paid from at that moment.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createProjectPoolFixture,
  DEFAULT_POOL_ACCOUNT,
  LOCAL_POOL_ACCOUNT,
} from "../../../test/helpers/project-pools.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { hasSessionProjectAssignment } from "../../projects/store.js";
import { ensureTelephonyChat } from "./chat.js";

const pools = createProjectPoolFixture();
beforeEach(() => pools.setUp());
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

  it("does not bind the chat when its project cannot be read, so no turn runs on another pool", async () => {
    getPlayerOneDb().exec("DROP TABLE session_projects");
    const order: string[] = [];
    await expect(
      ensureTelephonyChat({ sessionKey: KEY, agentId: "main", projectId: pools.pooledProjectId }, deps(order)),
    ).rejects.toThrow();
    expect(order).toEqual(["row"]);
  });
});
