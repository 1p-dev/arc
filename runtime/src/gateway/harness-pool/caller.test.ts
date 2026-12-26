import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { SeatKeyRow } from "../../seat-keys/types.js";
import { type HarnessCallerDeps, resolveHarnessCaller } from "./caller.js";

// Ruling 3 (Frank, 2026-11-17): a request is identified by its per-session key, and the endpoint resolves that key to
// the session, the harness it runs, its place and its project, per request.

function seat(over: Partial<SeatKeyRow> = {}): SeatKeyRow {
  return {
    keyId: "ak_seat1",
    claimId: "harness-session:agent:main:acp:claude-7",
    resource: "harness:claude",
    sessionKey: "agent:main:acp:claude-7",
    agentId: "main",
    projectId: "project-a",
    vaultItemId: "",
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
      agentId: "main",
      position: { arcTeam: "leaflet-1", role: "worker", label: "ui-api" },
      projectId: "project-a",
    });
  });

  it("carries agentId, sessionPoolId and falls back to projectOf when seat.projectId is absent", () => {
    const caller = resolveHarnessCaller("ak_seat1", {
      ...deps([seat({ agentId: "arc-coder", projectId: undefined })], {
        "agent:arc-coder:acp:claude-9": {
          acp: { agent: "claude" } as never,
          poolId: "g1",
          poolAssignedBy: "inherited",
        },
      }),
      seatOf: () => seat({ agentId: "arc-coder", sessionKey: "agent:arc-coder:acp:claude-9", projectId: undefined }),
      projectOf: () => "local-one",
    });
    expect(caller?.agentId).toBe("arc-coder");
    expect(caller?.projectId).toBe("local-one");
    expect(caller?.sessionPoolId).toBe("g1");
    expect(caller?.sessionPoolAssignedBy).toBe("inherited");
  });

  it("prefers live projectOf (session_projects) over stale seat.projectId when a chat moves projects", () => {
    const movedIntoLocal = resolveHarnessCaller("ak_seat1", {
      ...deps([seat({ projectId: "one-p" })], {
        "agent:main:acp:claude-7": { acp: { agent: "claude" } as never },
      }),
      projectOf: () => "local-one",
    });
    expect(movedIntoLocal?.projectId).toBe("local-one");

    const fallbackToSeat = resolveHarnessCaller("ak_seat1", {
      ...deps([seat({ projectId: "local-one" })], {
        "agent:main:acp:claude-7": { acp: { agent: "claude" } as never },
      }),
      projectOf: () => undefined,
    });
    expect(fallbackToSeat?.projectId).toBe("local-one");
  });

  it("resolves two keys to their own harnesses, so each is routed by its own rule", () => {
    const rows = [seat(), seat({ keyId: "ak_seat2", resource: "harness:codex", sessionKey: "agent:main:acp:codex-3" })];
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

  it("holds a key whose session row names no harness yet to the harness its seat names", () => {
    const caller = resolveHarnessCaller("ak_seat1", deps([seat()], { "agent:main:acp:claude-7": {} }));
    expect(caller?.harness).toBe("claude");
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

  it("carries the account the session's row pins for each provider, which outlives the key", () => {
    const caller = resolveHarnessCaller(
      "ak_seat1",
      deps([seat()], {
        "agent:main:acp:claude-7": {
          acp: { agent: "claude" } as never,
          harnessAccounts: { anthropic: { profileId: "anthropic:d4", at: 5 }, junk: { profileId: "" } as never },
        },
      }),
    );
    expect(caller?.accounts).toEqual({ anthropic: "anthropic:d4" });
    expect(caller?.accountConversations).toBeUndefined();
    expect(caller?.lastServedProvider).toBe("anthropic");
    const withConversation = resolveHarnessCaller(
      "ak_seat1",
      deps([seat()], {
        "agent:main:acp:claude-7": {
          acp: { agent: "claude" } as never,
          harnessAccounts: { anthropic: { profileId: "anthropic:d4", at: 5, conversation: "c-a" } },
        },
      }),
    );
    expect(withConversation?.accountConversations).toEqual({ anthropic: "c-a" });
    expect(resolveHarnessCaller("ak_seat1", deps([seat()], { "agent:main:acp:claude-7": {} }))?.accounts).toBe(
      undefined,
    );
  });

  describe("the account a person named for the chat", () => {
    const read = (row: Partial<SessionEntry>, harness = "claude") =>
      resolveHarnessCaller(
        "ak_seat1",
        deps([seat({ resource: `harness:${harness}` })], { "agent:main:acp:claude-7": row }),
      );
    const chat = (model: string, over: Partial<SessionEntry> = {}, agent = "claude"): Partial<SessionEntry> => ({
      acp: { agent, runtimeOptions: { model } } as never,
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-5",
      authProfileOverride: "anthropic:work",
      authProfileOverrideSource: "user",
      ...over,
    });

    it("carries it with its provider, and the chat's model as its own", () => {
      const caller = read(chat("anthropic/claude-opus-5-5"));
      expect(caller?.picked).toEqual({ profileId: "anthropic:work", provider: "anthropic" });
      expect(caller?.named).toEqual({ provider: "anthropic", id: "claude-opus-5-5" });
    });

    it("carries none that the runtime chose", () => {
      const caller = read(chat("anthropic/claude-opus-5-5", { authProfileOverrideSource: "auto" }));
      expect(caller?.picked).toBeUndefined();
      expect(caller?.named).toBeUndefined();
    });

    it("ends when the chat's model is set to another provider's", () => {
      expect(read(chat("openai-codex/gpt-6.2-sol"))?.picked).toBeUndefined();
    });

    it("stands with a model named without its provider, which is read on the account's", () => {
      const caller = read(chat("claude-sonnet-5"));
      expect(caller?.picked).toEqual({ profileId: "anthropic:work", provider: "anthropic" });
      expect(caller?.named).toEqual({ provider: "anthropic", id: "claude-sonnet-5" });
    });

    it("stands when the session is set to no model", () => {
      const caller = read(chat("", { acp: { agent: "claude" } as never }));
      expect(caller?.picked).toEqual({ profileId: "anthropic:work", provider: "anthropic" });
      expect(caller?.named).toBeUndefined();
    });

    it("carries none on a harness whose chats take no account", () => {
      expect(read(chat("anthropic/claude-opus-5-5", {}, "codex"), "codex")?.picked).toBeUndefined();
    });

    it("carries the model an agent's own list names with an account, and no pick", () => {
      const caller = read(
        { acp: { agent: "codex", runtimeOptions: { model: "openai/gpt-6@openai:work" } } as never },
        "codex",
      );
      expect(caller?.named).toEqual({ provider: "openai", id: "gpt-6" });
      expect(caller?.picked).toBeUndefined();
    });
  });

  it("carries the model the session is set to, without its account, and none while it runs on its profile's", () => {
    const setTo = (model?: string) =>
      resolveHarnessCaller(
        "ak_seat1",
        deps([seat()], {
          "agent:main:acp:claude-7": {
            acp: { agent: "claude", ...(model ? { runtimeOptions: { model } } : {}) } as never,
          },
        }),
      )?.setModel;
    expect(setTo("openai/gpt-6@openai:work")).toBe("openai/gpt-6");
    expect(setTo("claude-sonnet-5")).toBe("claude-sonnet-5");
    expect(setTo()).toBeUndefined();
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

describe("a machine seat's key an older build made", () => {
  it("names no caller, whatever harness its row recorded: the gate refuses it, and the pool serves it nothing", () => {
    const rows = [
      seat({ keyId: "ak_pc", resource: "machine:studio", sessionKey: "agent:main:main", vaultItemId: "item-1" }),
    ];
    const entries = { "agent:main:main": { acp: { agent: "claude" } as never } };
    expect(resolveHarnessCaller("ak_pc", deps(rows, entries))).toBeUndefined();
  });
});
