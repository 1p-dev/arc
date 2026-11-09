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
