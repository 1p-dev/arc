/**
 * The Flowdown compile-admission gate (chunk 19 pin, before it moves).
 *
 * `verifyFlowdownWorkflowRequest` is what stands between a caller-supplied
 * workflow record and a compile actually starting, and it had no test at all.
 * Everything it refuses is a way a build could otherwise begin on terms the
 * server never agreed to, so the pins are the refusals -- each one asserted by
 * its machine-readable `error`, because that is what callers branch on.
 *
 * The whole verification is a chain: the kind, the operation, the credential
 * identities, the base-build pairing, the flow path, the operator pre-flight
 * permit, the revision base, the readiness report and the dispatch permit. It
 * short-circuits at the first refusal, so each case seeds everything ahead of
 * its own step and nothing behind it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listFlowConnectionCapabilities: vi.fn(async () => ({}) as Record<string, unknown>),
  checkFlowdownCredentialIdentities: vi.fn(() => ({ ok: true }) as Record<string, unknown>),
  resolveAgentFlowPath: vi.fn(async () => ({ resolved: "/ws/flow.md", workspaceRoot: "/ws" })),
}));

vi.mock("easy/plugin-sdk/easy-flowdown", async (importOriginal) => ({
  ...(await importOriginal<typeof import("easy/plugin-sdk/easy-flowdown")>()),
  listFlowConnectionCapabilities: mocks.listFlowConnectionCapabilities,
}));
vi.mock("easy/plugin-sdk/easy-tool-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("easy/plugin-sdk/easy-tool-registry")>()),
  checkFlowdownCredentialIdentities: mocks.checkFlowdownCredentialIdentities,
}));
vi.mock("easy/plugin-sdk/easy-flowdown-tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("easy/plugin-sdk/easy-flowdown-tools")>()),
  resolveAgentFlowPath: mocks.resolveAgentFlowPath,
}));

const { verifyFlowdownWorkflowRequest } = await import(
  "../../plugin/src/flowdownWorkflowVerification.js"
);

const CALLER = { agentId: "coord", sessionKey: "agent:coord:1" } as never;

function request(over: Record<string, unknown> = {}): never {
  return {
    kind: "flowdown-compile",
    operation: "compile",
    flowPath: "flow.md",
    workspaceId: "ws-1",
    credentials: [],
    ...over,
  } as never;
}

async function verify(over: Record<string, unknown> = {}) {
  return verifyFlowdownWorkflowRequest({
    workflow: request(over),
    workspaceDir: "/ws",
    callerContext: CALLER,
    projectId: "proj-1",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listFlowConnectionCapabilities.mockResolvedValue({});
  mocks.checkFlowdownCredentialIdentities.mockReturnValue({ ok: true });
  mocks.resolveAgentFlowPath.mockResolvedValue({ resolved: "/ws/flow.md", workspaceRoot: "/ws" });
});

describe("what the gate refuses before it looks at anything else", () => {
  it("refuses a workflow that is not a Flowdown compile record", async () => {
    // A permit from flowdown_check_capabilities is the only way in; anything
    // else is a caller inventing its own admission.
    const result = await verify({ kind: "something-else" });
    expect(result).toMatchObject({ ok: false, error: "flowdown_preflight_required" });
  });

  it("refuses an operation it does not know", async () => {
    const result = await verify({ operation: "delete" });
    expect(result).toMatchObject({ ok: false, error: "flowdown_operation_invalid" });
  });

  it("passes a credential-identity refusal straight through, code and sentence", async () => {
    // #604: the seal is the only channel that reaches the compiler worker, so
    // an incomplete identity here becomes a build refused after the artifact
    // is written and every test has passed. It is refused up front instead.
    mocks.checkFlowdownCredentialIdentities.mockReturnValue({
      ok: false,
      error: "flowdown_credential_identity_missing",
      message: "adapter slack has no identity",
    });

    const result = await verify();
    expect(result).toMatchObject({
      ok: false,
      error: "flowdown_credential_identity_missing",
      message: "adapter slack has no identity",
    });
  });

  it("judges credentials against the live catalogue, not a static list", async () => {
    mocks.listFlowConnectionCapabilities.mockResolvedValue({ slack: { send: true } });
    await verify({ credentials: [{ adapter: "slack" }] });

    expect(mocks.checkFlowdownCredentialIdentities).toHaveBeenCalledWith(
      [{ adapter: "slack" }],
      expect.objectContaining({ catalogueAdapters: ["slack"] }),
    );
  });
});

describe("the base-build pairing", () => {
  it("refuses a revision that does not name the build it corrects", async () => {
    const result = await verify({ operation: "revise" });
    expect(result).toMatchObject({ ok: false, error: "flowdown_revision_base_required" });
  });

  it("refuses a compile that names one", async () => {
    // The other direction, and it matters: a compile carrying a base build is
    // a revision in disguise, and would skip the revision checks entirely.
    const result = await verify({ baseBuildId: "build-7" });
    expect(result).toMatchObject({ ok: false, error: "flowdown_revision_base_unexpected" });
  });

  it("treats a blank base build as absent", async () => {
    const result = await verify({ operation: "revise", baseBuildId: "   " });
    expect(result).toMatchObject({ ok: false, error: "flowdown_revision_base_required" });
  });
});

describe("resolving the flow source", () => {
  it("refuses when the source cannot be resolved for this Project, and says why", async () => {
    mocks.resolveAgentFlowPath.mockRejectedValue(new Error("outside the workspace"));

    const result = await verify();
    expect(result).toMatchObject({ ok: false, error: "flowdown_preflight_invalid" });
    expect((result as { message: string }).message).toContain("outside the workspace");
  });

  it("resolves against the caller's own Project, never a bare path", async () => {
    // The Project boundary: the resolver is handed the caller context and the
    // project id, so a flow path cannot address another customer's workspace.
    await verify();
    expect(mocks.resolveAgentFlowPath).toHaveBeenCalledWith(
      expect.objectContaining({
        rawPath: "flow.md",
        workspaceId: "ws-1",
        workspaceDir: "/ws",
        context: expect.objectContaining({ projectId: "proj-1" }),
      }),
    );
  });

  it("stops at the first refusal rather than resolving anything after it", async () => {
    // The control for the chain: a workflow refused on its kind must not have
    // reached the catalogue or the resolver at all.
    await verify({ kind: "something-else" });
    expect(mocks.listFlowConnectionCapabilities).not.toHaveBeenCalled();
    expect(mocks.resolveAgentFlowPath).not.toHaveBeenCalled();
  });
});
