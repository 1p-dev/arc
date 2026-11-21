import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { HarnessSessionPrincipal } from "./credential.js";
import { harnessSessionDisplayName, harnessSessionStarter, readHarnessSessionStanding } from "./standing.js";

const SESSION = "agent:claude:acp:33333333-3333-4333-8333-333333333333";
const STARTER = "agent:main:main";
const PRINCIPAL: HarnessSessionPrincipal = {
  credentialId: "hs_test",
  sessionKey: SESSION,
  agentId: "claude",
  starterSessionKey: STARTER,
  agent: "claude",
};

/** The harness each agent runs on, as its record says: the seeded `claude`, and one of the operator's own. */
const HARNESS_OF: Record<string, string> = { claude: "claude", robin: "claude" };
const harnessOf = (agentId: string) => HARNESS_OF[agentId] ?? agentId;

function entry(fields: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "s-1",
    updatedAt: 1,
    spawnedBy: STARTER,
    acp: {
      backend: "acpx",
      agent: "claude",
      runtimeSessionName: "x",
      mode: "persistent",
      state: "idle",
      lastActivityAt: 1,
    },
    ...fields,
  } as SessionEntry;
}

function standing(
  found: SessionEntry | undefined,
  cfg: PlayerOneConfig = {},
  principal: HarnessSessionPrincipal = PRINCIPAL,
) {
  return readHarnessSessionStanding(principal, { readEntry: () => found, loadConfig: () => cfg, harnessOf });
}

describe("whether a harness session's credential still stands", () => {
  it("stands while the session is there, with the starter it was bound to", () => {
    expect(standing(entry())).toEqual({ ok: true, displayName: SESSION });
  });

  it.each([
    ["the session is gone", undefined, "session_gone"],
    ["its ACP state was cleared", entry({ acp: undefined }), "session_gone"],
    ["another session is its starter now", entry({ spawnedBy: "agent:main:aa:other" }), "starter_changed"],
    ["it has no starter any more", entry({ spawnedBy: undefined }), "starter_changed"],
    [
      "its ACP state now runs another harness",
      entry({
        acp: {
          backend: "acpx",
          agent: "codex",
          runtimeSessionName: "x",
          mode: "persistent",
          state: "idle",
          lastActivityAt: 1,
        },
      }),
      "session_gone",
    ],
  ] as const)("does not stand when %s", (_label, found, reason) => {
    expect(standing(found)).toEqual({ ok: false, reason });
  });

  it.each([
    ["ACP is switched off", { acp: { enabled: false } }],
    ["its harness is off the allowed list", { acp: { allowedAgents: ["codex"] } }],
  ])("does not stand when %s", (_label, cfg) => {
    expect(standing(entry(), cfg as PlayerOneConfig)).toEqual({ ok: false, reason: "harness_off" });
  });

  it("stands for a chat nobody started, as its agent, and stops when it is given a starter", () => {
    const opened: HarnessSessionPrincipal = {
      credentialId: "hs_open",
      sessionKey: SESSION,
      agentId: "claude",
      agent: "claude",
    };
    expect(standing(entry({ spawnedBy: undefined }), {}, opened)).toEqual({ ok: true, displayName: SESSION });
    expect(standing(entry(), {}, opened)).toEqual({ ok: false, reason: "starter_changed" });
  });

  it("stands for a harness agent of the operator's own, on its harness", () => {
    const robin = "agent:robin:acp:44444444-4444-4444-8444-444444444444";
    const principal: HarnessSessionPrincipal = {
      credentialId: "hs_r",
      sessionKey: robin,
      agentId: "robin",
      agent: "claude",
    };
    expect(standing(entry({ spawnedBy: undefined }), {}, principal).ok).toBe(true);
    // The allowed list names harnesses: robin is allowed when its harness is.
    expect(
      standing(entry({ spawnedBy: undefined }), { acp: { allowedAgents: ["claude"] } } as PlayerOneConfig, principal)
        .ok,
    ).toBe(true);
  });

  it("does not stand once its agent no longer runs on the session's harness", () => {
    const moved: HarnessSessionPrincipal = { ...PRINCIPAL, agentId: "nobody-now" };
    expect(standing(entry(), {}, moved)).toEqual({ ok: false, reason: "harness_off" });
  });

  it("takes a dashboard's parent as the starter when nothing spawned it", () => {
    expect(harnessSessionStarter(entry({ spawnedBy: undefined, parentSessionKey: STARTER }))).toBe(STARTER);
    expect(harnessSessionStarter(entry({ spawnedBy: " ", parentSessionKey: undefined }))).toBeUndefined();
  });
});

describe("the name a starter sees a harness session by", () => {
  it("is its key, which is also how to answer it, led by its label", () => {
    expect(harnessSessionDisplayName(SESSION, undefined)).toBe(SESSION);
    expect(harnessSessionDisplayName(SESSION, "fix the build")).toBe(`fix the build (${SESSION})`);
  });

  it("cuts a long label and strips control and format characters from it", () => {
    const name = harnessSessionDisplayName(SESSION, `a\u0000b\nc\u001b[31m\u202eevil\u200d${"x".repeat(200)}`);
    expect(name.endsWith(`(${SESSION})`)).toBe(true);
    expect(name).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(name.length).toBeLessThanOrEqual(80 + SESSION.length + 3);
  });
});
