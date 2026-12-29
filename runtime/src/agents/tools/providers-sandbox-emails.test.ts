import { describe, expect, it } from "vitest";
import {
  stripSandboxedAccountProfile,
  stripSandboxedAccountRow,
  stripSandboxedIssue,
  stripSandboxedRouterAccount,
  withoutAccountEmails,
} from "./providers-sandbox-emails.js";

describe("sandboxed provider account strip helpers", () => {
  it("strips personal and provider identifier fields from an AccountProfile without mutating input", () => {
    const details = {
      displayName: "Pat",
      organizationUuid: "org-uuid-1",
      accountId: "codex-acct-1",
      userId: "codex-user-1",
      accountUserId: "codex-membership-1",
      preferredUsername: "pat-xai",
      viaRef: "ref-a1",
      email: "nested@example.test", // pii-ok: fake address
      hasClaudeMax: true,
      planType: "pro",
    };
    const original = {
      provider: "anthropic",
      profileSource: "oauth",
      email: "pat@example.test", // pii-ok: fake address
      name: "Pat Example",
      plan: "max",
      planLabel: "Claude Max 20x",
      orgName: "Pat Org",
      rateTier: "default_claude_max_20x",
      accountId: "acct-uuid-1",
      userId: "user-uuid-1",
      accountUserId: "acct-user-uuid-1",
      fetchedAt: 123,
      details,
    };

    const stripped = stripSandboxedAccountProfile(original);
    expect(stripped).toEqual({
      provider: "anthropic",
      profileSource: "oauth",
      plan: "max",
      planLabel: "Claude Max 20x",
      rateTier: "default_claude_max_20x",
      fetchedAt: 123,
      details: {
        hasClaudeMax: true,
        planType: "pro",
      },
    });
    // Input and its nested details object remain untouched.
    expect(original.email).toBe("pat@example.test"); // pii-ok: fake address
    expect(original.accountId).toBe("acct-uuid-1");
    expect(details.organizationUuid).toBe("org-uuid-1");
  });

  it("drops details completely when every key inside details was stripped", () => {
    const stripped = stripSandboxedAccountProfile({
      provider: "anthropic",
      profileSource: "oauth",
      plan: "pro",
      fetchedAt: 1,
      details: {
        displayName: "Pat",
        organizationUuid: "org-uuid-1",
        viaRef: "ref-a1",
      },
    });
    expect(stripped).toEqual({
      provider: "anthropic",
      profileSource: "oauth",
      plan: "pro",
      fetchedAt: 1,
    });
    expect("details" in stripped).toBe(false);
  });

  it("strips label and ref from routerAccount while keeping prefix, type, and plan", () => {
    const original = {
      prefix: "a1",
      type: "claude",
      label: "owner@example.test", // pii-ok: fake address
      ref: "deadbeef",
      plan: "max",
      disabledInRouter: false,
    };
    const stripped = stripSandboxedRouterAccount(original);
    expect(stripped).toEqual({
      prefix: "a1",
      type: "claude",
      plan: "max",
      disabledInRouter: false,
    });
    expect(original.label).toBe("owner@example.test"); // pii-ok: fake address
    expect(original.ref).toBe("deadbeef");
  });

  it("keeps a router account's prefix only when Arc gave it", () => {
    expect(stripSandboxedRouterAccount({ prefix: "pat-home", type: "claude" })).toEqual({ type: "claude" });
    expect(
      stripSandboxedAccountRow({
        id: "anthropic:via:cliproxy:pat-home",
        routerAccount: { prefix: "pat-home", type: "claude" },
        via: { adapter: "cliproxy", prefix: "pat-home", label: "CLIProxyAPI" },
      }),
    ).toEqual({
      id: "anthropic:via:cliproxy:pat-home",
      routerAccount: { type: "claude" },
      via: { adapter: "cliproxy", label: "CLIProxyAPI" },
    });
  });

  it("strips top-level email, routerAccount, via.ref, account, and machineSignIn from an onboard row", () => {
    const row = {
      id: "anthropic:via:cliproxy:a1",
      provider: "anthropic",
      email: "top@example.test", // pii-ok: fake address
      routerAccount: { prefix: "a1", type: "claude", label: "router@example.test", ref: "ref-a1", plan: "max" }, // pii-ok: fake address
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a1",
        ref: "ref-a1",
        label: "CLIProxyAPI",
      },
      account: {
        provider: "anthropic",
        profileSource: "oauth",
        email: "acct@example.test", // pii-ok: fake address
        name: "Pat Example",
        orgName: "Pat Org",
        accountId: "acct-1",
        plan: "max",
        fetchedAt: 1,
        details: { organizationUuid: "org-1", hasClaudeMax: true },
      },
      machineSignIn: {
        nodeId: "node-1",
        status: "signed-in",
        statusAt: 1,
        email: "machine@example.test", // pii-ok: fake address
        emailUnchecked: true,
        computerName: "Pats-MacBook",
        customName: "Pat's sign-in",
      },
      customName: "Pat's account",
    };
    expect(stripSandboxedAccountRow(row)).toEqual({
      id: "anthropic:via:cliproxy:a1",
      provider: "anthropic",
      routerAccount: { prefix: "a1", type: "claude", plan: "max" },
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a1",
        label: "CLIProxyAPI",
      },
      account: {
        provider: "anthropic",
        profileSource: "oauth",
        plan: "max",
        fetchedAt: 1,
        details: { hasClaudeMax: true },
      },
      machineSignIn: {
        status: "signed-in",
        statusAt: 1,
      },
    });
    expect(withoutAccountEmails).toBe(stripSandboxedAccountRow);
  });

  it("strips endpointLocation from keyless config rows without mutating input", () => {
    const remote = {
      id: "team-llm:config",
      provider: "team-llm",
      source: "config",
      type: "api_key",
      keyless: true,
      endpointLocation: "llm.example.com",
    };
    const local = {
      id: "local-llm:config",
      provider: "local-llm",
      source: "config",
      type: "api_key",
      keyless: true,
      endpointLocation: "this machine",
    };
    const strippedRemote = stripSandboxedAccountRow(remote);
    const strippedLocal = stripSandboxedAccountRow(local);
    expect(strippedRemote).not.toHaveProperty("endpointLocation");
    expect(strippedLocal).not.toHaveProperty("endpointLocation");
    expect(strippedRemote).toEqual({
      id: "team-llm:config",
      provider: "team-llm",
      source: "config",
      type: "api_key",
      keyless: true,
    });
    expect(remote.endpointLocation).toBe("llm.example.com");
    expect(local.endpointLocation).toBe("this machine");
  });
});

describe("stripSandboxedIssue", () => {
  it("drops the account's display name and keeps the rest of the issue", () => {
    expect(
      stripSandboxedIssue({
        profileId: "anthropic:default",
        provider: "anthropic",
        label: "Pat Work",
        accountSubject: "Pat Work (Claude)",
        message: "Cooling.",
      }),
    ).toEqual({ profileId: "anthropic:default", provider: "anthropic", message: "Cooling." });
    expect(stripSandboxedIssue("text")).toBe("text");
  });
});
