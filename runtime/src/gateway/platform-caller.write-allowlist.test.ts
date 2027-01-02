import { describe, expect, it } from "vitest";
import {
  WRITE_SCOPE,
  isWriteMethod,
  listClassifiedGatewayMethods,
  resolveRequiredOperatorScopeForMethod,
} from "./method-scopes.js";
import {
  isPlatformCallerRefusedMethod,
  PLATFORM_CALLER_WRITE_METHOD_ALLOWED_PARAMS,
  PLATFORM_CALLER_WRITE_METHODS,
  platformCallerParamsRefusal,
  resolvePlatformCallerMethodTier,
  type PlatformCallerConnection,
} from "./platform-caller.js";
import {
  AgentParamsSchema,
  AgentWaitParamsSchema,
  ChatAbortParamsSchema,
  ChatSendParamsSchema,
  SessionsAbortParamsSchema,
  SessionsSendParamsSchema,
  WakeParamsSchema,
} from "./protocol/schema.js";

/**
 * Exhaustive decision table for every `WRITE_SCOPE` method in `method-scopes.ts` (D-1126).
 *
 * Every classified WRITE method must appear in EITHER `PLATFORM_CALLER_WRITE_METHODS` (explicitly
 * allowed for software callers with Use) OR `INTENTIONALLY_REFUSED_WRITE_METHODS` below (refused
 * `manage-is-a-persons` before the checker). Adding a new WRITE method to `method-scopes.ts`
 * fails this suite until someone makes an explicit allow/refuse decision for software callers.
 */
const INTENTIONALLY_REFUSED_WRITE_METHODS: readonly string[] = [
  "agent-tags.bulk",
  "agent-tags.get",
  "agent-tags.list",
  "agent-tags.reorder",
  "agent-tags.set",
  "agent-usage.get",
  "agent-usage.record",
  "agent.avatar.upload",
  "agent.delete",
  "agent.forge.commit",
  "agent.harness.get",
  "agent.harness.models",
  "agent.profile.update",
  "agent.sandbox.list",
  "agent.tasks",
  "agent.templates.get",
  "agent.templates.list",
  "agent.tools.catalogue",
  "agent.tools.get",
  "agent.tools.set",
  "agent.tools.staleName.preview",
  "agent.tools.staleName.remove",
  "agents.profiles",
  "apps.add",
  "apps.copy",
  "apps.get",
  "apps.list",
  "apps.pages.create",
  "apps.pages.delete",
  "apps.pages.list",
  "apps.pages.reset",
  "apps.pages.update",
  "apps.place",
  "apps.placements",
  "apps.rail.get",
  "apps.rail.update",
  "apps.remove",
  "apps.session.context",
  "apps.session.mint",
  "apps.session.renew",
  "apps.siteWide.confirm",
  "apps.unplace",
  "arc.needs",
  "backup.export.candidates",
  "backup.export.estimate",
  "backup.export.estimate.release",
  "browser.request",
  "chat.appendMessage",
  "chat.compact",
  "chat.deleteMessage",
  "chat.deliveryCancel",
  "chat.fork",
  "chat.mode",
  "chat.queue.clear",
  "chat.queue.edit",
  "chat.queue.enqueue",
  "chat.queue.pause",
  "chat.queue.remove",
  "chat.queue.reorder",
  "chat.queue.resume",
  "chat.redactCredentials",
  "chat.rewind",
  "contacts.avatar.remove",
  "contacts.avatar.set",
  "contacts.channels.add",
  "contacts.channels.delete",
  "contacts.channels.reorder",
  "contacts.channels.test",
  "contacts.channels.update",
  "contacts.create",
  "contacts.delete",
  "contacts.findByAddress",
  "contacts.findProviderForAddress",
  "contacts.get",
  "contacts.list",
  "contacts.lists.create",
  "contacts.lists.delete",
  "contacts.lists.get",
  "contacts.lists.getByName",
  "contacts.lists.list",
  "contacts.lists.update",
  "contacts.merge",
  "contacts.modes.create",
  "contacts.modes.delete",
  "contacts.modes.end",
  "contacts.modes.get",
  "contacts.modes.list",
  "contacts.modes.switch",
  "contacts.modes.update",
  "contacts.operator.get",
  "contacts.operator.languageHint.set",
  "contacts.operator.timezoneHint.set",
  "contacts.update",
  "context_connections.bulk_update",
  "context_connections.inheritance_update",
  "cooldowns.clear",
  "debug.profile.start",
  "debug.profile.stop",
  "embedding.probe",
  "engram.memory.settings.update",
  "engram.queue.cancel",
  "engram.trigger",
  "flow.build",
  "flow.builds.cleanup",
  "flow.builds.get",
  "flow.builds.list",
  "flow.conversation-locks.clear",
  "flow.conversation-locks.list",
  "flow.events.emit",
  "flow.events.list",
  "flow.providerState.delete",
  "flow.providerState.get",
  "flow.providerState.set",
  "flow.providers.approval",
  "flow.providers.events",
  "flow.providers.get",
  "flow.providers.killAll",
  "flow.providers.list",
  "flow.providers.register",
  "flow.providers.restart",
  "flow.providers.runs",
  "flow.providers.sample",
  "flow.providers.setState",
  "flow.providers.start",
  "flow.providers.stop",
  "flow.runs.clear",
  "flow.runs.events",
  "flow.runs.get",
  "flow.runs.list",
  "flow.runs.start",
  "flow.runs.stop",
  "flow.runtime.askAgent",
  "flow.runtime.askFlow",
  "flow.runtime.askHuman",
  "flow.runtime.asks.list",
  "flow.runtime.awaitRegister",
  "flow.runtime.callAgent",
  "flow.runtime.capabilities",
  "flow.runtime.contacts.find",
  "flow.runtime.contacts.findByAddress",
  "flow.runtime.contacts.get",
  "flow.runtime.contacts.primary",
  "flow.runtime.credentials.release",
  "flow.runtime.credentials.request",
  "flow.runtime.credentials.use",
  "flow.runtime.doctor",
  "flow.runtime.emitEvent",
  "flow.runtime.heartbeat",
  "flow.runtime.injectIntoSession",
  "flow.runtime.log",
  "flow.runtime.notifyHuman",
  "flow.runtime.saveResult",
  "flow.runtime.setProgress",
  "flow.runtime.skills.resolve",
  "flow.runtime.state.delete",
  "flow.runtime.state.get",
  "flow.runtime.state.set",
  "flow.runtime.tools.call",
  "flow.runtime.tools.describe",
  "flow.runtime.tools.list",
  "flow.runtime.tools.probe",
  "flow.runtime.updateStatus",
  "flowEditor.session.activate",
  "flowdown.cancelRun",
  "flowdown.checkCapabilities",
  "flowdown.deleteFlow",
  "flowdown.dispatch_channel_event",
  "flowdown.getRun",
  "flowdown.getRunEvents",
  "flowdown.getRunTree",
  "flowdown.invalidateFlowIndex",
  "flowdown.lint",
  "flowdown.listFlows",
  "flowdown.listRuns",
  "flowdown.resolveFlow",
  "flowdown.respondToWait",
  "flowdown.startRun",
  "flowdown.triggers.killAll",
  "flowdown.triggers.list",
  "flowdown.triggers.reregisterFlow",
  "flowdown.triggers.setState",
  "flowdown.triggers.testFire",
  "flowdown.triggers.unregisterFlow",
  "fold.attach",
  "fold.detach",
  "fold.memories",
  "fold.project",
  "fold.projects",
  "fold.reindex",
  "fold.runtime.health",
  "fold.runtime.list",
  "fold.runtime.pause",
  "fold.runtime.reindex",
  "fold.runtime.resume",
  "fold.runtime.retry_unindexed",
  "fold.runtime.usage",
  "fold.search",
  "fold.stats",
  "fold.status",
  "fold_sources.create",
  "fold_sources.delete",
  "fold_sources.update",
  "forge.session.activate",
  "forge.session.deactivate",
  "gateway.restart",
  "health.ready",
  "instructions.set",
  "job.activities",
  "job.approvePlan",
  "job.cancel",
  "job.clear",
  "job.close",
  "job.delete",
  "job.get",
  "job.healthCheck",
  "job.list",
  "job.messages",
  "job.operatorInbox",
  "job.operatorMarkRead",
  "job.ping",
  "job.rejectPlan",
  "job.resume",
  "job.retryTask",
  "job.run",
  "job.runDelete",
  "job.runStart",
  "job.runs",
  "job.sessions",
  "job.stats",
  "job.taskAdd",
  "job.taskDetail",
  "job.tasks",
  "job.usage",
  "job.workspace.download",
  "job.workspace.list",
  "job.workspace.search",
  "job.workspace.upload",
  "job.workspaces.update",
  "journal.append",
  "judge.probe",
  "memory_accounts.add",
  "memory_accounts.connect",
  "memory_accounts.copy_plan",
  "memory_accounts.copy_start",
  "memory_accounts.disconnect",
  "memory_accounts.remove",
  "memory_accounts.set_place",
  "memory_accounts.spaces",
  "memory_accounts.update_connection",
  "memory_spaces.list",
  "memory_spaces.set_title",
  "memory_systems.attach_fold",
  "memory_systems.context_search",
  "memory_systems.delete",
  "memory_systems.fold_pause",
  "memory_systems.fold_reindex",
  "memory_systems.fold_resume",
  "memory_systems.fold_status",
  "memory_systems.fold_usage",
  "memory_systems.get",
  "memory_systems.global_access_set",
  "memory_systems.list",
  "memory_systems.read_file",
  "memory_systems.register",
  "memory_systems.scan",
  "memory_systems.set_fold_project",
  "memory_systems.settings_get",
  "memory_systems.settings_set",
  "memory_systems.sleep_trigger",
  "memory_systems.trash_list",
  "memory_systems.trash_purge",
  "memory_systems.update_access",
  "models.flushCaches",
  "node.invoke",
  "node.pending.enqueue",
  "observe.enabled",
  "observe.session.get",
  "observe.sessions.list",
  "onboard.auth.remove",
  "onboard.oauth.callback",
  "onboard.oauth.refresh",
  "onboard.oauth.start",
  "onboard.oauth.status",
  "onboard.status",
  "onboarding.kickoff",
  "onboarding.ownAccount",
  "onboarding.status",
  "operator.ask",
  "operator.cancelRequest",
  "operator.claimAction",
  "operator.discardHeldReply",
  "operator.dismissRequest",
  "operator.explainRequest",
  "operator.finaliseAction",
  "operator.getConfig",
  "operator.getRequest",
  "operator.inboxList",
  "operator.inboxListAll",
  "operator.inboxThread",
  "operator.inboxThreadAll",
  "operator.listRequests",
  "operator.markNoticesRead",
  "operator.notify",
  "operator.releaseAction",
  "operator.replyToRequest",
  "operator.respondToRequest",
  "operator.retryHeldReply",
  "operator.setConfig",
  "operator.testChannel",
  "operator.undoDismiss",
  "orchestration.events.cursor",
  "orchestration.events.since",
  "panels.close",
  "panels.fileSaved",
  "panels.focus",
  "panels.open",
  "panels.saveView",
  "platform.versions",
  "poll",
  "pools.create",
  "pools.delete",
  "pools.removeAccount",
  "pools.setAddTarget",
  "pools.update",
  "project.avatar.icons.search",
  "project.avatar.set",
  "project.create",
  "project.delete",
  "project.entities.reconcile",
  "project.entity.created",
  "project.entity.deleted",
  "project.link",
  "project.pin.set",
  "project.setup.create",
  "project.skills.copy",
  "project.skills.create",
  "project.skills.delete_permanently",
  "project.skills.list",
  "project.skills.move",
  "project.skills.restore",
  "project.skills.trash",
  "project.skills.update",
  "project.skills.visibility",
  "project.unlink",
  "project.update",
  "prompt-config.assemble",
  "prompt-config.copy",
  "prompt-config.defaults",
  "prompt-config.get",
  "prompt-config.inspect",
  "prompt-config.preview",
  "prompt-config.set",
  "prompt-config.skill-defaults",
  "prompt-config.system-prompt",
  "prompt-config.update-skills",
  "provider.test",
  "providers.migrateFromEnv",
  "providers.probe",
  "providers.testAccount",
  "push.declineCall",
  "push.register",
  "push.selfTest",
  "push.test",
  "push.unregister",
  "queue.pause",
  "search.index.reindexFull",
  "search.index.status",
  "search.query",
  "send",
  "session.participants.get",
  "session_index.archive",
  "session_index.archiveMany",
  "session_index.assignInitial",
  "session_index.context_usage",
  "session_index.counts",
  "session_index.delete",
  "session_index.get",
  "session_index.list",
  "session_index.markRead",
  "session_index.mark_all_read",
  "session_index.pin",
  "session_index.purge",
  "session_index.reconcile",
  "session_index.reindex",
  "session_index.restore",
  "session_index.search",
  "session_index.setProject",
  "session_index.setProjects",
  "session_index.stats",
  "session_index.unarchive",
  "session_index.unpin",
  "session_index.usage",
  "sessions.create",
  "sessions.steer",
  "sessions.title.set",
  "shares.create",
  "shares.end",
  "shares.join",
  "shares.leave",
  "shares.requests.answer",
  "shares.roster.always",
  "shares.roster.remove",
  "shares.rotate",
  "shares.send",
  "shares.update",
  "shares.wake",
  "sidebar.chats.set_picture",
  "site.settings.get",
  "site.settings.set",
  "skills.content",
  "skills.files",
  "skills.refresh",
  "skills.search",
  "surface.presence",
  "talk.mode",
  "talk.speak",
  "teams.create",
  "teams.delete",
  "teams.duplicate",
  "teams.member.remove",
  "teams.member.set",
  "teams.update",
  "todo.get",
  "todo.summary",
  "trash.cleanupAbsent",
  "trash.count",
  "trash.list",
  "trash.move",
  "trash.purge",
  "trash.restore",
  "trash.subtree",
  "tts.convert",
  "tts.disable",
  "tts.enable",
  "tts.setProvider",
  "ui.cards.saveValues",
  "ui.prefs.set",
  "voice.bot.call",
  "voice.bot.end",
  "voice.bot.start",
  "voice.config.get",
  "voice.config.set",
  "voice.connections",
  "voice.dictation.audio",
  "voice.dictation.cancel",
  "voice.dictation.start",
  "voice.dictation.stop",
  "voice.event",
  "voice.provider.listVoices",
  "voice.session.end",
  "voice.session.get",
  "voice.session.prime",
  "voice.session.start",
  "voice.tunnel.ping",
  "voice.tunnel.status",
  "voicewake.set",
  "webhook.consumer.revoke",
  "webhook.create",
  "webhook.endpoint.revoke",
  "webhook.list",
  "webhook.register",
  "webhook.revoke",
  "webhook.setEnabled",
  "workspace.create",
  "workspace.delete",
  "workspace.files.copy",
  "workspace.files.crossMove",
  "workspace.files.delete",
  "workspace.files.dirSummary",
  "workspace.files.download",
  "workspace.files.downloadDir",
  "workspace.files.list",
  "workspace.files.mkdir",
  "workspace.files.move",
  "workspace.files.rename",
  "workspace.files.search",
  "workspace.files.signUrl",
  "workspace.files.signUrlAll",
  "workspace.files.upload",
  "workspace.get",
  "workspace.getDefault",
  "workspace.list",
  "workspace.mount.add",
  "workspace.mount.history",
  "workspace.mount.list",
  "workspace.mount.preflight",
  "workspace.mount.progress",
  "workspace.mount.remove",
  "workspace.mount.resync",
  "workspace.pin",
  "workspace.providers.list",
  "workspace.rclone.status",
  "workspace.remote.connectForm",
  "workspace.remote.listDir",
  "workspace.remote.mkdir",
  "workspace.remotes.disconnect",
  "workspace.remotes.list",
  "workspace.setDefault",
  "workspace.sharepoint.attach",
  "workspace.sharepoint.sites.list",
  "workspace.sync",
  "workspace.sync.status",
  "workspace.syncAll",
  "workspace.touch",
];

describe("software platform caller WRITE-tier allow-list decision table", () => {
  const allWriteMethods = listClassifiedGatewayMethods().filter((method) => isWriteMethod(method));

  it("exposes PLATFORM_CALLER_WRITE_METHODS with only live WRITE-classified, non-refused methods", () => {
    expect(PLATFORM_CALLER_WRITE_METHODS.size).toBeGreaterThan(0);
    for (const method of PLATFORM_CALLER_WRITE_METHODS) {
      expect(resolveRequiredOperatorScopeForMethod(method), `dead or non-WRITE allow-list entry: ${method}`).toBe(
        WRITE_SCOPE,
      );
      expect(
        isPlatformCallerRefusedMethod(method),
        `allow-list entry shadowed by by-name refusal list: ${method}`,
      ).toBe(false);
      expect(resolvePlatformCallerMethodTier(method), method).toBe("write");
    }
  });

  it("accounts for every WRITE_SCOPE method in method-scopes.ts with an explicit allow or refuse decision", () => {
    const refusedSet = new Set(INTENTIONALLY_REFUSED_WRITE_METHODS);

    // No duplicates or overlap between allow-list and refused list.
    expect(refusedSet.size).toBe(INTENTIONALLY_REFUSED_WRITE_METHODS.length);
    const overlap = [...PLATFORM_CALLER_WRITE_METHODS].filter((method) => refusedSet.has(method));
    expect(overlap).toEqual([]);

    // No stale entries in the refused list (every entry is still a classified WRITE method).
    const writeSet = new Set(allWriteMethods);
    const staleRefused = INTENTIONALLY_REFUSED_WRITE_METHODS.filter((method) => !writeSet.has(method));
    expect(staleRefused).toEqual([]);

    // Every WRITE method in method-scopes.ts must have an explicit decision (allow OR refused).
    const undecided = allWriteMethods.filter(
      (method) => !PLATFORM_CALLER_WRITE_METHODS.has(method) && !refusedSet.has(method),
    );
    expect(undecided).toEqual([]);
  });

  it("refuses every WRITE method not on PLATFORM_CALLER_WRITE_METHODS before the checker", () => {
    const leaked = allWriteMethods.filter(
      (method) => !PLATFORM_CALLER_WRITE_METHODS.has(method) && resolvePlatformCallerMethodTier(method) !== null,
    );
    expect(leaked).toEqual([]);
  });

  it("refuses the two pool binding methods: they are admin scope, so no software caller reaches them", () => {
    expect(resolvePlatformCallerMethodTier("pools.assignAgent")).toBeNull();
    expect(resolvePlatformCallerMethodTier("pools.assignProject")).toBeNull();
  });

  it("refuses every debug.* method across all tiers (including future debug.* methods) before the checker", () => {
    const debugMethods = [
      ...listClassifiedGatewayMethods().filter((method) => method.startsWith("debug.")),
      "debug.futureMethod",
    ];
    expect(debugMethods).toEqual(
      expect.arrayContaining([
        "debug.eventloop",
        "debug.meminfo",
        "debug.forge_search",
        "debug.session.list",
        "debug.session.read",
        "debug.session.tokenUsage",
        "debug.profile.start",
        "debug.profile.stop",
        "debug.heapsnapshot",
        "debug.futureMethod",
      ]),
    );
    for (const method of debugMethods) {
      expect(isPlatformCallerRefusedMethod(method), method).toBe(true);
      expect(resolvePlatformCallerMethodTier(method), method).toBeNull();
    }
  });

  it("enforces per-method parameter allow-lists derived from every WRITE method's protocol schema and inline-only attachments", () => {
    const softwareClient = {
      internal: { platformCaller: { actor: "product:fold" } as PlatformCallerConnection },
    };
    const operatorClient = { internal: {} };

    // Non-software callers are unaffected.
    expect(
      platformCallerParamsRefusal(
        "agent",
        { deliver: true, channel: "telegram", routingAccount: { provider: "openai" }, extraSystemPrompt: "x" },
        operatorClient,
      ),
    ).toBeNull();

    // Every allow-listed WRITE method has a parameter allow-list entry, and vice versa.
    expect(Object.keys(PLATFORM_CALLER_WRITE_METHOD_ALLOWED_PARAMS).toSorted()).toEqual(
      [...PLATFORM_CALLER_WRITE_METHODS].toSorted(),
    );

    const methodSchemas: ReadonlyArray<{
      method: string;
      schema: { properties: Record<string, unknown> };
      sampleAllowed: Record<string, unknown>;
    }> = [
      {
        method: "agent",
        schema: AgentParamsSchema,
        sampleAllowed: {
          message: "hi",
          agentId: "main",
          sessionKey: "agent:main:main",
          sessionId: "sess-1",
          attachments: [{ type: "image", mimeType: "image/png", fileName: "a.png", content: "AAAA" }],
          idempotencyKey: "idem-1",
          thinking: "low",
          timeout: 30,
        },
      },
      {
        method: "agent.wait",
        schema: AgentWaitParamsSchema,
        sampleAllowed: {
          runId: "run-1",
          timeoutMs: 5_000,
        },
      },
      {
        method: "chat.send",
        schema: ChatSendParamsSchema,
        sampleAllowed: {
          sessionKey: "agent:main:main",
          message: "hi",
          attachments: [{ type: "image", mimeType: "image/png", fileName: "a.png", content: "AAAA" }],
          idempotencyKey: "idem-2",
          timeoutMs: 5_000,
          thinking: "low",
        },
      },
      {
        method: "sessions.send",
        schema: SessionsSendParamsSchema,
        sampleAllowed: {
          key: "agent:main:main",
          message: "hi",
          thinking: "low",
          attachments: [{ type: "image", mimeType: "image/png", fileName: "a.png", content: "AAAA" }],
          timeoutMs: 5_000,
          idempotencyKey: "idem-3",
        },
      },
      {
        method: "chat.abort",
        schema: ChatAbortParamsSchema,
        sampleAllowed: {
          sessionKey: "agent:main:main",
          runId: "run-1",
        },
      },
      {
        method: "sessions.abort",
        schema: SessionsAbortParamsSchema,
        sampleAllowed: {
          key: "agent:main:main",
          runId: "run-1",
        },
      },
      {
        method: "wake",
        schema: WakeParamsSchema,
        sampleAllowed: {
          mode: "now",
          text: "ping",
        },
      },
    ];

    expect(methodSchemas.map((entry) => entry.method).toSorted()).toEqual(
      [...PLATFORM_CALLER_WRITE_METHODS].toSorted(),
    );

    for (const { method, schema, sampleAllowed } of methodSchemas) {
      const allowedSet = PLATFORM_CALLER_WRITE_METHOD_ALLOWED_PARAMS[method];
      const schemaKeys = Object.keys(schema.properties);

      // Every allow-listed param exists in the real protocol schema (no misspelled or dead names).
      for (const param of allowedSet) {
        expect(schemaKeys, `${method}: ${param} missing from schema`).toContain(param);
        expect(Object.hasOwn(sampleAllowed, param), `${method}: sample missing ${param}`).toBe(true);
      }

      // Sending every allow-listed param passes.
      expect(platformCallerParamsRefusal(method, sampleAllowed, softwareClient), `${method} all allowed`).toBeNull();

      // Every individual allowed param passes on its own.
      for (const param of allowedSet) {
        expect(
          platformCallerParamsRefusal(method, { [param]: sampleAllowed[param] }, softwareClient),
          `${method} allowed param ${param}`,
        ).toBeNull();
      }

      // Every OTHER schema param (plus a synthetic future param) is refused with manage-is-a-persons.
      const disallowedKeys = [...schemaKeys.filter((key) => !allowedSet.has(key)), "futureUnexpectedParam"];
      for (const param of disallowedKeys) {
        const res = platformCallerParamsRefusal(method, { ...sampleAllowed, [param]: "disallowed" }, softwareClient);
        expect(res, `${method} must refuse param ${param}`).not.toBeNull();
        expect(res?.error?.details, `${method} param ${param}`).toMatchObject({ code: "manage-is-a-persons" });
      }
    }

    // Attachments on agent, chat.send, and sessions.send must carry inline content only (no workspaceId or path).
    for (const method of ["agent", "chat.send", "sessions.send"] as const) {
      expect(
        platformCallerParamsRefusal(
          method,
          { attachments: [{ type: "image", mimeType: "image/png", fileName: "a.png", content: "AAAA" }] },
          softwareClient,
        ),
        `${method} inline attachment`,
      ).toBeNull();

      for (const badAttachments of [
        [{ workspaceId: "ws-1", path: "secrets.txt", content: "AAAA" }],
        [{ workspaceId: "ws-1" }],
        [{ path: "/etc/passwd", content: "AAAA" }],
        [{ type: "file", fileName: "a.txt", size: 12, content: "AAAA" }],
        [{ type: "image", mimeType: "image/png" }],
        ["not-an-object"],
        "not-an-array",
      ]) {
        const res = platformCallerParamsRefusal(method, { attachments: badAttachments }, softwareClient);
        expect(res, `${method} bad attachments ${JSON.stringify(badAttachments)}`).not.toBeNull();
        expect(res?.error?.details, method).toMatchObject({ code: "manage-is-a-persons" });
      }
    }

    // Defence in depth: app param tables still refuse chat.appendMessage non-user roles / extraSystemPrompt / sessionOverrides.
    for (const badParams of [
      { sessionKey: "agent:main:main", message: "forged", role: "assistant" },
      { sessionKey: "agent:main:main", message: "forged", role: "system" },
      { sessionKey: "agent:main:main", message: "hi", role: "user", extraSystemPrompt: "override" },
      { sessionKey: "agent:main:main", message: "hi", role: "user", sessionOverrides: { model: "x" } },
    ]) {
      const res = platformCallerParamsRefusal("chat.appendMessage", badParams, softwareClient);
      expect(res, JSON.stringify(badParams)).not.toBeNull();
      expect(res?.payload?.error).toBe("manage-is-a-persons");
    }
  });
});
