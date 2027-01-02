/**
 * Every door a caller the runtime does not vouch for reaches takes an external user's plain provenance or none
 * (T-inside-rule, item 13). Every other kind, origin or marker is the runtime's to stamp. The `agent` method's
 * handler is tested in `server-methods/agent.test.ts`; this file holds the rule itself and the other doors:
 * `chat.send` (the ACP bridge's claim), the A2A peer door, the share door and the MCP door (an API key's harness and
 * a harness session's report).
 */
import { describe, expect, it } from "vitest";
import { clientStatedProvenanceRefusal } from "../sessions/input-provenance.js";
import { turnProvenanceStamp } from "../sessions/message-origin.js";
import { acpBridgeProvenanceRefusal } from "./server-methods/chat-acp-bridge.js";
import { assertAttributedPeerInput } from "./session-input-runtime.js";

/** Every runtime-only field, on an otherwise allowed provenance. */
const RUNTIME_ONLY: Array<[string, Record<string, unknown>]> = [
  ["an origin", { origin: "operator" }],
  ["scheduled jobs", { scheduledJobs: ["job-1"] }],
  ["their makers", { scheduledJobMakers: { "job-1": { writtenBy: "operator" } } }],
  ["withheld owner authority", { ownerAuthorityWithheld: true }],
  ["a harness driver", { driverSessionKey: "agent:main:main" }],
  ["an owner's block", { localAuthor: { kind: "owner" } }],
  ["a flow", { flow: { name: "f", runId: "r" } }],
  ["an app", { app: { name: "arc-live" } }],
  ["a chain", { chain: { id: "c", hop: 1 } }],
  ["another session", { sourceSessionKey: "agent:arc-orch:subagent:lyra" }],
];

describe("the rule for a caller the runtime does not vouch for", () => {
  it("takes none, and an external user's kind, session, channel and tool", () => {
    expect(clientStatedProvenanceRefusal(undefined)).toBeUndefined();
    expect(
      clientStatedProvenanceRefusal({
        kind: "external_user",
        originSessionId: "s",
        sourceChannel: "telegram",
        sourceTool: "card",
      }),
    ).toBeUndefined();
  });

  it.each(["inter_session", "internal_system", "remote_peer"])("refuses the %s kind", (kind) => {
    expect(clientStatedProvenanceRefusal({ kind })).toBeDefined();
  });

  it.each(RUNTIME_ONLY)("refuses %s", (_name, extra) => {
    expect(clientStatedProvenanceRefusal({ kind: "external_user", ...extra })).toBeDefined();
  });

  it("refuses what is not an object", () => {
    for (const value of [null, "external_user", ["external_user"], 1]) {
      expect(clientStatedProvenanceRefusal(value)).toBeDefined();
    }
  });
});

describe("chat.send, from a connection claiming the ACP bridge", () => {
  it("holds it to the rule, on the bridge's own channel", () => {
    expect(
      acpBridgeProvenanceRefusal({
        kind: "external_user",
        originSessionId: "s",
        sourceChannel: "acp",
        sourceTool: "acp",
      }),
    ).toBeUndefined();
    expect(acpBridgeProvenanceRefusal({ kind: "internal_system", sourceChannel: "acp" })).toBeDefined();
    expect(acpBridgeProvenanceRefusal({ kind: "external_user", sourceChannel: "telegram" })).toBeDefined();
    for (const [, extra] of RUNTIME_ONLY) {
      expect(acpBridgeProvenanceRefusal({ kind: "external_user", sourceChannel: "acp", ...extra })).toBeDefined();
    }
  });
});

const peer = (peerId: string, kind: "agent" | "human", extra: Record<string, unknown> = {}) => ({
  kind: "user" as const,
  text: "hello",
  inputProvenance: {
    kind: "remote_peer" as const,
    remoteAuthor: { kind, displayName: "Peer", peerId },
    ...extra,
  },
});

describe("the peer doors", () => {
  const A2A = peer("peer-1", "human", { sourceChannel: "a2a", continuationId: "ctx" });
  const SHARE = peer("share:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222", "agent", {
    sourceChannel: "share",
    continuationId: "share:11111111-1111-4111-8111-111111111111",
  });
  const HARNESS_SESSION = "mcp:agent:claude:acp:11111111-1111-4111-8111-111111111111";

  it("take their own ingress's shape", () => {
    expect(() => assertAttributedPeerInput(A2A as never, "a2a")).not.toThrow();
    expect(() => assertAttributedPeerInput(SHARE as never, "share")).not.toThrow();
  });

  const doorFields: Array<[string, Record<string, unknown>]> = [
    ["a harness driver", { driverSessionKey: "agent:main:main" }],
    ["an owner's block", { localAuthor: { kind: "owner" } }],
    ["a flow", { flow: { name: "f", runId: "r" } }],
    ["an app", { app: { name: "x" } }],
    ["another session", { sourceSessionKey: "agent:main:main" }],
    ["an origin", { origin: "operator" }],
    ["scheduled-job makers", { scheduledJobMakers: { j: { writtenBy: "operator" } } }],
    ["withheld owner authority", { ownerAuthorityWithheld: true }],
  ];

  for (const [name, extra] of doorFields) {
    it(`the A2A and share doors refuse ${name}`, () => {
      expect(() =>
        assertAttributedPeerInput({ ...A2A, inputProvenance: { ...A2A.inputProvenance, ...extra } } as never, "a2a"),
      ).toThrow();
      expect(() =>
        assertAttributedPeerInput(
          { ...SHARE, inputProvenance: { ...SHARE.inputProvenance, ...extra } } as never,
          "share",
        ),
      ).toThrow();
    });
  }

  it("the MCP door takes an origin and jobs only on a harness session's report, never a driver or a flow", () => {
    const report = peer(HARNESS_SESSION, "agent", {
      sourceChannel: "mcp",
      origin: "operator",
      scheduledJobs: ["j"],
      scheduledJobMakers: { j: { makerSessionKey: "agent:main:main", timer: true } },
    });
    expect(() => assertAttributedPeerInput(report as never, "mcp")).not.toThrow();
    for (const extra of [{ driverSessionKey: "agent:main:main" }, { flow: { name: "f", runId: "r" } }]) {
      expect(() =>
        assertAttributedPeerInput(
          { ...report, inputProvenance: { ...report.inputProvenance, ...extra } } as never,
          "mcp",
        ),
      ).toThrow();
    }
  });

  it("takes every field turnProvenanceStamp can write on a harness session's report and refuses each on the other doors", () => {
    type StampField = keyof ReturnType<typeof turnProvenanceStamp>;
    const expectedFields = {
      origin: true,
      scheduledJobs: true,
      scheduledJobMakers: true,
      ownerAuthorityWithheld: true,
    } as const satisfies Record<StampField, true>;
    const stamp = turnProvenanceStamp({
      origin: "operator",
      passedOn: true,
      scheduledJobs: ["j"],
      scheduledJobMakers: { j: { makerSessionKey: "agent:main:main", timer: true } },
      ownerAuthorityWithheld: true,
    });
    expect(Object.keys(stamp).toSorted()).toEqual(Object.keys(expectedFields).toSorted());
    const report = peer(HARNESS_SESSION, "agent", { sourceChannel: "mcp", ...stamp });
    expect(() => assertAttributedPeerInput(report as never, "mcp")).not.toThrow();

    const apiKeyHarness = peer("mcp:ak_laptop", "agent", { sourceChannel: "mcp" });
    for (const [key, value] of Object.entries(stamp)) {
      const extra = { [key]: value };
      expect(() =>
        assertAttributedPeerInput({ ...A2A, inputProvenance: { ...A2A.inputProvenance, ...extra } } as never, "a2a"),
      ).toThrow();
      expect(() =>
        assertAttributedPeerInput(
          { ...SHARE, inputProvenance: { ...SHARE.inputProvenance, ...extra } } as never,
          "share",
        ),
      ).toThrow();
      expect(() =>
        assertAttributedPeerInput(
          { ...apiKeyHarness, inputProvenance: { ...apiKeyHarness.inputProvenance, ...extra } } as never,
          "mcp",
        ),
      ).toThrow();
    }
  });
});
