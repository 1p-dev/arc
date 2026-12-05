import { describe, expect, it } from "vitest";
import {
  INPUT_PROVENANCE_KIND_VALUES,
  hasInterSessionUserProvenance,
  inputProvenanceAllowsCommands,
  isInterSessionInputProvenance,
  isRemotePeerInputProvenance,
  normalizeInputProvenance,
} from "./input-provenance.js";

/**
 * The fourth kind, and what it must NOT be mistaken for.
 *
 * The case that BITES is `is neither an external user nor another local
 * session`. `external_user` is the flag that suppresses owner-authority
 * inheritance and is also read as "a human typed this into the dashboard";
 * `inter_session` is read as "another LOCAL agent sent this". A remote peer is
 * neither, and reusing either kind would be correct for one reader by accident
 * and wrong for the rest.
 */

const REMOTE = {
  kind: "remote_peer",
  sourceChannel: "a2a",
  sourceTool: "a2a-adapter",
  continuationId: "grant-a:ctx-1",
} as const;

describe("input provenance", () => {
  // THE ONE THAT BITES.
  it("is neither an external user nor another local session", () => {
    expect(isRemotePeerInputProvenance(REMOTE)).toBe(true);
    expect(isInterSessionInputProvenance(REMOTE)).toBe(false);
    expect(hasInterSessionUserProvenance({ role: "user", provenance: REMOTE })).toBe(false);
    expect(normalizeInputProvenance(REMOTE)?.kind).not.toBe("external_user");
  });

  it("carries the grant and context through the existing optional fields", () => {
    expect(normalizeInputProvenance(REMOTE)).toEqual({
      kind: "remote_peer",
      originSessionId: undefined,
      sourceSessionKey: undefined,
      sourceChannel: "a2a",
      sourceTool: "a2a-adapter",
      continuationId: "grant-a:ctx-1",
    });
  });

  // A harness session's report carries its exchange's chain (security review of lane N, finding 1); only a remote
  // peer's message can, and a malformed one is dropped.
  it("keeps a team-chat chain on a remote peer's message only", () => {
    expect(normalizeInputProvenance({ ...REMOTE, chain: { id: "chain-1", hop: 8 } })?.chain).toEqual({
      id: "chain-1",
      hop: 8,
    });
    expect(normalizeInputProvenance({ ...REMOTE, chain: { id: "chain-1", hop: 0 } })?.chain).toBeUndefined();
    expect(
      normalizeInputProvenance({ kind: "inter_session", chain: { id: "chain-1", hop: 8 } })?.chain,
    ).toBeUndefined();
  });

  it("holds exactly four kinds, so a fifth is a deliberate change", () => {
    expect([...INPUT_PROVENANCE_KIND_VALUES]).toEqual([
      "external_user",
      "inter_session",
      "internal_system",
      "remote_peer",
    ]);
  });

  it("still refuses a kind it does not know", () => {
    expect(normalizeInputProvenance({ kind: "remote-peer" })).toBeUndefined();
    expect(isRemotePeerInputProvenance({ kind: "external_user" })).toBe(false);
  });
});

/**
 * A harness agent's session this installation runs, here or on a paired computer, reports to the session that
 * started it through the attributed door (`chat-send-harness.ts`), so its message is `remote_peer` on the MCP
 * channel, named by its own session key. It is one of this installation's own sessions, not a remote peer: on
 * 23 Nov 2026 a reply from Hawk (Codex, on a paired computer) started a turn in main's chat whose `machines` update
 * was refused as a remote peer's (`evt=machines-refused reason=remote-peer`).
 */
const harnessReport = (sessionKey: string) =>
  ({
    kind: "remote_peer",
    sourceChannel: "mcp",
    sourceTool: "player-one-mcp",
    remoteAuthor: { kind: "agent", displayName: "Harness", peerId: `mcp:${sessionKey}` },
    origin: "operator",
  }) as const;
const WREN_HERE = harnessReport("agent:wren:acp:3f0e9a52-5b7c-4d0e-9a51-1c2d3e4f5a6b");
const HAWK_ON_A_PAIRED_COMPUTER = harnessReport("agent:hawk:acp:8c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f");

describe("a harness agent's session of this installation is not a remote peer", () => {
  it.each([
    ["a harness agent here", WREN_HERE],
    ["a harness agent on a paired computer", HAWK_ON_A_PAIRED_COMPUTER],
    ["a report sent between turns, which carries no origin", { ...WREN_HERE, origin: undefined }],
  ])("is not read as a remote peer: %s", (_name, provenance) => {
    expect(isRemotePeerInputProvenance(provenance)).toBe(false);
  });

  it.each([
    ["an instance over A2A", { ...REMOTE, remoteAuthor: { kind: "agent", displayName: "Ada", peerId: "peer-ada" } }],
    [
      "a harness calling in with an API key",
      { ...WREN_HERE, remoteAuthor: { kind: "agent", displayName: "Claude Code", peerId: "mcp:ak_12345" } },
    ],
    [
      "a share member",
      { ...REMOTE, sourceChannel: "share", remoteAuthor: { kind: "agent", displayName: "S", peerId: "share:s1:p1" } },
    ],
    // Hostile: the session's peer id on any door but the harness door's names nobody of this installation.
    ["a harness session's peer id on the A2A channel", { ...WREN_HERE, sourceChannel: "a2a" }],
    ["a harness session's peer id with no channel", { ...WREN_HERE, sourceChannel: undefined }],
    ["no author at all", { kind: "remote_peer", sourceChannel: "mcp" }],
  ])("is still a remote peer: %s", (_name, provenance) => {
    expect(isRemotePeerInputProvenance(provenance)).toBe(true);
  });

  it("still has no command in its words", () => {
    expect(inputProvenanceAllowsCommands(WREN_HERE)).toBe(false);
    expect(inputProvenanceAllowsCommands(HAWK_ON_A_PAIRED_COMPUTER)).toBe(false);
  });
});

describe("whose text may be a command (#773)", () => {
  it("is nobody's on the far side of an instance or a harness key", () => {
    expect(inputProvenanceAllowsCommands(REMOTE)).toBe(false);
    expect(inputProvenanceAllowsCommands({ ...REMOTE, sourceChannel: "mcp", sourceTool: "player-one-mcp" })).toBe(
      false,
    );
  });

  it("stays the operator's, including the owner writing privately in a hosted chat", () => {
    expect(inputProvenanceAllowsCommands(undefined)).toBe(true);
    expect(inputProvenanceAllowsCommands({ kind: "external_user", sourceChannel: "webchat" })).toBe(true);
    expect(
      inputProvenanceAllowsCommands({
        kind: "external_user",
        sourceChannel: "webchat",
        localAuthor: { kind: "owner" },
      }),
    ).toBe(true);
  });

  // An app on the OpenAI-compatible endpoints is somebody else speaking, like a
  // peer (ruling of 2026-09-24): its text is never a command.
  it("answers no for an app's turn on either API surface, named or not", () => {
    expect(inputProvenanceAllowsCommands({ kind: "external_user", sourceChannel: "openai-http" })).toBe(false);
    expect(inputProvenanceAllowsCommands({ kind: "external_user", sourceChannel: "openresponses-http" })).toBe(false);
    expect(
      inputProvenanceAllowsCommands({ kind: "external_user", sourceChannel: "openai-http", app: { name: "Raycast" } }),
    ).toBe(false);
  });

  // The operator's live voice call through those endpoints carries no
  // provenance (`gateway/http-api-provenance.ts`), and the operator's own chat
  // is `external_user` from webchat: both keep their commands.
  it("still answers yes for the operator's voice turn and the operator's own chat", () => {
    expect(inputProvenanceAllowsCommands(undefined)).toBe(true);
    expect(inputProvenanceAllowsCommands({ kind: "external_user", sourceChannel: "webchat" })).toBe(true);
  });

  // T-1205: non-external_user turns (inter_session, internal_system, cron,
  // scheduledJobs, non-user origins) never act as operator slash commands or
  // inline directives, even when stamped with origin: "operator".
  it("answers no for inter_session, internal_system, flows, cron/hook/api/remote origins, and scheduledJobs", () => {
    expect(
      inputProvenanceAllowsCommands({
        kind: "inter_session",
        sourceSessionKey: "agent:main:subagent:worker",
        sourceTool: "teammate",
        origin: "operator",
      }),
    ).toBe(false);
    expect(
      inputProvenanceAllowsCommands({
        kind: "internal_system",
        sourceTool: "timer",
        origin: "operator",
      }),
    ).toBe(false);
    expect(
      inputProvenanceAllowsCommands({
        kind: "internal_system",
        sourceChannel: "flow",
        flow: { name: "Daily digest", runId: "run-7" },
      }),
    ).toBe(false);
    expect(inputProvenanceAllowsCommands({ kind: "external_user", origin: "cron" })).toBe(false);
    expect(inputProvenanceAllowsCommands({ kind: "external_user", origin: "hook" })).toBe(false);
    expect(inputProvenanceAllowsCommands({ kind: "external_user", origin: "api" })).toBe(false);
    expect(inputProvenanceAllowsCommands({ kind: "external_user", origin: "remote" })).toBe(false);
    expect(
      inputProvenanceAllowsCommands({
        kind: "external_user",
        sourceChannel: "webchat",
        scheduledJobs: ["job-1"],
      }),
    ).toBe(false);
  });

  it("still answers yes for an owner Arc app and authentic external_user channel turns", () => {
    expect(
      inputProvenanceAllowsCommands({ kind: "external_user", sourceChannel: "arc-app", origin: "operator" }),
    ).toBe(true);
    expect(
      inputProvenanceAllowsCommands({ kind: "external_user", sourceChannel: "telegram", origin: "operator" }),
    ).toBe(true);
  });
});
