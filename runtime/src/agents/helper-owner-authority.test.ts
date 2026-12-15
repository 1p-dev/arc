import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSessionStore, mutateSessionStoreEntry } from "../config/sessions/store.js";
import type { TurnOrigin } from "../sessions/message-origin.js";
import { stampSessionOwnerAuthority } from "./command/session-store.js";
import { helperInheritsOwnerAuthority, stampHelperOwnerAuthority } from "./helper-owner-authority.js";
import { resolveSessionOwnerAuthority, type SessionOwnerAuthoritySource } from "./session-owner-authority.js";
import { applyOwnerOnlyToolPolicy } from "./tool-policy.js";
import type { AnyAgentTool } from "./tools/common.js";
import { deviceDenialForOrigin } from "./tools/policy/operator-devices.js";

/**
 * A helper the operator's own chat starts carries the owner flag, so the owner-only tools the device rule
 * lets it use (`nodes` on a paired computer) stay with it. A helper of a phone, channel stranger, hosted, outside or
 * passed-on turn still gets nothing.
 */

const OPERATOR: TurnOrigin = { origin: "operator", passedOn: false };

describe("helperInheritsOwnerAuthority", () => {
  it.each<SessionOwnerAuthoritySource>(["connection", "session-stamp"])(
    "carries it from the operator's own turn (owner by %s, inside origin)",
    (source) => {
      expect(
        helperInheritsOwnerAuthority({ senderIsOwner: true, ownerAuthoritySource: source, origin: OPERATOR }),
      ).toBe(true);
    },
  );

  it.each<[string, TurnOrigin]>([
    ["a phone call", { origin: "phone", passedOn: false }],
    ["a channel contact", { origin: "direct", passedOn: false }],
    ["another instance", { origin: "remote", passedOn: false }],
    ["a hook", { origin: "hook", passedOn: false }],
    ["an API client", { origin: "api", passedOn: false }],
    ["a scheduled job with no inside maker", { origin: "cron", passedOn: false }],
    ["work a channel contact's turn passed on", { origin: "direct", passedOn: true }],
    ["a turn whose records would not read", { origin: "operator", passedOn: false, unreadable: true }],
    ["a system entry whose origin only its door gave", { origin: "operator", passedOn: false, doorDefault: true }],
    ["a turn with no origin", { passedOn: false }],
    [
      "the owner's own message in a group, contact or sandboxed agent's chat",
      { origin: "operator", passedOn: false, sessionRefused: true },
    ],
  ])("never from %s, even with owner authority", (_label, origin) => {
    expect(helperInheritsOwnerAuthority({ senderIsOwner: true, ownerAuthoritySource: "connection", origin })).toBe(
      false,
    );
  });

  // The operator's own work handed through a teammate is inside (`turnIsInside`), so it carries on.
  it("carries it from the operator's work passed on through a teammate", () => {
    expect(
      helperInheritsOwnerAuthority({
        senderIsOwner: true,
        ownerAuthoritySource: "session-stamp",
        origin: { origin: "operator", passedOn: true },
      }),
    ).toBe(true);
  });

  it("never from a non-owner sender inside the operator's tree", () => {
    expect(helperInheritsOwnerAuthority({ senderIsOwner: false, ownerAuthoritySource: "none", origin: OPERATOR })).toBe(
      false,
    );
    expect(helperInheritsOwnerAuthority({ origin: OPERATOR })).toBe(false);
  });

  // Neither arm mints its own session's stamp (`shouldStampSessionOwnerAuthority`), so neither mints a helper's.
  it.each<SessionOwnerAuthoritySource>(["delegated", "owner-turn"])(
    "never from owner authority by %s, which ends with its key or its one turn",
    (source) => {
      expect(
        helperInheritsOwnerAuthority({ senderIsOwner: true, ownerAuthoritySource: source, origin: OPERATOR }),
      ).toBe(false);
    },
  );

  it("never with no origin known for the starting run", () => {
    expect(helperInheritsOwnerAuthority({ senderIsOwner: true, ownerAuthoritySource: "connection" })).toBe(false);
  });
});

describe("stampHelperOwnerAuthority", () => {
  let tempDir = "";
  let storePath = "";

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "helper-owner-authority-"));
    storePath = path.join(tempDir, "sessions.json");
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const HELPER = "agent:main:subagent:a2a-00000000-0000-4000-8000-000000000001";

  async function createHelperRow(): Promise<void> {
    await mutateSessionStoreEntry({
      storePath,
      sessionKey: HELPER,
      mutate: () => ({ sessionId: "helper-1", updatedAt: Date.now(), spawnedBy: "agent:main:main" }),
    });
  }

  const deps = () => ({
    storePathFor: () => storePath,
    stamp: vi.fn((params: { storePath: string; sessionKey: string }) => stampSessionOwnerAuthority(params)),
  });

  it("stamps the helper of the operator's own turn, and its next turn holds the owner-only tools on a write-scoped client", async () => {
    await createHelperRow();
    const d = deps();

    const carried = await stampHelperOwnerAuthority(
      {
        helperSessionKey: HELPER,
        starter: { senderIsOwner: true, ownerAuthoritySource: "connection", origin: OPERATOR },
      },
      d,
    );

    expect(carried).toBe(true);
    const row = loadSessionStore(storePath, "helper-owner-authority.test")[HELPER];
    expect(row?.ownerAuthority).toBe(true);

    // The helper's turns run on the runtime's own write-scoped client with an inter-session provenance, which
    // carries no authority of its own: the stamp is what makes them the owner's.
    const authority = resolveSessionOwnerAuthority({
      sessionOwnerAuthority: row?.ownerAuthority,
      connection: { scopes: ["operator.write"] },
      senderProvenanceKind: "inter_session",
    });
    expect(authority).toEqual({ isOwner: true, source: "session-stamp" });

    // So `nodes` is registered for it, and its device rule (the origin) lets it reach the paired computer.
    const nodes = { name: "nodes", ownerOnly: true, execute: async () => ({}) } as unknown as AnyAgentTool;
    expect(applyOwnerOnlyToolPolicy([nodes], authority.isOwner).map((tool) => tool.name)).toEqual(["nodes"]);
    expect(deviceDenialForOrigin(OPERATOR)).toBeUndefined();
  });

  it("leaves the helper of a non-owner turn unstamped, so `nodes` is stripped from its runs", async () => {
    await createHelperRow();
    const d = deps();

    const carried = await stampHelperOwnerAuthority(
      {
        helperSessionKey: HELPER,
        starter: {
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          origin: { origin: "phone", passedOn: false },
        },
      },
      d,
    );

    expect(carried).toBe(false);
    expect(d.stamp).not.toHaveBeenCalled();
    const row = loadSessionStore(storePath, "helper-owner-authority.test")[HELPER];
    expect(row?.ownerAuthority).toBeUndefined();
    const authority = resolveSessionOwnerAuthority({
      sessionOwnerAuthority: row?.ownerAuthority,
      connection: { scopes: ["operator.write"] },
      senderProvenanceKind: "inter_session",
    });
    expect(authority.isOwner).toBe(false);
    const nodes = { name: "nodes", ownerOnly: true, execute: async () => ({}) } as unknown as AnyAgentTool;
    expect(applyOwnerOnlyToolPolicy([nodes], authority.isOwner)).toEqual([]);
  });

  it("does not create a helper row that is not there", async () => {
    const carried = await stampHelperOwnerAuthority(
      {
        helperSessionKey: HELPER,
        starter: { senderIsOwner: true, ownerAuthoritySource: "connection", origin: OPERATOR },
      },
      deps(),
    );

    expect(carried).toBe(false);
    expect(loadSessionStore(storePath, "helper-owner-authority.test")[HELPER]).toBeUndefined();
  });
});
