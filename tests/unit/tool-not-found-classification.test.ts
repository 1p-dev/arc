import { beforeEach, describe, expect, it } from "vitest";

import { classifyNotFoundFromAllowlist } from "../../easyclaw/src/agents/tools/policy/not-found.js";
import { NOT_FOUND_THRESHOLD, getInlineLoopStop, recordToolCallOutcome, resetFailureLoop } from "../../easyclaw/src/agents/tools/policy/failure-loop-tracker.js";

type NotFoundCase = "unknown" | "not_loaded" | "policy_denied";

describe("classifyNotFoundFromAllowlist", () => {
  it("policy_denied when the allowlist excludes the tool", () => {
    const r = classifyNotFoundFromAllowlist({
      allowlist: new Set(["read", "edit"]),
      toolName: "site_admin",
      registryHasTool: true,
    });
    expect(r.notFoundCase).toBe("policy_denied");
  });

  it("does not treat site_admin as permission to self-grant policy", () => {
    const r = classifyNotFoundFromAllowlist({
      allowlist: new Set(["read", "site_admin"]),
      toolName: "oc_cron",
      registryHasTool: true,
    });
    expect(r.notFoundCase).toBe("policy_denied");
    expect(r).toEqual({ notFoundCase: "policy_denied" });
  });

  it("not_loaded when the allowlist is null but the registry has the tool (fail open)", () => {
    const r = classifyNotFoundFromAllowlist({
      allowlist: null,
      toolName: "oc_cron",
      registryHasTool: true,
    });
    expect(r.notFoundCase).toBe("not_loaded");
  });

  it("unknown when the registry does not have the tool", () => {
    const r = classifyNotFoundFromAllowlist({
      allowlist: null,
      toolName: "no_such_tool",
      registryHasTool: false,
    });
    expect(r.notFoundCase).toBe("unknown");
  });

  it("not_loaded when the allowlist includes the tool", () => {
    const r = classifyNotFoundFromAllowlist({
      allowlist: new Set(["oc_cron"]),
      toolName: "oc_cron",
      registryHasTool: true,
    });
    expect(r.notFoundCase).toBe("not_loaded");
  });

  it("never returns policy_denied on a null allowlist (unmanaged agent)", () => {
    const r = classifyNotFoundFromAllowlist({
      allowlist: null,
      toolName: "anything",
      registryHasTool: false,
    });
    expect(r.notFoundCase).not.toBe("policy_denied");
  });
});

describe("inline STOP is case-correct", () => {
  function drive(
    sessionKey: string,
    opts: { notFoundCase?: NotFoundCase },
  ): string {
    resetFailureLoop(sessionKey);
    for (let i = 0; i < NOT_FOUND_THRESHOLD; i += 1) {
      recordToolCallOutcome({
        sessionKey,
        toolName: "edit",
        isError: true,
        resultText: "Tool edit not found",
        notFoundCase: opts.notFoundCase,
      });
    }
    return getInlineLoopStop(sessionKey) ?? "";
  }

  beforeEach(() => {
    resetFailureLoop("s-nl");
    resetFailureLoop("s-pd-op");
    resetFailureLoop("s-unk");
    resetFailureLoop("s-fallback");
  });

  it("not_loaded keeps the tools_load + retry guidance (unchanged)", () => {
    const s = drive("s-nl", { notFoundCase: "not_loaded" });
    expect(s).toContain("is not available");
    expect(s).toContain('load it first with `tools_load({ tools: ["edit"] })`');
  });

  it("policy_denied directs every agent to the operator-managed Tools page", () => {
    const s = drive("s-pd-op", { notFoundCase: "policy_denied" });
    expect(s).toContain("not in your role's tool policy");
    expect(s).toContain("Agents > Advanced > Tools");
    expect(s).toContain("do not try to self-grant");
    expect(s).not.toContain("allowlist yourself");
    expect(s).not.toContain("load it first with `tools_load");
  });

  it("unknown says the tool does not exist and not to tools_load it", () => {
    const s = drive("s-unk", { notFoundCase: "unknown" });
    expect(s).toContain("does not exist on this platform");
    expect(s).not.toContain("load it first with `tools_load");
  });

  it("unclassified falls back to the not-loaded wording", () => {
    const s = drive("s-fallback", {});
    expect(s).toContain("is not available");
    expect(s).toContain("tools_load");
  });
});
