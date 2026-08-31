/**
 * The eight refusals `flowdown_check_readiness` returns before it does any
 * readiness work at all.
 *
 * `flowdown-readiness-tool.test.ts` covers the four pure helpers and the happy
 * paths; the tool's own argument gate had nothing. Chunk 17, lane 17B, written
 * against the plugin copy and repointed with it, so a failure after the move is
 * the move.
 *
 * The gate matters more than its size suggests: this tool ISSUES the readiness
 * report that a compile dispatch and an activation are later checked against,
 * so an argument it accepts wrongly becomes a signed claim about a flow.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workspaces = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("../../easyclaw/src/workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  workspaceGet: workspaces.get,
}));
vi.mock("../../easyclaw/src/workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  workspaceGet: workspaces.get,
}));

const { createFlowdownCheckReadinessTool } = await import(
  "../../easyclaw/src/agents/tools/flowdown/flowdown-check-readiness.js"
);

const FLOW = `# Flow: Triage

## Steps

### One
Do it.
`;

let root: string;
let flowPath: string;

/** The minimum a channel entry must carry to get past the contract parser. */
const INGRESS = [
  {
    id: "a",
    kind: "channel",
    channel: "email",
    accountId: "main",
    senderIds: ["ops@example.test"], // pii-ok: reserved synthetic test domain.
  },
];

/**
 * Dependencies that would make any real readiness work explode, so a case that
 * gets past the gate fails loudly rather than quietly doing I/O.
 */
const deps = {
  now: () => 1_756_500_000_000,
  reconcileProviders: () => {},
  getProvider: () => null,
  getSubscriptions: async () => [],
  recordIssuedReport: () => {
    throw new Error("a refusal must not issue a readiness report");
  },
  readGateway: async () => {
    throw new Error("a refusal must not read the gateway");
  },
} as any;

async function check(params: Record<string, unknown>): Promise<Record<string, any>> {
  const tool = createFlowdownCheckReadinessTool(root, {}, deps);
  const result = await tool.execute("check", params);
  return JSON.parse(result.content[0].text);
}

/**
 * The gate ACCEPTED these arguments. Proven by the readiness work starting:
 * `readGateway` throws a sentinel, so reaching it is the acceptance, and no
 * gateway or report fixture has to be built to say so.
 */
async function expectAccepted(params: Record<string, unknown>): Promise<void> {
  await expect(check(params)).rejects.toThrow("a refusal must not read the gateway");
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flowdown-readiness-refusals-"));
  const flowDir = join(root, "flows", "triage");
  mkdirSync(flowDir, { recursive: true });
  flowPath = join(flowDir, "FLOW.md");
  writeFileSync(flowPath, FLOW, "utf8");
  workspaces.get.mockResolvedValue(null);
});

afterEach(() => {
  workspaces.get.mockReset();
  rmSync(root, { recursive: true, force: true });
});

describe("flowdown_check_readiness: the argument gate", () => {
  it.each([
    ["the parameter is absent", {}],
    ["it is empty", { path: "" }],
    ["it is only whitespace", { path: "   " }],
    ["it is not a string", { path: 3 }],
  ])("refuses with missing_path when %s", async (_label, params) => {
    expect(await check(params)).toEqual({ error: "missing_path", message: "path is required" });
  });

  it("refuses a path with no FLOW.md behind it", async () => {
    expect(await check({ path: "flows/ghost/FLOW.md" })).toMatchObject({
      error: "not_found",
      message: "The selected FLOW.md file does not exist.",
    });
  });

  it.each([
    ["a third phase name", "live"],
    ["an empty phase", ""],
    ["a non-string phase", 7],
  ])("refuses %s", async (_label, phase) => {
    expect(await check({ path: flowPath, phase })).toMatchObject({ error: "invalid_phase" });
  });

  it.each(["prebuild", "activation"])("accepts the %s phase", async (phase) => {
    await expectAccepted({ path: flowPath, phase, ingress: INGRESS });
  });

  /**
   * Ingress and delivery ids are the keys the issued report is later matched
   * on, so a duplicate is refused rather than deduplicated: silently keeping
   * one of two entries would issue a report that claims less than was asked.
   */
  it("refuses duplicate ingress ids", async () => {
    const answer = await check({
      path: flowPath,
      ingress: [INGRESS[0], { ...INGRESS[0], accountId: "other" }],
    });
    expect(answer).toMatchObject({ error: "invalid_ingress", message: "ingress ids must be unique" });
  });

  it("refuses an ingress entry it cannot parse, and says why", async () => {
    const answer = await check({ path: flowPath, ingress: [{ kind: "not-a-kind" }] });
    expect(answer.error).toBe("invalid_ingress");
    expect(answer.message).not.toBe("ingress ids must be unique");
    expect(answer.message.length).toBeGreaterThan(0);
  });

  /**
   * An ingress contract is MANDATORY, not optional: a call without one is
   * refused before the phase-specific work. The report this tool issues is
   * matched later against the contract digest, so a report issued over no
   * contract would be a signed claim about nothing.
   */
  it.each([
    ["absent", undefined],
    ["an empty array", []],
    ["not an array", "email"],
  ])("refuses a contract that is %s", async (_label, ingress) => {
    const params: Record<string, unknown> = { path: flowPath };
    if (ingress !== undefined) params.ingress = ingress;
    expect(await check(params)).toMatchObject({
      error: "invalid_ingress",
      message: "ingress must contain at least one entry",
    });
  });

  it("refuses duplicate delivery ids", async () => {
    const answer = await check({
      path: flowPath,
      ingress: INGRESS,
      delivery: [
        { id: "d", channel: "email", accountId: "main" },
        { id: "d", channel: "email", accountId: "other" },
      ],
    });
    expect(answer).toMatchObject({ error: "invalid_delivery" });
  });

  it("refuses an evidenceSince that is not ISO-8601", async () => {
    expect(
      await check({ path: flowPath, ingress: INGRESS, evidenceSince: "last tuesday" }),
    ).toMatchObject({ error: "invalid_evidence_since" });
  });

  /** Blank is not invalid: it falls back to the fifteen-minute default. */
  it("treats a blank evidenceSince as absent rather than invalid", async () => {
    await expectAccepted({ path: flowPath, ingress: INGRESS, evidenceSince: "   " });
  });

  /**
   * The refusal that 74a817615 gave a code field. The message is the sentence
   * alone and the specific code travels beside the generic `error`, because
   * three flowdown tools pass this through verbatim to a model.
   */
  it("reports a workspace refusal with its code beside the sentence", async () => {
    const answer = await check({ path: flowPath, workspaceId: "ws_does_not_exist" });
    expect(answer.error).toBe("workspace_access_failed");
    expect(answer.code).toBe("workspace_not_found_or_inaccessible");
    expect(answer.message).toContain('No Workspace called "ws_does_not_exist" is visible');
    expect(answer.message.startsWith("workspace_not_found_or_inaccessible")).toBe(false);
  });

  /**
   * The control every refusal above needs: none of them issued a report or read
   * the gateway, which the dependencies would have thrown on. A gate that let
   * one through would fail here rather than passing quietly.
   */
  it("control: no refusal issues a report or reads the gateway", async () => {
    for (const params of [
      {},
      { path: "flows/ghost/FLOW.md" },
      { path: flowPath, phase: "live" },
      { path: flowPath, ingress: INGRESS, evidenceSince: "last tuesday" },
      { path: flowPath, workspaceId: "ws_does_not_exist" },
    ]) {
      const answer = await check(params);
      expect(answer.error, JSON.stringify(params)).toEqual(expect.any(String));
    }
  });
});

/**
 * The loopback client is imported inside `readGatewayReadinessSnapshot` rather
 * than at module scope, because it drags the gateway's HTTP cone (304 modules,
 * measured) into every plugin importer of the seam whether or not a probe ever
 * runs. A dynamic import is easy to get wrong in a way no type-check sees, so
 * the default dependency is exercised here.
 */
describe("flowdown_check_readiness: the default gateway probe", () => {
  it("loads the loopback client on demand and survives having no gateway", async () => {
    // No dependencies argument at all: this is the real default, dynamic import
    // and all. There is no gateway listening under the test runner, so the
    // probe must degrade rather than throw -- and reaching a verdict at all is
    // the proof the import resolved.
    const tool = createFlowdownCheckReadinessTool(root, {});
    const result = await tool.execute("check", { path: flowPath, ingress: INGRESS });
    const answer = JSON.parse(result.content[0].text);
    expect(answer.error).toBeUndefined();
    expect(answer).toMatchObject({ phase: "prebuild" });
  });
});
