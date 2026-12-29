import { afterEach, describe, expect, it } from "vitest";
import {
  ADMIN_SCOPE,
  authorizeOperatorScopesForMethod,
  formatMissingScopeError,
  isGatewayMethodClassified,
  READ_SCOPE,
  resolveLeastPrivilegeOperatorScopesForMethod,
  resolveRequiredOperatorScopeForMethod,
  setPluginGatewayMethodScopes,
  WRITE_SCOPE,
} from "./method-scopes.js";
import { listGatewayMethods } from "./server-methods-list.js";
import { coreGatewayHandlers } from "./server-methods.js";

const WEBHOOK_WRITE_METHODS = [
  "webhook.create",
  "webhook.register",
  "webhook.revoke",
  "webhook.setEnabled",
  "webhook.endpoint.revoke",
  "webhook.consumer.revoke",
  "webhook.list",
] as const;

describe("method scope resolution", () => {
  it.each([
    ["sessions.active", ["operator.read"]],
    ["sessions.resolve", ["operator.read"]],
    ["config.schema.lookup", ["operator.read"]],
    ["sessions.create", ["operator.write"]],
    ["sessions.send", ["operator.write"]],
    ["sessions.abort", ["operator.write"]],
    ["sessions.title.set", ["operator.write"]],
    ["sessions.messages.open", ["operator.read"]],
    ["sessions.messages.subscribe", ["operator.read"]],
    ["sessions.messages.unsubscribe", ["operator.read"]],
    // The model-copy capture holds the exact provider-bound message array:
    // owner-only on both halves, read included.
    ["sessions.modelCopy.list", ["operator.admin"]],
    ["sessions.modelCopy.read", ["operator.admin"]],
    ["sessions.harnessRequests.list", ["operator.admin"]],
    ["sessions.harnessRequests.read", ["operator.admin"]],
    ["chat.deliveryStatus", ["operator.read"]],
    ["chat.reports.list", ["operator.read"]],
    ["chat.deleteMessage", ["operator.write"]],
    ["chat.fork", ["operator.write"]],
    ["chat.rewind", ["operator.write"]],
    ["chat.answerFailed", ["operator.admin"]],
    ["system.resources.status", ["operator.read"]],
    ["system.resources.history", ["operator.read"]],
    ["system.resources.events", ["operator.read"]],
    ["system.queues.status", ["operator.read"]],
    ["providers.health", ["operator.read"]],
    ["providers.probe", ["operator.write"]],
    ["providers.testAccount", ["operator.write"]],
    ["judge.probe", ["operator.write"]],
    ["embedding.probe", ["operator.write"]],
    ["chatMeaning.status", ["operator.read"]],
    ["chatMeaning.set", ["operator.admin"]],
    ["chatMeaning.rebuild", ["operator.admin"]],
    ["providers.setAccountName", ["operator.admin"]],
    ["system.resources.safeMode.clear", ["operator.admin"]],
    ["system.resources.diskTestOverride.set", ["operator.admin"]],
    ["system.resources.diskTestOverride.clear", ["operator.admin"]],
    ["maintenance.tasks.list", ["operator.read"]],
    ["maintenance.tasks.pause", ["operator.admin"]],
    ["maintenance.tasks.resume", ["operator.admin"]],
    ["maintenance.tasks.runNow", ["operator.admin"]],
    ["poll", ["operator.write"]],
    ["config.patch", ["operator.admin"]],
    ["wizard.start", ["operator.admin"]],
    ["update.run", ["operator.admin"]],
    ["workspace.cloudDrive.connect", ["operator.admin"]],
    ["channel.pair.list", ["operator.pairing"]],
    ["channel.pair.approve", ["operator.pairing"]],
  ])("resolves least-privilege scopes for %s", (method, expected) => {
    expect(resolveLeastPrivilegeOperatorScopesForMethod(method)).toEqual(expected);
  });

  it("leaves node-only pending drain outside operator scopes", () => {
    expect(resolveLeastPrivilegeOperatorScopesForMethod("node.pending.drain")).toEqual([]);
  });

  it("returns empty scopes for unknown methods", () => {
    expect(resolveLeastPrivilegeOperatorScopesForMethod("totally.unknown.method")).toEqual([]);
  });

  it.each([
    ["backup.export.status", ["operator.read"]],
    ["backup.export.list", ["operator.read"]],
    ["backup.export.notes", ["operator.read"]],
    ["backup.import.status", ["operator.read"]],
    ["backup.audit.list", ["operator.read"]],
    ["backup.export.counts", ["operator.read"]],
    ["backup.import.items", ["operator.read"]],
    ["backup.export.estimate", ["operator.write"]],
    ["backup.export.estimate.release", ["operator.write"]],
    // Every backup and restore write is admin: a backup can carry every secret,
    // a restore replaces the stores.
    ["backup.export.start", ["operator.admin"]],
    ["backup.export.hostStart", ["operator.admin"]],
    ["backup.export.revealCode", ["operator.admin"]],
    ["backup.export.delete", ["operator.admin"]],
    ["backup.export.rerun", ["operator.admin"]],
    ["backup.import.create", ["operator.admin"]],
    ["backup.import.preview", ["operator.admin"]],
    ["backup.import.plan", ["operator.admin"]],
    ["backup.import.apply", ["operator.admin"]],
    ["backup.import.golive", ["operator.admin"]],
    ["backup.import.cancel", ["operator.admin"]],
    ["backup.import.unlock", ["operator.admin"]],
    ["backup.move.issueToVault", ["operator.admin"]],
  ])("classifies backup method %s", (method, expected) => {
    expect(resolveLeastPrivilegeOperatorScopesForMethod(method)).toEqual(expected);
  });

  it.each([
    "project.list",
    "project.get",
    "project.links.list",
    "project.members.list",
    "project.membership.get",
    "project.chatProjects.get",
  ])("classifies project read method %s", (method) => {
    expect(resolveLeastPrivilegeOperatorScopesForMethod(method)).toEqual(["operator.read"]);
  });

  it.each([
    ["context_connections.inspect", ["operator.read"]],
    ["context_connections.entity_projects", ["operator.read"]],
    ["context_connections.preview", ["operator.read"]],
    ["context_connections.bulk_update", ["operator.write"]],
  ])("classifies context connections method %s", (method, expected) => {
    expect(resolveLeastPrivilegeOperatorScopesForMethod(method)).toEqual(expected);
  });

  it.each([
    ["instructions.get", ["operator.read"]],
    ["instructions.limits", ["operator.read"]],
    ["instructions.set", ["operator.write"]],
  ])("classifies persistent instruction method %s", (method, expected) => {
    expect(resolveLeastPrivilegeOperatorScopesForMethod(method)).toEqual(expected);
  });

  it("lets a read-only operator read instruction files but never write them", () => {
    expect(authorizeOperatorScopesForMethod("instructions.get", ["operator.read"])).toEqual({
      allowed: true,
    });
    expect(authorizeOperatorScopesForMethod("instructions.set", ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.write",
    });
    expect(authorizeOperatorScopesForMethod("instructions.set", ["operator.write"])).toEqual({
      allowed: true,
    });
  });

  it.each([
    ["fold_sources.list", ["operator.read"]],
    ["fold_sources.create", ["operator.write"]],
    ["fold_sources.update", ["operator.write"]],
    ["fold_sources.delete", ["operator.write"]],
  ])("classifies Fold Source method %s", (method, expected) => {
    expect(resolveLeastPrivilegeOperatorScopesForMethod(method)).toEqual(expected);
  });

  it.each([
    ["memory_accounts.list", ["operator.read"]],
    ["memory_accounts.spaces", ["operator.write"]],
    ["memory_accounts.add", ["operator.write"]],
    ["memory_accounts.set_place", ["operator.write"]],
    ["memory_accounts.remove", ["operator.write"]],
    ["memory_accounts.connect", ["operator.write"]],
    ["memory_accounts.update_connection", ["operator.write"]],
    ["memory_accounts.disconnect", ["operator.write"]],
    ["memory_accounts.copy_plan", ["operator.write"]],
    ["memory_accounts.copy_start", ["operator.write"]],
    ["memory_accounts.copy_status", ["operator.read"]],
  ])("classifies memory account method %s", (method, expected) => {
    expect(resolveLeastPrivilegeOperatorScopesForMethod(method)).toEqual(expected);
  });

  it.each([
    ["memory_systems.global_access_get", ["operator.read"]],
    ["memory_systems.global_access_set", ["operator.write"]],
  ])("classifies Memory global-access method %s", (method, expected) => {
    expect(resolveLeastPrivilegeOperatorScopesForMethod(method)).toEqual(expected);
  });

  it("classifies the operator's memory read and list as writes: they reach other servers with the accounts' keys", () => {
    // memory_systems.read_file reads any memory space by ref, a connected one
    // through its provider with the account's key, as memory_accounts.spaces
    // asks one; memory_spaces.list asks the accounts not described lately.
    expect(resolveLeastPrivilegeOperatorScopesForMethod("memory_systems.read_file")).toEqual(["operator.write"]);
    expect(resolveLeastPrivilegeOperatorScopesForMethod("memory_spaces.list")).toEqual(["operator.write"]);
  });

  it("classifies inbox.read as the read it is", () => {
    // A harness's inbox reads rows and writes nothing (private-repo/1p/plans/easy-mcp/PLAN.md).
    expect(resolveLeastPrivilegeOperatorScopesForMethod("inbox.read")).toEqual(["operator.read"]);
  });

  it.each(WEBHOOK_WRITE_METHODS)("classifies webhook method %s as operator.write", (method) => {
    expect(resolveLeastPrivilegeOperatorScopesForMethod(method)).toEqual(["operator.write"]);
  });

  it("allows a read-only operator to read backups but not write them", () => {
    expect(authorizeOperatorScopesForMethod("backup.export.list", ["operator.read"])).toEqual({
      allowed: true,
    });
    expect(authorizeOperatorScopesForMethod("backup.import.preview", ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
  });

  it("keeps every backup and restore write from a write-scoped operator", () => {
    for (const method of [
      "backup.export.start",
      "backup.export.hostStart",
      "backup.export.revealCode",
      "backup.export.delete",
      "backup.export.rerun",
      "backup.import.create",
      "backup.import.preview",
      "backup.import.plan",
      "backup.import.apply",
      "backup.import.cancel",
      "backup.move.issueToVault",
    ]) {
      expect(authorizeOperatorScopesForMethod(method, ["operator.read", "operator.write"])).toEqual({
        allowed: false,
        missingScope: "operator.admin",
      });
      expect(authorizeOperatorScopesForMethod(method, ["operator.admin"])).toEqual({ allowed: true });
    }
  });

  it("allows project reads while project mutations retain the plugin write default", () => {
    expect(authorizeOperatorScopesForMethod("project.list", ["operator.read"])).toEqual({
      allowed: true,
    });
    expect(authorizeOperatorScopesForMethod("project.create", ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.write",
    });
  });

  it("allows context connection reads while bulk updates require write", () => {
    expect(authorizeOperatorScopesForMethod("context_connections.inspect", ["operator.read"])).toEqual({
      allowed: true,
    });
    expect(authorizeOperatorScopesForMethod("context_connections.entity_projects", ["operator.read"])).toEqual({
      allowed: true,
    });
    expect(authorizeOperatorScopesForMethod("context_connections.preview", ["operator.read"])).toEqual({
      allowed: true,
    });
    expect(authorizeOperatorScopesForMethod("context_connections.bulk_update", ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.write",
    });
    expect(authorizeOperatorScopesForMethod("context_connections.bulk_update", ["operator.write"])).toEqual({
      allowed: true,
    });
  });

  it.each([
    "project.create",
    "project.setup.create",
    "project.update",
    "project.pin.set",
    "project.delete",
    "project.link",
    "project.unlink",
    "session_index.setProject",
    "session_index.assignInitial",
    "operator.claimAction",
    "operator.finaliseAction",
    "operator.releaseAction",
    "operator.markNoticesRead",
    "operator.explainRequest",
  ])("keeps project and in-app action mutation %s behind operator.write", (method) => {
    expect(authorizeOperatorScopesForMethod(method, ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.write",
    });
    expect(authorizeOperatorScopesForMethod(method, ["operator.write"])).toEqual({ allowed: true });
  });

  it.each(WEBHOOK_WRITE_METHODS)("keeps webhook method %s behind operator.write", (method) => {
    expect(authorizeOperatorScopesForMethod(method, ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.write",
    });
    expect(authorizeOperatorScopesForMethod(method, ["operator.write"])).toEqual({ allowed: true });
  });
});

describe("operator scope authorization", () => {
  it.each([
    ["health", ["operator.read"], { allowed: true }],
    ["health", ["operator.write"], { allowed: true }],
    ["config.schema.lookup", ["operator.read"], { allowed: true }],
    ["config.patch", ["operator.admin"], { allowed: true }],
  ])("authorizes %s for scopes %j", (method, scopes, expected) => {
    expect(authorizeOperatorScopesForMethod(method, scopes)).toEqual(expected);
  });

  it("requires operator.write for write methods", () => {
    expect(authorizeOperatorScopesForMethod("send", ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.write",
    });
  });

  it("requires owner scope for Workspace cloud drive setup", () => {
    expect(authorizeOperatorScopesForMethod("workspace.cloudDrive.connect", ["operator.write"])).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
    expect(authorizeOperatorScopesForMethod("workspace.cloudDrive.connect", ["operator.admin"])).toEqual({
      allowed: true,
    });
  });

  it("keeps Engram diagnosis read-only and its global safety controls admin-only", () => {
    expect(authorizeOperatorScopesForMethod("engram.coordinator.status", ["operator.read"])).toEqual({
      allowed: true,
    });
    expect(authorizeOperatorScopesForMethod("engram.trigger", ["operator.write"])).toEqual({
      allowed: true,
    });
    expect(authorizeOperatorScopesForMethod("engram.coordinator.cooldown.clear", ["operator.write"])).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
    expect(authorizeOperatorScopesForMethod("engram.coordinator.reenable", ["operator.write"])).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
    expect(authorizeOperatorScopesForMethod("engram.memory.cooldown.clear", ["operator.write"])).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
    expect(authorizeOperatorScopesForMethod("engram.memory.cooldown.clear", ["operator.admin"])).toEqual({
      allowed: true,
    });
  });

  it("lets a read-only operator see the background tasks, and only the owner pause, resume or run one", () => {
    expect(authorizeOperatorScopesForMethod("maintenance.tasks.list", ["operator.read"])).toEqual({ allowed: true });
    for (const method of ["maintenance.tasks.pause", "maintenance.tasks.resume", "maintenance.tasks.runNow"]) {
      expect(authorizeOperatorScopesForMethod(method, ["operator.write"]), method).toEqual({
        allowed: false,
        missingScope: "operator.admin",
      });
      expect(authorizeOperatorScopesForMethod(method, ["operator.admin"]), method).toEqual({ allowed: true });
    }
  });

  // Security review of arc/ha-int, H1: both set a harness agent's block as the operator (computer reach, the
  // machine, read-only off), so a write connection, an Arc app's included, is refused, as for agents.update.
  it("keeps setting a harness agent's block, and making one from a template, to the operator", () => {
    for (const method of [
      "agent.harness.set",
      "agent.harnessComputerConsent.list",
      "agent.harnessComputerConsent.revoke",
      "agent.createFromTemplate",
    ]) {
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(ADMIN_SCOPE);
      expect(authorizeOperatorScopesForMethod(method, [READ_SCOPE, WRITE_SCOPE]).allowed, method).toBe(false);
      expect(authorizeOperatorScopesForMethod(method, [ADMIN_SCOPE]).allowed, method).toBe(true);
    }
    expect(resolveRequiredOperatorScopeForMethod("agent.harness.get")).toBe(WRITE_SCOPE);
    expect(resolveRequiredOperatorScopeForMethod("agent.harness.models")).toBe(WRITE_SCOPE);
  });

  // T-1210: per-agent outsideRelayTargets is operator-only on the Agents page; neither
  // write connections nor software callers/apps may read or widen the outside relay fence.
  it("keeps reading and writing per-agent outsideRelayTargets to operator.admin", () => {
    for (const method of ["agent.outsideRelayTargets.get", "agent.outsideRelayTargets.set"]) {
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(ADMIN_SCOPE);
      expect(authorizeOperatorScopesForMethod(method, [READ_SCOPE, WRITE_SCOPE]).allowed, method).toBe(false);
      expect(authorizeOperatorScopesForMethod(method, [ADMIN_SCOPE]).allowed, method).toBe(true);
    }
  });

  it("requires approvals scope for approval methods", () => {
    expect(authorizeOperatorScopesForMethod("exec.approval.list", ["operator.write"])).toEqual({
      allowed: false,
      missingScope: "operator.approvals",
    });
    expect(authorizeOperatorScopesForMethod("exec.approval.resolve", ["operator.write"])).toEqual({
      allowed: false,
      missingScope: "operator.approvals",
    });
  });

  it("requires pairing scope for channel pairing methods", () => {
    expect(authorizeOperatorScopesForMethod("channel.pair.list", ["operator.write"])).toEqual({
      allowed: false,
      missingScope: "operator.pairing",
    });
    expect(authorizeOperatorScopesForMethod("channel.pair.approve", ["operator.pairing"])).toEqual({
      allowed: true,
    });
  });

  it("defaults unknown (plugin-registered) methods to admin, failing closed", () => {
    // Unclassified methods (e.g. third-party or extension plugin RPCs not in
    // METHOD_SCOPE_GROUPS) fail closed to ADMIN_SCOPE so write-only devices or
    // clients cannot invoke privileged plugin actions.
    expect(authorizeOperatorScopesForMethod("unknown.method", ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
    expect(authorizeOperatorScopesForMethod("unknown.method", ["operator.read", "operator.write"])).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
    expect(authorizeOperatorScopesForMethod("unknown.method", ["operator.admin"])).toEqual({
      allowed: true,
    });
  });

  it("classifies the extension admin RPCs and phoneLine.* explicitly as admin so in-process loopbacks request admin scope", () => {
    for (const method of [
      "matrix.verify.recoveryKey",
      "matrix.verify.bootstrap",
      "matrix.verify.status",
      "voicecall.initiate",
      "voicecall.continue",
      "voicecall.speak",
      "voicecall.end",
      "voicecall.status",
      "voicecall.start",
      "channels.email.filters.test",
      "phoneLine.end",
      "phoneLine.list",
      "phoneLine.calls",
      "phoneLine.update",
      "phoneLine.test",
      "phoneLine.remove",
      "devFakeChannel.inbound",
      "devFakeChannel.outbox",
      "devFakeChannel.reset",
    ]) {
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(ADMIN_SCOPE);
      expect(resolveLeastPrivilegeOperatorScopesForMethod(method), method).toEqual([ADMIN_SCOPE]);
      expect(authorizeOperatorScopesForMethod(method, ["operator.read", "operator.write"]), method).toEqual({
        allowed: false,
        missingScope: "operator.admin",
      });
      expect(
        authorizeOperatorScopesForMethod(method, resolveLeastPrivilegeOperatorScopesForMethod(method)),
        method,
      ).toEqual({
        allowed: true,
      });
    }
  });
});

describe("core gateway method classification", () => {
  it("treats node-role methods as classified even without operator scopes", () => {
    expect(isGatewayMethodClassified("node.pending.drain")).toBe(true);
    expect(isGatewayMethodClassified("node.pending.pull")).toBe(true);
  });

  it("classifies every exposed core gateway handler method", () => {
    const unclassified = Object.keys(coreGatewayHandlers).filter((method) => !isGatewayMethodClassified(method));
    expect(unclassified).toEqual([]);
  });

  it("classifies every listed gateway method name", () => {
    const unclassified = listGatewayMethods().filter((method) => !isGatewayMethodClassified(method));
    expect(unclassified).toEqual([]);
  });

  it("advertises webhook.create to gateway clients", () => {
    expect(listGatewayMethods()).toContain("webhook.create");
  });
});

describe("operator diagnostics scope split", () => {
  const READ_ONLY_DEBUG = [
    "debug.meminfo",
    "debug.eventloop",
    "debug.forge_search",
    "debug.session.list",
    "debug.session.read",
    "debug.session.tokenUsage",
  ] as const;

  const WRITE_DEBUG = ["debug.profile.start", "debug.profile.stop"] as const;
  const ADMIN_DEBUG = ["debug.heapsnapshot"] as const;

  it.each(READ_ONLY_DEBUG)("allows %s with only operator.read", (method) => {
    expect(authorizeOperatorScopesForMethod(method, ["operator.read"])).toEqual({ allowed: true });
    expect(resolveLeastPrivilegeOperatorScopesForMethod(method)).toEqual(["operator.read"]);
  });

  it.each(WRITE_DEBUG)("still requires write for %s", (method) => {
    expect(authorizeOperatorScopesForMethod(method, ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.write",
    });
  });

  it.each(ADMIN_DEBUG)("requires operator.admin for %s", (method) => {
    expect(authorizeOperatorScopesForMethod(method, ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
    expect(authorizeOperatorScopesForMethod(method, ["operator.write"])).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
    expect(authorizeOperatorScopesForMethod(method, ["operator.admin"])).toEqual({
      allowed: true,
    });
  });

  it("keeps a heap snapshot from riding along with memory reads or ordinary writes", () => {
    // A heap snapshot dumps the gateway's entire JS heap (tokens, secrets,
    // session state) and freezes the event loop while writing, so it requires
    // operator.admin rather than operator.read or operator.write.
    expect(authorizeOperatorScopesForMethod("debug.meminfo", ["operator.read"])).toEqual({
      allowed: true,
    });
    expect(authorizeOperatorScopesForMethod("debug.heapsnapshot", ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
    expect(authorizeOperatorScopesForMethod("debug.heapsnapshot", ["operator.write"])).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
  });

  it("classifies every debug gateway method explicitly", () => {
    for (const method of [...READ_ONLY_DEBUG, ...WRITE_DEBUG, ...ADMIN_DEBUG]) {
      expect(isGatewayMethodClassified(method)).toBe(true);
    }
  });

  it("classifies contacts.channels.reorder explicitly as WRITE_SCOPE (N-05 M7)", () => {
    expect(isGatewayMethodClassified("contacts.channels.reorder")).toBe(true);
    expect(resolveRequiredOperatorScopeForMethod("contacts.channels.reorder")).toBe(WRITE_SCOPE);
    expect(resolveLeastPrivilegeOperatorScopesForMethod("contacts.channels.reorder")).toEqual(["operator.write"]);
    expect(authorizeOperatorScopesForMethod("contacts.channels.reorder", ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.write",
    });
    expect(authorizeOperatorScopesForMethod("contacts.channels.reorder", ["operator.write"])).toEqual({
      allowed: true,
    });
  });
});

describe("plugin-declared gateway method scopes", () => {
  afterEach(() => {
    setPluginGatewayMethodScopes(undefined);
  });

  it("honours a plugin's declared read or write scope before the admin fallback", () => {
    setPluginGatewayMethodScopes({
      "customPlugin.read": READ_SCOPE,
      "customPlugin.write": WRITE_SCOPE,
      "customPlugin.admin": ADMIN_SCOPE,
    });

    expect(resolveRequiredOperatorScopeForMethod("customPlugin.read")).toBe(READ_SCOPE);
    expect(authorizeOperatorScopesForMethod("customPlugin.read", [READ_SCOPE])).toEqual({ allowed: true });
    expect(authorizeOperatorScopesForMethod("customPlugin.read", [WRITE_SCOPE])).toEqual({ allowed: true });

    expect(resolveRequiredOperatorScopeForMethod("customPlugin.write")).toBe(WRITE_SCOPE);
    expect(authorizeOperatorScopesForMethod("customPlugin.write", [READ_SCOPE])).toEqual({
      allowed: false,
      missingScope: WRITE_SCOPE,
    });
    expect(authorizeOperatorScopesForMethod("customPlugin.write", [WRITE_SCOPE])).toEqual({ allowed: true });

    expect(resolveRequiredOperatorScopeForMethod("customPlugin.admin")).toBe(ADMIN_SCOPE);
    expect(authorizeOperatorScopesForMethod("customPlugin.admin", [WRITE_SCOPE])).toEqual({
      allowed: false,
      missingScope: ADMIN_SCOPE,
    });
    expect(authorizeOperatorScopesForMethod("customPlugin.admin", [ADMIN_SCOPE])).toEqual({ allowed: true });
  });

  it("never lets a plugin lower a static-table or prefix-classified method's scope", () => {
    setPluginGatewayMethodScopes({
      "config.patch": READ_SCOPE,
      "sessions.delete": WRITE_SCOPE,
      "voicecall.initiate": WRITE_SCOPE,
      "devFakeChannel.inbound": WRITE_SCOPE,
    });

    for (const method of ["config.patch", "sessions.delete", "voicecall.initiate", "devFakeChannel.inbound"]) {
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(ADMIN_SCOPE);
      expect(authorizeOperatorScopesForMethod(method, [READ_SCOPE, WRITE_SCOPE]), method).toEqual({
        allowed: false,
        missingScope: ADMIN_SCOPE,
      });
    }
  });

  it("explains how to declare a scope when refusing an undeclared plugin method, and keeps bare missing scope for classified ones", () => {
    expect(formatMissingScopeError("thirdParty.run", ADMIN_SCOPE)).toBe(
      'plugin method thirdParty.run has no declared scope, so it needs operator.admin; the plugin can declare scope: "operator.write" at registration',
    );
    expect(formatMissingScopeError("sessions.delete", ADMIN_SCOPE)).toBe("missing scope: operator.admin");
    expect(formatMissingScopeError("config.patch", ADMIN_SCOPE)).toBe("missing scope: operator.admin");

    setPluginGatewayMethodScopes({ "thirdParty.admin": ADMIN_SCOPE });
    expect(formatMissingScopeError("thirdParty.admin", ADMIN_SCOPE)).toBe("missing scope: operator.admin");
  });
});
