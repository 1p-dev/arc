import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeHarnessHandle } from "../acp/harness-client/handle.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import {
  NATIVE_SESSION_HARNESS,
  SESSION_TARGET_VERSION,
  type SessionAcpMeta,
  type SessionEntry,
  type SessionTarget,
} from "../config/sessions/types.js";
import { validateSessionsPatchParams } from "../gateway/protocol/index.js";
import { readStoredSessionTarget, writeSessionTarget } from "./session-target-store.js";
import {
  createSessionTarget,
  isSameSessionTarget,
  parseSessionTarget,
  readSessionTarget,
  sessionTargetMatchesHandle,
  validateSessionTargetForEntry,
} from "./session-target.js";

const NATIVE_KEY = "agent:builder:aa:conv-1";
const ACP_KEY = "agent:builder:acp:conv-2";
const OTHER_ACP_KEY = "agent:builder:acp:conv-3";

function makeAcpMeta(overrides: Partial<SessionAcpMeta> = {}): SessionAcpMeta {
  return {
    backend: "arc",
    agent: "claude",
    runtimeSessionName: encodeHarnessHandle({
      name: ACP_KEY,
      agent: "claude",
      cwd: "/tmp/builder",
      mode: "persistent",
    }),
    mode: "persistent",
    state: "idle",
    lastActivityAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("session-target contract (pure)", () => {
  it("creates and parses a native Arc target bound to session and agent", () => {
    const created = createSessionTarget({
      sessionKey: "  Agent:Builder:AA:Conv-1 ",
      kind: "native",
      recordedAt: 1_700_000_000_100,
    });
    expect(created).toEqual({
      ok: true,
      target: {
        version: SESSION_TARGET_VERSION,
        sessionKey: NATIVE_KEY,
        agentId: "builder",
        kind: "native",
        harness: NATIVE_SESSION_HARNESS,
        recordedAt: 1_700_000_000_100,
      },
    });
    if (created.ok) {
      expect(parseSessionTarget(created.target)).toEqual(created);
    }
  });

  it("creates endpoint-routed harness targets on gateway and sidekick without signIn", () => {
    const gatewayTarget = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1_700_000_000_200,
    });
    expect(gatewayTarget).toEqual({
      ok: true,
      target: {
        version: SESSION_TARGET_VERSION,
        sessionKey: ACP_KEY,
        agentId: "builder",
        kind: "harness",
        harness: "claude",
        place: { kind: "gateway" },
        recordedAt: 1_700_000_000_200,
      },
    });

    const sidekickTarget = createSessionTarget({
      sessionKey: OTHER_ACP_KEY,
      kind: "harness",
      harness: "codex",
      place: { kind: "sidekick", name: "workstation-1", nodeId: "node:ws-1" },
      recordedAt: 1_700_000_000_300,
    });
    expect(sidekickTarget).toEqual({
      ok: true,
      target: {
        version: SESSION_TARGET_VERSION,
        sessionKey: OTHER_ACP_KEY,
        agentId: "builder",
        kind: "harness",
        harness: "codex",
        place: { kind: "sidekick", name: "workstation-1", nodeId: "node:ws-1" },
        recordedAt: 1_700_000_000_300,
      },
    });
  });

  it("creates machine-signed-in harness targets with default and named sign-in homes", () => {
    const defaultHome = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "dev-box", nodeId: "node-abc" },
      signIn: {},
      recordedAt: 1_700_000_000_400,
    });
    expect(defaultHome).toEqual({
      ok: true,
      target: {
        version: SESSION_TARGET_VERSION,
        sessionKey: ACP_KEY,
        agentId: "builder",
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "dev-box", nodeId: "node-abc" },
        signIn: {
          provider: "google-antigravity",
          profileId: "google-antigravity:node-abc",
        },
        recordedAt: 1_700_000_000_400,
      },
    });

    const namedHome = createSessionTarget({
      sessionKey: OTHER_ACP_KEY,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "dev-box", nodeId: "node-abc" },
      signIn: { home: "agy-work" },
      recordedAt: 1_700_000_000_500,
    });
    expect(namedHome).toEqual({
      ok: true,
      target: {
        version: SESSION_TARGET_VERSION,
        sessionKey: OTHER_ACP_KEY,
        agentId: "builder",
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "dev-box", nodeId: "node-abc" },
        signIn: {
          provider: "google-antigravity",
          profileId: "google-antigravity:node-abc~agy-work",
          home: "agy-work",
        },
        recordedAt: 1_700_000_000_500,
      },
    });
  });

  it("records the sign-in's identity anchor at the start, reads old targets without it, and refuses a non-address", () => {
    const withAnchor = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "dev-box", nodeId: "node-abc" },
      signIn: { home: "agy-work", expectedEmail: "coder@example.test" }, // pii-ok
      recordedAt: 1_700_000_000_600,
    });
    expect(withAnchor.ok && withAnchor.target.kind === "harness" && withAnchor.target.signIn).toEqual({
      provider: "google-antigravity",
      profileId: "google-antigravity:node-abc~agy-work",
      home: "agy-work",
      expectedEmail: "coder@example.test", // pii-ok
    });
    // Stored and read back whole.
    const reparsed = withAnchor.ok ? parseSessionTarget(JSON.parse(JSON.stringify(withAnchor.target))) : undefined;
    expect(reparsed).toEqual(withAnchor);
    // A target recorded before the anchor came reads as it always did, and is the same target.
    const without = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "dev-box", nodeId: "node-abc" },
      signIn: { home: "agy-work" },
      recordedAt: 1_700_000_000_700,
    });
    expect(without.ok).toBe(true);
    if (withAnchor.ok && without.ok) {
      expect(isSameSessionTarget(withAnchor.target, without.target)).toBe(true);
    }
    const bad = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "dev-box", nodeId: "node-abc" },
      signIn: { expectedEmail: "not an address" },
    });
    expect(bad).toMatchObject({ ok: false, code: "invalid_sign_in" });
  });

  it("compares semantic equality ignoring recordedAt and sidekick display name", () => {
    const first = createSessionTarget({
      sessionKey: NATIVE_KEY,
      kind: "native",
      recordedAt: 100,
    });
    const second = createSessionTarget({
      sessionKey: NATIVE_KEY,
      kind: "native",
      recordedAt: 200,
    });
    expect(first.ok && second.ok && isSameSessionTarget(first.target, second.target)).toBe(true);

    const sidekickFirst = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "codex",
      place: { kind: "sidekick", name: "workstation-1", nodeId: "node-abc" },
      recordedAt: 100,
    });
    const sidekickRenamed = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "codex",
      place: { kind: "sidekick", name: "workstation-renamed", nodeId: "node-abc" },
      recordedAt: 200,
    });
    const sidekickOtherNode = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "codex",
      place: { kind: "sidekick", name: "workstation-1", nodeId: "node-other" },
      recordedAt: 200,
    });
    expect(
      sidekickFirst.ok && sidekickRenamed.ok && isSameSessionTarget(sidekickFirst.target, sidekickRenamed.target),
    ).toBe(true);
    expect(
      sidekickFirst.ok && sidekickOtherNode.ok && isSameSessionTarget(sidekickFirst.target, sidekickOtherNode.target),
    ).toBe(false);
  });

  it("rejects credential fields and unknown keys on targets, places, and signIn refs", () => {
    const extraTokenField = Object.fromEntries([["token", "unused-test-value"]]);
    const withDisallowedField = parseSessionTarget({
      version: 1,
      sessionKey: NATIVE_KEY,
      agentId: "builder",
      kind: "native",
      harness: "arc",
      recordedAt: 100,
      ...extraTokenField,
    });
    expect(withDisallowedField).toMatchObject({ ok: false, code: "unexpected_field" });

    const withAuthoritySnapshot = createSessionTarget({
      sessionKey: NATIVE_KEY,
      kind: "native",
      recordedAt: 100,
      ...({ poolId: "pool-1", projectId: "proj-1" } as object),
    });
    expect(withAuthoritySnapshot).toMatchObject({ ok: false, code: "unexpected_field" });

    const extraPlaceField = Object.fromEntries([["apiKey", "unused-test-value"]]);
    const withDisallowedPlaceField = parseSessionTarget({
      version: 1,
      sessionKey: ACP_KEY,
      agentId: "builder",
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway", ...extraPlaceField },
      recordedAt: 100,
    });
    expect(withDisallowedPlaceField).toMatchObject({ ok: false, code: "unexpected_field" });

    const extraSignInField = Object.fromEntries([["refreshToken", "unused-test-value"]]);
    const withDisallowedSignInField = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "dev-box", nodeId: "node-abc" },
      signIn: { home: "agy-work", ...extraSignInField },
      recordedAt: 100,
    });
    expect(withDisallowedSignInField).toMatchObject({ ok: false, code: "unexpected_field" });
  });

  it("rejects invalid and conflicting harness, place, sign-in, agent, and session key combinations", () => {
    // Native target cannot bind an ACP key.
    expect(createSessionTarget({ sessionKey: ACP_KEY, kind: "native", recordedAt: 100 })).toMatchObject({
      ok: false,
      code: "session_key_conflict",
    });

    // Native target cannot carry a non-arc harness or place.
    expect(
      parseSessionTarget({
        version: 1,
        sessionKey: NATIVE_KEY,
        agentId: "builder",
        kind: "native",
        harness: "claude",
        recordedAt: 100,
      }),
    ).toMatchObject({ ok: false, code: "invalid_harness" });
    expect(
      parseSessionTarget({
        version: 1,
        sessionKey: NATIVE_KEY,
        agentId: "builder",
        kind: "native",
        harness: "arc",
        place: { kind: "gateway" },
        recordedAt: 100,
      }),
    ).toMatchObject({ ok: false, code: "unexpected_field" });

    // Cross-agent binding and reserved agents refused.
    expect(
      createSessionTarget({ sessionKey: NATIVE_KEY, agentId: "other-agent", kind: "native", recordedAt: 100 }),
    ).toMatchObject({ ok: false, code: "agent_mismatch" });
    expect(createSessionTarget({ sessionKey: "agent:engram:aa:1", kind: "native", recordedAt: 100 })).toMatchObject({
      ok: false,
      code: "invalid_agent",
    });
    expect(
      createSessionTarget({ sessionKey: "agent:passthrough:aa:1", kind: "native", recordedAt: 100 }),
    ).toMatchObject({ ok: false, code: "invalid_agent" });

    // Retired or unknown external harness refused.
    expect(
      parseSessionTarget({
        version: 1,
        sessionKey: ACP_KEY,
        agentId: "builder",
        kind: "harness",
        harness: "gemini",
        place: { kind: "gateway" },
        recordedAt: 100,
      }),
    ).toMatchObject({ ok: false, code: "invalid_harness" });

    // Machine-signed-in harness requires sidekick + signIn.
    expect(
      createSessionTarget({
        sessionKey: ACP_KEY,
        kind: "harness",
        harness: "antigravity",
        place: { kind: "gateway" },
        signIn: {},
        recordedAt: 100,
      }),
    ).toMatchObject({ ok: false, code: "place_conflict" });
    expect(
      createSessionTarget({
        sessionKey: ACP_KEY,
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "dev-box", nodeId: "node-abc" },
        recordedAt: 100,
      }),
    ).toMatchObject({ ok: false, code: "missing_sign_in" });

    // Invalid sign-in home, :via: virtual account, and mismatched node/home profileId refused.
    expect(
      createSessionTarget({
        sessionKey: ACP_KEY,
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "dev-box", nodeId: "node-abc" },
        signIn: { home: "../escape" },
        recordedAt: 100,
      }),
    ).toMatchObject({ ok: false, code: "invalid_sign_in" });
    expect(
      createSessionTarget({
        sessionKey: ACP_KEY,
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "dev-box", nodeId: "node-abc" },
        signIn: { profileId: "google-antigravity:via:cliproxy:main" },
        recordedAt: 100,
      }),
    ).toMatchObject({ ok: false, code: "invalid_sign_in" });
    expect(
      createSessionTarget({
        sessionKey: ACP_KEY,
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "dev-box", nodeId: "node-abc" },
        signIn: { profileId: "google-antigravity:other-node" },
        recordedAt: 100,
      }),
    ).toMatchObject({ ok: false, code: "sign_in_conflict" });
    expect(
      createSessionTarget({
        sessionKey: ACP_KEY,
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "dev-box", nodeId: "node-abc" },
        signIn: { home: "agy-a", profileId: "google-antigravity:node-abc~agy-b" },
        recordedAt: 100,
      }),
    ).toMatchObject({ ok: false, code: "sign_in_conflict" });

    // Endpoint-routed harness cannot carry a fixed signIn.
    expect(
      createSessionTarget({
        sessionKey: ACP_KEY,
        kind: "harness",
        harness: "claude",
        place: { kind: "sidekick", name: "dev-box", nodeId: "node-abc" },
        signIn: { provider: "google-antigravity", profileId: "google-antigravity:node-abc" },
        recordedAt: 100,
      }),
    ).toMatchObject({ ok: false, code: "sign_in_conflict" });

    // Unsupported place kind and malformed nodeId/name refused.
    expect(
      parseSessionTarget({
        version: 1,
        sessionKey: ACP_KEY,
        agentId: "builder",
        kind: "harness",
        harness: "claude",
        place: { kind: "ssh", name: "srv", nodeId: "node-1" },
        recordedAt: 100,
      }),
    ).toMatchObject({ ok: false, code: "invalid_place" });
    expect(
      createSessionTarget({
        sessionKey: ACP_KEY,
        kind: "harness",
        harness: "claude",
        place: { kind: "sidekick", name: "bad\nname", nodeId: "node-1" },
        recordedAt: 100,
      }),
    ).toMatchObject({ ok: false, code: "invalid_place" });
    expect(
      createSessionTarget({
        sessionKey: ACP_KEY,
        kind: "harness",
        harness: "claude",
        place: { kind: "sidekick", name: "dev-box", nodeId: "bad node/id" },
        recordedAt: 100,
      }),
    ).toMatchObject({ ok: false, code: "invalid_place" });
  });

  it("preserves absent semantics on legacy rows and checks consistency with SessionAcpMeta and HarnessHandleState", () => {
    const legacyNative: SessionEntry = { sessionId: "legacy-1", updatedAt: 1 };
    const legacyAcp: SessionEntry = { sessionId: "legacy-2", updatedAt: 1, acp: makeAcpMeta() };
    expect(readSessionTarget({ sessionKey: NATIVE_KEY, entry: legacyNative })).toEqual({ status: "absent" });
    expect(readSessionTarget({ sessionKey: ACP_KEY, entry: legacyAcp })).toEqual({ status: "absent" });

    const nativeTarget = createSessionTarget({ sessionKey: NATIVE_KEY, kind: "native", recordedAt: 100 });
    expect(nativeTarget.ok).toBe(true);
    if (!nativeTarget.ok) {
      return;
    }
    expect(
      validateSessionTargetForEntry({
        sessionKey: NATIVE_KEY,
        target: nativeTarget.target,
        entry: { sessionId: "s1", acp: makeAcpMeta() },
      }),
    ).toMatchObject({ ok: false, code: "acp_metadata_conflict" });

    const agyTarget = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "dev-box", nodeId: "node-abc" },
      signIn: { home: "agy-work" },
      recordedAt: 100,
    });
    expect(agyTarget.ok).toBe(true);
    if (!agyTarget.ok || agyTarget.target.kind !== "harness") {
      return;
    }

    const matchingHandle = {
      name: ACP_KEY,
      agent: "antigravity",
      cwd: "",
      mode: "persistent" as const,
      computer: { name: "dev-box", nodeId: "node-abc", reach: "folder" as const, home: "agy-work" },
    };
    expect(sessionTargetMatchesHandle(agyTarget.target, matchingHandle)).toEqual({ ok: true });

    const matchingAcp = makeAcpMeta({
      agent: "antigravity",
      runtimeSessionName: encodeHarnessHandle(matchingHandle),
    });
    expect(
      readSessionTarget({
        sessionKey: ACP_KEY,
        entry: { sessionId: "s2", acp: matchingAcp, sessionTarget: agyTarget.target },
      }),
    ).toEqual({ status: "valid", target: agyTarget.target });

    // Conflicting handle home must fail closed.
    const wrongHomeAcp = makeAcpMeta({
      agent: "antigravity",
      runtimeSessionName: encodeHarnessHandle({
        ...matchingHandle,
        computer: { ...matchingHandle.computer, home: "other-home" },
      }),
    });
    expect(
      readSessionTarget({
        sessionKey: ACP_KEY,
        entry: { sessionId: "s2", acp: wrongHomeAcp, sessionTarget: agyTarget.target },
      }),
    ).toMatchObject({ status: "invalid", code: "handle_conflict" });

    // Gateway handle on a sidekick target must fail closed.
    expect(
      sessionTargetMatchesHandle(agyTarget.target, {
        name: ACP_KEY,
        agent: "antigravity",
        cwd: "/tmp/local",
        mode: "persistent",
      }),
    ).toMatchObject({ ok: false, code: "handle_conflict" });

    // Legacy acpx:v1: handle prefix decodes through the same handle helper.
    const legacyAcpxHandle = `acpx:v1:${Buffer.from(
      JSON.stringify({
        name: ACP_KEY,
        agent: "claude",
        cwd: "/tmp/builder",
        mode: "persistent",
        acpxRecordId: "rec-1",
      }),
      "utf8",
    ).toString("base64url")}`;
    const claudeTarget = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 100,
    });
    expect(claudeTarget.ok).toBe(true);
    if (claudeTarget.ok) {
      expect(
        readSessionTarget({
          sessionKey: ACP_KEY,
          entry: {
            sessionId: "s-acpx",
            acp: makeAcpMeta({ runtimeSessionName: legacyAcpxHandle }),
            sessionTarget: claudeTarget.target,
          },
        }),
      ).toEqual({ status: "valid", target: claudeTarget.target });
    }

    // Cross-session copied target must fail closed.
    expect(
      readSessionTarget({
        sessionKey: OTHER_ACP_KEY,
        entry: { sessionId: "s3", sessionTarget: agyTarget.target },
      }),
    ).toMatchObject({ status: "invalid", code: "session_key_mismatch" });
  });

  it("rejects caller-supplied sessionTarget on the sessions.patch gateway protocol schema", () => {
    const valid = validateSessionsPatchParams({
      key: NATIVE_KEY,
      label: "Ordinary patch",
    });
    expect(valid).toBe(true);

    const injected = validateSessionsPatchParams({
      key: NATIVE_KEY,
      sessionTarget: {
        version: 1,
        sessionKey: NATIVE_KEY,
        agentId: "builder",
        kind: "native",
        harness: "arc",
        recordedAt: 100,
      },
    });
    expect(injected).toBe(false);
  });
});

describe("session-target scoped persistence and concurrency", () => {
  let root: string;
  let storePath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "session-target-store-"));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    const dir = path.join(root, "agents", "builder", "sessions");
    fs.mkdirSync(dir, { recursive: true });
    storePath = path.join(dir, "sessions.json");
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("reads absent on legacy rows, commits once with matching expectedSessionId, and reads back", async () => {
    await SessionStore.upsert(storePath, NATIVE_KEY, {
      sessionId: "sess-1",
      updatedAt: 10,
      poolId: "pool-existing",
      model: "claude-sonnet-4-5",
      modelProvider: "anthropic",
    } as SessionEntry);

    expect(readStoredSessionTarget({ sessionKey: NATIVE_KEY, storePath })).toEqual({ status: "absent" });

    const created = createSessionTarget({
      sessionKey: NATIVE_KEY,
      kind: "native",
      recordedAt: 1_700_000_001_000,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }

    const written = await writeSessionTarget({
      sessionKey: NATIVE_KEY,
      expectedSessionId: "sess-1",
      target: created.target,
      storePath,
    });
    expect(written).toEqual({ ok: true, target: created.target, created: true });
    expect(readStoredSessionTarget({ sessionKey: NATIVE_KEY, storePath })).toEqual({
      status: "valid",
      target: created.target,
    });
    // Existing metadata owners remain untouched on the row.
    expect(SessionStore.get(storePath, NATIVE_KEY)).toMatchObject({
      poolId: "pool-existing",
      model: "claude-sonnet-4-5",
      modelProvider: "anthropic",
    });
  });

  it("refuses a late first-start writer after a reset generates a new sessionId under the same key", async () => {
    await SessionStore.upsert(storePath, NATIVE_KEY, {
      sessionId: "sess-old",
      updatedAt: 10,
    } as SessionEntry);

    // Simulates gateway/session-reset-service.ts minting a replacement row with a new sessionId under the same key.
    await SessionStore.replace(storePath, NATIVE_KEY, {
      sessionId: "sess-new",
      updatedAt: 20,
    } as SessionEntry);

    const lateTarget = createSessionTarget({
      sessionKey: NATIVE_KEY,
      kind: "native",
      recordedAt: 1_700_000_002_000,
    });
    expect(lateTarget.ok).toBe(true);
    if (!lateTarget.ok) {
      return;
    }

    const staleWrite = await writeSessionTarget({
      sessionKey: NATIVE_KEY,
      expectedSessionId: "sess-old",
      target: lateTarget.target,
      storePath,
    });
    expect(staleWrite).toMatchObject({ ok: false, code: "session_id_mismatch" });
    expect(readStoredSessionTarget({ sessionKey: NATIVE_KEY, storePath })).toEqual({ status: "absent" });
    expect(SessionStore.get(storePath, NATIVE_KEY)?.updatedAt).toBe(20);

    // A writer bound to the replacement row's sessionId still succeeds.
    const freshWrite = await writeSessionTarget({
      sessionKey: NATIVE_KEY,
      expectedSessionId: "sess-new",
      target: lateTarget.target,
      storePath,
    });
    expect(freshWrite).toEqual({ ok: true, target: lateTarget.target, created: true });
  });

  it("treats retrying an identical selection with another recordedAt as idempotent with no rewrite", async () => {
    await SessionStore.upsert(storePath, ACP_KEY, {
      sessionId: "sess-acp-1",
      updatedAt: 10,
      acp: makeAcpMeta(),
    } as SessionEntry);

    const first = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1_700_000_003_000,
    });
    const retry = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1_700_000_099_999,
    });
    expect(first.ok && retry.ok).toBe(true);
    if (!first.ok || !retry.ok) {
      return;
    }

    // Stamp an earlier updatedAt via Date.now spy so any rewrite via mergeSessionEntry would visibly advance it.
    const nowSpy = vi.spyOn(Date, "now");
    try {
      nowSpy.mockReturnValue(1_700_000_003_000);
      const firstWrite = await writeSessionTarget({
        sessionKey: ACP_KEY,
        expectedSessionId: "sess-acp-1",
        target: first.target,
        storePath,
      });
      expect(firstWrite).toEqual({ ok: true, target: first.target, created: true });

      const storedAfterFirst = SessionStore.get(storePath, ACP_KEY)!;
      expect(storedAfterFirst.updatedAt).toBe(1_700_000_003_000);

      nowSpy.mockReturnValue(1_700_000_999_999);
      const retryWrite = await writeSessionTarget({
        sessionKey: ACP_KEY,
        expectedSessionId: "sess-acp-1",
        target: retry.target,
        storePath,
      });
      expect(retryWrite).toEqual({ ok: true, target: first.target, created: false });

      const storedAfterRetry = SessionStore.get(storePath, ACP_KEY)!;
      expect(storedAfterRetry.sessionTarget?.recordedAt).toBe(1_700_000_003_000);
      expect(storedAfterRetry.updatedAt).toBe(1_700_000_003_000);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("treats retrying a sidekick target with the same nodeId and a renamed display name as idempotent without changing the stored target", async () => {
    await SessionStore.upsert(storePath, ACP_KEY, {
      sessionId: "sess-sidekick-1",
      updatedAt: 10,
    } as SessionEntry);

    const first = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "codex",
      place: { kind: "sidekick", name: "workstation-old", nodeId: "node-abc" },
      recordedAt: 1_700_000_004_000,
    });
    const renamed = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "codex",
      place: { kind: "sidekick", name: "workstation-new", nodeId: "node-abc" },
      recordedAt: 1_700_000_099_000,
    });
    expect(first.ok && renamed.ok).toBe(true);
    if (!first.ok || !renamed.ok) {
      return;
    }

    const nowSpy = vi.spyOn(Date, "now");
    try {
      nowSpy.mockReturnValue(1_700_000_004_000);
      const firstWrite = await writeSessionTarget({
        sessionKey: ACP_KEY,
        expectedSessionId: "sess-sidekick-1",
        target: first.target,
        storePath,
      });
      expect(firstWrite).toEqual({ ok: true, target: first.target, created: true });

      nowSpy.mockReturnValue(1_700_000_099_000);
      const retryWrite = await writeSessionTarget({
        sessionKey: ACP_KEY,
        expectedSessionId: "sess-sidekick-1",
        target: renamed.target,
        storePath,
      });
      expect(retryWrite).toEqual({ ok: true, target: first.target, created: false });

      const stored = SessionStore.get(storePath, ACP_KEY)!;
      expect(stored.sessionTarget).toEqual(first.target);
      expect(stored.updatedAt).toBe(1_700_000_004_000);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("rejects switching a live session to a different target, missing rows, blank sessionId, and corrupt existing targets", async () => {
    const claudeGateway = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 100,
    });
    const codexGateway = createSessionTarget({
      sessionKey: ACP_KEY,
      kind: "harness",
      harness: "codex",
      place: { kind: "gateway" },
      recordedAt: 200,
    });
    expect(claudeGateway.ok && codexGateway.ok).toBe(true);
    if (!claudeGateway.ok || !codexGateway.ok) {
      return;
    }

    // Missing row never creates an orphan session.
    expect(
      await writeSessionTarget({
        sessionKey: ACP_KEY,
        expectedSessionId: "sess-missing",
        target: claudeGateway.target,
        storePath,
      }),
    ).toMatchObject({ ok: false, code: "session_not_found" });
    expect(SessionStore.get(storePath, ACP_KEY)).toBeUndefined();

    // Blank expectedSessionId refused.
    expect(
      await writeSessionTarget({
        sessionKey: ACP_KEY,
        expectedSessionId: "   ",
        target: claudeGateway.target,
        storePath,
      }),
    ).toMatchObject({ ok: false, code: "invalid_session_id" });

    // Commit Claude on gateway, then refuse switching to Codex.
    await SessionStore.upsert(storePath, ACP_KEY, {
      sessionId: "sess-live",
      updatedAt: 10,
      acp: makeAcpMeta(),
    } as SessionEntry);
    expect(
      await writeSessionTarget({
        sessionKey: ACP_KEY,
        expectedSessionId: "sess-live",
        target: claudeGateway.target,
        storePath,
      }),
    ).toEqual({ ok: true, target: claudeGateway.target, created: true });

    expect(
      await writeSessionTarget({
        sessionKey: ACP_KEY,
        expectedSessionId: "sess-live",
        target: codexGateway.target,
        storePath,
      }),
    ).toMatchObject({ ok: false, code: "target_conflict" });
    expect(readStoredSessionTarget({ sessionKey: ACP_KEY, storePath })).toEqual({
      status: "valid",
      target: claudeGateway.target,
    });

    // Corrupt existing stored target fails closed on both read and write.
    await SessionStore.replace(storePath, OTHER_ACP_KEY, {
      sessionId: "sess-corrupt",
      updatedAt: 10,
      sessionTarget: { version: 1, kind: "harness", harness: "gemini" } as unknown as SessionTarget,
    } as SessionEntry);
    expect(readStoredSessionTarget({ sessionKey: OTHER_ACP_KEY, storePath })).toMatchObject({
      status: "invalid",
      code: "invalid_session_key",
    });
    const replacement = createSessionTarget({
      sessionKey: OTHER_ACP_KEY,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 300,
    });
    expect(replacement.ok).toBe(true);
    if (replacement.ok) {
      expect(
        await writeSessionTarget({
          sessionKey: OTHER_ACP_KEY,
          expectedSessionId: "sess-corrupt",
          target: replacement.target,
          storePath,
        }),
      ).toMatchObject({ ok: false, code: "existing_target_invalid" });
    }
  });
});
