import { beforeEach, describe, expect, it, vi } from "vitest";

// The other half of N6: whatever `changeSessionProject` answers, the RPC caller
// must be told. A contended write that outlives its budget raises `SQLITE_BUSY`
// where the connection's blocking pragma used to sit and spin, and that
// refusal has to arrive as an error response -- never `ok: true`, never
// silence.

const mocks = vi.hoisted(() => ({
  assignInitialSessionProject: vi.fn(),
  changeSessionProject: vi.fn(),
  changeSessionProjects: vi.fn(),
}));

vi.mock("../../sessions/session-project-change.js", () => ({
  assignInitialSessionProject: mocks.assignInitialSessionProject,
  changeSessionProject: mocks.changeSessionProject,
  changeSessionProjects: mocks.changeSessionProjects,
}));

const { sessionIndexHandlers } = await import("./session-index.js");

type Response = { ok: boolean; payload: unknown };

async function call(method: string, params: Record<string, unknown>): Promise<Response> {
  let response: Response | undefined;
  const handler = (sessionIndexHandlers as Record<string, (request: unknown) => Promise<void>>)[method];
  await handler({
    params,
    respond: (ok: boolean, payload: unknown) => {
      response = { ok, payload };
    },
  } as never);
  if (!response) {
    throw new Error(`${method} answered nothing`);
  }
  return response;
}

describe("session_index.setProject when the write is refused", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("answers with the error rather than a silent success", async () => {
    mocks.changeSessionProject.mockRejectedValue(Object.assign(new Error("database is locked"), { errcode: 5 }));

    const response = await call("session_index.setProject", {
      sessionKey: "agent:main:contended",
      projectId: "p1",
    });

    expect(response.ok).toBe(false);
    expect(response.payload).toMatchObject({
      error: "database is locked",
      message: "database is locked",
    });
  });

  it("answers the batch verb the same way", async () => {
    mocks.changeSessionProjects.mockRejectedValue(Object.assign(new Error("database is locked"), { errcode: 5 }));

    const response = await call("session_index.setProjects", {
      sessionKeys: ["agent:main:contended"],
      projectId: "p1",
    });

    expect(response.ok).toBe(false);
    expect(response.payload).toMatchObject({ error: "database is locked" });
  });

  it("still answers ok when the write lands", async () => {
    mocks.changeSessionProject.mockResolvedValue({ sessionKey: "agent:main:contended", changed: true });

    const response = await call("session_index.setProject", {
      sessionKey: "agent:main:contended",
      projectId: "p1",
    });

    expect(response).toEqual({ ok: true, payload: { ok: true } });
  });
});

// The initial stamp is the same easy.db connection and the same lock, and it is
// now asynchronous too. A handler that stopped awaiting it would answer `ok`
// with a promise for an assignment, which is why the refusal case is pinned
// here rather than trusted to the type-check.
describe("session_index.assignInitial when the write is refused", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("answers with the error rather than a silent success", async () => {
    mocks.assignInitialSessionProject.mockRejectedValue(Object.assign(new Error("database is locked"), { errcode: 5 }));

    const response = await call("session_index.assignInitial", {
      sessionKey: "agent:main:contended",
      projectId: "p1",
    });

    expect(response.ok).toBe(false);
    expect(response.payload).toMatchObject({ error: "database is locked", message: "database is locked" });
  });

  it("answers with the resolved assignment when the write lands", async () => {
    mocks.assignInitialSessionProject.mockResolvedValue({
      sessionKey: "agent:main:contended",
      projectId: "p1",
      previousProjectId: "p0",
      changed: true,
    });

    const response = await call("session_index.assignInitial", {
      sessionKey: "agent:main:contended",
      projectId: "p1",
    });

    expect(response.ok).toBe(true);
    // The assignment itself, not a promise for one.
    expect(response.payload).toEqual({
      ok: true,
      assignment: { sessionKey: "agent:main:contended", projectId: "p1", previousProjectId: "p0", changed: true },
    });
  });
});
