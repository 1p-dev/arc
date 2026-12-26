/**
 * `models` reaches every active agent since 2026-09-09, so the three actions
 * that change the WHOLE INSTANCE have to say no to everyone but main.
 *
 * The tool moved out of TOOLS_MODELS_ROUTING (main only) into TOOLS_ANY_ACTIVE
 * on the operator's ruling that every non-sandboxed, non-passthrough agent
 * picks its own model. `ignore`, `unignore` and `set_effort_default` did not
 * travel with that ruling: they decide what automatic routing may pick and what
 * effort every agent's turn inherits. This file pins the gate in BOTH
 * directions -- main still gets through, a worker is refused by the registered
 * code -- and that a worker's own `switch` is untouched, because a refusal that
 * also blocked the self-switch would undo the ruling it was written to serve.
 */
import { describe, expect, it, vi } from "vitest";

const loopbackRequest = vi.fn(async (method: string, _params: Record<string, unknown>) => {
  if (method === "sessions.patch") {
    return { resolved: { modelProvider: "player-one-dev-fake", model: "echo-128k" } };
  }
  if (method === "models.list") {
    return { models: [{ id: "echo-128k", provider: "player-one-dev-fake", contextWindow: 128_000 }] };
  }
  if (method === "routing.get") {
    return { unavailable: [] };
  }
  if (method === "config.get") {
    return { hash: "h", config: { agents: { defaults: {} } } };
  }
  return {};
});

vi.mock("../../gateway/loopback/client.js", () => ({
  // Enumerated, not spread: the real module's graph reaches the session tools
  // and is not worth loading to answer four fake requests.
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({ request: (method: string, params: Record<string, unknown>) => loopbackRequest(method, params) }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({
    agents: { list: [{ id: "main", default: true }, { id: "researcher" }] },
  }),
}));

vi.mock("../../sessions/context-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/context-usage.js")>()),
  getSessionContextUsage: async () => ({
    modelProvider: "player-one-dev-fake",
    model: "echo-64k",
    effective: 1_000,
  }),
}));

const { createModelsTool } = await import("./models.js");
const { setModelSwitch } = await import("../routing/store.js");

/**
 * The next `sessions.patch` answers with `answer`. A switch to a named model reads the catalogue first (to judge it
 * against routing), so a once-only mock would be spent on that read.
 */
function answerNextPatch(answer: () => Promise<unknown>): void {
  const usual = loopbackRequest.getMockImplementation();
  let spent = false;
  loopbackRequest.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "sessions.patch" && !spent) {
      spent = true;
      return (await answer()) as never;
    }
    return usual ? await usual(method, params) : {};
  });
}

type ToolResult = Record<string, unknown>;

function run(sessionKey: string, params: Record<string, unknown>): Promise<ToolResult> {
  loopbackRequest.mockClear();
  return (
    createModelsTool({ sessionKey }).execute as (
      id: string,
      params: Record<string, unknown>,
      ctx?: unknown,
    ) => Promise<ToolResult>
  )("call", params);
}

/** The refusal is a coded refusal, so it comes back on `details`, marked. */
function refusal(result: ToolResult) {
  return result.details as { status?: string; error?: string; message?: string; refusal?: boolean } | undefined;
}

const MAIN = "agent:main:main";
const WORKER = "agent:researcher:main";
const INSTANCE_WIDE = ["ignore", "unignore", "set_effort_default"] as const;

describe("models — the instance-wide actions are the main agent's", () => {
  for (const action of INSTANCE_WIDE) {
    it(`refuses ${action} from an agent that is not the default one`, async () => {
      const result = await run(WORKER, { action, model: "player-one-dev-fake/echo-128k", thinkingLevel: "high" });
      expect(refusal(result)).toMatchObject({ status: "error", error: "main_agent_only" });
      expect(String(refusal(result)?.message)).toContain("main agent");
      // Named the alternative rather than just saying no.
      expect(String(refusal(result)?.message)).toMatch(/operator/i);
      // And refused BEFORE any catalogue was read or any connection opened.
      expect(loopbackRequest).not.toHaveBeenCalled();
    });

    it(`lets main run ${action} through to the real work`, async () => {
      const result = await run(MAIN, { action, model: "player-one-dev-fake/echo-128k", thinkingLevel: "high" });
      expect(refusal(result)?.error).not.toBe("main_agent_only");
      expect(loopbackRequest).toHaveBeenCalled();
    });
  }

  it("lets main stop ignoring a model the chat catalogue does not list, such as an embedding model", async () => {
    const usual = loopbackRequest.getMockImplementation();
    loopbackRequest.mockImplementation(async (method: string, params: Record<string, unknown>) =>
      method === "routing.get"
        ? ({
            unavailable: [
              { modelKey: "voyage/example-embed", reason: "operator_ignored" },
              { modelKey: "google/other-embed", reason: "operator_ignored" },
            ],
          } as never)
        : method === "routing.model.setIgnored"
          ? ({ changed: true } as never)
          : usual
            ? await usual(method, params)
            : {},
    );
    try {
      for (const [model, modelKey] of [
        ["voyage/example-embed", "voyage/example-embed"],
        ["example-embed", "voyage/example-embed"],
        // As the embedding list names it.
        ["gemini/other-embed", "google/other-embed"],
      ]) {
        await run(MAIN, { action: "unignore", model });
        expect(loopbackRequest).toHaveBeenCalledWith("routing.model.setIgnored", { modelKey, ignored: false });
      }
    } finally {
      if (usual) {
        loopbackRequest.mockImplementation(usual);
      }
    }
  });

  it("tells main what ignoring a model stops and what can go on using it", async () => {
    const usual = loopbackRequest.getMockImplementation();
    loopbackRequest.mockImplementation(async (method: string, params: Record<string, unknown>) =>
      method === "routing.model.setIgnored" ? ({ changed: true } as never) : usual ? await usual(method, params) : {},
    );
    try {
      const said = JSON.stringify(await run(MAIN, { action: "ignore", model: "player-one-dev-fake/echo-128k" }));
      expect(said).toContain("Arc's own chats no longer choose it by themselves, and it can't be picked for them.");
      expect(said).toContain("It may still be used elsewhere, for example by coding harnesses");
      expect(said).toContain("manualSelectionAvailable");
      expect(said).not.toContain("manual selection");
    } finally {
      if (usual) {
        loopbackRequest.mockImplementation(usual);
      }
    }
  });

  it("refuses when there is no session key to identify the caller by", async () => {
    const result = await run("", { action: "ignore", model: "player-one-dev-fake/echo-128k" });
    expect(refusal(result)).toMatchObject({ error: "main_agent_only" });
  });

  it("answers a THROWN model refusal as a refusal, not as a failure", async () => {
    // [BEHAVIOUR, mai probe int-12] The gateway RETURNS some refusals and
    // THROWS others. The thrown ones used to fall to the blanket catch at the
    // end of `execute` and come back as `models_failed`, which the vocabulary
    // rules a FAULT -- so the most obvious way an agent meets this release's
    // strictness, naming a model the catalogue does not carry, still raised the
    // failure banner and the save-a-memory nudge. Both halves answer alike now.
    answerNextPatch(async () => {
      throw new Error("model not allowed: player-one-dev-fake/echo-imaginary");
    });
    const result = await run(WORKER, { action: "switch", model: "player-one-dev-fake/echo-imaginary" });
    expect(result.error).toBe("switch_refused");
    expect(String(result.message)).toContain("echo-imaginary");
    expect(String(result.message)).toContain("nothing was substituted");
  });

  it("does not let the schema refuse a thinking level before the tool can", () => {
    // [BEHAVIOUR, 0.3.220 shakedown A1] With `enum` on the parameter the
    // runner refused "ludicrous" as "Validation failed for tool", a fault the
    // agent met with the failure banner; the tool's own answer is a refusal.
    const tool = createModelsTool({ sessionKey: WORKER }) as {
      parameters?: { properties?: Record<string, { enum?: unknown }> };
    };
    expect(tool.parameters?.properties?.thinkingLevel?.enum).toBeUndefined();
  });

  it("answers a THROWN effort refusal as a refusal, not as a failure", async () => {
    // The effort half of the case above: sessions.patch throws "invalid
    // thinkingLevel" for a level nobody can read, and it came back as
    // models_failed, a fault, where the resolver carries effort_unknown.
    loopbackRequest.mockImplementationOnce(async () => {
      throw new Error("invalid thinkingLevel (use off|low|medium|high|xhigh|max)");
    });
    const result = await run(WORKER, { action: "switch", thinkingLevel: "ludicrous" });
    expect(result.error).toBe("switch_refused");
    expect(String(result.message)).toContain("ludicrous");
    expect(String(result.message)).toContain("Nothing was changed");
  });

  it("still lets a worker switch its OWN session, which is the point of the move", async () => {
    // The dev fake is never used by itself (canon/fixture-providers.ts), and an agent's own switch to a model outside
    // routing is the gate's to refuse: the operator allows the fake's model, as they turn one on.
    setModelSwitch("chat", "player-one-dev-fake/echo-128k", "always");
    const result = await run(WORKER, { action: "switch", model: "player-one-dev-fake/echo-128k" }).finally(() =>
      setModelSwitch("chat", "player-one-dev-fake/echo-128k", null),
    );
    expect(result.status).toBe("ok");
    expect(loopbackRequest).toHaveBeenCalledWith(
      "sessions.patch",
      expect.objectContaining({ key: WORKER, initiatedBy: "agent", model: "player-one-dev-fake/echo-128k" }),
    );
  });

  it("leaves the read-only actions open to a worker", async () => {
    const levels = await run(WORKER, { action: "levels", model: "player-one-dev-fake/echo-128k" });
    expect(levels.status).toBe("ok");
    const defaults = await run(WORKER, { action: "effort_defaults" });
    expect(defaults.status).toBe("ok");
  });
});
