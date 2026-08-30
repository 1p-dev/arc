/**
 * #606: acceptance must open what it certifies.
 *
 * A build passed 5/5 acceptance runs on mai today and failed its first real
 * start with `binding_mismatch` before any Gmail call, because the smoke
 * substitutes an empty vault invocation -- "binding gate passed" meant "the
 * JSON parsed". The dry-open opens each declared credential AS THE FLOW
 * PRINCIPAL, makes no call, releases.
 *
 * The four cases the ruling named, plus the discriminator that decides them:
 * a definite denial refuses; a missing grant withholds; a transient denial
 * withholds; a probe error is never a refusal. And every opened session is
 * released, even when the probe then decides against the binding.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dryOpenFlowVaultBindings,
  setFlowArtifactRuntimeDependenciesForTests,
} from "../../easyclaw/src/flowdown/runtime/artifact-runner.js";

const WS = "8175bfe5-516b-44ca-89cb-751c32e70859";
const FLOW = "inbox-day-count-proof";
const PROJECT = "00000000-0000-0000-0000-000000000000";
const FLOW_PRINCIPAL = `flow:${WS}:${FLOW}`;

/** What the gateway throws: name + reason, not an importable class. */
function denial(reason: string, detail?: string): Error {
  const error = new Error("Vault access denied") as Error & { reason: string; detail?: string };
  error.name = "VaultAccessDeniedError";
  error.reason = reason;
  if (detail) error.detail = detail;
  return error;
}

/** Verbatim shape from the two accepted-then-denied builds. */
const CHAT_MINTED = {
  name: "gmail_readonly",
  bindingId: "8eb56b09-90ec-45d2-b7fc-77ff355597f8",
  consumer: "google-workspace",
  purpose: "read-only Gmail message listing for a single date count",
};

function fakeService(openUseSession: (...args: unknown[]) => Promise<unknown>) {
  const released: string[] = [];
  return {
    released,
    service: {
      openUseSession,
      releaseUseSession: (_context: unknown, sessionId: string) => {
        released.push(sessionId);
        return true;
      },
    },
  };
}

const fakeBroker = { register: vi.fn(), revoke: vi.fn(async () => 0) } as any;

function arrange(openUseSession: (...args: unknown[]) => Promise<unknown>) {
  const fake = fakeService(openUseSession);
  setFlowArtifactRuntimeDependenciesForTests({
    platform: "linux",
    installationProfile: "vault-native",
    ensurePrincipal: async ({ agentId }) => ({
      status: "isolated",
      principal: {
        agentId,
        principalKey: agentId,
        username: "flow-probe",
        uid: 20001,
        gid: 20001,
        homeDir: "/tmp/flow-probe",
        shell: "/bin/sh",
        identityFile: "/tmp/flow-probe/id",
        runtimeIdentity: "runtime:flow-probe",
      },
    }),
    getService: async () => fake.service as any,
    broker: fakeBroker,
  });
  return fake;
}

beforeEach(() => {
  fakeBroker.register.mockReset();
  fakeBroker.revoke.mockReset();
});
afterEach(() => setFlowArtifactRuntimeDependenciesForTests(null));

describe("#606 credential acceptance opens what it certifies", () => {
  it("refuses a binding the flow principal can never open, naming the mismatch", async () => {
    const open = vi.fn(async (..._args: unknown[]) => {
      throw denial(
        "binding_mismatch",
        `binding belongs to agent:main in ${PROJECT} but the caller is ${FLOW_PRINCIPAL} in ${PROJECT}`,
      );
    });
    arrange(open);

    const [outcome] = await dryOpenFlowVaultBindings({
      workspaceId: WS, flowName: FLOW, projectId: PROJECT, attemptId: "t1",
      definitions: [CHAT_MINTED],
    });

    expect(outcome).toMatchObject({ name: "gmail_readonly", status: "refused", reason: "binding_mismatch" });
    if (outcome.status !== "refused") return;
    expect(outcome.message).toContain("can never be opened by flow:");
    expect(outcome.message).toContain("binding belongs to agent:main");
    // And it probed AS THE FLOW, under the build's project -- the identity the
    // run will actually use, not the chat's or the acceptance run's default.
    const context = open.mock.calls[0]![0] as any;
    expect(context.principalId).toBe(FLOW_PRINCIPAL);
    expect(context.projectId).toBe(PROJECT);
    expect(context.consumer).toBe(CHAT_MINTED.consumer);
    expect(context.purpose).toBe(CHAT_MINTED.purpose);
    expect(context.runtimeIdentity).toBe("runtime:flow-probe");
  });

  it("accepts a binding the flow principal owns, and releases the session it opened", async () => {
    const fake = arrange(async () => ({
      session: { id: "sess-1", expiresAt: Date.now() + 60_000 },
      binding: { limits: { maxConcurrentRequests: 1 }, policy: { protocol: "http", transport: "structured" } },
      capability: { kind: "http" },
    }));

    const [outcome] = await dryOpenFlowVaultBindings({
      workspaceId: WS, flowName: FLOW, projectId: PROJECT, attemptId: "t2",
      definitions: [{ ...CHAT_MINTED, bindingId: "flow-owned-binding" }],
    });

    expect(outcome).toEqual({ name: "gmail_readonly", status: "openable" });
    // The whole point of "no call made, close it": nothing lingers.
    expect(fake.released).toEqual(["sess-1"]);
    expect(fakeBroker.revoke).toHaveBeenCalledWith("session", "sess-1");
  });

  it("withholds, not refuses, when the flow has no use grant yet for a connection", async () => {
    // A connectionRef resolves through prepareUse, whose requestUse denies
    // policy_denied when the flow principal has no grant. Same code as a real
    // policy refusal -- the STEP is the discriminator: the operator can grant
    // a connection; nothing re-homes a wrong-principal binding.
    arrange(async () => { throw new Error("should not reach openUseSession"); });
    const { configureFlowConnectionRuntime } = await import("../../easyclaw/src/flowdown/runtime/artifact-runner.js");
    configureFlowConnectionRuntime({
      prepareUse: async () => { throw denial("policy_denied"); },
    } as any);
    try {
      const [outcome] = await dryOpenFlowVaultBindings({
        workspaceId: WS, flowName: FLOW, projectId: PROJECT, attemptId: "t3",
        definitions: [{
          name: "gmail_readonly",
          connectionRef: { source: "connection", provider: "easy", adapter: "google-workspace", id: "e0ebb2ad" },
          capability: "gmail.readonly",
          access: "readonly",
        }],
      });
      expect(outcome).toMatchObject({ status: "pending_approval", reason: "policy_denied" });
      if (outcome.status !== "pending_approval") return;
      expect(outcome.message).toContain("has no use grant for flow:");
      expect(outcome.message).toContain("once the operator grants it");
    } finally {
      configureFlowConnectionRuntime(undefined);
    }
  });

  it("treats a missing use grant at the open step as pending approval, the same as at resolve", async () => {
    // policy_denied at openUseSession means "no use grant on the item for the
    // flow principal" -- the identical grantable condition the resolve step
    // reports, arriving by a different door because the binding already
    // existed. Refusing here would make the same tenant, item and missing
    // grant a soft withhold via connectionRef and a hard failure via bindingId.
    arrange(async () => { throw denial("policy_denied"); });
    const [outcome] = await dryOpenFlowVaultBindings({
      workspaceId: WS, flowName: FLOW, projectId: PROJECT, attemptId: "t3b",
      definitions: [{ ...CHAT_MINTED, bindingId: "flow-owned-but-ungranted" }],
    });
    expect(outcome).toMatchObject({ status: "pending_approval", reason: "policy_denied" });
    expect(outcome.status).not.toBe("refused");
  });

  it("refuses a binding that opens but carries proxy transport: the run path will reject it", async () => {
    // What oc_vault request mints (#607). It opens as the flow principal if the
    // principal matches, and the first real start then throws on the structured
    // policy check. Acceptance certifying that is #606's own sentence.
    const fake = arrange(async () => ({
      session: { id: "sess-proxy", expiresAt: Date.now() + 60_000 },
      binding: { limits: { maxConcurrentRequests: 1 }, policy: { protocol: "http", transport: "proxy" } },
      capability: { kind: "http" },
    }));
    const [outcome] = await dryOpenFlowVaultBindings({
      workspaceId: WS, flowName: FLOW, projectId: PROJECT, attemptId: "t3c",
      definitions: [CHAT_MINTED],
    });
    expect(outcome).toMatchObject({ status: "refused", reason: "policy_transport" });
    if (outcome.status !== "refused") return;
    expect(outcome.message).toContain("http/proxy");
    expect(outcome.message).toContain("structured HTTP broker policy");
    // Refused, but the session it opened to find out is still released.
    expect(fake.released).toEqual(["sess-proxy"]);
  });

  it("treats an expired or unavailable binding as withheld, not refused", async () => {
    arrange(async () => { throw denial("binding_expired"); });
    const [outcome] = await dryOpenFlowVaultBindings({
      workspaceId: WS, flowName: FLOW, projectId: PROJECT, attemptId: "t4",
      definitions: [CHAT_MINTED],
    });
    expect(outcome).toMatchObject({ status: "withheld", reason: "binding_expired" });
  });

  it("never refuses on a probe error: a broker fault says nothing about the binding", async () => {
    arrange(async () => { throw new Error("broker control socket closed"); });
    const [outcome] = await dryOpenFlowVaultBindings({
      workspaceId: WS, flowName: FLOW, projectId: PROJECT, attemptId: "t5",
      definitions: [CHAT_MINTED],
    });
    expect(outcome.status).toBe("error");
    expect(outcome.status).not.toBe("refused");
  });

  it("reports every credential as error when isolation itself is unavailable", async () => {
    setFlowArtifactRuntimeDependenciesForTests({
      platform: "linux",
    installationProfile: "vault-native",
      ensurePrincipal: async () => ({ status: "unavailable", reason: "no sandbox on this host" }),
      getService: async () => ({}) as any,
    });
    const outcomes = await dryOpenFlowVaultBindings({
      workspaceId: WS, flowName: FLOW, projectId: PROJECT, attemptId: "t6",
      definitions: [CHAT_MINTED, { ...CHAT_MINTED, name: "second" }],
    });
    expect(outcomes.map((o) => o.status)).toEqual(["error", "error"]);
  });
});
