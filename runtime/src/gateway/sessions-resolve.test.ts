import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { applySessionsPatchToStore } from "./sessions-patch.js";
import { resolveSessionKeyFromResolveParams } from "./sessions-resolve.js";

/**
 * `sessions.resolve` over a real (tiny) SQLite store.
 *
 * Before #727 every arm but `key` materialised the combined store and filtered
 * it in JavaScript, and this file could test that filter as a pure function. The
 * arms are indexed point queries now, so the test seeds the store instead: what
 * is worth pinning is which row wins, not how the candidates were gathered. The
 * scale behaviour (10k sessions, the wall-time budget, no whole read) lives in
 * `sessions-rpc-scale.test.ts`.
 */

let tempRoot: string;
let stateDir: string;
let cfg: PlayerOneConfig;
let previousStateDir: string | undefined;

function seed(agentId: string, rows: Record<string, SessionEntry>): void {
  const dir = path.join(stateDir, "agents", agentId, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify(rows), "utf8");
}

beforeEach(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-resolve-"));
  stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  cfg = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: {
      list: [{ id: "main", default: true }, { id: "codex" }],
    },
  } as PlayerOneConfig;
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

describe("sessions.resolve", () => {
  it("rejects more than one selector, and none at all", async () => {
    expect(await resolveSessionKeyFromResolveParams({ cfg, p: { key: "agent:main:a", label: "x" } })).toMatchObject({
      ok: false,
    });
    expect(await resolveSessionKeyFromResolveParams({ cfg, p: {} })).toMatchObject({ ok: false });
  });

  it("resolves an exact key", async () => {
    seed("main", { "agent:main:a": { sessionId: "s-a", updatedAt: 1 } as SessionEntry });
    expect(await resolveSessionKeyFromResolveParams({ cfg, p: { key: "agent:main:a" } })).toEqual({
      ok: true,
      key: "agent:main:a",
    });
  });

  it("resolves by sessionId, and by a key given in the sessionId slot", async () => {
    seed("codex", { "agent:codex:b": { sessionId: "s-b", updatedAt: 2 } as SessionEntry });
    expect(await resolveSessionKeyFromResolveParams({ cfg, p: { sessionId: "s-b" } })).toEqual({
      ok: true,
      key: "agent:codex:b",
    });
    expect(await resolveSessionKeyFromResolveParams({ cfg, p: { sessionId: "agent:codex:b" } })).toEqual({
      ok: true,
      key: "agent:codex:b",
    });
  });

  it("canonicalises a bare stored key under its own agent", async () => {
    seed("codex", { bare: { sessionId: "s-bare", updatedAt: 3 } as SessionEntry });
    expect(await resolveSessionKeyFromResolveParams({ cfg, p: { sessionId: "s-bare" } })).toEqual({
      ok: true,
      key: "agent:codex:bare",
    });
  });

  it("resolves by label", async () => {
    seed("main", { "agent:main:c": { sessionId: "s-c", updatedAt: 4, label: "alpha" } as SessionEntry });
    expect(await resolveSessionKeyFromResolveParams({ cfg, p: { label: "alpha" } })).toEqual({
      ok: true,
      key: "agent:main:c",
    });
  });

  it("refuses a label two sessions hold, naming both", async () => {
    seed("main", { "agent:main:c": { sessionId: "s-c", updatedAt: 4, label: "dup" } as SessionEntry });
    seed("codex", { "agent:codex:d": { sessionId: "s-d", updatedAt: 5, label: "dup" } as SessionEntry });
    const result = await resolveSessionKeyFromResolveParams({ cfg, p: { label: "dup" } });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("Multiple sessions found with label: dup");
      expect(result.error.message).toContain("agent:main:c");
      expect(result.error.message).toContain("agent:codex:d");
    }
  });

  it("reports an unknown key, sessionId and label", async () => {
    seed("main", { "agent:main:a": { sessionId: "s-a", updatedAt: 1 } as SessionEntry });
    for (const p of [{ key: "agent:main:nope" }, { sessionId: "nope" }, { label: "nope" }]) {
      expect(await resolveSessionKeyFromResolveParams({ cfg, p })).toMatchObject({ ok: false });
    }
  });

  it("does not substring-match a sessionId", async () => {
    seed("main", {
      "agent:main:a": { sessionId: "22222222-2222-2222-2222-222222222222", updatedAt: 1 } as SessionEntry,
    });
    expect(await resolveSessionKeyFromResolveParams({ cfg, p: { sessionId: "2222" } })).toMatchObject({
      ok: false,
    });
  });
});

describe("sessions.resolve with a link where the key belongs", () => {
  it("names the session key a chat link points at", async () => {
    seed("main", { "agent:main:aa:abc": { sessionId: "s-abc", updatedAt: 1 } as SessionEntry });
    const result = await resolveSessionKeyFromResolveParams({
      cfg,
      p: { key: "https://ai.example.test/chat/agent/main/aa/abc" },
    });
    expect(result.ok).toBe(false);
    const message = result.ok ? "" : result.error.message;
    expect(message).toContain("is a chat link, not a session key");
    expect(message).toContain("The session key it points at is agent:main:aa:abc; pass that.");
    expect(message).toContain("agent:<agentId>:<name>");
  });

  it("says what shape is expected for any other link, and for a bare path", async () => {
    for (const key of ["https://ai.example.test/workspaces/notes", "/settings/providers"]) {
      const result = await resolveSessionKeyFromResolveParams({ cfg, p: { key } });
      const message = result.ok ? "" : result.error.message;
      expect(message).toContain("is a link, not a session key");
      expect(message).toContain("A session key reads agent:<agentId>:<name>, for example agent:main:main");
    }
  });

  // The agent session tools retry a value that does not look like a key as a
  // sessionId, after dropping the key arm's refusal, so the sessionId arm must
  // give the same answer (2026-10-16 shakedown: "No session found: /chat/...").
  it("answers a link in the sessionId slot with the key shape, not 'No session found'", async () => {
    seed("main", { "agent:main:aa:abc": { sessionId: "s-abc", updatedAt: 1 } as SessionEntry });
    const chat = await resolveSessionKeyFromResolveParams({ cfg, p: { sessionId: "/chat/agent/main/aa/abc" } });
    const chatMessage = chat.ok ? "" : chat.error.message;
    expect(chatMessage).toContain("The session key it points at is agent:main:aa:abc; pass that.");
    expect(chatMessage).not.toContain("No session found");

    const other = await resolveSessionKeyFromResolveParams({ cfg, p: { sessionId: "/chat" } });
    const otherMessage = other.ok ? "" : other.error.message;
    expect(otherMessage).toContain("A session key reads agent:<agentId>:<name>, for example agent:main:main");
    expect(otherMessage).not.toContain("No session found");
  });

  it("still answers a sessionId that matches nothing as not found", async () => {
    const result = await resolveSessionKeyFromResolveParams({ cfg, p: { sessionId: "nothing-here" } });
    expect(result.ok ? "" : result.error.message).toBe("No session found: nothing-here");
  });

  it("still answers a well-formed key that matches nothing as not found", async () => {
    const result = await resolveSessionKeyFromResolveParams({ cfg, p: { key: "agent:main:nothing-here" } });
    expect(result.ok ? "" : result.error.message).toBe("No session found: agent:main:nothing-here");
  });
});

describe("sandboxed agent session labels cannot collide with internal global label resolution", () => {
  let prevConfigPath: string | undefined;

  function configureWithJailedAgent(): PlayerOneConfig {
    prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    const configPath = path.join(stateDir, "1p.json");
    const jailCfg = {
      session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
      agents: {
        list: [{ id: "main", default: true }, { id: "codex" }, { id: "jailbot", sandbox: { mode: "all" } }],
      },
    } as PlayerOneConfig;
    fs.writeFileSync(configPath, JSON.stringify(jailCfg), "utf8");
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    invalidateAgentLocalResourcePrincipalCache();
    return jailCfg;
  }

  afterEach(() => {
    if (prevConfigPath === undefined) {
      delete process.env.PLAYER_ONE_CONFIG_PATH;
    } else {
      process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
    }
    invalidateAgentLocalResourcePrincipalCache();
  });

  it("refuses a jailed agent patching a label already used by an internal agent store", async () => {
    const jailCfg = configureWithJailedAgent();
    seed("main", { "agent:main:lead": { sessionId: "s-lead", updatedAt: 10, label: "arc-lead" } as SessionEntry });
    seed("jailbot", { "agent:jailbot:child": { sessionId: "s-child", updatedAt: 11 } as SessionEntry });

    const jailStorePath = path.join(stateDir, "agents", "jailbot", "sessions", "sessions.json");
    const patched = await applySessionsPatchToStore({
      cfg: jailCfg,
      store: { "agent:jailbot:child": { sessionId: "s-child", updatedAt: 11 } as SessionEntry },
      storeKey: "agent:jailbot:child",
      storePath: jailStorePath,
      patch: { key: "agent:jailbot:child", label: "arc-lead" },
    });
    expect(patched.ok).toBe(false);
    if (!patched.ok) {
      expect(patched.error.message).toContain("label already in use: arc-lead");
    }
  });

  it("isolates global label resolution from jailed agent stores even if a colliding label exists on disk", async () => {
    const jailCfg = configureWithJailedAgent();
    seed("main", { "agent:main:lead": { sessionId: "s-lead", updatedAt: 10, label: "arc-lead" } as SessionEntry });
    seed("jailbot", {
      "agent:jailbot:child": { sessionId: "s-child", updatedAt: 11, label: "arc-lead" } as SessionEntry,
      "agent:jailbot:only": { sessionId: "s-only", updatedAt: 12, label: "squatted-label" } as SessionEntry,
    });

    // Global unscoped resolve ignores jailed agents and resolves the internal session cleanly.
    expect(await resolveSessionKeyFromResolveParams({ cfg: jailCfg, p: { label: "arc-lead" } })).toEqual({
      ok: true,
      key: "agent:main:lead",
    });
    // A jailed-only label does not hijack global unscoped resolution.
    expect(await resolveSessionKeyFromResolveParams({ cfg: jailCfg, p: { label: "squatted-label" } })).toMatchObject({
      ok: false,
    });
    // Explicit agentId still resolves the jailed agent's session.
    expect(
      await resolveSessionKeyFromResolveParams({ cfg: jailCfg, p: { label: "squatted-label", agentId: "jailbot" } }),
    ).toEqual({
      ok: true,
      key: "agent:jailbot:only",
    });
    // An internal agent can still claim a label a jailed agent squatted on.
    const mainStorePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
    const mainPatch = await applySessionsPatchToStore({
      cfg: jailCfg,
      store: { "agent:main:new": { sessionId: "s-new", updatedAt: 13 } as SessionEntry },
      storeKey: "agent:main:new",
      storePath: mainStorePath,
      patch: { key: "agent:main:new", label: "squatted-label" },
    });
    expect(mainPatch.ok).toBe(true);
  });

  it("allows two unjailed agents to share a label across stores", async () => {
    const jailCfg = configureWithJailedAgent();
    seed("main", {
      "agent:main:work": { sessionId: "s-main-work", updatedAt: 10, label: "shared-work" } as SessionEntry,
    });
    seed("codex", { "agent:codex:work": { sessionId: "s-codex-work", updatedAt: 11 } as SessionEntry });

    const codexStorePath = path.join(stateDir, "agents", "codex", "sessions", "sessions.json");
    const codexPatch = await applySessionsPatchToStore({
      cfg: jailCfg,
      store: { "agent:codex:work": { sessionId: "s-codex-work", updatedAt: 11 } as SessionEntry },
      storeKey: "agent:codex:work",
      storePath: codexStorePath,
      patch: { key: "agent:codex:work", label: "shared-work" },
    });
    expect(codexPatch.ok).toBe(true);
    if (codexPatch.ok) {
      expect(codexPatch.entry.label).toBe("shared-work");
    }
  });

  it("resolves a jailed helper by label when spawnedBy scopes the lookup", async () => {
    const jailCfg = configureWithJailedAgent();
    const requesterKey = "agent:jailbot:main";
    const helperKey = "agent:jailbot:subagent:helper-1";
    seed("jailbot", {
      [requesterKey]: { sessionId: "s-jail-main", updatedAt: 10 } as SessionEntry,
      [helperKey]: {
        sessionId: "s-jail-helper",
        updatedAt: 11,
        label: "helper-one",
        spawnedBy: requesterKey,
      } as SessionEntry,
    });

    // Global unscoped lookup still excludes the jailed helper.
    expect(await resolveSessionKeyFromResolveParams({ cfg: jailCfg, p: { label: "helper-one" } })).toMatchObject({
      ok: false,
    });
    // Scoped by spawnedBy (as teammate_send does for sandboxed agents), the jailed helper resolves.
    expect(
      await resolveSessionKeyFromResolveParams({
        cfg: jailCfg,
        p: { label: "helper-one", spawnedBy: requesterKey },
      }),
    ).toEqual({
      ok: true,
      key: helperKey,
    });
  });
});
