import { describe, expect, it } from "vitest";

import {
  applyAgentOp,
  applyConfigOp,
  createSiteAdminTool,
} from "../../runtime/src/agents/tools/site-admin.js";

// `applyConfigOp` is the whole decision layer behind `site_admin update_config`
// (and each `update_config` op inside a `batch`). It had no coverage at all until
// a 2026-08-09 Slack teardown found it reporting success for writes it never made.

function assertOk<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  expect(result.ok).toBe(true);
  return result as Extract<T, { ok: true }>;
}

function assertErr<T extends { ok: boolean }>(result: T): Extract<T, { ok: false }> {
  expect(result.ok).toBe(false);
  return result as Extract<T, { ok: false }>;
}

const agentConfig = () => ({
  agents: {
    list: [
      {
        id: "main",
        name: "Main",
        skills: ["existing-skill"],
        tools: {
          profile: "full",
          alsoAllow: ["tools_load", "teammate", "site_admin"],
          deny: ["dangerous_tool"],
        },
      },
    ],
  },
});

describe("applyAgentOp tool-policy authority", () => {
  it("rejects a dotted tools field without changing the policy", () => {
    const config = agentConfig();
    const before = structuredClone(config);

    const result = assertErr(
      applyAgentOp(config, "main", { "tools.alsoAllow": ["operator"] }),
    );

    expect(result.error).toBe("tool_policy_authority");
    expect(result.message).toContain("Agents > Advanced > Tools");
    expect(result.message).toContain("agent.tools.set");
    expect(config).toEqual(before);
  });

  it("rejects a whole tools object without changing the policy", () => {
    const config = agentConfig();
    const before = structuredClone(config);

    const result = assertErr(
      applyAgentOp(config, "main", {
        tools: { profile: "minimal", alsoAllow: ["operator"], deny: [] },
      }),
    );

    expect(result.error).toBe("tool_policy_authority");
    expect(config).toEqual(before);
  });

  it("rejects a mixed update atomically instead of applying its safe fields", () => {
    const config = agentConfig();
    const before = structuredClone(config);

    const result = assertErr(
      applyAgentOp(config, "main", {
        name: "Changed name",
        skills: ["changed-skill"],
        "tools.profile": "minimal",
      }),
    );

    expect(result.error).toBe("tool_policy_authority");
    expect(config).toEqual(before);
  });

  it("still applies ordinary identity and skills updates", () => {
    const config = agentConfig();

    const result = assertOk(
      applyAgentOp(config, "main", {
        name: "Updated Main",
        "identity.emoji": "🧭",
        skills: ["new-skill"],
      }),
    );

    expect(result.changed).toEqual(["name", "identity.emoji", "skills"]);
    // The name and emoji are handed back for the agent's contact card, never
    // set on the entry (2026-10-27).
    expect(result.card).toEqual({ name: "Updated Main", emoji: "🧭" });
    expect(config.agents.list[0].name).not.toBe("Updated Main");
    expect(config.agents.list[0]).not.toHaveProperty("identity");
    expect(config.agents.list[0]).toMatchObject({
      skills: ["new-skill"],
      tools: agentConfig().agents.list[0].tools,
    });
  });

  it("treats equal structured fields as unchanged", () => {
    const config = agentConfig();
    const before = structuredClone(config);

    const result = assertOk(
      applyAgentOp(config, "main", {
        skills: ["existing-skill"],
        identity: undefined,
      }),
    );

    expect(result.changed).toEqual([]);
    expect(config).toEqual(before);
  });

  it("does not advertise per-agent tool policy fields in the tool schema", () => {
    const schema = createSiteAdminTool().parameters as any;
    const updateProperties = schema.properties.updates.properties;

    expect(updateProperties).not.toHaveProperty("tools");
    expect(updateProperties).not.toHaveProperty("tools.profile");
    expect(updateProperties).not.toHaveProperty("tools.alsoAllow");
    expect(schema.properties.updates.description).toContain("cannot be changed with site_admin");
  });
});

describe("applyConfigOp parameter guards", () => {
  it("refuses a missing section", () => {
    const result = assertErr(applyConfigOp({}, "", { a: 1 }));
    expect(result.error).toBe("missing_param");
  });

  it("refuses empty updates", () => {
    const result = assertErr(applyConfigOp({}, "gateway", {}));
    expect(result.error).toBe("missing_param");
  });

  it("routes agent changes to update_agent", () => {
    const result = assertErr(applyConfigOp({ agents: { list: [] } }, "agents", { list: [] }));
    expect(result.error).toBe("use_update_agent");
  });

  it("rejects gateway-generated config metadata", () => {
    const config = { meta: { lastTouchedAt: "before" } };
    const result = assertErr(
      applyConfigOp(config, "meta", { lastTouchedAt: "requested" }),
    );

    expect(result.error).toBe("generated_config_metadata");
    expect(result.message).toContain("stamped automatically");
    expect(config).toEqual({ meta: { lastTouchedAt: "before" } });
  });
});

describe("applyConfigOp writes", () => {
  it("keeps global tools configuration writable", () => {
    const config: Record<string, any> = { tools: { deny: ["existing"] } };
    const result = assertOk(applyConfigOp(config, "tools", { deny: ["existing", "blocked"] }));
    expect(result.updated).toEqual(["deny"]);
    expect(config.tools.deny).toEqual(["existing", "blocked"]);
  });

  it("adds a key to an existing section and reports only that key", () => {
    const config: Record<string, any> = { channels: { whatsapp: { enabled: true } } };
    const result = assertOk(applyConfigOp(config, "channels", { telegram: { enabled: true } }));
    expect(result.updated).toEqual(["telegram"]);
    expect(result.skipped).toEqual([]);
    expect(config.channels).toEqual({ whatsapp: { enabled: true }, telegram: { enabled: true } });
  });

  it("overwrites an existing scalar", () => {
    const config: Record<string, any> = { gateway: { port: 18789, bind: "lan" } };
    const result = assertOk(applyConfigOp(config, "gateway", { port: 18790 }));
    expect(result.updated).toEqual(["port"]);
    expect(config.gateway).toEqual({ port: 18790, bind: "lan" });
  });

  it("reports an equal scalar as unchanged instead of updated", () => {
    const config: Record<string, any> = { gateway: { port: 18789, bind: "lan" } };
    const result = assertOk(applyConfigOp(config, "gateway", { port: 18789 }));

    expect(result.updated).toEqual([]);
    expect(result.unchanged).toEqual(["port"]);
    expect(result.skipped).toEqual([]);
    expect(config.gateway).toEqual({ port: 18789, bind: "lan" });
  });

  it("reports an equal structured value as unchanged instead of updated", () => {
    const config: Record<string, any> = {
      tools: { deny: ["existing"], nested: { enabled: true } },
    };
    const result = assertOk(
      applyConfigOp(config, "tools", {
        deny: ["existing"],
        nested: { enabled: true },
      }),
    );

    expect(result.updated).toEqual([]);
    expect(result.unchanged).toEqual(["deny", "nested"]);
  });

  it("creates a section that does not exist yet", () => {
    const config: Record<string, any> = {};
    const result = assertOk(applyConfigOp(config, "channels", { slack: { enabled: true } }));
    expect(result.updated).toEqual(["slack"]);
    expect(config.channels).toEqual({ slack: { enabled: true } });
  });

  it("does not persist null values into a freshly created section", () => {
    const config: Record<string, any> = {};
    const result = assertOk(applyConfigOp(config, "channels", { slack: { enabled: true }, telegram: null }));
    expect(result.updated).toEqual(["slack"]);
    expect(result.skipped).toEqual(["telegram"]);
    expect(config.channels).toEqual({ slack: { enabled: true } });
    expect("telegram" in config.channels).toBe(false);
  });
});

// 2026-08-09: tearing down a Slack channel, `{slack: null}` returned
// `updated: ["slack"]` with a zero-change diff and a fresh backup, while
// `channels.slack` stayed on disk. The agent only caught it by reading the file
// back by hand. update_config still cannot delete -- but it must never claim it did.
describe("applyConfigOp does not pretend a null deleted anything", () => {
  const slackConfig = () => ({
    channels: {
      whatsapp: { enabled: true },
      slack: { enabled: true, mode: "socket" },
    },
  });

  it("refuses an all-null update instead of reporting a phantom success", () => {
    const config = slackConfig();
    const result = assertErr(applyConfigOp(config, "channels", { slack: null }));
    expect(result.error).toBe("no_op_update");
  });

  it("leaves the config untouched when it refuses", () => {
    const config = slackConfig();
    applyConfigOp(config, "channels", { slack: null });
    expect(config).toEqual(slackConfig());
  });

  it("points the caller at both routes that can actually delete", () => {
    const config = slackConfig();
    const result = assertErr(applyConfigOp(config, "channels", { slack: null }));
    // sub-map removals stay inside site_admin; section children need the runtime
    expect(result.message).toContain("replace:true");
    expect(result.message).toContain("config.patch");
    // and it names the key the caller actually asked about, not a placeholder
    expect(result.message).toContain("channels.slack");
    expect(result.message).toMatch(/never delete|cannot do it/i);
  });

  it("treats undefined the same as null", () => {
    const config = slackConfig();
    const result = assertErr(applyConfigOp(config, "channels", { slack: undefined }));
    expect(result.error).toBe("no_op_update");
  });

  it("writes the real values in a mixed update but still skips the null", () => {
    const config = slackConfig();
    const result = assertOk(
      applyConfigOp(config, "channels", { whatsapp: { enabled: false }, slack: null }),
    );
    expect(result.updated).toEqual(["whatsapp"]);
    expect(result.skipped).toEqual(["slack"]);
    expect(config.channels.whatsapp).toEqual({ enabled: false });
    // the null did NOT remove it -- the caller must be able to see that
    expect(config.channels.slack).toEqual({ enabled: true, mode: "socket" });
  });
});

describe("applyConfigOp would_drop_keys guard", () => {
  const envConfig = () => ({ env: { vars: { A: "1", B: "2", C: "3" } } });

  it("refuses a partial nested map that would silently drop existing keys", () => {
    const config = envConfig();
    const result = assertErr(applyConfigOp(config, "env", { vars: { A: "changed" } }));
    expect(result.error).toBe("would_drop_keys");
    expect(result.message).toContain("B");
    expect(result.message).toContain("C");
    expect(config).toEqual(envConfig());
  });

  it("accepts a nested map that carries every existing key", () => {
    const config = envConfig();
    const result = assertOk(
      applyConfigOp(config, "env", { vars: { A: "changed", B: "2", C: "3", D: "4" } }),
    );
    expect(result.updated).toEqual(["vars"]);
    expect(config.env.vars).toEqual({ A: "changed", B: "2", C: "3", D: "4" });
  });

  it("replace:true overwrites the named map wholesale", () => {
    const config = envConfig();
    const result = assertOk(applyConfigOp(config, "env", { vars: { A: "only" } }, true));
    expect(result.updated).toEqual(["vars"]);
    expect(config.env.vars).toEqual({ A: "only" });
  });

  // This IS a working deletion path, and the only one update_config has: a key one
  // level down inside a named sub-map goes away when you re-send that map without it.
  // It does not extend to a direct child of the section -- see the next case.
  it("deletes a key inside a sub-map when replace:true omits it", () => {
    const config = envConfig();
    const result = assertOk(applyConfigOp(config, "env", { vars: { A: "1", C: "3" } }, true));
    expect(result.updated).toEqual(["vars"]);
    expect("B" in config.env.vars).toBe(false);
    expect(config.env.vars).toEqual({ A: "1", C: "3" });
  });

  // The second half of the 2026-08-09 failure: after `{slack: null}` no-opped, the
  // agent read `replace` as "replace the section" and passed every channel EXCEPT
  // slack, expecting it to drop. `replace` is per-key, so slack survived and the
  // call again reported success with a zero-change diff.
  it("replace:true does not drop sibling keys omitted from updates", () => {
    const config: Record<string, any> = {
      channels: {
        whatsapp: { enabled: true },
        slack: { enabled: true, mode: "socket" },
      },
    };
    const result = assertOk(
      applyConfigOp(config, "channels", { whatsapp: { enabled: true } }, true),
    );
    expect(result.updated).toEqual([]);
    expect(result.unchanged).toEqual(["whatsapp"]);
    expect(config.channels.slack).toEqual({ enabled: true, mode: "socket" });
    expect(Object.keys(config.channels).sort()).toEqual(["slack", "whatsapp"]);
  });
});

// Agents never change permissions (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md,
// section 9). On mai, 2026-09-27, the main agent turned a Telegram account's approval
// client on with a config write and it crashed the channel at start.
describe("applyConfigOp leaves a channel's exec-approval settings to the operator", () => {
  const approvalsOn = { enabled: true, approvers: ["123456"] };
  const channelConfig = (): Record<string, any> => ({
    channels: { telegram: { accounts: { main: { name: "Main" } } } },
  });

  it("refuses turning an account's approval client on, and leaves the config as it was", () => {
    const config = channelConfig();
    const result = assertErr(
      applyConfigOp(config, "channels", {
        telegram: { accounts: { main: { name: "Main", execApprovals: approvalsOn } } },
      }),
    );
    expect(result.error).toBe("permission_authority");
    expect(result.message).toContain("channels.telegram.accounts.main.execApprovals");
    expect(result.message).toContain("agents never change permissions");
    expect(config).toEqual(channelConfig());
  });

  it("refuses the channel-wide settings on a config with no channels yet", () => {
    const config: Record<string, any> = {};
    const result = assertErr(applyConfigOp(config, "channels", { discord: { execApprovals: approvalsOn } }));
    expect(result.message).toContain("channels.discord.execApprovals");
    expect(config).toEqual({});
  });

  it("still writes a channel change that leaves them alone", () => {
    const config = channelConfig();
    config.channels.telegram.accounts.main.execApprovals = approvalsOn;
    assertOk(
      applyConfigOp(config, "channels", {
        telegram: { accounts: { main: { name: "Renamed", execApprovals: approvalsOn } } },
      }),
    );
    expect(config.channels.telegram.accounts.main).toEqual({ name: "Renamed", execApprovals: approvalsOn });
  });
});
