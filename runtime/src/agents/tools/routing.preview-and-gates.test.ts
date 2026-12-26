import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFixtureCatalogue } from "../../../test/helpers/models.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject } from "../../projects/store.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";

const mockGateway = vi.hoisted(() => ({
  table: {} as Record<string, unknown>,
  tableSequence: [] as Array<Record<string, unknown>>,
  calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
  simulateResponse: {
    route: {
      primary: { provider: "fx-route", model: "alpha" },
      fallbacks: ["fx-route/beta[high,harness=claude]"],
    },
    activePool: {
      id: "studio",
      name: "Studio Pool",
      source: "project",
      exists: true,
      payerSummary: "Studio Pool (studio)",
    },
    sessionPool: null,
    projectPoolPolicy: {
      projectId: "proj-1",
      projectName: "Studio",
      defaultPoolId: "studio",
      allowedPools: ["studio"],
      effectiveAllowedPools: ["studio"],
    },
    chosenBy: { kind: "rule", ruleId: "r-1" },
    routeDecision: { source: "rule", label: "r-1" },
    effort: [],
    passedOver: [],
  } as Record<string, unknown>,
  eligibleHarnessesResponse: {
    pool: { id: "studio", name: "Studio Pool" },
    harnesses: [
      { harness: "arc", eligible: true },
      { harness: "claude", eligible: true },
      {
        harness: "antigravity",
        eligible: false,
        code: "pool_sign_in_not_listed",
        reason: 'Account pool "Studio Pool" does not include an Antigravity CLI sign-in.',
      },
    ],
  } as Record<string, unknown> | Error,
}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown> = {}) => {
        mockGateway.calls.push({ method, params });
        if (method === "routing.get") {
          const nextTable =
            mockGateway.tableSequence.length > 0 ? mockGateway.tableSequence.shift()! : mockGateway.table;
          return {
            table: structuredClone(nextTable),
            diagnostics: [],
            unavailable: [],
            roles: [],
            defaultRules: [],
          };
        }
        if (method === "routing.set") {
          mockGateway.table = structuredClone(params.table as Record<string, unknown>);
          return { diagnostics: [] };
        }
        if (method === "routing.session.set") {
          return { ok: true };
        }
        if (method === "routing.test") {
          return structuredClone(mockGateway.simulateResponse);
        }
        if (method === "models.list") {
          return {
            models: [
              { provider: "fx-route", id: "alpha", billing: "in_your_plan", decidedBy: "nothing" },
              { provider: "fx-route", id: "beta", billing: "in_your_plan", decidedBy: "nothing" },
            ],
          };
        }
        if (method === "routing.eligibleHarnesses") {
          if (mockGateway.eligibleHarnessesResponse instanceof Error) {
            throw mockGateway.eligibleHarnessesResponse;
          }
          return {
            ...(typeof params.entry === "string" ? { entry: params.entry } : {}),
            ...structuredClone(mockGateway.eligibleHarnessesResponse),
          };
        }
        if (method === "routing.profiles.list") {
          return { profiles: [] };
        }
        if (
          method === "routing.profiles.set" ||
          method === "routing.profiles.remove" ||
          method === "routing.profiles.assign"
        ) {
          return { ok: true };
        }
        return {};
      },
    }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

useFixtureCatalogue();

const { createRoutingTool } = await import("./routing.js");

const INSIDE_TURN: OperatorDeviceTurn = {
  sessionKey: "agent:main:aa:chat-1",
  origin: { origin: "operator", passedOn: false },
};

const CONTACT_TURN: OperatorDeviceTurn = {
  sessionKey: "agent:main:aa:chat-1",
  origin: { origin: "contact", passedOn: false },
};

function runTool(
  params: Record<string, unknown>,
  opts?: { sessionKey?: string; runId?: string; operatorDeviceTurn?: OperatorDeviceTurn },
): Promise<Record<string, unknown>> {
  const tool = createRoutingTool({
    sessionKey: opts?.sessionKey ?? "agent:main:aa:chat-1",
    operatorDeviceTurn: opts?.operatorDeviceTurn,
  });
  return (
    tool.execute as (
      id: string,
      p: Record<string, unknown>,
      ctx?: { sessionKey?: string; runId?: string },
    ) => Promise<Record<string, unknown>>
  )("call-1", params, { sessionKey: opts?.sessionKey ?? "agent:main:aa:chat-1", runId: opts?.runId });
}

describe("routing tool T1: preview, eligible_harnesses, set_rule reorder, and outside-turn gate", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    mockGateway.table = {};
    mockGateway.tableSequence = [];
    mockGateway.calls = [];
    mockGateway.eligibleHarnessesResponse = {
      pool: { id: "studio", name: "Studio Pool" },
      harnesses: [
        { harness: "arc", eligible: true },
        { harness: "claude", eligible: true },
        {
          harness: "antigravity",
          eligible: false,
          code: "pool_sign_in_not_listed",
          reason: 'Account pool "Studio Pool" does not include an Antigravity CLI sign-in.',
        },
      ],
    };
  });

  afterEach(() => {
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("documents [harness=<id>], eligible_harnesses, project_resources, and set_rule reorder in the tool schema", () => {
    const tool = createRoutingTool();
    expect(tool.description).toMatch(/harness=/i);
    expect(tool.description).toContain("eligible_harnesses");
    expect(tool.description).toContain("project_resources");
    expect(tool.parameters.properties.action.enum).toContain("eligible_harnesses");
    expect(tool.parameters.properties.action.enum).toContain("project_resources");
    expect(tool.parameters.properties.models.description).toMatch(/harness=/i);
  });

  it("supports eligible_harnesses action with project name lookup and forwards caller run/session provenance", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "routing-eligible-tool-"));
    tempDirs.push(tmp);
    setPlayerOneDbPathForTests(path.join(tmp, "1p.db"));
    const project = createProject({ name: "Studio" });

    const res = await runTool(
      {
        action: "eligible_harnesses",
        entry: "fx-route/alpha[high]",
        agentId: "main",
        projectId: "Studio",
        poolId: "studio",
      },
      { sessionKey: "agent:main:aa:chat-1", runId: "run-123", operatorDeviceTurn: INSIDE_TURN },
    );

    expect(res).toMatchObject({
      status: "ok",
      pool: { id: "studio", name: "Studio Pool" },
      eligible: ["arc", "claude"],
    });
    expect(res.ineligible).toEqual([
      {
        harness: "antigravity",
        code: "pool_sign_in_not_listed",
        reason: 'Account pool "Studio Pool" does not include an Antigravity CLI sign-in.',
      },
    ]);
    const rpcCall = mockGateway.calls.find((c) => c.method === "routing.eligibleHarnesses");
    expect(rpcCall?.params).toEqual({
      entry: "fx-route/alpha[high]",
      agentId: "main",
      projectId: project.id,
      poolId: "studio",
      requestedFrom: "agent:main:aa:chat-1",
      requestedRunId: "run-123",
    });
  });

  it("says a previewed pool outside the project's allowed pools asks the operator first", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "routing-eligible-pool-"));
    tempDirs.push(tmp);
    setPlayerOneDbPathForTests(path.join(tmp, "1p.db"));
    createProject({ name: "Studio", allowedPools: ["studio"] });
    const preview = (poolId?: string) =>
      runTool(
        { action: "eligible_harnesses", projectId: "Studio", ...(poolId ? { poolId } : {}) },
        { runId: "run-123", operatorDeviceTurn: INSIDE_TURN },
      );

    expect(await preview("outside-pool")).toMatchObject({
      status: "ok",
      eligible: ["arc", "claude"],
      requiresConfirmation: true,
      poolNote: expect.stringContaining("asks the operator first"),
    });
    expect(await preview("studio")).not.toHaveProperty("requiresConfirmation");
    expect(await preview()).not.toHaveProperty("requiresConfirmation");
  });

  it("surfaces activePool/projectPoolPolicy and harnessEligibility in simulate without forwarding poolId to routing.test", async () => {
    const res = await runTool(
      { action: "simulate", agentId: "main", surface: "ui", poolId: "outside-pool" },
      { sessionKey: "agent:main:aa:chat-1", runId: "run-sim", operatorDeviceTurn: INSIDE_TURN },
    );

    expect(res.status).toBe("ok");
    expect(res.activePool).toEqual(mockGateway.simulateResponse.activePool);
    expect(res.projectPoolPolicy).toEqual(mockGateway.simulateResponse.projectPoolPolicy);
    expect(res.chosenBy).toEqual(mockGateway.simulateResponse.chosenBy);
    expect(res.routeDecision).toEqual(mockGateway.simulateResponse.routeDecision);
    expect(Array.isArray(res.harnessEligibility)).toBe(true);
    const elig = res.harnessEligibility as Array<Record<string, unknown>>;
    expect(elig.map((row) => row.entry)).toEqual(["fx-route/alpha", "fx-route/beta[high,harness=claude]"]);
    expect(elig[0]).toMatchObject({
      eligible: ["arc", "claude"],
    });
    // Caller-supplied poolId still never reaches routing.test.
    const testCall = mockGateway.calls.find((c) => c.method === "routing.test");
    expect((testCall?.params.context as Record<string, unknown> | undefined)?.poolId).toBeUndefined();
  });

  it("reorders an existing rule via set_rule with only ruleId and position, preserving when/use/role/onLimit", async () => {
    mockGateway.table = {
      rules: [
        { id: "r-first", when: [{ provider: "scope", value: "coding" }], use: { models: ["fx-route/alpha"] } },
        {
          id: "r-second",
          when: [{ provider: "scope", value: "harness:claude" }],
          role: "coding",
          use: { models: ["fx-route/beta[high,harness=claude]"] },
          onLimit: "wait",
        },
      ],
    };

    const moved = await runTool(
      { action: "set_rule", ruleId: "r-second", position: 0 },
      { operatorDeviceTurn: INSIDE_TURN },
    );
    expect(moved).toMatchObject({ status: "ok", ruleId: "r-second", position: 0, reordered: true });
    const rules = (mockGateway.table.rules ?? []) as Array<Record<string, unknown>>;
    expect(rules.map((r) => r.id)).toEqual(["r-second", "r-first"]);
    expect(rules[0]).toEqual({
      id: "r-second",
      when: [{ provider: "scope", value: "harness:claude" }],
      role: "coding",
      use: { models: ["fx-route/beta[high,harness=claude]"] },
      onLimit: "wait",
    });

    const missing = await runTool(
      { action: "set_rule", ruleId: "does-not-exist", position: 0 },
      { operatorDeviceTurn: INSIDE_TURN },
    );
    expect(missing).toMatchObject({ status: "error", error: "not_found" });
  });

  it("refuses routing harness writes on outside turns and harness sessions without calling routing.set", async () => {
    mockGateway.table = {
      default: { models: ["fx-route/alpha[harness=claude]"] },
      rules: [
        {
          id: "r-harness",
          when: [{ provider: "scope", value: "harness:claude" }],
          use: { models: ["fx-route/alpha[harness=claude]"] },
        },
        {
          id: "r-plain",
          when: [{ provider: "scope", value: "coding" }],
          use: { models: ["fx-route/alpha"] },
        },
        {
          id: "agent-coder",
          when: [{ provider: "agent", value: "coder" }],
          use: { models: ["fx-route/alpha[harness=codex]"] },
        },
      ],
    };

    const cases: Array<[string, Record<string, unknown>, OperatorDeviceTurn, string?, Record<string, unknown>?]> = [
      ["set_default with harness", { action: "set_default", models: ["fx-route/alpha[harness=claude]"] }, CONTACT_TURN],
      [
        "set_default overwriting harness chain with plain chain",
        { action: "set_default", models: ["fx-route/alpha"] },
        CONTACT_TURN,
      ],
      [
        "set_default overwriting Auto default whose models carry [harness=...]",
        { action: "set_default", models: ["fx-route/alpha"] },
        CONTACT_TURN,
        undefined,
        { default: { auto: true, models: ["fx-route/alpha[harness=claude]"] }, rules: [] },
      ],
      [
        "set_agent with harness",
        { action: "set_agent", agentId: "main", models: ["fx-route/alpha[harness=claude]"] },
        CONTACT_TURN,
      ],
      [
        "set_agent overwriting harness chain with plain chain",
        { action: "set_agent", agentId: "coder", models: ["fx-route/alpha"] },
        CONTACT_TURN,
      ],
      [
        "set_rule with harness entry",
        {
          action: "set_rule",
          ruleId: "r-new",
          when: [{ provider: "agent", value: "main" }],
          models: ["fx-route/alpha[harness=claude]"],
        },
        CONTACT_TURN,
      ],
      [
        "set_rule overwriting harness rule with plain chain",
        {
          action: "set_rule",
          ruleId: "r-harness",
          when: [{ provider: "scope", value: "coding" }],
          models: ["fx-route/alpha"],
        },
        CONTACT_TURN,
      ],
      [
        "set_rule with harness scope",
        {
          action: "set_rule",
          ruleId: "r-scope",
          when: [{ provider: "scope", value: "harness:codex" }],
          models: ["fx-route/alpha"],
        },
        CONTACT_TURN,
      ],
      [
        "set_rule with regex scope matching harness (op: matches ^harness:claude$) on empty table",
        {
          action: "set_rule",
          ruleId: "r-regex-scope",
          when: [{ provider: "scope", op: "matches", value: "^harness:claude$" }],
          models: ["fx-route/alpha"],
        },
        CONTACT_TURN,
        undefined,
        { rules: [] },
      ],
      [
        "set_rule with regex scope ^h.rness:kimi$ on empty table",
        {
          action: "set_rule",
          ruleId: "r-regex-kimi",
          when: [{ provider: "scope", op: "matches", value: "^h.rness:kimi$" }],
          models: ["fx-route/alpha"],
        },
        CONTACT_TURN,
        undefined,
        { rules: [] },
      ],
      [
        "set_rule with regex scope ^[^A-Z]+$ on empty table",
        {
          action: "set_rule",
          ruleId: "r-regex-case",
          when: [{ provider: "scope", op: "matches", value: "^[^A-Z]+$" }],
          models: ["fx-route/alpha"],
        },
        CONTACT_TURN,
        undefined,
        { rules: [] },
      ],
      [
        "set_default over a named routing profile list when table has no harness entry",
        { action: "set_default", models: ["fx-route/alpha"] },
        CONTACT_TURN,
        undefined,
        {
          default: { list: "shared-profile" },
          lists: { "shared-profile": { models: ["fx-route/beta"] } },
          rules: [],
        },
      ],
      [
        "set_rule touching table whose rule references a named list with [harness=...]",
        {
          action: "set_rule",
          ruleId: "r-list-harness",
          when: [{ provider: "scope", value: "coding" }],
          models: ["fx-route/alpha"],
        },
        CONTACT_TURN,
        undefined,
        {
          lists: { "claude-list": { models: ["fx-route/alpha[harness=claude]"] } },
          rules: [
            {
              id: "r-list-harness",
              when: [{ provider: "scope", value: "coding" }],
              use: { list: "claude-list" },
            },
          ],
        },
      ],
      [
        "remove_rule of plain rule above harness rule (blocks two-call reorder bypass)",
        { action: "remove_rule", ruleId: "r-above" },
        CONTACT_TURN,
        undefined,
        {
          rules: [
            { id: "r-above", when: [{ provider: "scope", value: "coding" }], use: { models: ["fx-route/alpha"] } },
            {
              id: "r-harness",
              when: [{ provider: "scope", value: "harness:claude" }],
              use: { models: ["fx-route/alpha[harness=claude]"] },
            },
          ],
        },
      ],
      [
        "set_rule widening conditions on plain rule already above harness rule",
        {
          action: "set_rule",
          ruleId: "r-above",
          when: [{ provider: "agent", value: "main" }],
          models: ["fx-route/alpha"],
        },
        CONTACT_TURN,
        undefined,
        {
          rules: [
            { id: "r-above", when: [{ provider: "scope", value: "coding" }], use: { models: ["fx-route/alpha"] } },
            {
              id: "r-harness",
              when: [{ provider: "scope", value: "harness:claude" }],
              use: { models: ["fx-route/alpha[harness=claude]"] },
            },
          ],
        },
      ],
      [
        "full set_rule moving plain rule past harness rule",
        {
          action: "set_rule",
          ruleId: "r-plain",
          when: [{ provider: "scope", value: "coding" }],
          models: ["fx-route/alpha"],
          position: 0,
        },
        CONTACT_TURN,
      ],
      ["set_rule reorder of harness rule", { action: "set_rule", ruleId: "r-harness", position: 0 }, CONTACT_TURN],
      [
        "set_rule reorder of non-harness rule above harness rule",
        { action: "set_rule", ruleId: "r-plain", position: 0 },
        CONTACT_TURN,
      ],
      [
        "set_rule inserting non-harness rule above harness rule",
        {
          action: "set_rule",
          ruleId: "r-inserted",
          when: [{ provider: "scope", value: "coding" }],
          models: ["fx-route/alpha"],
          position: 0,
        },
        CONTACT_TURN,
      ],
      ["remove_rule of harness rule", { action: "remove_rule", ruleId: "r-harness" }, CONTACT_TURN],
      ["set_chat with harness entry", { action: "set_chat", models: ["fx-route/alpha[harness=claude]"] }, CONTACT_TURN],
      [
        "set_profile on outside turn",
        { action: "set_profile", profile: "claude-code", models: ["fx-route/alpha"] },
        CONTACT_TURN,
      ],
      [
        "harness session writing harness rule",
        { action: "set_default", models: ["fx-route/alpha[harness=claude]"] },
        { sessionKey: "agent:main:acp:harness-1", origin: { origin: "operator", passedOn: false } },
        "agent:main:acp:harness-1",
      ],
    ];

    const baseTable = structuredClone(mockGateway.table);
    for (const [label, params, turn, sessionKey, tableOverride] of cases) {
      mockGateway.table = structuredClone(tableOverride ?? baseTable);
      mockGateway.calls = [];
      const res = await runTool(params, {
        sessionKey: sessionKey ?? turn.sessionKey ?? undefined,
        operatorDeviceTurn: turn,
      });
      expect(res, label).toMatchObject({ status: "error", error: "operator_only" });
      expect(
        typeof res.message === "string" ? res.message : "",
        `${label} message must come from harness/profile gate`,
      ).toMatch(/harness routing|routing harness|routing profiles|named routing profile/i);
      expect(
        mockGateway.calls.some(
          (c) =>
            c.method === "routing.set" || c.method === "routing.session.set" || c.method === "routing.profiles.set",
        ),
        `${label} must not write`,
      ).toBe(false);
    }
  });

  it("re-checks the harness-rule gate inside the table lock when a harness rule appears after the initial read", async () => {
    const plainTable = {
      rules: [{ id: "r-plain", when: [{ provider: "scope", value: "coding" }], use: { models: ["fx-route/alpha"] } }],
    };
    const harnessTable = {
      rules: [
        {
          id: "r-harness",
          when: [{ provider: "scope", op: "matches", value: "^[^A-Z]+$" }],
          use: { models: ["fx-route/alpha"] },
        },
        { id: "r-plain", when: [{ provider: "scope", value: "coding" }], use: { models: ["fx-route/alpha"] } },
      ],
    };
    mockGateway.table = plainTable;
    mockGateway.tableSequence = [plainTable, harnessTable];

    const res = await runTool(
      { action: "set_rule", ruleId: "r-plain", position: 0 },
      { operatorDeviceTurn: CONTACT_TURN },
    );
    expect(res).toMatchObject({ status: "error", error: "operator_only" });
    expect(typeof res.message === "string" ? res.message : "").toMatch(/harness routing/i);
    expect(mockGateway.calls.filter((c) => c.method === "routing.get")).toHaveLength(2);
    expect(mockGateway.calls.some((c) => c.method === "routing.set")).toBe(false);
  });
});
