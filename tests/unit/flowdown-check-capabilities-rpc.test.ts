/**
 * `flowdown.checkCapabilities`, the gateway method behind the compile UI.
 *
 * 40 lines with no test naming `handleFlowdownCheckCapabilities`: the tool
 * factory beside it is well covered (flowdown-job-preflight), the RPC entry
 * point never was. Chunk 17, lane 17B, written against the plugin copy and
 * repointed with it.
 *
 * The one worth the suite is `parseCapabilityRestriction`. `available` absent
 * means "no restriction"; `available` present but not an array means "restrict
 * to NOTHING", which is the opposite of ignoring a malformed parameter. A UI
 * sending `available: "channel:email"` instead of `["channel:email"]` gets an
 * empty inventory, and every capability in the flow reads as unavailable.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workspaces = vi.hoisted(() => ({ get: vi.fn() }));
/**
 * The restriction is not echoed in the report, so it is observed where it is
 * actually used: the `requested` field handed to capability resolution.
 */
const inventory = vi.hoisted(() => ({ calls: [] as any[] }));

vi.mock("easy/plugin-sdk/easy-workspaces", () => ({ workspaceGet: workspaces.get }));
/**
 * `resolveFlowPath` lives in flowdown-lint and takes `workspaceGet` from the
 * manager directly, not through the seam above. Both doubles are needed or the
 * handler and the resolver disagree about which Workspaces exist -- and the
 * resolver, being the one that joins the path, is the one that matters here.
 */
vi.mock("../../easyclaw/src/workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  workspaceGet: workspaces.get,
}));
vi.mock("easy/plugin-sdk/easy-flowdown-tools", async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>();
  return {
    ...actual,
    resolveFlowdownCapabilityInventory: (flow: unknown, context: any) => {
      inventory.calls.push(context);
      return actual.resolveFlowdownCapabilityInventory(flow, context);
    },
  };
});

const { handleFlowdownCheckCapabilities } = await import(
  "../../plugin/src/tools/flowdown-check-capabilities.js"
);

const FLOW = `# Flow: Triage

## Steps

### One
Do it.
`;

let root: string;
let flowPath: string;

type Answer = { ok: boolean; data: any };

async function checkCapabilities(params: Record<string, unknown>): Promise<Answer> {
  const answers: Answer[] = [];
  await handleFlowdownCheckCapabilities({
    params,
    respond: (ok: boolean, data: unknown) => answers.push({ ok, data }),
  });
  expect(answers, "responded more than once").toHaveLength(1);
  return answers[0]!;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flowdown-check-capabilities-rpc-"));
  const flowDir = join(root, "flows", "triage");
  mkdirSync(flowDir, { recursive: true });
  flowPath = join(flowDir, "FLOW.md");
  writeFileSync(flowPath, FLOW, "utf8");
  workspaces.get.mockResolvedValue(null);
});

afterEach(() => {
  workspaces.get.mockReset();
  inventory.calls.length = 0;
  rmSync(root, { recursive: true, force: true });
});

describe("flowdown.checkCapabilities: what it refuses", () => {
  it("refuses a call with no path", async () => {
    expect(await checkCapabilities({})).toEqual({ ok: false, data: { error: "missing_path" } });
  });

  /**
   * The refusal names the RESOLVED path, not the raw one. A relative path that
   * resolved somewhere unexpected is the usual cause, and the raw string would
   * hide exactly the fact the operator needs.
   */
  it("names the RESOLVED path when no flow file is there, not the raw one", async () => {
    workspaces.get.mockResolvedValue({ id: "ws-1", name: "Bay", localPath: root });
    const { ok, data } = await checkCapabilities({
      path: "flows/ghost/FLOW.md",
      workspaceId: "ws-1",
    });
    expect(ok).toBe(false);
    expect(data.error).toBe("not_found");
    expect(data.message).toBe(`No flow file at "${join(root, "flows", "ghost", "FLOW.md")}"`);
    expect(data.message).not.toContain('"flows/ghost/FLOW.md"');
  });

  /**
   * A UI that joins the workspace root onto a path already carrying it sends
   * `<root>/` + `<abs>`, i.e. the root twice with a double slash between. That
   * exact spelling is what resolution collapses, so this is a success case
   * rather than a not_found -- and the double slash is load-bearing: the guard
   * matches `local + "/" + local`, which only occurs on the naive join.
   */
  it("collapses a workspace root that a naive join sent twice", async () => {
    workspaces.get.mockResolvedValue({ id: "ws-1", name: "Bay", localPath: root });
    const { ok } = await checkCapabilities({
      path: `${root}/${flowPath}`,
      workspaceId: "ws-1",
    });
    expect(ok).toBe(true);
  });

  it("refuses an ingress contract it cannot parse, and says why", async () => {
    const { ok, data } = await checkCapabilities({
      path: flowPath,
      ingress: [{ kind: "not-a-kind" }],
    });
    expect(ok).toBe(false);
    expect(data.error).toBe("invalid_ingress");
    expect(typeof data.message).toBe("string");
    expect(data.message.length).toBeGreaterThan(0);
  });

  /** An absent contract is not an invalid one: the check runs without it. */
  it("runs with no ingress contract at all", async () => {
    const { ok } = await checkCapabilities({ path: flowPath });
    expect(ok).toBe(true);
  });
});

describe("flowdown.checkCapabilities: the capability restriction", () => {
  it("answers a well-formed report for a flow with no capability lines", async () => {
    const { ok, data } = await checkCapabilities({ path: flowPath });
    expect(ok).toBe(true);
    expect(data).toMatchObject({ ready: expect.any(Boolean) });
    expect(data.operatorPreflight).toBeDefined();
    expect(data.capabilityReportDigest).toEqual(expect.any(String));
  });

  /**
   * The trap. `available` is a RESTRICTION, and a non-array value restricts to
   * the empty set rather than being ignored -- so a UI sending a bare string
   * gets every capability reported unavailable, not an unrestricted check.
   * Pinned as OBSERVED: it is the behaviour, and quietly widening it would let
   * a malformed call pass a compile gate it should not.
   */
  it.each([
    ["a bare string", "channel:email"],
    ["an object", { channel: "email" }],
    ["null", null],
  ])("restricts to nothing when `available` is %s", async (_label, available) => {
    const { ok } = await checkCapabilities({ path: flowPath, available });
    expect(ok).toBe(true);
    expect(inventory.calls.at(-1).requested).toEqual([]);
  });

  it("passes an array of strings through as the restriction", async () => {
    await checkCapabilities({ path: flowPath, available: ["channel:email", "vault:read"] });
    expect(inventory.calls.at(-1).requested).toEqual(["channel:email", "vault:read"]);
  });

  it("drops the non-string members of an available array", async () => {
    await checkCapabilities({
      path: flowPath,
      available: ["channel:email", 7, null, { a: 1 }],
    });
    expect(inventory.calls.at(-1).requested).toEqual(["channel:email"]);
  });

  /**
   * Undefined is the only value that means "do not restrict", and it reaches
   * resolution as undefined rather than as an empty list -- the two are opposite
   * instructions and the boundary between them is one `=== undefined`.
   */
  it("treats an absent `available` differently from an empty array", async () => {
    await checkCapabilities({ path: flowPath });
    expect(inventory.calls.at(-1).requested).toBeUndefined();
    await checkCapabilities({ path: flowPath, available: [] });
    expect(inventory.calls.at(-1).requested).toEqual([]);
  });
});

describe("flowdown.checkCapabilities: resolving the workspace", () => {
  /**
   * With no Workspace the workspaceDir is the flow file's GRANDPARENT --
   * `flows/<name>/FLOW.md` puts the root two levels up. It is an assumption
   * about the v2 layout, and it is what capability resolution scans.
   */
  it("scans the flow file's grandparent when no Workspace was given", async () => {
    await checkCapabilities({ path: flowPath });
    expect(inventory.calls.at(-1)).toMatchObject({
      workspaceId: "",
      workspaceDir: join(root, "flows"),
    });
  });

  /** The caller may name a slug; resolution gets the canonical id and root. */
  it("uses the resolved Workspace's id and local path when it resolves", async () => {
    workspaces.get.mockResolvedValue({ id: "ws-canonical", name: "Bay", localPath: root });
    const { ok } = await checkCapabilities({ path: flowPath, workspaceId: "bay-slug" });
    expect(ok).toBe(true);
    expect(inventory.calls.at(-1)).toMatchObject({
      workspaceId: "ws-canonical",
      workspaceDir: root,
    });
  });

  /**
   * A workspaceId that resolves to nothing is not a refusal: the check runs,
   * keeps the caller's id and falls back to the layout assumption. The
   * Workspace widens capability resolution; it does not gate it.
   */
  it("still runs when the Workspace id resolves to nothing", async () => {
    workspaces.get.mockResolvedValue(null);
    const { ok } = await checkCapabilities({ path: flowPath, workspaceId: "ws-missing" });
    expect(ok).toBe(true);
    expect(inventory.calls.at(-1)).toMatchObject({
      workspaceId: "ws-missing",
      workspaceDir: join(root, "flows"),
    });
  });
});
