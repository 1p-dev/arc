import { describe, expect, it } from "vitest";
import {
  CLAUDE_HARNESS,
  CODEX_HARNESS,
  type HarnessDefinition,
  KIMI_HARNESS,
  OPENCODE_HARNESS,
} from "../../canon/harnesses/index.js";
import {
  configEnvExceedsLimit,
  deliverHarnessSession,
  type HarnessSessionFacts,
  harnessNeedsOwnProcess,
  MAX_CONFIG_ENV_BYTES,
} from "./delivery.js";

const KEY = "eh-endpoint-key-value-do-not-leak"; // secret-scan-ok: a fixture, no real key
const FACTS: HarnessSessionFacts = {
  cwd: "/home/node/.1p/workspaces/robin/app",
  additionalDirectories: ["/home/node/.1p/workspaces/robin"],
  systemPrompt: "You are robin.",
  readOnly: false,
  env: { ANTHROPIC_AUTH_TOKEN: KEY, P1_KEY_FILE_GH: "/run/keys/gh", PLAYER_ONE_HARNESS_SESSION: "tag" },
  mcpServers: [
    {
      name: "player-one",
      command: "/usr/bin/node",
      args: ["bridge.mjs", "/tmp/p1mcp-x/s", "http://127.0.0.1:1/mcp"],
      env: [],
    },
  ],
};
const SUPPORT = { additionalDirectories: true, systemPrompt: true };

function deliver(definition: Parameters<typeof deliverHarnessSession>[0]["definition"], facts = FACTS) {
  const result = deliverHarnessSession({ definition, facts, support: SUPPORT });
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.delivery;
}

describe("deliverHarnessSession", () => {
  it("shares Claude Code's adapter and gives each session its own environment in session/new, never in the process", () => {
    expect(harnessNeedsOwnProcess(CLAUDE_HARNESS)).toBe(false);
    const delivery = deliver(CLAUDE_HARNESS);
    expect(delivery.processEnv).toEqual({});
    expect(delivery.params).toMatchObject({
      cwd: FACTS.cwd,
      additionalDirectories: FACTS.additionalDirectories,
      mcpServers: FACTS.mcpServers,
      systemPrompt: { mode: "append", content: [{ type: "text", text: "You are robin." }] },
      _meta: { claudeCode: { options: { env: FACTS.env } } },
    });
  });

  it("puts Claude Code's hand-over in its older _meta form when the adapter does not advertise the field", () => {
    const result = deliverHarnessSession({
      definition: CLAUDE_HARNESS,
      facts: FACTS,
      support: { additionalDirectories: false, systemPrompt: false },
    });
    expect(result.ok && result.delivery.params).toMatchObject({
      _meta: { systemPrompt: { append: "You are robin." } },
    });
    expect(result.ok && result.delivery.params.additionalDirectories).toBeUndefined();
  });

  it("removes Claude Code's writing tools for a read-only session, since its plan mode still writes under approve-all", () => {
    const delivery = deliver(CLAUDE_HARNESS, { ...FACTS, readOnly: true });
    expect(delivery.params).toMatchObject({
      _meta: { claudeCode: { options: { disallowedTools: ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash"] } } },
    });
    expect(delivery.readOnlyMode).toBeUndefined();
  });

  it("gives Codex a process of its own, its instructions in CODEX_CONFIG and its key in that process alone", () => {
    expect(harnessNeedsOwnProcess(CODEX_HARNESS)).toBe(true);
    const delivery = deliver(CODEX_HARNESS);
    expect(delivery.processEnv).toMatchObject(FACTS.env);
    expect(JSON.parse(delivery.processEnv.CODEX_CONFIG ?? "{}")).toEqual({ developer_instructions: "You are robin." });
    expect(delivery.configFileOverrides).toBeUndefined();
    expect(delivery.params._meta).toBeUndefined();
    expect(JSON.stringify(delivery.params)).not.toContain(KEY);
  });

  it("moves a >32 KiB Codex hand-over out of CODEX_CONFIG into configFileOverrides", () => {
    const over32KiB = `HEAD_${"a".repeat(32 * 1024 + 64)}_TAIL`;
    expect(configEnvExceedsLimit("developer_instructions", over32KiB)).toBe(true);
    const delivery = deliver(CODEX_HARNESS, { ...FACTS, systemPrompt: over32KiB });
    expect(delivery.processEnv.CODEX_CONFIG).toBeUndefined();
    expect(delivery.configFileOverrides).toEqual({ developer_instructions: over32KiB });
  });

  it("refuses an oversized config hand-over when the harness has no settings home for a file route", () => {
    const noHome: HarnessDefinition = {
      ...CODEX_HARNESS,
      settings: { configEnv: CODEX_HARNESS.settings.configEnv },
    };
    const oversized = "x".repeat(MAX_CONFIG_ENV_BYTES + 128);
    const result = deliverHarnessSession({
      definition: noHome,
      facts: { ...FACTS, systemPrompt: oversized },
      support: SUPPORT,
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain("CODEX_CONFIG");
  });

  it("refuses a read-only session of a harness with no read-only it can be held to, with a sentence", () => {
    const noReadOnly: HarnessDefinition = { ...OPENCODE_HARNESS, reach: {} };
    for (const definition of [CODEX_HARNESS, noReadOnly]) {
      const result = deliverHarnessSession({ definition, facts: { ...FACTS, readOnly: true }, support: SUPPORT });
      expect(result.ok).toBe(false);
      expect(!result.ok && result.error).toContain("read-only");
    }
  });

  it("holds Kimi Code read-only by its plan mode", () => {
    expect(deliver(KIMI_HARNESS, { ...FACTS, readOnly: true, systemPrompt: undefined }).readOnlyMode).toBe("plan");
  });

  it("leaves a first-prompt harness's hand-over out of session/new", () => {
    const delivery = deliver(KIMI_HARNESS);
    expect(delivery.params.systemPrompt).toBeUndefined();
    expect(JSON.stringify(delivery)).not.toContain("You are robin.");
  });

  it("refuses a config hand-over for a harness whose process is shared, which would give every session one prompt", () => {
    const shared = {
      ...CODEX_HARNESS,
      acp: {
        ...CODEX_HARNESS.acp,
        process: "shared" as const,
        sessionEnv: { via: "acp-meta" as const, field: "x.env" },
      },
    };
    const result = deliverHarnessSession({ definition: shared, facts: FACTS, support: SUPPORT });
    expect(result.ok).toBe(false);
  });

  describe("on a paired computer", () => {
    const ARC_OVER_ACP = { type: "acp" as const, name: "player-one", serverId: "player-one:1" };

    it("holds Claude Code to its folder by its own sandbox, and reads only the project's settings there", () => {
      const delivery = deliver(CLAUDE_HARNESS, { ...FACTS, reach: "folder" });
      expect(delivery.params).toMatchObject({
        _meta: {
          claudeCode: {
            options: {
              // No command may ask out of the sandbox, and no hook in the folder runs (security review H3).
              settings: { sandbox: { enabled: true, allowUnsandboxedCommands: false }, disableAllHooks: true },
              settingSources: ["project"],
              env: FACTS.env,
            },
          },
        },
      });
      expect(delivery.reachMode).toBeUndefined();
    });

    it("keeps a read-only session out of computer reach's ask-for-nothing mode (security review M4)", () => {
      expect(deliver(CLAUDE_HARNESS, { ...FACTS, readOnly: true, reach: "computer" }).reachMode).toBeUndefined();
    });

    it("runs Claude Code asking for nothing with computer reach, which only the operator gives", () => {
      const delivery = deliver(CLAUDE_HARNESS, { ...FACTS, reach: "computer" });
      expect(delivery.reachMode).toBe("bypassPermissions");
      expect(JSON.stringify(delivery.params)).not.toContain("sandbox");
    });

    it("keeps read-only's mode, and no reach mode, for a harness whose read-only is a mode", () => {
      const delivery = deliver(OPENCODE_HARNESS, {
        ...FACTS,
        readOnly: true,
        reach: "computer",
        systemPrompt: undefined,
      });
      expect(delivery.readOnlyMode).toBe("plan");
      expect(delivery.reachMode).toBeUndefined();
    });

    // Security review of arc/ha-int, M4: bypassPermissions asks for nothing, so no prompt would reach read-only.
    it("never runs a read-only Claude Code in bypassPermissions, even with computer reach", () => {
      const delivery = deliver(CLAUDE_HARNESS, { ...FACTS, readOnly: true, reach: "computer" });
      expect(delivery.reachMode).toBeUndefined();
      expect(delivery.params).toMatchObject({
        _meta: {
          claudeCode: {
            options: { disallowedTools: ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash"] },
          },
        },
      });
    });

    it("gives Arc's MCP over ACP only to a harness that takes it, and never sends the settings rule on this instance", () => {
      const facts = { ...FACTS, mcpServers: [ARC_OVER_ACP] };
      expect(deliver(CLAUDE_HARNESS, { ...facts, reach: "folder" }).params.mcpServers).toEqual([ARC_OVER_ACP]);
      expect(deliver(CODEX_HARNESS, { ...facts, reach: "computer" }).params.mcpServers).toEqual([]);
      expect(JSON.stringify(deliver(CLAUDE_HARNESS).params)).not.toContain("settingSources");
    });
  });
});

// A routed session's own settings (lane W): Claude Code on a model it does not describe gets model picker entries for
// it in the settings its adapter hands that session's CLI alone, beside its folder reach's settings on a computer; a
// harness that takes no settings per session is given none.
describe("a session's own settings from its endpoint route", () => {
  const picker = { modelPicker: { options: [{ model: "openai-codex/gpt-6.2-sol", behavesAs: "claude-sonnet-5-5" }] } };

  it("go into Claude Code's per-session settings, merged with its reach's", () => {
    const params = deliver(CLAUDE_HARNESS, { ...FACTS, settings: picker, reach: "folder" }).params as {
      _meta: { claudeCode: { options: { settings: Record<string, unknown> } } };
    };
    expect(params._meta.claudeCode.options.settings).toMatchObject({ ...picker, sandbox: { enabled: true } });
  });

  it("reach no harness that takes no settings per session", () => {
    const delivery = deliver(CODEX_HARNESS, { ...FACTS, systemPrompt: undefined, settings: picker });
    expect(JSON.stringify(delivery)).not.toContain("modelPicker");
  });
});
