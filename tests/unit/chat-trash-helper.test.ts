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
const CATALOGUE_GENERATION_ID = "01234567-89ab-4cde-8f01-23456789abcd";
const OTHER_CATALOGUE_GENERATION_ID = "fedcba98-7654-4abc-8def-0123456789ab";
const EMPTY_CATALOGUE_GENERATION_REFUSAL =
  `The current chat catalogue generation changed from ${CATALOGUE_GENERATION_ID} ` +
  "to ; permanent deletion was refused.";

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

function catalogueEmptyTrashItem(overrides: Record<string, unknown> = {}) {
  return trashItem({
    sessionId: CATALOGUE_GENERATION_ID,
    generationIds: [CATALOGUE_GENERATION_ID],
    ...overrides,
  });
}

function catalogueEmptyRuntimeGroup(
  memberOverrides: Record<string, unknown> = {},
  groupOverrides: Record<string, unknown> = {},
) {
  return {
    rootKey: ROOT_KEY,
    activeKey: ROOT_KEY,
    members: [
      {
        key: ROOT_KEY,
        sessionId: CATALOGUE_GENERATION_ID,
        agentId: AGENT_ID,
        childKeys: [],
        ...memberOverrides,
      },
    ],
    ...groupOverrides,
  };
}

function blankCatalogueSession(overrides: Record<string, unknown> = {}) {
  return {
    sessionKey: ROOT_KEY,
    sessionId: "",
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
    {
      name: "prefixed empty catalogue generation refusal",
      error: new Error(`prefix: ${EMPTY_CATALOGUE_GENERATION_REFUSAL}`),
    },
    {
      name: "suffixed empty catalogue generation refusal",
      error: new Error(`${EMPTY_CATALOGUE_GENERATION_REFUSAL}: suffix`),
    },
    {
      name: "newline-suffixed empty catalogue generation refusal",
      error: new Error(`${EMPTY_CATALOGUE_GENERATION_REFUSAL}\n`),
    },
    {
      name: "non-empty current catalogue generation",
      error: new Error(
        `The current chat catalogue generation changed from ${CATALOGUE_GENERATION_ID} ` +
          "to 89abcdef-0123-4567-89ab-cdef01234567; permanent deletion was refused.",
      ),
    },
    {
      name: "wrong catalogue subject",
      error: new Error(
        `The current session catalogue generation changed from ${CATALOGUE_GENERATION_ID} ` +
          "to ; permanent deletion was refused.",
      ),
    },
    {
      name: "malformed previous catalogue generation",
      error: new Error(
        "The current chat catalogue generation changed from not-a-uuid " +
          "to ; permanent deletion was refused.",
      ),
    },
    {
      name: "uppercase previous catalogue generation",
      error: new Error(
        `The current chat catalogue generation changed from ${CATALOGUE_GENERATION_ID.toUpperCase()} ` +
          "to ; permanent deletion was refused.",
      ),
    },
    {
      name: "non-v4 previous catalogue generation",
      error: new Error(
        "The current chat catalogue generation changed from 01234567-89ab-1cde-8f01-23456789abcd " +
          "to ; permanent deletion was refused.",
      ),
    },
    {
      name: "non-RFC-4122-variant previous catalogue generation",
      error: new Error(
        "The current chat catalogue generation changed from 01234567-89ab-4cde-7f01-23456789abcd " +
          "to ; permanent deletion was refused.",
      ),
    },
    {
      name: "nested exact empty catalogue generation refusal",
      error: new AggregateError([new Error(EMPTY_CATALOGUE_GENERATION_REFUSAL)], "nested refusal"),
    },
    {
      name: "aggregate with an exact empty catalogue generation message",
      error: new AggregateError([], EMPTY_CATALOGUE_GENERATION_REFUSAL),
    },
    {
      name: "non-Error exact empty catalogue generation message",
      error: EMPTY_CATALOGUE_GENERATION_REFUSAL,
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
      name: "multi-item Trash tree",
      items: [
        catalogueEmptyTrashItem(),
        trashItem({
          key: "agent:child:catalogue-empty-child",
          sessionKey: "agent:child:catalogue-empty-child",
          parentKey: ROOT_KEY,
          parentRelation: "spawnedBy",
          sessionId: OTHER_CATALOGUE_GENERATION_ID,
          generationIds: [OTHER_CATALOGUE_GENERATION_ID],
          agentId: "child",
        }),
      ],
      message: "not a single exact root",
    },
    {
      name: "frozen generation different from the refusal",
      items: [
        catalogueEmptyTrashItem({
          sessionId: OTHER_CATALOGUE_GENERATION_ID,
          generationIds: [OTHER_CATALOGUE_GENERATION_ID],
        }),
      ],
      message: "does not match the frozen generation",
    },
  ])("refuses a $name for catalogue-empty recovery", async ({ items, message }) => {
    let firstDelete = true;
    const materialise = vi.fn();
    const client = clientFrom(async (method) => {
      if (firstDelete) {
        firstDelete = false;
        throw new Error(EMPTY_CATALOGUE_GENERATION_REFUSAL);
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

    expect(JSON.stringify(serialiseError(failure))).toContain(message);
    expect(materialise).not.toHaveBeenCalled();
    expect(client.request).not.toHaveBeenCalledWith("sessions.repoint", expect.anything());
  });

  it.each([
    {
      name: "wrong group root",
      group: catalogueEmptyRuntimeGroup({}, { rootKey: "agent:other:root" }),
      message: "group is not the exact root",
    },
    {
      name: "extra runtime member",
      group: {
        ...catalogueEmptyRuntimeGroup(),
        members: [
          ...catalogueEmptyRuntimeGroup().members,
          {
            key: "agent:child:unexpected",
            sessionId: OTHER_CATALOGUE_GENERATION_ID,
            agentId: "child",
            childKeys: [],
          },
        ],
      },
      message: "group is not the exact root",
    },
    {
      name: "different runtime generation",
      group: catalogueEmptyRuntimeGroup({ sessionId: OTHER_CATALOGUE_GENERATION_ID }),
      message: "runtime identity does not match Trash",
    },
    {
      name: "different runtime agent",
      group: catalogueEmptyRuntimeGroup({ agentId: "other-agent" }),
      message: "runtime identity does not match Trash",
    },
    {
      name: "runtime parent",
      group: catalogueEmptyRuntimeGroup({
        parentKey: "agent:parent:unexpected",
        parentRelation: "spawnedBy",
      }),
      message: "runtime parent does not match Trash",
    },
    {
      name: "linked runtime child",
      group: catalogueEmptyRuntimeGroup({ childKeys: ["agent:child:unexpected"] }),
      message: "runtime root has linked children",
    },
  ])("refuses a $name for catalogue-empty recovery", async ({ group, message }) => {
    let firstDelete = true;
    const materialise = vi.fn();
    const client = clientFrom(async (method) => {
      if (firstDelete) {
        firstDelete = false;
        throw new Error(EMPTY_CATALOGUE_GENERATION_REFUSAL);
      }
      if (method === "trash.subtree") return { items: [catalogueEmptyTrashItem()] };
      if (method === "session_group.get") return group;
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

  it.each([
    {
      name: "missing catalogue row",
      session: null,
      message: "recovery row is missing",
    },
    {
      name: "already-bound matching catalogue generation",
      session: blankCatalogueSession({ sessionId: CATALOGUE_GENERATION_ID }),
      message: "not the exact blank identity",
    },
    {
      name: "different catalogue generation",
      session: blankCatalogueSession({ sessionId: OTHER_CATALOGUE_GENERATION_ID }),
      message: "not the exact blank identity",
    },
    {
      name: "whitespace catalogue generation",
      session: blankCatalogueSession({ sessionId: " " }),
      message: "not the exact blank identity",
    },
    {
      name: "different catalogue key",
      session: blankCatalogueSession({ sessionKey: "agent:other:key" }),
      message: "not the exact blank identity",
    },
    {
      name: "different catalogue agent",
      session: blankCatalogueSession({ agentId: "other-agent" }),
      message: "not the exact blank identity",
    },
    {
      name: "different catalogue project",
      session: blankCatalogueSession({ projectId: "other-project" }),
      message: "not the exact blank identity",
    },
  ])("refuses a $name for catalogue-empty recovery", async ({ session, message }) => {
    let firstDelete = true;
    const materialise = vi.fn();
    const client = clientFrom(async (method) => {
      if (firstDelete) {
        firstDelete = false;
        throw new Error(EMPTY_CATALOGUE_GENERATION_REFUSAL);
      }
      if (method === "trash.subtree") return { items: [catalogueEmptyTrashItem()] };
      if (method === "session_group.get") return catalogueEmptyRuntimeGroup();
      if (method === "session_index.get") return { session };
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

  it.each([
    {
      name: "newly-created runtime",
      response: {
        ok: true,
        key: ROOT_KEY,
        previousSessionId: CATALOGUE_GENERATION_ID,
        sessionId: CATALOGUE_GENERATION_ID,
        created: true,
        linksVerified: true,
      },
    },
    {
      name: "missing previous generation proof",
      response: {
        ok: true,
        key: ROOT_KEY,
        sessionId: CATALOGUE_GENERATION_ID,
        created: false,
        linksVerified: true,
      },
    },
    {
      name: "different previous generation",
      response: {
        ok: true,
        key: ROOT_KEY,
        previousSessionId: OTHER_CATALOGUE_GENERATION_ID,
        sessionId: CATALOGUE_GENERATION_ID,
        created: false,
        linksVerified: true,
      },
    },
    {
      name: "different response generation",
      response: {
        ok: true,
        key: ROOT_KEY,
        previousSessionId: CATALOGUE_GENERATION_ID,
        sessionId: OTHER_CATALOGUE_GENERATION_ID,
        created: false,
        linksVerified: true,
      },
    },
    {
      name: "different response key",
      response: {
        ok: true,
        key: "agent:other:key",
        previousSessionId: CATALOGUE_GENERATION_ID,
        sessionId: CATALOGUE_GENERATION_ID,
        created: false,
        linksVerified: true,
      },
    },
    {
      name: "unverified links",
      response: {
        ok: true,
        key: ROOT_KEY,
        previousSessionId: CATALOGUE_GENERATION_ID,
        sessionId: CATALOGUE_GENERATION_ID,
        created: false,
        linksVerified: false,
      },
    },
  ])("refuses a $name repoint for catalogue-empty recovery", async ({ response }) => {
    let abortCount = 0;
    const materialise = vi.fn();
    const client = clientFrom(async (method) => {
      if (method === "chat.abort") {
        abortCount += 1;
        if (abortCount === 1) throw new Error(EMPTY_CATALOGUE_GENERATION_REFUSAL);
        throw new Error("Catalogue-empty compensation stopped.");
      }
      if (method === "trash.subtree") return { items: [catalogueEmptyTrashItem()] };
      if (method === "session_group.get") return catalogueEmptyRuntimeGroup();
      if (method === "session_index.get") return { session: blankCatalogueSession() };
      if (method === "sessions.repoint") return response;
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
    expect(detail).toContain("catalogue-empty recovery repoint was not verified");
    expect(detail).toContain("Catalogue-empty compensation stopped.");
    expect(materialise).not.toHaveBeenCalled();
    expect(client.request).not.toHaveBeenCalledWith("trash.restore", expect.anything());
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

  it("rejects the catalogue-empty partial-current state for the lineage refusal", async () => {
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
          members: [
            {
              key: ROOT_KEY,
              sessionId: SESSION_ID,
              agentId: AGENT_ID,
              childKeys: [],
            },
          ],
        };
      }
      if (method === "session_index.get") {
        return {
          session: {
            sessionKey: ROOT_KEY,
            sessionId: "",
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

  it("repairs the exact catalogue-empty generation before canonical deletion", async () => {
    let firstDelete = true;
    let runtimePresent = true;
    let catalogueState: "blank" | "bound" | "absent" = "blank";
    let trashMoveCount = 0;
    const item = catalogueEmptyTrashItem();
    const materialise = vi.fn(async (context: EmptyGenerationMaterialisationContext) => {
      expect(context).toMatchObject({
        rootKey: ROOT_KEY,
        projectId: PROJECT_ID,
        agentId: AGENT_ID,
        sessionId: CATALOGUE_GENERATION_ID,
      });
      expect(context.items).toEqual([
        {
          key: ROOT_KEY,
          parentKey: null,
          parentRelation: null,
          sessionId: CATALOGUE_GENERATION_ID,
          generationIds: [CATALOGUE_GENERATION_ID],
          agentId: AGENT_ID,
          projectId: PROJECT_ID,
        },
      ]);
      expect(catalogueState).toBe("blank");
      catalogueState = "bound";
    });
    const client = clientFrom(async (method, params) => {
      if (firstDelete) {
        firstDelete = false;
        throw new Error(EMPTY_CATALOGUE_GENERATION_REFUSAL);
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
          ? catalogueEmptyRuntimeGroup()
          : {
              rootKey: ROOT_KEY,
              activeKey: ROOT_KEY,
              members: [{ key: ROOT_KEY, agentId: AGENT_ID, childKeys: [] }],
            };
      }
      if (method === "session_index.get") {
        if (catalogueState === "absent") return { session: null };
        if (catalogueState === "blank") return { session: blankCatalogueSession() };
        return {
          session: {
            sessionKey: ROOT_KEY,
            sessionId: CATALOGUE_GENERATION_ID,
            agentId: AGENT_ID,
            projectId: PROJECT_ID,
          },
        };
      }
      if (method === "sessions.repoint") {
        expect(params).toEqual({
          key: ROOT_KEY,
          sessionId: CATALOGUE_GENERATION_ID,
          create: true,
          restoreDeletedArchive: true,
        });
        return {
          ok: true,
          key: ROOT_KEY,
          previousSessionId: CATALOGUE_GENERATION_ID,
          sessionId: CATALOGUE_GENERATION_ID,
          created: false,
          linksVerified: true,
        };
      }
      if (method === "trash.restore") {
        expect(catalogueState).toBe("blank");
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
        catalogueState = "absent";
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
    expect(catalogueState).toBe("absent");
  });

  it("rejects a catalogue that remains blank after deterministic materialisation", async () => {
    let abortCount = 0;
    const materialise = vi.fn(async () => undefined);
    const client = clientFrom(async (method) => {
      if (method === "chat.abort") {
        abortCount += 1;
        if (abortCount === 1) throw new Error(EMPTY_CATALOGUE_GENERATION_REFUSAL);
        throw new Error("Catalogue-empty compensation failed.");
      }
      if (method === "trash.subtree") return { items: [catalogueEmptyTrashItem()] };
      if (method === "session_group.get") return catalogueEmptyRuntimeGroup();
      if (method === "session_index.get") return { session: blankCatalogueSession() };
      if (method === "sessions.repoint") {
        return {
          ok: true,
          key: ROOT_KEY,
          previousSessionId: CATALOGUE_GENERATION_ID,
          sessionId: CATALOGUE_GENERATION_ID,
          created: false,
          linksVerified: true,
        };
      }
      if (method === "trash.restore") {
        return { ok: true, restored: true, sessionKeys: [ROOT_KEY] };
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
    expect(detail).toContain(EMPTY_CATALOGUE_GENERATION_REFUSAL);
    expect(detail).toContain("restored catalogue identity does not match Trash");
    expect(detail).toContain("Catalogue-empty compensation failed.");
    expect(materialise).toHaveBeenCalledTimes(1);
    expect(abortCount).toBe(2);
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
