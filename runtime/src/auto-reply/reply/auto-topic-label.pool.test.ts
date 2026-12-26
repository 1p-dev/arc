/**
 * A Telegram topic label pays from the pool of the chat it labels, as the chat's title does.
 *
 * The label was asked for with no pool or project, so it ran on the Default pool for a chat in any project. The
 * completion itself is a double that records what it was asked to pay from; the project and routing stores are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProjectPoolFixture, LOCAL_POOL_ID } from "../../../test/helpers/project-pools.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { setSessionProjectId } from "../../projects/store.js";

const completeSimpleText = vi.hoisted(() => vi.fn(async (_params: Record<string, unknown>) => "Label"));
vi.mock("../../agents/simple-completion.js", () => ({ completeSimpleText }));
const jobAccount = vi.hoisted(() => vi.fn((_params: Record<string, unknown>) => undefined));
vi.mock("../../agents/model-selection.js", () => ({ jobAccount }));

const { generateTopicLabel } = await import("./auto-topic-label.js");

const pools = createProjectPoolFixture();
beforeEach(() => {
  pools.setUp();
  completeSimpleText.mockClear();
  jobAccount.mockClear();
});
afterEach(() => pools.tearDown());

const base = { userMessage: "hello", prompt: "label it", cfg: {}, agentId: "main" };

describe("generateTopicLabel and the chat's pool", () => {
  it("asks for the Local pool for a G1-project chat", async () => {
    setSessionProjectId("agent:main:telegram:dm", pools.pooledProjectId);
    await generateTopicLabel({ ...base, sessionKey: "agent:main:telegram:dm" });
    expect(completeSimpleText.mock.calls[0]?.[0]).toMatchObject({
      poolId: LOCAL_POOL_ID,
      projectId: pools.pooledProjectId,
    });
  });

  it("asks for no pool for a Player One chat", async () => {
    setSessionProjectId("agent:main:telegram:dm", pools.playerOneProjectId);
    await generateTopicLabel({ ...base, sessionKey: "agent:main:telegram:dm" });
    const asked = completeSimpleText.mock.calls[0]?.[0] ?? {};
    expect(asked).not.toHaveProperty("poolId");
    expect(asked).toMatchObject({ projectId: pools.playerOneProjectId });
  });

  it("asks for no pool and no project for a chat in none, or for a call with no chat", async () => {
    await generateTopicLabel({ ...base, sessionKey: "agent:main:telegram:unfiled" });
    await generateTopicLabel(base);
    for (const call of completeSimpleText.mock.calls) {
      expect(call[0]).not.toHaveProperty("poolId");
    }
    expect(completeSimpleText).toHaveBeenCalledTimes(2);
  });

  it("honours a pool the chat is pinned to over its project's", async () => {
    setSessionProjectId("agent:main:telegram:dm", pools.pooledProjectId);
    await generateTopicLabel({
      ...base,
      sessionKey: "agent:main:telegram:dm",
      session: { poolId: "default", poolAssignedBy: "operator" },
    });
    // The chat's own pin is the chat's pool, whatever its project's.
    expect(completeSimpleText.mock.calls[0]?.[0]).toMatchObject({ poolId: "default" });
  });

  it("chooses the label's account and model under the pool resolved for the chat, with its source", async () => {
    setSessionProjectId("agent:main:telegram:dm", pools.pooledProjectId);
    await generateTopicLabel({
      ...base,
      sessionKey: "agent:main:telegram:dm",
      session: { poolId: "default", poolAssignedBy: "operator" },
    });
    // Without the source, the model choice would judge the pool again with no record of who picked it, and fall
    // back to the project's pool where the project doesn't list the chat's.
    const resolvedPool = { poolId: "default", source: "session_explicit" };
    expect(completeSimpleText.mock.calls[0]?.[0]).toMatchObject({ resolvedPool, projectId: pools.pooledProjectId });
    expect(jobAccount.mock.calls[0]?.[0]).toMatchObject({
      resolvedPool,
      poolId: "default",
      projectId: pools.pooledProjectId,
    });
  });

  it.each([
    ["cannot be read", { state: "unavailable" as const }, "restart Arc"],
    ["is damaged", { state: "corrupt" as const, updatedAt: 1, identity: "x", titleSource: null }, "Start a new chat"],
    [
      "has a pool the caller did not see",
      { state: "found" as const, entry: { sessionId: "s", updatedAt: 1, poolId: LOCAL_POOL_ID } },
      "names another pool",
    ],
  ])("makes no label, and says what to do, when the chat's row %s", async (_what, row, says) => {
    const read = vi.spyOn(SessionStore, "getStrict").mockReturnValue(row);
    try {
      await expect(generateTopicLabel({ ...base, sessionKey: "agent:main:telegram:dm" })).rejects.toThrow(
        new RegExp(`own account pool could not be read: .*${says}`),
      );
      expect(completeSimpleText).not.toHaveBeenCalled();
      expect(jobAccount).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it("makes no label, rather than one on another pool, when the project cannot be read", async () => {
    getPlayerOneDb().exec("DROP TABLE session_projects");
    await expect(generateTopicLabel({ ...base, sessionKey: "agent:main:telegram:dm" })).rejects.toThrow();
    expect(completeSimpleText).not.toHaveBeenCalled();
  });

  it("makes no label when the project's allowed pools cannot be read", async () => {
    setSessionProjectId("agent:main:telegram:dm", pools.pooledProjectId);
    getPlayerOneDb().prepare("UPDATE projects SET allowed_pools_json = ? WHERE id = ?").run("[", pools.pooledProjectId);
    await expect(generateTopicLabel({ ...base, sessionKey: "agent:main:telegram:dm" })).rejects.toThrow(
      "account pool settings could not be read",
    );
    expect(jobAccount).not.toHaveBeenCalled();
    expect(completeSimpleText).not.toHaveBeenCalled();
  });
});
