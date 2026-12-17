import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createArcLiveHandlers } from "../rpc.js";
import { call, dashboard, KEYS, liveDeps } from "../rpc.test-helpers.js";
import { ARC_RECORDS_LIST_METHOD } from "./handler.js";
import { __testing as listTesting } from "./list.js";
import { appClient, fakeSources, makeCheckout, PROJECT, tempDir } from "./records.test-helpers.js";
import type { RecordsSources } from "./sources.js";

/**
 * What a caller learns about chats it may not read, and what the handler
 * writes to the log when a read fails. A log can reach people the caller
 * cannot, so it never holds a host path or a line of a file.
 */

const logged = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const real = actual.createSubsystemLogger(subsystem);
      return subsystem === "arc-records" ? { ...real, warn: logged.warn } : real;
    },
  };
});

const RECORDS = ARC_RECORDS_LIST_METHOD;
const UNKNOWN_CHAT = "agent:main:nobody";

let workspace: string;

async function handlersWith(sources: RecordsSources) {
  const { deps } = await liveDeps();
  return createArcLiveHandlers(() => ({ ...deps, records: async () => sources }));
}

beforeEach(() => {
  logged.warn.mockClear();
  listTesting.clearCache();
  workspace = tempDir("arc-records-handler-");
  makeCheckout(path.join(workspace, "arc", "arc-repos", "example-plan-repo"));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("a project's app cannot tell which chats exist in other projects", () => {
  it("answers the same for another project's chat as for a chat that does not exist, reading nothing", async () => {
    const sources = fakeSources({ workspaces: { [PROJECT]: [workspace] } });
    const handlers = await handlersWith(sources);
    const app = appClient({ source: "project", projectId: "proj-b" });
    const otherProjects = await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "task" }, app);
    const noSuchChat = await call(handlers, RECORDS, { sessionKey: UNKNOWN_CHAT, kind: "task" }, app);
    expect(otherProjects.ok).toBe(false);
    expect(noSuchChat).toEqual(otherProjects);
    expect(sources.reads).toEqual([]);
  });

  it("answers an app of the default project the same for an unknown chat as for another project's", async () => {
    // An unknown chat is in the default project in the stores, so a project's app that IS the default project must
    // not be told "unknown" for it while another project's chat is refused.
    const sources = fakeSources({ projectOf: { [KEYS.main]: "proj-b" }, workspaces: { [PROJECT]: [workspace] } });
    const handlers = await handlersWith(sources);
    const app = appClient({ source: "project", projectId: PROJECT });
    const otherProjects = await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "task" }, app);
    const noSuchChat = await call(handlers, RECORDS, { sessionKey: UNKNOWN_CHAT, kind: "task" }, app);
    expect(otherProjects.ok).toBe(false);
    expect(noSuchChat).toEqual(otherProjects);
  });

  it.each([
    ["the operator's own page", dashboard],
    ["the installation's own app", appClient({ source: "arc" })],
  ])("still says unknown_session for a chat that does not exist to %s", async (_who, client) => {
    const handlers = await handlersWith(fakeSources({ workspaces: { [PROJECT]: [workspace] } }));
    const answer = await call(handlers, RECORDS, { sessionKey: UNKNOWN_CHAT, kind: "task" }, client);
    expect(answer.payload).toMatchObject({ ok: false, code: "unknown_session" });
  });
});

describe("a failed read logs the error's class and code, never its message", () => {
  it("logs neither the host path nor the file text an error message holds", async () => {
    const failing: RecordsSources = {
      ...fakeSources(),
      workspacesOf: async () => {
        throw new Error("cannot read /srv/workspaces/acme/launch-plan.md: the secret launch date is 1 May");
      },
    };
    const answer = await call(await handlersWith(failing), RECORDS, { sessionKey: KEYS.main, kind: "task" });
    expect(answer.ok).toBe(false);
    expect(logged.warn).toHaveBeenCalledTimes(1);
    const line = JSON.stringify(logged.warn.mock.calls);
    expect(line).toContain("arc-records-read-failed");
    expect(line).not.toContain("/srv/workspaces");
    expect(line).not.toContain("launch");
    expect(line).not.toContain("secret");
  });

  it("logs a system error's code", async () => {
    const failing: RecordsSources = {
      ...fakeSources(),
      workspacesOf: async () => {
        throw Object.assign(new Error("EACCES: permission denied, open '/srv/x'"), { code: "EACCES" });
      },
    };
    await call(await handlersWith(failing), RECORDS, { sessionKey: KEYS.main, kind: "task" });
    expect(logged.warn.mock.calls[0]?.[1]).toMatchObject({ evt: "arc-records-read-failed", code: "EACCES" });
    expect(JSON.stringify(logged.warn.mock.calls)).not.toContain("/srv/x");
  });
});

describe("a chat's existence is one point read and its project one lookup", () => {
  it("never reads a team tree to tell whether a chat exists: only a known chat's tree, after it is answered as known", async () => {
    const { deps, asked } = await liveDeps();
    const sources = fakeSources({ workspaces: { [PROJECT]: [workspace] } });
    const handlers = createArcLiveHandlers(() => ({ ...deps, records: async () => sources }));
    await call(handlers, RECORDS, { sessionKey: UNKNOWN_CHAT, kind: "task" });
    expect(asked).toEqual([]);
    // One division asked for needs no order across divisions.
    await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "task", division: "arc-ui-abcdef012345" });
    expect(asked).toEqual([]);
    // The order of the asking arc's own divisions first (A-1125-60) reads the tree, for a chat already known and
    // allowed: whether it exists is told by the answer itself by then.
    await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "task" });
    expect(asked).toEqual([{ sessionKey: KEYS.main, limit: 1000 }]);
  });

  it("looks the chat's project up once for a call", async () => {
    const projectOf = vi.fn(() => PROJECT);
    const sources = { ...fakeSources({ workspaces: { [PROJECT]: [workspace] } }), projectOf };
    const answer = await call(await handlersWith(sources), RECORDS, { sessionKey: KEYS.main, kind: "task" });
    expect(answer.ok).toBe(true);
    expect(projectOf).toHaveBeenCalledTimes(1);
  });
});

// 5d06abdb's look at #327: the order of the asking arc's own divisions first reads the team tree, and a tree that
// cannot be read must leave the plain newest-first order, never fail the records.
describe("a team tree that cannot be read", () => {
  it("answers the records newest first, every division alike, and logs only the error's class", async () => {
    const { deps } = await liveDeps();
    const sources = fakeSources({ workspaces: { [PROJECT]: [workspace] } });
    const handlers = createArcLiveHandlers(() => ({
      ...deps,
      readTree: () => {
        throw new Error("sessions.db busy at /srv/state/sessions.db");
      },
      records: async () => sources,
    }));
    const answer = await call(handlers, RECORDS, { sessionKey: KEYS.main, kind: "task" });
    expect(answer.ok).toBe(true);
    expect(answer.payload).toMatchObject({ ok: true, total: 2, truncated: false });
    expect((answer.payload.items as Array<{ id: string }>).map((item) => item.id)).toEqual([
      "T-38349ddb27c2",
      "T-0123456789ab",
    ]);
    expect(logged.warn).toHaveBeenCalledTimes(1);
    expect(logged.warn.mock.calls[0]?.[1]).toMatchObject({ evt: "arc-records-tree-unread", errorClass: "Error" });
    expect(JSON.stringify(logged.warn.mock.calls)).not.toContain("/srv/state");
  });
});
