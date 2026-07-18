import { beforeEach, describe, expect, it, vi } from "vitest";

const gateway = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("../../plugin/src/gateway-loopback.js", () => ({
  withLoopbackGateway: async (run: (client: { request: typeof gateway.request }) => unknown) =>
    run({ request: gateway.request }),
}));

vi.mock("openclaw/plugin-sdk/config-runtime", () => ({
  SessionStore: {
    get: vi.fn(),
    list: vi.fn(() => []),
    mutate: vi.fn(),
  },
}));

import { createSessionsDeleteTool } from "../../plugin/src/tools/session-recovery.js";

describe("oc_sessions_delete Trash modes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("defaults to the reversible Trash mode", async () => {
    gateway.request.mockImplementation(async (method: string) => {
      if (method === "chat.abort") return { aborted: false };
      if (method === "session_group.get") {
        return {
          activeKey: "agent:main:aa:trash-me",
          members: [{ key: "agent:main:aa:trash-me", sessionId: "session-trash", childKeys: [] }],
        };
      }
      if (method === "trash.move") return { moved: true, items: [] };
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const result = await createSessionsDeleteTool().execute("trash", {
      key: "agent:main:aa:trash-me",
    });

    expect(result).toMatchObject({
      status: "ok",
      mode: "trash",
      trashed: true,
      permanentlyDeleted: false,
    });
    expect(gateway.request.mock.calls).toEqual([
      ["chat.abort", { sessionKey: "agent:main:aa:trash-me" }],
      ["session_group.get", { key: "agent:main:aa:trash-me" }],
      ["trash.move", {
        type: "chat",
        key: "agent:main:aa:trash-me",
        items: [expect.objectContaining({ key: "agent:main:aa:trash-me", sessionId: "session-trash" })],
      }],
    ]);
  });

  it("requires an explicit permanent mode before purging files and indexes", async () => {
    gateway.request.mockImplementation(async (method: string) => {
      if (method === "chat.abort") return { aborted: false };
      if (method === "session_group.get") {
        return {
          activeKey: "agent:main:aa:purge-me",
          members: [{ key: "agent:main:aa:purge-me", sessionId: "session-purge", childKeys: [] }],
        };
      }
      if (method === "trash.move") {
        return {
          moved: true,
          items: [{
            key: "agent:main:aa:purge-me",
            parentKey: null,
            parentRelation: null,
            sessionId: "session-purge",
          }],
        };
      }
      if (method === "sessions.delete") {
        return {
          key: "agent:main:aa:purge-me",
          deleted: true,
          purged: ["transcript"],
          storeVerified: true,
          purgeVerified: true,
          linksVerified: true,
        };
      }
      if (method === "trash.purge") return { purged: true };
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const result = await createSessionsDeleteTool().execute("purge", {
      key: "agent:main:aa:purge-me",
      mode: "permanent",
    });

    expect(result).toMatchObject({
      status: "ok",
      mode: "permanent",
      trashed: false,
      permanentlyDeleted: true,
    });
    expect(gateway.request.mock.calls).toEqual([
      ["chat.abort", { sessionKey: "agent:main:aa:purge-me" }],
      ["session_group.get", { key: "agent:main:aa:purge-me" }],
      ["trash.move", {
        type: "chat",
        key: "agent:main:aa:purge-me",
        items: [expect.objectContaining({ key: "agent:main:aa:purge-me", sessionId: "session-purge" })],
      }],
      ["sessions.delete", {
        key: "agent:main:aa:purge-me",
        purgeTranscript: true,
        sessionId: "session-purge",
      }],
      ["chat.abort", { sessionKey: "agent:main:aa:purge-me" }],
      ["session_group.get", { key: "agent:main:aa:purge-me" }],
      ["trash.move", {
        type: "chat",
        key: "agent:main:aa:purge-me",
        items: [expect.objectContaining({ key: "agent:main:aa:purge-me", sessionId: "session-purge" })],
      }],
      ["trash.purge", {
        type: "chat",
        key: "agent:main:aa:purge-me",
        verifiedSessionKeys: ["agent:main:aa:purge-me"],
      }],
    ]);
  });

  it("rejects unknown modes before making a gateway call", async () => {
    const result = await createSessionsDeleteTool().execute("invalid", {
      key: "agent:main:aa:keep-me",
      mode: "archive",
    });

    expect(result).toMatchObject({ status: "error", error: "invalid_argument" });
    expect(gateway.request).not.toHaveBeenCalled();
  });
});
