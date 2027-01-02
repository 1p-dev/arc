import { describe, expect, it } from "vitest";
import { gateToolLoad, resolveToolNames, toolLoadRefusals } from "./tools-load-gate.js";

const REGISTERED = new Set(["web_search", "oc_cron", "oc_vault", "oc_vault_manage", "site_admin", "decide"]);
const exists = (name: string) => REGISTERED.has(name);

describe("resolveToolNames", () => {
  it("resolves a name without the oc_ prefix to the registered spelling and reports the alias", () => {
    expect(resolveToolNames(["web_search", "cron", "nope"], exists)).toEqual({
      accepted: ["web_search", "oc_cron"],
      unknown: ["nope"],
      aliases: { cron: "oc_cron" },
    });
  });

  it("resolves a renamed tool's former name to the tool it became", () => {
    expect(resolveToolNames(["judge"], exists)).toEqual({
      accepted: ["decide"],
      unknown: [],
      aliases: { judge: "decide" },
    });
  });

  it("takes an exact registered name as itself and an empty name as unknown", () => {
    expect(resolveToolNames(["oc_cron", " "], exists)).toEqual({ accepted: ["oc_cron"], unknown: [" "], aliases: {} });
  });

  it("resolves router-prefixed registered, bare oc_, and retired names while preserving real MCP names and unknowns", () => {
    const withRealMcp = (name: string) => name === "mcp__holiday_marriage__people_site_admin" || REGISTERED.has(name);
    expect(
      resolveToolNames(
        [
          "mcp__holiday_marriage__people_site_admin",
          "mcp__copper_lantern__velvet_site_admin",
          "mcp__copper_lantern__velvet_cron",
          "mcp__copper_lantern__velvet_judge",
          "mcp__copper_lantern__velvet_nope",
        ],
        withRealMcp,
      ),
    ).toEqual({
      accepted: ["mcp__holiday_marriage__people_site_admin", "site_admin", "oc_cron", "decide"],
      unknown: ["mcp__copper_lantern__velvet_nope"],
      aliases: {
        mcp__copper_lantern__velvet_site_admin: "site_admin",
        mcp__copper_lantern__velvet_cron: "oc_cron",
        mcp__copper_lantern__velvet_judge: "decide",
      },
    });
  });

  it("checks policy, exclusion, and owner-only rights under the real name for router-prefixed requests", () => {
    const fromRouter = resolveToolNames(
      [
        "mcp__holiday_marriage__people_site_admin",
        "mcp__holiday_marriage__donor_oc_cron",
        "mcp__holiday_marriage__sleep_oc_vault_manage",
      ],
      exists,
    );
    const gateFromRouter = gateToolLoad({
      names: fromRouter.accepted,
      agentId: "visitor",
      isOwner: false,
      allowlist: new Set(["web_search", "oc_cron", "oc_vault_manage"]),
    });
    const gateDirect = gateToolLoad({
      names: ["site_admin", "oc_cron", "oc_vault_manage"],
      agentId: "visitor",
      isOwner: false,
      allowlist: new Set(["web_search", "oc_cron", "oc_vault_manage"]),
    });
    expect(gateFromRouter).toEqual(gateDirect);
    expect(toolLoadRefusals(fromRouter.unknown, gateFromRouter)).toEqual(toolLoadRefusals([], gateDirect));
  });

  it("resolves bare <word>_<multi_word> only when allowBareRouterPrefix is enabled, excluding oc_ and one-word tools", () => {
    const withReal = (name: string) =>
      name === "logic_site_admin" || REGISTERED.has(name) || name === "read" || name === "edit" || name === "exec";
    expect(resolveToolNames(["during_site_admin"], exists)).toEqual({
      accepted: [],
      unknown: ["during_site_admin"],
      aliases: {},
    });
    expect(
      resolveToolNames(
        [
          "logic_site_admin",
          "during_site_admin",
          "oc_site_admin",
          "machine_edit",
          "item_read",
          "vault_read",
          "file_edit",
          "shell_exec",
        ],
        withReal,
        { allowBareRouterPrefix: true },
      ),
    ).toEqual({
      accepted: ["logic_site_admin", "site_admin"],
      unknown: ["oc_site_admin", "machine_edit", "item_read", "vault_read", "file_edit", "shell_exec"],
      aliases: { during_site_admin: "site_admin" },
    });
  });
});

describe("gateToolLoad", () => {
  const base = { agentId: "main", isOwner: true, allowlist: null };

  it("permits every name for an owner with no policy", () => {
    const gate = gateToolLoad({ ...base, names: ["web_search", "oc_cron"] });
    expect(gate.permitted).toEqual(["web_search", "oc_cron"]);
    expect(gate.excluded).toEqual([]);
    expect(gate.unavailable).toEqual([]);
    expect(gate.ownerOnly).toEqual([]);
  });

  it("holds back what no policy can grant, with its code, before the allowlist is asked", () => {
    const gate = gateToolLoad({
      ...base,
      names: ["web_search", "oc_vault_manage"],
      allowlist: new Set(["web_search"]),
    });
    expect(gate.excluded.map((e) => [e.name, e.code])).toEqual([["oc_vault_manage", "vault_admin_operator_only"]]);
    // Reported as excluded by design, never also as outside the agent's policy.
    expect(gate.unavailable).toEqual([]);
    expect(gate.afterExclusion).toEqual(["web_search"]);
    expect(gate.permitted).toEqual(["web_search"]);
  });

  it("holds the vault back from a passthrough agent only", () => {
    expect(gateToolLoad({ ...base, agentId: "passthrough", names: ["oc_vault"] }).excluded).toHaveLength(1);
    expect(gateToolLoad({ ...base, agentId: "main", names: ["oc_vault"] }).permitted).toEqual(["oc_vault"]);
  });

  it("holds back what the agent's allowlist does not carry; null is an agent with no policy", () => {
    const gate = gateToolLoad({ ...base, names: ["web_search", "site_admin"], allowlist: new Set(["web_search"]) });
    expect(gate.unavailable).toEqual(["site_admin"]);
    expect(gate.afterAllowlist).toEqual(["web_search"]);
    expect(gate.permitted).toEqual(["web_search"]);
    // An empty allowlist (the policy could not be read) grants nothing.
    expect(gateToolLoad({ ...base, names: ["web_search"], allowlist: new Set() }).permitted).toEqual([]);
  });

  it("holds an owner-only tool back from a run without owner authority, and only then", () => {
    const run = { ...base, names: ["web_search", "oc_cron"] };
    const notOwner = gateToolLoad({ ...run, isOwner: false });
    expect(notOwner.ownerOnly).toEqual(["oc_cron"]);
    expect(notOwner.permitted).toEqual(["web_search"]);
    expect(gateToolLoad({ ...run, isOwner: true }).permitted).toEqual(["web_search", "oc_cron"]);
  });

  it("reports an owner-only tool outside the allowlist as outside the policy, which outranks owner-only", () => {
    const gate = gateToolLoad({ ...base, isOwner: false, names: ["oc_cron"], allowlist: new Set(["web_search"]) });
    expect(gate.unavailable).toEqual(["oc_cron"]);
    expect(gate.ownerOnly).toEqual([]);
  });
});

// `teammate` and `teammate_send` are a pair: a coding agent holds the second in
// place of the first (teammate-tools.ts), and the `arc` toolset names both so
// that one load equips either kind of agent.
describe("gateToolLoad and the teammate pair", () => {
  const base = { agentId: "coder", isOwner: true };
  const CODER = new Set(["read", "journal", "teammate_send"]);
  const MANAGER = new Set(["read", "journal", "teammate"]);

  it("loads the one of the pair the agent holds and says nothing of the other when the call asks for both", () => {
    const names = ["journal", "teammate", "teammate_send"];
    const coder = gateToolLoad({ ...base, names, allowlist: CODER });
    expect(coder.permitted).toEqual(["journal", "teammate_send"]);
    expect(coder.unavailable).toEqual([]);
    expect(coder.heldInPlace).toEqual([]);
    expect(toolLoadRefusals([], coder)).toEqual([]);

    const manager = gateToolLoad({ ...base, agentId: "lead", names, allowlist: MANAGER });
    expect(manager.permitted).toEqual(["journal", "teammate"]);
    expect(manager.unavailable).toEqual([]);
    expect(manager.heldInPlace).toEqual([]);
    expect(toolLoadRefusals([], manager)).toEqual([]);
  });

  it("refuses teammate asked for on its own by naming teammate_send, which the agent holds in its place, not the operator", () => {
    const gate = gateToolLoad({ ...base, names: ["teammate"], allowlist: CODER });
    expect(gate.permitted).toEqual([]);
    expect(gate.unavailable).toEqual([]);
    expect(gate.heldInPlace).toEqual([{ name: "teammate", held: "teammate_send" }]);
    const [refusal, ...rest] = toolLoadRefusals([], gate);
    expect(rest).toEqual([]);
    expect(refusal).toMatchObject({ name: "teammate", code: "unavailable_for_agent" });
    expect(refusal.reason).toContain("use teammate_send, which this agent holds in its place");
    expect(refusal.reason).toContain("teammate_send(sessionKey or label, message)");
    expect(refusal.reason).not.toContain("ask the operator");
  });

  it("refuses teammate_send asked for on its own by an agent with teammate by naming teammate", () => {
    const gate = gateToolLoad({ ...base, agentId: "lead", names: ["teammate_send"], allowlist: MANAGER });
    expect(gate.heldInPlace).toEqual([{ name: "teammate_send", held: "teammate" }]);
    const [refusal] = toolLoadRefusals([], gate);
    expect(refusal.reason).toContain('use teammate, which this agent holds and which sends with action "send"');
    expect(refusal.reason).not.toContain("ask the operator");
  });

  // THE CONTROL: an agent that holds neither is told what every other denied
  // name is told, and an agent with no policy is refused nothing.
  it("sends an agent that holds neither of the pair to the operator, as for any other name", () => {
    const gate = gateToolLoad({ ...base, names: ["teammate", "teammate_send"], allowlist: new Set(["read"]) });
    expect(gate.unavailable).toEqual(["teammate", "teammate_send"]);
    expect(gate.heldInPlace).toEqual([]);
    expect(toolLoadRefusals([], gate).map((refusal) => refusal.reason)).toEqual([
      expect.stringContaining("ask the operator to add teammate in"),
      expect.stringContaining("ask the operator to add teammate_send in"),
    ]);
    const unmanaged = gateToolLoad({ ...base, names: ["teammate", "teammate_send"], allowlist: null });
    expect(unmanaged.permitted).toEqual(["teammate", "teammate_send"]);
    expect(unmanaged.heldInPlace).toEqual([]);
  });
});

describe("toolLoadRefusals", () => {
  it("gives each turned-away name a code and a reason, in the gates' order, and nothing for what loads", () => {
    const gate = gateToolLoad({
      names: ["web_search", "oc_vault_manage", "site_admin", "oc_cron"],
      agentId: "main",
      isOwner: false,
      allowlist: new Set(["web_search", "oc_vault_manage", "oc_cron"]),
    });
    const refusals = toolLoadRefusals(["nope"], gate);
    expect(refusals.map(({ name, code }) => [name, code])).toEqual([
      ["nope", "unknown_tool"],
      ["oc_vault_manage", "excluded_by_design"],
      ["site_admin", "unavailable_for_agent"],
      ["oc_cron", "owner_only"],
    ]);
    const reason = (name: string) => refusals.find((r) => r.name === name)!.reason;
    expect(reason("nope")).toContain("not a registered tool");
    expect(reason("oc_vault_manage")).toContain("operator UI");
    expect(reason("oc_vault_manage")).toContain("Do not retry");
    expect(reason("site_admin")).toContain("ask the operator to add site_admin");
    expect(reason("oc_cron")).toContain("owner authority");
    expect(refusals.some((r) => r.name === "web_search")).toBe(false);
  });

  it("is empty when every name clears the gates", () => {
    const gate = gateToolLoad({ names: ["web_search"], agentId: "main", isOwner: true, allowlist: null });
    expect(toolLoadRefusals([], gate)).toEqual([]);
  });
});
