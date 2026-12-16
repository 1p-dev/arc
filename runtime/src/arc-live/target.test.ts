import { describe, expect, it } from "vitest";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../gateway/protocol/client-info.js";
import { createArcLiveHandlers } from "./rpc.js";
import { backendTool, call, dashboard, liveDeps } from "./rpc.test-helpers.js";
import { ARC_TARGET_METHOD, arcTargetOf } from "./target.js";

/**
 * `arc.target` (D-1127): which arc Live arc opens on for the selected project, decided by the runtime from the config.
 * A pretend project answers its own newest lead chat; any other answers nothing, and the page does as before.
 */

const PRETEND = "8d8dba04-3d86-4c85-82cd-c29f776b8f51";
const REAL = "00000000-0000-4000-8000-000000000002";
const PRETEND_CHAT = "agent:main:aa:a8a053d2";
const NEWEST_REAL_ARC = "agent:main:aa:real-arc-root";

async function handlers(
  options: { pretend?: string[]; newestChats?: Record<string, string>; newestArc?: string; notSetUp?: boolean } = {},
) {
  const { deps } = await liveDeps([], {
    pretend: [PRETEND],
    newestChats: { [PRETEND]: PRETEND_CHAT, [REAL]: "agent:main:aa:real" },
    newestArc: NEWEST_REAL_ARC,
    ...options,
  });
  return createArcLiveHandlers(() => deps);
}

describe("which arc a project opens on", () => {
  it("is the pretend project's own newest lead chat, marked pretend", async () => {
    const answer = await call(await handlers(), ARC_TARGET_METHOD, { projectId: PRETEND });
    expect(answer).toMatchObject({ ok: true, payload: { ok: true, pretend: true, chat: PRETEND_CHAT } });
  });

  it("is pretend with no chat when the pretend project has none", async () => {
    const answer = await call(await handlers({ newestChats: {} }), ARC_TARGET_METHOD, { projectId: PRETEND });
    expect(answer.payload).toEqual({ ok: true, pretend: true, chat: null, notSetUp: false });
  });

  it("is the newest arc that is not a pretend one for a project that is not pretend, whatever chats it has", async () => {
    const answer = await call(await handlers(), ARC_TARGET_METHOD, { projectId: REAL });
    expect(answer.payload).toEqual({ ok: true, pretend: false, chat: NEWEST_REAL_ARC, notSetUp: false });
  });

  it("is that arc when no project is pretend, and none when no arc has written", async () => {
    const answer = await call(await handlers({ pretend: [] }), ARC_TARGET_METHOD, { projectId: PRETEND });
    expect(answer.payload).toEqual({ ok: true, pretend: false, chat: NEWEST_REAL_ARC, notSetUp: false });
    const none = await call(await handlers({ pretend: [], newestArc: undefined }), ARC_TARGET_METHOD, {
      projectId: REAL,
    });
    expect(none.payload).toEqual({ ok: true, pretend: false, chat: null, notSetUp: false });
  });

  it("reads the project's id trimmed, and by its whole value", async () => {
    expect((await call(await handlers(), ARC_TARGET_METHOD, { projectId: `  ${PRETEND} ` })).payload).toMatchObject({
      pretend: true,
    });
    expect((await call(await handlers(), ARC_TARGET_METHOD, { projectId: PRETEND.slice(0, 8) })).payload).toMatchObject(
      { pretend: false },
    );
  });
});

describe("who `arc.target` answers", () => {
  it("answers the operator's own page, and refuses an agent's tool, an app's connection and a call with no client", async () => {
    const h = await handlers();
    expect((await call(h, ARC_TARGET_METHOD, { projectId: PRETEND }, dashboard)).ok).toBe(true);
    for (const client of [
      backendTool,
      {
        connect: {
          client: {
            id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
            version: "4.0.40",
            platform: "test",
            mode: GATEWAY_CLIENT_MODES.BACKEND,
          },
        },
        internal: { app: { source: "arc", name: "arc-live", scopeProjectId: PRETEND, credential: "appcred_x" } },
      },
      null,
    ]) {
      const answer = await call(h, ARC_TARGET_METHOD, { projectId: PRETEND }, client);
      expect(answer.ok).toBe(false);
      expect(answer.error.message).toContain("only the operator's own connection");
    }
  });
});

describe("a request that names no project, or something that is not one", () => {
  it("is refused as a bad request, and answers nothing about any project", async () => {
    const h = await handlers();
    for (const params of [
      {},
      { projectId: "" },
      { projectId: "   " },
      { projectId: 7 },
      { projectId: ["a"] },
      { projectId: "x".repeat(101) },
      { projectId: PRETEND, extra: 1 },
    ]) {
      const answer = await call(h, ARC_TARGET_METHOD, params);
      expect(answer.ok, JSON.stringify(params)).toBe(false);
    }
  });

  it("is answered unavailable when the config cannot be read, never as not pretend", async () => {
    const { deps } = await liveDeps();
    const h = createArcLiveHandlers(() => ({
      ...deps,
      isPretendProject: () => {
        throw new Error("the config is unreadable");
      },
    }));
    const answer = await call(h, ARC_TARGET_METHOD, { projectId: PRETEND });
    expect(answer.ok).toBe(false);
    expect(answer.payload).toBeUndefined();
  });
});

describe("the decision itself", () => {
  it("asks the project's newest chat only for a pretend project, and the newest arc only for any other", () => {
    const asked: string[] = [];
    const deps = {
      isPretendProject: (id: string) => id === PRETEND,
      newestChatOf: (id: string) => (asked.push(id), "k"),
      newestArcChat: () => "arc-root",
      pretendSettingNotSetUp: () => false,
    };
    expect(arcTargetOf(REAL, deps)).toEqual({ pretend: false, chat: "arc-root", notSetUp: false });
    expect(asked).toEqual([]);
    expect(arcTargetOf(PRETEND, deps)).toEqual({ pretend: true, chat: "k", notSetUp: false });
  });
});

describe("a pretend setting that was dropped at boot", () => {
  it("is said, so a bare Live arc opens nothing by itself and never the real arc from a test project", async () => {
    const answer = await call(await handlers({ pretend: [], notSetUp: true }), ARC_TARGET_METHOD, {
      projectId: PRETEND,
    });
    expect(answer.payload).toEqual({ ok: true, pretend: false, chat: null, notSetUp: true });
  });

  it("is not said for a project the config names, or when the setting is there", async () => {
    expect((await call(await handlers(), ARC_TARGET_METHOD, { projectId: PRETEND })).payload).toMatchObject({
      pretend: true,
      notSetUp: false,
    });
    expect((await call(await handlers(), ARC_TARGET_METHOD, { projectId: REAL })).payload).toMatchObject({
      pretend: false,
      notSetUp: false,
    });
  });
});
