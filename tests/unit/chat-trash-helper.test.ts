import { describe, expect, it, vi } from "vitest";

import {
  permanentlyDeleteTestChatsWithEmptyGenerationRecovery,
  type EmptyGenerationMaterialisationContext,
} from "../agent/helpers/chat-trash.js";

const ROOT_KEY = "agent:dev-fake-128k:context-fit-recovery-root";
const SESSION_ID = "recovery-session-id";
const AGENT_ID = "dev-fake-128k";
const PROJECT_ID = "dedicated-test-project";
const EMPTY_GENERATION_REFUSAL =
  "Stale chat cleanup stopped before runtime cleanup: " +
  "stale_absent_transcript_unverified:lineage_complete";

type RequestClient = Parameters<typeof permanentlyDeleteTestChatsWithEmptyGenerationRecovery>[0];

function trashItem(overrides: Record<string, unknown> = {}) {
  return {
    type: "chat",
    key: ROOT_KEY,
    sessionKey: ROOT_KEY,
    parentKey: null,
    parentRelation: null,
    sessionId: SESSION_ID,
    generationIds: [SESSION_ID],
    lineageStatus: "complete",
    agentId: AGENT_ID,
    projectId: PROJECT_ID,
    ...overrides,
  };
}

function clientFrom(request: (method: string, params?: Record<string, unknown>) => unknown) {
  return { request: vi.fn(request) } as unknown as RequestClient;
}

describe("permanentlyDeleteTestChatsWithEmptyGenerationRecovery", () => {
  it("does not recover a generic generation conflict", async () => {
    const materialise = vi.fn();
    const client = clientFrom(async () => {
      throw new Error("The live session generation changed; permanent deletion was refused.");
    });

    await expect(
      permanentlyDeleteTestChatsWithEmptyGenerationRecovery(client, [ROOT_KEY], {
        projectId: PROJECT_ID,
        materialiseWithDeterministicFake: materialise,
      }),
    ).rejects.toThrow("test chat cleanup operation");

    expect(materialise).not.toHaveBeenCalled();
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(client.request).toHaveBeenCalledWith("chat.abort", { sessionKey: ROOT_KEY });
  });

  it.each([
    {
      name: "prefixed message",
      error: new Error(`prefix: ${EMPTY_GENERATION_REFUSAL}`),
    },
    {
      name: "suffixed message",
      error: new Error(`${EMPTY_GENERATION_REFUSAL}:suffix`),
    },
    {
      name: "nested exact refusal",
      error: new AggregateError([new Error(EMPTY_GENERATION_REFUSAL)], "nested refusal"),
    },
    {
      name: "mixed aggregate refusal",
      error: new AggregateError(
        [new Error(EMPTY_GENERATION_REFUSAL), new Error("another cleanup failure")],
        "mixed refusal",
      ),
    },
    {
      name: "aggregate with an exact top-level message",
      error: new AggregateError([], EMPTY_GENERATION_REFUSAL),
    },
    {
      name: "non-Error exact message",
      error: EMPTY_GENERATION_REFUSAL,
    },
  ])("does not recover a $name", async ({ error }) => {
    const materialise = vi.fn();
    const client = clientFrom(async () => {
      throw error;
    });

    await expect(
      permanentlyDeleteTestChatsWithEmptyGenerationRecovery(client, [ROOT_KEY], {
        projectId: PROJECT_ID,
        materialiseWithDeterministicFake: materialise,
      }),
    ).rejects.toThrow("test chat cleanup operation");

    expect(materialise).not.toHaveBeenCalled();
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: "wrong project",
      items: [trashItem({ projectId: "another-project" })],
      message: "does not belong to the dedicated test project",
    },
    {
      name: "duplicate key",
      items: [trashItem(), trashItem()],
      message: "duplicate key",
    },
    {
      name: "duplicate session identity",
      items: [
        trashItem(),
        trashItem({
          key: "agent:child:duplicate-session",
          sessionKey: "agent:child:duplicate-session",
          agentId: "child",
          parentKey: ROOT_KEY,
          parentRelation: "spawnedBy",
        }),
      ],
      message: "reuses session identity",
    },
    {
      name: "shared generation identity",
      items: [
        trashItem({ generationIds: [SESSION_ID, "shared-generation-id"] }),
        trashItem({
          key: "agent:child:shared-generation",
          sessionKey: "agent:child:shared-generation",
          sessionId: "shared-generation-child-session",
          generationIds: ["shared-generation-child-session", "shared-generation-id"],
          agentId: "child",
          parentKey: ROOT_KEY,
          parentRelation: "spawnedBy",
        }),
      ],
      message: "generation identity shared-generation-id is shared",
    },
    {
      name: "missing parent",
      items: [
        trashItem(),
        trashItem({
          key: "agent:child:missing-parent-child",
          sessionKey: "agent:child:missing-parent-child",
          sessionId: "child-session-id",
          generationIds: ["child-session-id"],
          agentId: "child",
          parentKey: "agent:child:missing-parent",
          parentRelation: "spawnedBy",
        }),
      ],
      message: "missing parent",
    },
    {
      name: "cycle",
      items: [
        trashItem(),
        trashItem({
          key: "agent:child:cycle-a",
          sessionKey: "agent:child:cycle-a",
          sessionId: "cycle-a-session-id",
          generationIds: ["cycle-a-session-id"],
          agentId: "child",
          parentKey: "agent:child:cycle-b",
          parentRelation: "spawnedBy",
        }),
        trashItem({
          key: "agent:child:cycle-b",
          sessionKey: "agent:child:cycle-b",
          sessionId: "cycle-b-session-id",
          generationIds: ["cycle-b-session-id"],
          agentId: "child",
          parentKey: "agent:child:cycle-a",
          parentRelation: "parentSessionKey",
        }),
      ],
      message: "parent cycle",
    },
    {
      name: "unsupported relation",
      items: [
        trashItem(),
        trashItem({
          key: "agent:child:bad-relation",
          sessionKey: "agent:child:bad-relation",
          sessionId: "child-session-id",
          generationIds: ["child-session-id"],
          agentId: "child",
          parentKey: ROOT_KEY,
          parentRelation: "unknown",
        }),
      ],
      message: "unsupported parent relation",
    },
  ])("refuses an invalid $name tree before repointing", async ({ items, message }) => {
    let firstDelete = true;
    const materialise = vi.fn();
    const client = clientFrom(async (method) => {
      if (firstDelete) {
        firstDelete = false;
        throw new Error(EMPTY_GENERATION_REFUSAL);
      }
      if (method === "trash.subtree") return { items };
      throw new Error(`Unexpected request: ${method}`);
    });

    let failure: unknown;
    try {
      await permanentlyDeleteTestChatsWithEmptyGenerationRecovery(client, [ROOT_KEY], {
        projectId: PROJECT_ID,
        materialiseWithDeterministicFake: materialise,
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(AggregateError);
    expect(String(failure)).toContain("test chat cleanup operation");
    expect(JSON.stringify(serialiseError(failure))).toContain(EMPTY_GENERATION_REFUSAL);
    expect(JSON.stringify(serialiseError(failure))).toContain(message);
    expect(materialise).not.toHaveBeenCalled();
    expect(client.request).not.toHaveBeenCalledWith("sessions.repoint", expect.anything());
  });

  it("repoints a valid tree in parent-first order", async () => {
    const childKey = "agent:child:parent-first-child";
    const childSessionId = "parent-first-child-session-id";
    const repointOrder: string[] = [];
    let firstDelete = true;
    const materialise = vi.fn();
    const client = clientFrom(async (method, params) => {
      if (firstDelete) {
        firstDelete = false;
        throw new Error(EMPTY_GENERATION_REFUSAL);
      }
      if (method === "trash.subtree") {
        return {
          items: [
            trashItem({
              key: childKey,
              sessionKey: childKey,
              parentKey: ROOT_KEY,
              parentRelation: "spawnedBy",
              sessionId: childSessionId,
              generationIds: [childSessionId],
              agentId: "child",
            }),
            trashItem(),
          ],
        };
      }
      if (method === "session_group.get") {
        return {
          activeKey: ROOT_KEY,
          members: [{ key: ROOT_KEY }],
        };
      }
      if (method === "session_index.get") return { session: null };
      if (method === "sessions.repoint") {
        const key = String(params?.key);
        repointOrder.push(key);
        if (key === childKey) throw new Error("Stop after proving the repoint order.");
        return {
          ok: true,
          key,
          sessionId: params?.sessionId,
          created: true,
          linksVerified: true,
        };
      }
      throw new Error(`Unexpected request: ${method}`);
    });

    await expect(
      permanentlyDeleteTestChatsWithEmptyGenerationRecovery(client, [ROOT_KEY], {
        projectId: PROJECT_ID,
        materialiseWithDeterministicFake: materialise,
      }),
    ).rejects.toThrow("test chat cleanup operation");

    expect(repointOrder).toEqual([ROOT_KEY, childKey]);
    expect(materialise).not.toHaveBeenCalled();
  });

  it("requires the current runtime and catalogue generations to be absent", async () => {
    let firstDelete = true;
    const materialise = vi.fn();
    const client = clientFrom(async (method) => {
      if (firstDelete) {
        firstDelete = false;
        throw new Error(EMPTY_GENERATION_REFUSAL);
      }
      if (method === "trash.subtree") return { items: [trashItem()] };
      if (method === "session_group.get") {
        return {
          rootKey: ROOT_KEY,
          activeKey: ROOT_KEY,
          members: [{ key: ROOT_KEY, sessionId: SESSION_ID, agentId: AGENT_ID, childKeys: [] }],
        };
      }
      throw new Error(`Unexpected request: ${method}`);
    });

    await expect(
      permanentlyDeleteTestChatsWithEmptyGenerationRecovery(client, [ROOT_KEY], {
        projectId: PROJECT_ID,
        materialiseWithDeterministicFake: materialise,
      }),
    ).rejects.toThrow("test chat cleanup operation");

    expect(materialise).not.toHaveBeenCalled();
    expect(client.request).not.toHaveBeenCalledWith("sessions.repoint", expect.anything());
  });

  it("refuses recovery while the catalogue still owns a current generation", async () => {
    let firstDelete = true;
    const materialise = vi.fn();
    const client = clientFrom(async (method) => {
      if (firstDelete) {
        firstDelete = false;
        throw new Error(EMPTY_GENERATION_REFUSAL);
      }
      if (method === "trash.subtree") return { items: [trashItem()] };
      if (method === "session_group.get") {
        return {
          rootKey: ROOT_KEY,
          activeKey: ROOT_KEY,
          members: [{ key: ROOT_KEY, childKeys: [] }],
        };
      }
      if (method === "session_index.get") {
        return {
          session: {
            sessionKey: ROOT_KEY,
            sessionId: SESSION_ID,
            agentId: AGENT_ID,
            projectId: PROJECT_ID,
          },
        };
      }
      throw new Error(`Unexpected request: ${method}`);
    });

    await expect(
      permanentlyDeleteTestChatsWithEmptyGenerationRecovery(client, [ROOT_KEY], {
        projectId: PROJECT_ID,
        materialiseWithDeterministicFake: materialise,
      }),
    ).rejects.toThrow("test chat cleanup operation");

    expect(materialise).not.toHaveBeenCalled();
    expect(client.request).not.toHaveBeenCalledWith("sessions.repoint", expect.anything());
  });

  it.each([
    {
      name: "agent",
      member: { key: ROOT_KEY, agentId: "another-agent" },
      message: "mismatched agent metadata",
    },
    {
      name: "parent",
      member: {
        key: ROOT_KEY,
        parentKey: "agent:other:unexpected-parent",
        parentRelation: "spawnedBy",
      },
      message: "mismatched parent metadata",
    },
  ])("refuses present but mismatched current $name metadata", async ({ member, message }) => {
    let firstDelete = true;
    const materialise = vi.fn();
    const client = clientFrom(async (method) => {
      if (firstDelete) {
        firstDelete = false;
        throw new Error(EMPTY_GENERATION_REFUSAL);
      }
      if (method === "trash.subtree") return { items: [trashItem()] };
      if (method === "session_group.get") {
        return { activeKey: ROOT_KEY, members: [member] };
      }
      throw new Error(`Unexpected request: ${method}`);
    });

    let failure: unknown;
    try {
      await permanentlyDeleteTestChatsWithEmptyGenerationRecovery(client, [ROOT_KEY], {
        projectId: PROJECT_ID,
        materialiseWithDeterministicFake: materialise,
      });
    } catch (error) {
      failure = error;
    }

    expect(JSON.stringify(serialiseError(failure))).toContain(message);
    expect(materialise).not.toHaveBeenCalled();
    expect(client.request).not.toHaveBeenCalledWith("sessions.repoint", expect.anything());
  });

  it("restores, materialises and retries only the exact absent generation", async () => {
    let firstDelete = true;
    let runtimePresent = false;
    let indexed = false;
    let trashMoveCount = 0;
    const item = trashItem();
    const materialise = vi.fn(async (context: EmptyGenerationMaterialisationContext) => {
      expect(context).toMatchObject({
        rootKey: ROOT_KEY,
        projectId: PROJECT_ID,
        agentId: AGENT_ID,
        sessionId: SESSION_ID,
      });
      expect(context.items).toHaveLength(1);
      expect(Object.isFrozen(context)).toBe(true);
      expect(Object.isFrozen(context.items)).toBe(true);
      expect(Object.isFrozen(context.items[0])).toBe(true);
      expect(Object.isFrozen(context.items[0]?.generationIds)).toBe(true);
      expect(context.items[0]).toEqual({
        key: ROOT_KEY,
        parentKey: null,
        parentRelation: null,
        sessionId: SESSION_ID,
        generationIds: [SESSION_ID],
        agentId: AGENT_ID,
        projectId: PROJECT_ID,
      });
      expect(runtimePresent).toBe(true);
      expect(indexed).toBe(true);
    });
    const client = clientFrom(async (method, params) => {
      if (firstDelete) {
        firstDelete = false;
        throw new Error(EMPTY_GENERATION_REFUSAL);
      }
      if (method === "trash.subtree") return { items: [item] };
      if (method === "chat.abort") return { aborted: false };
      if (method === "chat.activity") {
        return {
          activeRunId: null,
          queuedRunPending: false,
          acceptPending: false,
          status: "idle",
        };
      }
      if (method === "session_group.get") {
        return runtimePresent
          ? {
              rootKey: ROOT_KEY,
              activeKey: ROOT_KEY,
              members: [
                {
                  key: ROOT_KEY,
                  sessionId: SESSION_ID,
                  agentId: AGENT_ID,
                  childKeys: [],
                },
              ],
            }
          : {
              rootKey: ROOT_KEY,
              activeKey: ROOT_KEY,
              members: [{ key: ROOT_KEY, childKeys: [] }],
            };
      }
      if (method === "session_index.get") {
        return indexed
          ? {
              session: {
                sessionKey: ROOT_KEY,
                sessionId: SESSION_ID,
                agentId: AGENT_ID,
                projectId: PROJECT_ID,
              },
            }
          : { session: null };
      }
      if (method === "sessions.repoint") {
        expect(params).toEqual({
          key: ROOT_KEY,
          sessionId: SESSION_ID,
          create: true,
          restoreDeletedArchive: true,
        });
        runtimePresent = true;
        return {
          ok: true,
          key: ROOT_KEY,
          sessionId: SESSION_ID,
          created: true,
          linksVerified: true,
        };
      }
      if (method === "trash.restore") {
        indexed = true;
        return { ok: true, restored: true, sessionKeys: [ROOT_KEY] };
      }
      if (method === "trash.move") {
        trashMoveCount += 1;
        return trashMoveCount === 1
          ? { moved: true, alreadyAbsent: false, items: [item] }
          : {
              moved: false,
              alreadyAbsent: true,
              alreadyAbsentKeys: [ROOT_KEY],
              alreadyAbsentItems: [item],
            };
      }
      if (method === "sessions.delete") {
        runtimePresent = false;
        indexed = false;
        return {
          storeVerified: true,
          purgeVerified: true,
          linksVerified: true,
          purgeOutcome: "deleted",
        };
      }
      if (method === "trash.purge") {
        return { purged: true, sessionKeys: [ROOT_KEY] };
      }
      throw new Error(`Unexpected request: ${method}`);
    });

    const result = await permanentlyDeleteTestChatsWithEmptyGenerationRecovery(client, [ROOT_KEY], {
      projectId: PROJECT_ID,
      materialiseWithDeterministicFake: materialise,
    });

    expect(result).toEqual({ recoveredRootKeys: [ROOT_KEY] });
    expect(materialise).toHaveBeenCalledTimes(1);
    expect(runtimePresent).toBe(false);
    expect(indexed).toBe(false);
  });

  it("compensates a partial parent-first repoint without leaving mock state", async () => {
    const childKey = "agent:child:partial-repoint-child";
    const childSessionId = "partial-repoint-child-session";
    const rootItem = trashItem();
    const childItem = trashItem({
      key: childKey,
      sessionKey: childKey,
      parentKey: ROOT_KEY,
      parentRelation: "spawnedBy",
      sessionId: childSessionId,
      generationIds: [childSessionId],
      agentId: "child",
    });
    const runtimeKeys = new Set<string>();
    const catalogueKeys = new Set<string>();
    const repointOrder: string[] = [];
    let trashPresent = true;
    let firstDelete = true;
    const materialise = vi.fn();
    const client = clientFrom(async (method, params) => {
      if (firstDelete) {
        firstDelete = false;
        throw new Error(EMPTY_GENERATION_REFUSAL);
      }
      if (method === "trash.subtree") return { items: [childItem, rootItem] };
      if (method === "chat.abort") return { aborted: false };
      if (method === "chat.activity") {
        return {
          activeRunId: null,
          queuedRunPending: false,
          acceptPending: false,
          status: "idle",
        };
      }
      if (method === "session_group.get") {
        return runtimeKeys.size > 0
          ? {
              activeKey: ROOT_KEY,
              members: [
                {
                  key: ROOT_KEY,
                  sessionId: SESSION_ID,
                  agentId: AGENT_ID,
                  parentKey: null,
                  parentRelation: null,
                  childKeys: [childKey],
                },
                {
                  key: childKey,
                  sessionId: childSessionId,
                  agentId: "child",
                  parentKey: ROOT_KEY,
                  parentRelation: "spawnedBy",
                  childKeys: [],
                },
              ],
            }
          : { activeKey: ROOT_KEY, members: [{ key: ROOT_KEY }] };
      }
      if (method === "session_index.get") {
        return { session: catalogueKeys.has(String(params?.sessionKey)) ? {} : null };
      }
      if (method === "sessions.repoint") {
        const key = String(params?.key);
        repointOrder.push(key);
        runtimeKeys.add(key);
        if (key === childKey) {
          return { ok: false, key, sessionId: childSessionId, created: true, linksVerified: false };
        }
        return {
          ok: true,
          key,
          sessionId: SESSION_ID,
          created: true,
          linksVerified: true,
        };
      }
      if (method === "trash.move") {
        return {
          moved: false,
          alreadyAbsent: true,
          alreadyAbsentKeys: [ROOT_KEY, childKey],
          alreadyAbsentItems: [rootItem, childItem],
        };
      }
      if (method === "sessions.delete") {
        expect(params?.internalDeleteKind).toBe("stale_absent");
        runtimeKeys.delete(String(params?.key));
        catalogueKeys.delete(String(params?.key));
        return {
          storeVerified: true,
          purgeVerified: true,
          linksVerified: true,
          purgeOutcome: "already_absent",
        };
      }
      if (method === "trash.cleanupAbsent") {
        trashPresent = false;
        return { cleaned: true, sessionKeys: [ROOT_KEY, childKey] };
      }
      throw new Error(`Unexpected request: ${method}`);
    });

    let failure: unknown;
    try {
      await permanentlyDeleteTestChatsWithEmptyGenerationRecovery(client, [ROOT_KEY], {
        projectId: PROJECT_ID,
        materialiseWithDeterministicFake: materialise,
      });
    } catch (error) {
      failure = error;
    }

    const detail = JSON.stringify(serialiseError(failure));
    expect(detail).toContain(EMPTY_GENERATION_REFUSAL);
    expect(detail).toContain(`Trash recovery repoint was not verified: ${childKey}`);
    expect(repointOrder).toEqual([ROOT_KEY, childKey]);
    expect(materialise).not.toHaveBeenCalled();
    expect(runtimeKeys.size).toBe(0);
    expect(catalogueKeys.size).toBe(0);
    expect(trashPresent).toBe(false);
    expect(client.request).toHaveBeenCalledWith(
      "trash.cleanupAbsent",
      expect.objectContaining({ key: ROOT_KEY }),
    );
  });

  it("compensates a callback failure without leaving mock state", async () => {
    let firstDelete = true;
    let runtimePresent = false;
    let indexed = false;
    let trashPresent = true;
    const item = trashItem();
    const client = clientFrom(async (method) => {
      if (firstDelete) {
        firstDelete = false;
        throw new Error(EMPTY_GENERATION_REFUSAL);
      }
      if (method === "trash.subtree") return { items: [item] };
      if (method === "chat.abort") return { aborted: false };
      if (method === "chat.activity") {
        return {
          activeRunId: null,
          queuedRunPending: false,
          acceptPending: false,
          status: "idle",
        };
      }
      if (method === "session_group.get") {
        return runtimePresent
          ? {
              activeKey: ROOT_KEY,
              members: [
                {
                  key: ROOT_KEY,
                  sessionId: SESSION_ID,
                  agentId: AGENT_ID,
                  parentKey: null,
                  parentRelation: null,
                  childKeys: [],
                },
              ],
            }
          : { activeKey: ROOT_KEY, members: [{ key: ROOT_KEY }] };
      }
      if (method === "session_index.get") {
        return indexed
          ? {
              session: {
                sessionKey: ROOT_KEY,
                sessionId: SESSION_ID,
                agentId: AGENT_ID,
                projectId: PROJECT_ID,
              },
            }
          : { session: null };
      }
      if (method === "sessions.repoint") {
        runtimePresent = true;
        return {
          ok: true,
          key: ROOT_KEY,
          sessionId: SESSION_ID,
          created: true,
          linksVerified: true,
        };
      }
      if (method === "trash.restore") {
        indexed = true;
        trashPresent = false;
        return { ok: true, restored: true, sessionKeys: [ROOT_KEY] };
      }
      if (method === "trash.move") {
        if (!trashPresent) {
          trashPresent = true;
          return { moved: true, alreadyAbsent: false, items: [item] };
        }
        return {
          moved: false,
          alreadyAbsent: true,
          alreadyAbsentKeys: [ROOT_KEY],
          alreadyAbsentItems: [item],
        };
      }
      if (method === "sessions.delete") {
        runtimePresent = false;
        indexed = false;
        return {
          storeVerified: true,
          purgeVerified: true,
          linksVerified: true,
          purgeOutcome: "deleted",
        };
      }
      if (method === "trash.purge") {
        trashPresent = false;
        return { purged: true, sessionKeys: [ROOT_KEY] };
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const materialise = vi.fn(async () => {
      throw new Error("Deterministic fake materialisation failed.");
    });

    let failure: unknown;
    try {
      await permanentlyDeleteTestChatsWithEmptyGenerationRecovery(client, [ROOT_KEY], {
        projectId: PROJECT_ID,
        materialiseWithDeterministicFake: materialise,
      });
    } catch (error) {
      failure = error;
    }

    const detail = JSON.stringify(serialiseError(failure));
    expect(detail).toContain(EMPTY_GENERATION_REFUSAL);
    expect(detail).toContain("Deterministic fake materialisation failed.");
    expect(runtimePresent).toBe(false);
    expect(indexed).toBe(false);
    expect(trashPresent).toBe(false);
    expect(client.request).toHaveBeenCalledWith(
      "trash.purge",
      expect.objectContaining({ key: ROOT_KEY }),
    );
  });

  it("preserves the original refusal and canonical retry failure", async () => {
    let abortCount = 0;
    let runtimePresent = false;
    let indexed = false;
    const client = clientFrom(async (method) => {
      if (method === "chat.abort") {
        abortCount += 1;
        if (abortCount === 1) throw new Error(EMPTY_GENERATION_REFUSAL);
        if (abortCount === 2) throw new Error("Canonical cleanup retry failed.");
        throw new Error("Canonical compensation failed.");
      }
      if (method === "trash.subtree") return { items: [trashItem()] };
      if (method === "session_group.get") {
        return runtimePresent
          ? {
              activeKey: ROOT_KEY,
              members: [{ key: ROOT_KEY, sessionId: SESSION_ID, agentId: AGENT_ID }],
            }
          : { activeKey: ROOT_KEY, members: [{ key: ROOT_KEY }] };
      }
      if (method === "session_index.get") {
        return indexed
          ? {
              session: {
                sessionKey: ROOT_KEY,
                sessionId: SESSION_ID,
                agentId: AGENT_ID,
                projectId: PROJECT_ID,
              },
            }
          : { session: null };
      }
      if (method === "sessions.repoint") {
        runtimePresent = true;
        return {
          ok: true,
          key: ROOT_KEY,
          sessionId: SESSION_ID,
          created: true,
          linksVerified: true,
        };
      }
      if (method === "trash.restore") {
        indexed = true;
        return { ok: true, restored: true, sessionKeys: [ROOT_KEY] };
      }
      throw new Error(`Unexpected request: ${method}`);
    });

    let failure: unknown;
    try {
      await permanentlyDeleteTestChatsWithEmptyGenerationRecovery(client, [ROOT_KEY], {
        projectId: PROJECT_ID,
        materialiseWithDeterministicFake: vi.fn(),
      });
    } catch (error) {
      failure = error;
    }

    const detail = JSON.stringify(serialiseError(failure));
    expect(detail).toContain(EMPTY_GENERATION_REFUSAL);
    expect(detail).toContain("Canonical cleanup retry failed.");
    expect(detail).toContain("Canonical compensation failed.");
    expect(abortCount).toBe(3);
  });
});

function serialiseError(error: unknown): unknown {
  if (error instanceof AggregateError) {
    return {
      message: error.message,
      errors: error.errors.map((nested) => serialiseError(nested)),
    };
  }
  return error instanceof Error ? error.message : String(error);
}
