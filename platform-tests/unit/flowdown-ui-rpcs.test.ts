/**
 * The `flowdown.*` and `provider.test` runtime methods the operator UI calls.
 *
 * 207 lines and eleven methods with NO test naming `registerFlowdownUiRpcs`.
 * Chunk 17, lane 17B. Written against the plugin copy and repointed with it, so
 * a failure after the move is the move.
 *
 * Two of these are worth more than the rest. `provider.test` is a keyless proxy
 * the UI uses to avoid CORS, and its refusal of raw credentials is a security
 * boundary, not an ergonomic one. `flowdown.resolveFlow` returns the path the
 * visualiser then passes to openFlowdown, so the relative/absolute distinction
 * is load-bearing rather than cosmetic.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runs = vi.hoisted(() => ({
  get: vi.fn(),
  tree: vi.fn(),
  events: vi.fn(),
  list: vi.fn(),
  count: vi.fn(),
  stop: vi.fn(),
}));
const flows = vi.hoisted(() => ({ list: vi.fn() }));
const resolver = vi.hoisted(() => ({ resolve: vi.fn(), invalidate: vi.fn() }));
const workspaces = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("../../runtime/src/flowdown/store/runs.js", () => ({
  countRuns: runs.count,
  getRun: runs.get,
  getRunTree: runs.tree,
  listEvents: runs.events,
  listRuns: runs.list,
}));
vi.mock("../../runtime/src/flowdown/runtime/artifact-runner.js", () => ({
  stopArtifactRun: runs.stop,
}));
vi.mock("../../runtime/src/flowdown/list.js", () => ({ listFlows: flows.list }));
vi.mock("../../runtime/src/workspaces/manager.js", () => ({ workspaceGet: workspaces.get }));
vi.mock("../../runtime/src/flowdown/lib/resolver.js", () => ({
  resolveFlow: resolver.resolve,
  invalidateWorkspaceIndex: resolver.invalidate,
}));

const { registerFlowdownUiRpcs } = await import("../../runtime/src/flowdown/rpc.js");

type Answer = { ok: boolean; data: any };
type Handler = (ctx: { params?: any; respond: (ok: boolean, data: unknown) => void }) => unknown;

let methods: Map<string, Handler>;

/** Call one registered method and return what it responded, once. */
async function call(method: string, params?: Record<string, unknown>): Promise<Answer> {
  const handler = methods.get(method);
  if (!handler) throw new Error(`no handler registered for ${method}`);
  const answers: Answer[] = [];
  await handler({ params, respond: (ok, data) => answers.push({ ok, data }) });
  expect(answers, `${method} responded ${answers.length} times`).toHaveLength(1);
  return answers[0]!;
}

beforeEach(() => {
  methods = new Map();
  registerFlowdownUiRpcs({
    registerGatewayMethod: (name: string, handler: Handler) => methods.set(name, handler),
  } as any);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const stub of [...Object.values(runs), ...Object.values(flows), ...Object.values(resolver), ...Object.values(workspaces)]) {
    (stub as any).mockReset();
  }
});

describe("the surface registerFlowdownUiRpcs claims", () => {
  /**
   * The list is the assertion: these names are a wire contract with UI bundles
   * this runtime does not ship, so one disappearing is a broken operator screen
   * rather than a compile error.
   */
  it("registers exactly twelve methods", () => {
    expect([...methods.keys()].toSorted()).toEqual([
      "flowdown.cancelRun",
      "flowdown.deleteFlow",
      "flowdown.getRun",
      "flowdown.getRunEvents",
      "flowdown.getRunTree",
      "flowdown.invalidateFlowIndex",
      "flowdown.listFlows",
      "flowdown.listRuns",
      "flowdown.resolveFlow",
      "flowdown.respondToWait",
      "flowdown.startRun",
      "provider.test",
    ]);
  });
});

describe("flowdown.deleteFlow", () => {
  /**
   * Destructive, so strict about its arguments (#548): a key it does not know
   * is refused before anything is read, and nothing is listed or deleted. The
   * delete itself is covered in flowdown-delete.test.ts.
   */
  it("refuses a key it does not understand and deletes nothing", async () => {
    const { ok, data } = await call("flowdown.deleteFlow", { workspaceId: "w", flowName: "f", path: "flows/f" });
    expect(ok).toBe(false);
    expect(data.error).toBe("unknown_params");
    expect(data.message).toContain("path");
    expect(data.message).toContain("Nothing was deleted");
    expect(workspaces.get).not.toHaveBeenCalled();
    expect(flows.list).not.toHaveBeenCalled();
  });

  it("needs both a workspace and a flow name", async () => {
    expect((await call("flowdown.deleteFlow", { flowName: "f" })).data.error).toBe("missing_workspace_id");
    expect((await call("flowdown.deleteFlow", { workspaceId: "w", flowName: " " })).data.error).toBe("missing_flow_name");
    expect(workspaces.get).not.toHaveBeenCalled();
  });

  it("keeps a filesystem error's host path out of the answer", async () => {
    workspaces.get.mockResolvedValue({ id: "w", localPath: "/srv/secret/home/ws" });
    flows.list.mockRejectedValue(new Error("EACCES: permission denied, scandir '/srv/secret/home/ws/flows'"));
    const { ok, data } = await call("flowdown.deleteFlow", { workspaceId: "w", flowName: "f" });
    expect(ok).toBe(false);
    expect(data.error).toBe("delete_flow_failed");
    expect(data.message).toBe("The flow's folder could not be deleted.");
    expect(JSON.stringify(data)).not.toContain("/srv/secret");
  });

  it("answers a refusal with its code", async () => {
    workspaces.get.mockResolvedValue(null);
    const { ok, data } = await call("flowdown.deleteFlow", { workspaceId: "w", flowName: "f" });
    expect(ok).toBe(false);
    expect(data.error).toBe("workspace_not_found");
  });
});

describe("the two v1 interpreter stubs", () => {
  /**
   * Deliberately answered rather than removed: an older UI bundle calling a
   * missing method gets "unknown method", which reads as a broken runtime. It
   * gets a sentence naming v2 instead.
   */
  it("names the requested flow in the v1 refusal when one was given", async () => {
    const { ok, data } = await call("flowdown.startRun", { flowName: "handle-enquiry" });
    expect(ok).toBe(false);
    expect(data.error).toBe("flowdown_v1_disabled");
    expect(data.message).toContain("Requested flow: handle-enquiry.");
    expect(data.message).toContain("flow.runs.start");
  });

  it("omits the clause entirely when no flow was named", async () => {
    const { data } = await call("flowdown.startRun", {});
    expect(data.message).not.toContain("Requested flow");
    // Not "Requested flow: ." and not a double space where the clause was.
    expect(data.message).not.toMatch(/ {2}/);
  });

  it("refuses a v1 operator wait", async () => {
    const { ok, data } = await call("flowdown.respondToWait", { runId: "r1" });
    expect(ok).toBe(false);
    expect(data.error).toBe("flowdown_interpreter_removed");
  });
});

describe("reading runs", () => {
  it("answers not_found for a run id the store does not know", async () => {
    runs.get.mockReturnValue(undefined);
    expect(await call("flowdown.getRun", { runId: "missing" })).toEqual({
      ok: false,
      data: { error: "not_found" },
    });
  });

  it("returns the run under a `run` key", async () => {
    runs.get.mockReturnValue({ id: "r1", status: "running" });
    expect(await call("flowdown.getRun", { runId: "r1" })).toEqual({
      ok: true,
      data: { run: { id: "r1", status: "running" } },
    });
  });

  /**
   * A non-numeric limit is dropped rather than forwarded. The store would take
   * `"20"` and compare it to a number, and the UI sends query-string values.
   */
  it.each([
    ["a numeric limit", 20, 20],
    ["a string limit", "20", undefined],
    ["no limit", undefined, undefined],
  ])("forwards %s as %s", async (_label, limit, expected) => {
    runs.events.mockReturnValue([]);
    await call("flowdown.getRunEvents", { runId: "r1", limit });
    expect(runs.events).toHaveBeenCalledWith({ runId: "r1", limit: expected });
  });

  it("passes the run tree back whole, without a wrapper key", async () => {
    runs.tree.mockReturnValue({ root: "r1", children: [] });
    expect(await call("flowdown.getRunTree", { runId: "r1" })).toEqual({
      ok: true,
      data: { root: "r1", children: [] },
    });
  });

  /**
   * The invariant behind the pager: `total` is counted with the FILTER, never
   * with the page. Counting the paged query would make `total` equal the page
   * size and the UI would show one page forever.
   */
  it("counts the total against the filter, not the page", async () => {
    runs.list.mockReturnValue([{ id: "r1" }]);
    runs.count.mockReturnValue(97);
    const { data } = await call("flowdown.listRuns", {
      workspaceId: "ws-1",
      status: "running",
      limit: 1,
      offset: 40,
    });
    expect(runs.list).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      status: "running",
      limit: 1,
      offset: 40,
    });
    expect(runs.count).toHaveBeenCalledWith({ workspaceId: "ws-1", status: "running" });
    expect(data).toEqual({ runs: [{ id: "r1" }], total: 97 });
  });

  it("drops a non-numeric limit and offset from the page query", async () => {
    runs.list.mockReturnValue([]);
    runs.count.mockReturnValue(0);
    await call("flowdown.listRuns", { limit: "10", offset: "5" });
    expect(runs.list).toHaveBeenCalledWith({
      workspaceId: undefined,
      status: undefined,
      limit: undefined,
      offset: undefined,
    });
  });
});

describe("cancelling a run", () => {
  it("defaults the reason to cancelled_by_operator", async () => {
    runs.stop.mockResolvedValue({ id: "r1", status: "cancelled" });
    const { ok, data } = await call("flowdown.cancelRun", { runId: "r1" });
    expect(runs.stop).toHaveBeenCalledWith("r1", "cancelled_by_operator");
    expect(ok).toBe(true);
    expect(data).toEqual({ cancelled: true, run: { id: "r1", status: "cancelled" } });
  });

  it("keeps an explicit reason", async () => {
    runs.stop.mockResolvedValue({});
    await call("flowdown.cancelRun", { runId: "r1", reason: "superseded" });
    expect(runs.stop).toHaveBeenCalledWith("r1", "superseded");
  });

  it("reports a refusal from the runner as cancel_failed", async () => {
    runs.stop.mockRejectedValue(new Error("run is already finished"));
    expect(await call("flowdown.cancelRun", { runId: "r1" })).toEqual({
      ok: false,
      data: { error: "cancel_failed", message: "run is already finished" },
    });
  });
});

describe("listing flows", () => {
  it("passes a string workspaceId through and drops anything else", async () => {
    flows.list.mockResolvedValue([]);
    await call("flowdown.listFlows", { workspaceId: "ws-1" });
    expect(flows.list).toHaveBeenCalledWith({ workspaceId: "ws-1" });
    await call("flowdown.listFlows", { workspaceId: 7 });
    expect(flows.list).toHaveBeenLastCalledWith({ workspaceId: undefined });
  });

  it("reports a failure as list_flows_failed", async () => {
    flows.list.mockRejectedValue(new Error("workspace gone"));
    expect(await call("flowdown.listFlows", {})).toEqual({
      ok: false,
      data: { error: "list_flows_failed", message: "workspace gone" },
    });
  });
});

describe("resolving a flow name to a file", () => {
  const workspace = { id: "ws-1", name: "Bay", localPath: "/data/workspaces/bay" };
  const entry = {
    name: "handle-enquiry",
    filename: "handle-enquiry.flow.md",
    path: "/data/workspaces/bay/flows/handle-enquiry.flow.md",
    modifiedAt: "2026-08-30T00:00:00.000Z",
  };

  it.each([
    ["missing_workspace_id", { name: "a" }],
    ["missing_name", { workspaceId: "ws-1" }],
  ])("refuses with %s before touching the resolver", async (error, params) => {
    expect(await call("flowdown.resolveFlow", params)).toEqual({ ok: false, data: { error } });
    expect(resolver.resolve).not.toHaveBeenCalled();
  });

  it("refuses a workspace with no local path", async () => {
    workspaces.get.mockResolvedValue({ id: "ws-1", name: "Bay" });
    const { ok, data } = await call("flowdown.resolveFlow", { workspaceId: "ws-1", name: "a" });
    expect(ok).toBe(false);
    expect(data.error).toBe("workspace_not_found");
  });

  /**
   * The refusal names where to look and what makes a flow findable, because the
   * operator reading it is about to go and check.
   */
  it("says what to check when the name resolves to nothing", async () => {
    workspaces.get.mockResolvedValue(workspace);
    resolver.resolve.mockReturnValue(null);
    const { data } = await call("flowdown.resolveFlow", { workspaceId: "ws-1", name: "ghost" });
    expect(data.error).toBe("flow_not_found");
    expect(data.message).toContain('No flow "ghost" in workspace Bay');
    expect(data.message).toContain("# Flow:");
  });

  /**
   * `path` is workspace-RELATIVE because the UI passes it straight to
   * openFlowdown, which takes relative paths. The absolute one travels beside
   * it rather than in its place.
   */
  it("returns the path relative to the workspace root, with the absolute beside it", async () => {
    workspaces.get.mockResolvedValue(workspace);
    resolver.resolve.mockReturnValue(entry);
    const { ok, data } = await call("flowdown.resolveFlow", {
      workspaceId: "ws-1",
      name: "handle-enquiry",
    });
    expect(ok).toBe(true);
    expect(data).toEqual({
      workspaceId: "ws-1",
      name: "handle-enquiry",
      filename: "handle-enquiry.flow.md",
      path: "flows/handle-enquiry.flow.md",
      absolutePath: "/data/workspaces/bay/flows/handle-enquiry.flow.md",
      modifiedAt: "2026-08-30T00:00:00.000Z",
    });
  });

  it("normalises backslashes before measuring the root", async () => {
    workspaces.get.mockResolvedValue({ ...workspace, localPath: "C:\\work\\bay" });
    resolver.resolve.mockReturnValue({ ...entry, path: "C:\\work\\bay\\flows\\a.flow.md" });
    const { data } = await call("flowdown.resolveFlow", { workspaceId: "ws-1", name: "a" });
    expect(data.path).toBe("flows/a.flow.md");
    expect(data.absolutePath).toBe("C:/work/bay/flows/a.flow.md");
  });

  it("tolerates a trailing slash on the workspace root", async () => {
    workspaces.get.mockResolvedValue({ ...workspace, localPath: "/data/workspaces/bay///" });
    resolver.resolve.mockReturnValue(entry);
    const { data } = await call("flowdown.resolveFlow", { workspaceId: "ws-1", name: "a" });
    expect(data.path).toBe("flows/handle-enquiry.flow.md");
  });

  /**
   * A resolved file OUTSIDE the workspace root falls back to the bare filename
   * rather than emitting an absolute path in the field the UI treats as
   * relative -- which the UI would join onto the root and follow out of it.
   */
  it("falls back to the filename when the file is not under the root", async () => {
    workspaces.get.mockResolvedValue(workspace);
    resolver.resolve.mockReturnValue({ ...entry, path: "/somewhere/else/handle-enquiry.flow.md" });
    const { data } = await call("flowdown.resolveFlow", { workspaceId: "ws-1", name: "a" });
    expect(data.path).toBe("handle-enquiry.flow.md");
    expect(data.absolutePath).toBe("/somewhere/else/handle-enquiry.flow.md");
  });

  it("reports a thrown resolver as resolve_failed", async () => {
    workspaces.get.mockRejectedValue(new Error("db closed"));
    expect(await call("flowdown.resolveFlow", { workspaceId: "ws-1", name: "a" })).toEqual({
      ok: false,
      data: { error: "resolve_failed", message: "db closed" },
    });
  });
});

describe("provider.test, the keyless proxy", () => {
  /**
   * The security boundary. This endpoint exists to dodge CORS for KEYLESS
   * probes; anything authenticated goes through providers.discover with a vault
   * reference, so a credential arriving here is refused before any request is
   * made -- not sanitised, not forwarded.
   */
  it.each(["authKey", "apiKey", "token"])("refuses a raw %s without making a request", async (field) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { ok, data } = await call("provider.test", {
      url: "https://api.example.test/v1/ping",
      [field]: "sk-live-secret", // secret-scan-ok: a rejected literal, never sent.
    });
    expect(ok).toBe(false);
    expect(data.error).toBe("raw_credential_rejected");
    expect(data.message).toContain("providers.discover");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  /** Present-but-undefined is still present: `authKey: undefined` is allowed. */
  it("allows a request carrying no credential field at all", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
    const { ok } = await call("provider.test", { url: "https://api.example.test/v1/ping" });
    expect(ok).toBe(true);
  });

  it("refuses a call with no url", async () => {
    expect(await call("provider.test", {})).toEqual({
      ok: false,
      data: { error: "missing_params", message: "url required" },
    });
  });

  it("GETs with no body and no Content-Type", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response('{"models":[]}', { status: 200 }));
    const { ok, data } = await call("provider.test", { url: "https://api.example.test/v1/models" });
    expect(ok).toBe(true);
    expect(data).toEqual({ data: { models: [] } });
    const init = fetchSpy.mock.calls[0]![1]!;
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(init.headers).toEqual({});
  });

  it("POSTs as JSON the moment a body is present", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 200 }));
    await call("provider.test", { url: "https://api.example.test/v1/chat", body: { q: 1 } });
    const init = fetchSpy.mock.calls[0]![1]!;
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"q":1}');
    expect(init.headers).toEqual({ "Content-Type": "application/json" });
  });

  it("honours an explicit method over the body-derived one", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 200 }));
    await call("provider.test", {
      url: "https://api.example.test/v1/thing",
      method: "PUT",
      body: { q: 1 },
    });
    expect(fetchSpy.mock.calls[0]![1]!.method).toBe("PUT");
  });

  /**
   * The provider's own words beat the status line when it gives any, because
   * "401 Unauthorized" tells the operator nothing they did not know.
   */
  it.each([
    ["a nested error message", '{"error":{"message":"Invalid API key"}}', "Invalid API key"],
    ["a flat error string", '{"error":"quota exceeded"}', "quota exceeded"],
    ["a body that is not JSON", "<html>502</html>", "502 Bad Gateway"],
    ["JSON with no error field", '{"detail":"nope"}', "502 Bad Gateway"],
  ])("reports %s", async (_label, text, expected) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(text, { status: 502, statusText: "Bad Gateway" }),
    );
    const { ok, data } = await call("provider.test", { url: "https://api.example.test/v1/x" });
    expect(ok).toBe(false);
    expect(data).toEqual({ error: "provider_error", message: expected });
  });

  it("reports a transport failure as fetch_failed", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("getaddrinfo ENOTFOUND"));
    expect(await call("provider.test", { url: "https://nope.test/v1" })).toEqual({
      ok: false,
      data: { error: "fetch_failed", message: "getaddrinfo ENOTFOUND" },
    });
  });

  /** A 200 whose body is not JSON fails on the parse, not silently. */
  it("reports an unparseable success body as fetch_failed", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("not json", { status: 200 }));
    const { ok, data } = await call("provider.test", { url: "https://api.example.test/v1/x" });
    expect(ok).toBe(false);
    expect(data.error).toBe("fetch_failed");
  });
});

describe("invalidating the flow index", () => {
  it("refuses without a workspaceId, and does not clear anything", async () => {
    expect(await call("flowdown.invalidateFlowIndex", {})).toEqual({
      ok: false,
      data: { error: "missing_workspace_id" },
    });
    expect(resolver.invalidate).not.toHaveBeenCalled();
  });

  it("clears exactly the workspace it was given", async () => {
    expect(await call("flowdown.invalidateFlowIndex", { workspaceId: "ws-1" })).toEqual({
      ok: true,
      data: { ok: true },
    });
    expect(resolver.invalidate).toHaveBeenCalledWith("ws-1");
  });
});
