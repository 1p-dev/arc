import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { SeatKeyRow } from "../../seat-keys/types.js";
import { type HarnessCallerDeps, resolveHarnessCaller } from "./caller.js";

// Ruling 3 (Frank, 2026-11-17): a request is identified by its per-session key, and the endpoint resolves that key to
// the session, the harness it runs, its place and its project, per request.

function seat(over: Partial<SeatKeyRow> = {}): SeatKeyRow {
  return {
    keyId: "ak_seat1",
    claimId: "claim-1",
    resource: "machine:box",
    sessionKey: "agent:main:acp:claude-7",
    agentId: "main",
    projectId: "project-a",
    vaultItemId: "item-1",
    createdAt: 1,
    expiresAt: 2,
    ...over,
  };
}

function deps(rows: SeatKeyRow[], entries: Record<string, Partial<SessionEntry>>): HarnessCallerDeps {
  return {
    seatOf: (keyId) => rows.find((row) => row.keyId === keyId),
    entryOf: (sessionKey) => entries[sessionKey] as SessionEntry | undefined,
  };
}

describe("resolving a request's harness from its key", () => {
  it("names the session, the harness, the place and the project the key was issued for", () => {
    const caller = resolveHarnessCaller(
      "ak_seat1",
      deps([seat()], {
        "agent:main:acp:claude-7": {
          acp: { agent: "Claude" } as never,
          arcTeam: "leaflet-1",
          role: "worker",
          label: "ui-api",
        },
      }),
    );
    expect(caller).toEqual({
      keyId: "ak_seat1",
      sessionKey: "agent:main:acp:claude-7",
      harness: "claude",
      position: { arcTeam: "leaflet-1", role: "worker", label: "ui-api" },
      projectId: "project-a",
    });
  });

  it("resolves two keys to their own harnesses, so each is routed by its own rule", () => {
    const rows = [seat(), seat({ keyId: "ak_seat2", sessionKey: "agent:main:acp:codex-3" })];
    const entries = {
      "agent:main:acp:claude-7": { acp: { agent: "claude" } as never },
      "agent:main:acp:codex-3": { acp: { agent: "codex" } as never },
    };
    expect(resolveHarnessCaller("ak_seat1", deps(rows, entries))?.harness).toBe("claude");
    expect(resolveHarnessCaller("ak_seat2", deps(rows, entries))?.harness).toBe("codex");
  });

  it("reads the session row on every request, so a harness that changes is followed", () => {
    const entries: Record<string, Partial<SessionEntry>> = {
      "agent:main:acp:claude-7": { acp: { agent: "claude" } as never },
    };
    const d = deps([seat()], entries);
    expect(resolveHarnessCaller("ak_seat1", d)?.harness).toBe("claude");
    entries["agent:main:acp:claude-7"] = { acp: { agent: "codex" } as never };
    expect(resolveHarnessCaller("ak_seat1", d)?.harness).toBe("codex");
  });

  it("gives a key held by a session that is not a harness a caller with no harness, so it gets the default pool", () => {
    const caller = resolveHarnessCaller("ak_seat1", deps([seat()], { "agent:main:acp:claude-7": {} }));
    expect(caller?.harness).toBeUndefined();
    expect(caller?.sessionKey).toBe("agent:main:acp:claude-7");
  });

  it("carries the time a waiting session waits until", () => {
    const caller = resolveHarnessCaller(
      "ak_seat1",
      deps([seat()], {
        "agent:main:acp:claude-7": {
          acp: { agent: "claude", waiting: { until: 99, since: 1, reason: "all-accounts-resting" } } as never,
        },
      }),
    );
    expect(caller?.waitingUntil).toBe(99);
  });

  it("resolves nothing for a key that is not a seat key, for a seat that ended, or for no key", () => {
    expect(resolveHarnessCaller("ak_ordinary", deps([seat()], {}))).toBeUndefined();
    expect(resolveHarnessCaller("ak_seat1", deps([seat({ endedAt: 5 })], {}))).toBeUndefined();
    expect(resolveHarnessCaller(undefined, deps([seat()], {}))).toBeUndefined();
  });

  it("still names the harness of a harness session's key whose session row cannot be read, from its seat", () => {
    const caller = resolveHarnessCaller("ak_seat1", {
      seatOf: () => seat({ resource: "harness:claude" }),
      entryOf: () => {
        throw new Error("sessions store fault");
      },
    });
    expect(caller).toMatchObject({ keyId: "ak_seat1", harness: "claude" });
  });

  it("fails open: a read that throws resolves nothing, and the request is served plainly", () => {
    expect(
      resolveHarnessCaller("ak_seat1", {
        seatOf: () => {
          throw new Error("storage fault");
        },
        entryOf: () => undefined,
      }),
    ).toBeUndefined();
  });
});

describe("a key made on a machine for a harness", () => {
  it("names the harness it was made for, though its holder is the starter and runs no harness itself", () => {
    const rows = [seat({ keyId: "ak_pc", resource: "machine:studio", sessionKey: "agent:main:main", harness: "Kimi" })];
    expect(resolveHarnessCaller("ak_pc", deps(rows, { "agent:main:main": {} }))).toMatchObject({
      sessionKey: "agent:main:main",
      harness: "kimi",
    });
  });

  it("stays held to its harness's list when the starter's row cannot be read", () => {
    const rows = [seat({ keyId: "ak_pc", resource: "machine:studio", sessionKey: "agent:main:main", harness: "pi" })];
    const unreadable: HarnessCallerDeps = {
      seatOf: (keyId) => rows.find((row) => row.keyId === keyId),
      entryOf: () => {
        throw new Error("session store unavailable");
      },
    };
    expect(resolveHarnessCaller("ak_pc", unreadable)?.harness).toBe("pi");
  });

  it("is served as a chat is when it was made with no harness named", () => {
    const rows = [seat({ keyId: "ak_pc", resource: "machine:studio", sessionKey: "agent:main:main" })];
    expect(resolveHarnessCaller("ak_pc", deps(rows, { "agent:main:main": {} }))?.harness).toBeUndefined();
  });
});
