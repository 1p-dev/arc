export const ADMIN_SCOPE = "operator.admin" as const;
export const READ_SCOPE = "operator.read" as const;
export const WRITE_SCOPE = "operator.write" as const;
export const APPROVALS_SCOPE = "operator.approvals" as const;
export const PAIRING_SCOPE = "operator.pairing" as const;

export type OperatorScope =
  | typeof ADMIN_SCOPE
  | typeof READ_SCOPE
  | typeof WRITE_SCOPE
  | typeof APPROVALS_SCOPE
  | typeof PAIRING_SCOPE;

export type PluginGatewayMethodScope = typeof READ_SCOPE | typeof WRITE_SCOPE | typeof ADMIN_SCOPE;

const VALID_PLUGIN_GATEWAY_METHOD_SCOPES = new Set<string>([READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE]);

const PLUGIN_GATEWAY_METHOD_SCOPES_KEY = Symbol.for("player-one.pluginGatewayMethodScopes");

function getPluginGatewayMethodScopesMap(): Map<string, PluginGatewayMethodScope> {
  const globalState = globalThis as typeof globalThis & {
    [PLUGIN_GATEWAY_METHOD_SCOPES_KEY]?: Map<string, PluginGatewayMethodScope>;
  };
  if (!globalState[PLUGIN_GATEWAY_METHOD_SCOPES_KEY]) {
    globalState[PLUGIN_GATEWAY_METHOD_SCOPES_KEY] = new Map();
  }
  return globalState[PLUGIN_GATEWAY_METHOD_SCOPES_KEY];
}

export function setPluginGatewayMethodScopes(
  scopes: Readonly<Record<string, PluginGatewayMethodScope>> | undefined,
): void {
  const map = getPluginGatewayMethodScopesMap();
  map.clear();
  if (!scopes) {
    return;
  }
  for (const [method, scope] of Object.entries(scopes)) {
    if (VALID_PLUGIN_GATEWAY_METHOD_SCOPES.has(scope)) {
      map.set(method, scope);
    }
  }
}

export function getPluginGatewayMethodScopes(): ReadonlyMap<string, PluginGatewayMethodScope> {
  return getPluginGatewayMethodScopesMap();
}

export const CLI_DEFAULT_OPERATOR_SCOPES: OperatorScope[] = [
  ADMIN_SCOPE,
  READ_SCOPE,
  WRITE_SCOPE,
  APPROVALS_SCOPE,
  PAIRING_SCOPE,
];

const NODE_ROLE_METHODS = new Set([
  "node.invoke.result",
  "node.event",
  "node.pending.drain",
  "node.canvas.capability.refresh",
  "node.pending.pull",
  "node.pending.ack",
  // A companion signing out forgets its own pairing. Node-only on purpose:
  // the subject is the calling connection, so there is no deviceId to abuse.
  "node.unpair.self",
  "skills.bins",
]);

/**
 * Methods both roles may call. This set exists so a node can be given a
 * specific read without being handed the operator surface: `NODE_ROLE_METHODS`
 * above stays the closed node set, and widening it would have been the wrong
 * move -- a member of that set is node-ONLY, so putting a shared read in it
 * takes the method away from operators instead of sharing it.
 *
 * A method belongs here only when both roles genuinely need the same answer.
 * `instance.overview` is the first: the Sidekick companion connects as a
 * node, the web client as an operator, and both draw the same instance header
 * (operator ruling, 2026-09-06). It stays classified for the operator side as
 * well -- READ in METHOD_SCOPE_GROUPS -- so a read-only operator token can call
 * it and a write-scoped one is not required.
 */
const DUAL_ROLE_METHODS = new Set([
  "instance.overview",
  // A connection on an instance token hands over the next one (`server-methods/auth-renew.ts`): a phone's node runs on
  // one as its chat client does (contract v1). READ below is the operator side.
  "auth.renew",
]);

const METHOD_SCOPE_GROUPS: Record<OperatorScope, readonly string[]> = {
  [APPROVALS_SCOPE]: [
    "exec.approval.list",
    "exec.approval.request",
    "exec.approval.waitDecision",
    "exec.approval.resolve",
  ],
  [PAIRING_SCOPE]: [
    "channel.pair.list",
    "channel.pair.approve",
    "channel.allow.list",
    "channel.allow.remove",
    "node.pair.request",
    "node.pair.list",
    "node.pair.approve",
    "node.pair.reject",
    "node.pair.verify",
    "device.pair.list",
    "device.pair.approve",
    "device.pair.reject",
    "device.pair.remove",
    "device.pair.forget",
    "device.pair.forgetStale",
    "device.pair.rename",
    "device.token.rotate",
    "device.token.revoke",
    "node.rename",
    // The A2A connections family. Pairing scope, where every other pairing
    // surface already is: device.pair.list is a read and lives here too, so
    // the family is not split across two scopes for one operator page.
    "a2a.publish",
    "a2a.unpublish",
    "a2a.publication.list",
    "a2a.share.preview",
    "a2a.pair.request",
    "a2a.pair.code",
    "a2a.pair.poll",
    "a2a.pair.claim",
    "a2a.pair.list",
    "a2a.pair.get",
    "a2a.pair.approve",
    "a2a.pair.reject",
    "a2a.peer.list",
    "a2a.peer.rename",
    "a2a.grant.revoke",
    "a2a.imported.list",
    "a2a.imported.remove",
    "a2a.imported.refresh",
  ],
  [READ_SCOPE]: [
    // What can be connected and what is: no credential material.
    "connections.catalogue",
    "connections.list",
    "connections.requirements",
    "connections.status",
    "health",
    // What the "Search chats by meaning" card shows (search/chat-meaning/control.ts).
    "chatMeaning.status",
    // This instance's public key and its signed-request destinations: public facts.
    "signedRequests.status",
    // The platform link (private-repo/1p/plans/platform-sign-in/): what the control plane
    // says about an upgrade for this instance, from the poller's cache. A read
    // like `status`; its sibling `platform.versions` sits in WRITE only because
    // the flip kept every plugin-registered method where it resolved.
    "platform.upgrade.status",
    // Signed updates.1p.dev/latest.json reader: read-only status snapshot
    // (callable by operator UI and agents via `updates_status`; zero outbound fetches).
    "updates.status",
    // The installation's locks: who holds what, why, and who waits.
    "locks.status",
    // The installation's machines list: 1p.db machines joined with live node state and seats.
    "machines.list",
    "machines.get",
    "logs.tail",
    "channels.status",
    "channels.ingress.check",
    "channels.inbound.get",
    // Declared notification channels with their capabilities and live availability.
    "notifications.channels.list",
    "status",
    "usage.status",
    "usage.clients",
    "usage.cost",
    "usage.apiKeys",
    "usage.log",
    "usage.summary",
    "tts.status",
    "tts.providers",
    "ui.prefs.get",
    "sidebar.chats.get",
    "sidebar.chats.list",
    "sidebar.chats.unread_summary",
    "models.list",
    "models.get",
    "models.news",
    // The grades' sources and credits: catalogue facts only, a read like models.news.
    "models.rankingSources",
    // The admin model pages' lists: catalogue rows per purpose, whether a
    // provider is usable for it, and the saved choice. Config-derived like
    // `models.list`'s `connected`, and carries no secret, so a read.
    "models.purposes",
    // The model catalogue's voice models for the Voice settings page: catalogue
    // facts only, no credential or agent state, so a read like `models.list`.
    "voice.models",
    "routing.get",
    // Eligible harnesses for a routing entry / agent / pool (operator connection only, enforced in handler).
    "routing.eligibleHarnesses",
    // Every routing profile and who uses it (agents/routing/profiles.ts): no credential, a read like routing.get.
    "routing.profiles.list",
    "routing.test",
    "routing.providers",
    "routing.flagships",
    "routing.session.get",
    "providers.list",
    "providers.get",
    // What each account is used for, kind by kind, with how each use bills: a
    // projection of the credential store's places, with no secret in it.
    "providers.usedFor",
    "providers.available",
    "providers.test",
    // Cheap local projection of router/account state.
    "providers.health",
    // Active per-account cooldowns -- a read of the auth-profile usageStats.
    "cooldowns.list",
    // A harness's pool for the Admin Harnesses page: its routing rule, its accounts' standing
    // (resting, can bill) and its sessions' accounts. No credential, no write.
    "harnesses.pool.get",
    // Cached read-only sign-in status per machine store (never copies or returns credentials).
    "harnesses.signIns.list",
    "harnesses.signIns.refresh",
    // Cached / on-demand (60s-floor-bounded) read-only quota snapshot from paired computers (`agy usage --json`).
    "harnesses.quota.get",
    "harnesses.quota.refresh",
    // Bounded overview of coding agents (projects, effective pools, live sessions, seats)
    // and single-chat effective pool read for the composer pool chip. No credential, no write.
    "harnesses.overview.get",
    "harnesses.pool.effective",
    // Unified account pools list: no credentials, read-only summary with ready/account counts.
    "pools.list",
    // Side-effect-free model discovery for the add-provider confirm step. READ
    // like providers.test: it persists nothing, and the key it sends only ever
    // goes to the operator-supplied/stored endpoint (no privilege escalation).
    "providers.discover",
    // Key listing and proxy-endpoint descriptors for /manage/endpoints are
    // reads; key lifecycle mutations gate ADMIN below.
    "apikeys.list",
    "endpoints.list",
    "tools.catalog",
    // The instance header the companion, the extension and the chat windows all
    // draw. A read: version, agents, counts, branding. Nodes reach it through
    // DUAL_ROLE_METHODS; this entry is the operator side of the same method.
    "instance.overview",
    // Renewing the calling connection's own instance token; it carries its own proof, and grants nothing new.
    "auth.renew",
    "agents.list",
    "agent.identity.get",
    // Homepage prompt rotator -- a read of the agent's example-prompts file
    // (or main's default). Plugin-style read; classify so read-only operator
    // clients can fetch it instead of falling through to the WRITE default.
    "agent.examplePrompts",
    "skills.status",
    "voicewake.get",
    "sessions.active",
    "sessions.list",
    "sessions.get",
    "sessions.preview",
    "sessions.resolve",
    "sessions.subscribe",
    "sessions.unsubscribe",
    "sessions.messages.open",
    "sessions.messages.subscribe",
    "sessions.messages.unsubscribe",
    "sessions.usage",
    "sessions.usage.timeseries",
    "sessions.usage.logs",
    "sessions.cache_status",
    // A session's compaction settings and what they come to: the chat settings
    // modal's read. `sessions.patch` is the writer.
    "sessions.compaction.get",
    "session_group.get",
    "session_team.get",
    "session_team.tree",
    "cron.list",
    "cron.status",
    "cron.runs",
    // The timer callbacks fired into a chat's queue that no turn has taken yet.
    "cron.callbacks",
    "gateway.identity.get",
    "system-presence",
    "last-sentry",
    "system.resources.status",
    "system.resources.history",
    "system.resources.events",
    // Queue, websocket and event-loop windows (infra/queue-metrics.ts).
    "system.queues.status",
    // The Background Tasks page's rows (#69). Its controls are ADMIN below.
    "maintenance.tasks.list",
    "engram.coordinator.status",
    "engram.queue.list",
    "engram.runs.list",
    "node.list",
    "node.describe",
    "chat.activity",
    "chat.deliveryStatus",
    "chat.history",
    "chat.queue.held",
    "chat.queue.list",
    // Paged history is a READ, same as chat.history. Without this entry the
    // method falls through to the WRITE_SCOPE default
    // (resolveRequiredOperatorScopeForMethod ?? WRITE_SCOPE) -- which blocks
    // read-only operator clients from paging history even though they can read
    // it non-paged.
    "chat.history.page",
    // UI cards (private-repo/1p/plans/ui-cards/, seam S6): the card a tool result names and
    // a chat's cards, rebuilt from the transcript when the table is behind.
    // Reads, like chat.history: the press itself goes through `agent` and
    // `chat.send`, which are WRITE below.
    "ui.cards.get",
    "ui.cards.list",
    // Panels (private-repo/1p/plans/panels/): a chat's tabs. A read, like the history; the
    // person's changes are the WRITE verbs below.
    "panels.get",
    // Sharing (private-repo/1p/plans/shared-documents/ D12): what is shared, who asks, what
    // was sent. The acts are WRITE below; the person-only ones are refused to
    // any other connection in `sharing/rpc.ts`.
    "shares.list",
    "shares.get",
    "shares.requests.list",
    "shares.sends.list",
    // A read-only copy: a signed-in reader's one-time code.
    "shares.readonly.signin",
    // Teams (private-repo/1p/plans/teams/PLAN.md): read as `project.list` and
    // `project.get` are; every change is WRITE below (`teams/rpc.ts`).
    "teams.list",
    "teams.get",
    "chat.reports.list",
    "config.get",
    "config.schema.lookup",
    "talk.config",
    "agents.files.list",
    "agents.files.get",
    // Backup/restore reads (plugin-registered). Without these they fall through
    // to the WRITE_SCOPE default, blocking read-only operator clients from
    // listing exports / checking status.
    "backup.export.status",
    "backup.export.counts",
    "backup.export.list",
    "backup.export.notes",
    "backup.import.status",
    "backup.import.items",
    "backup.audit.list",
    // The backup move's reads: whether Move can be offered, and each side's progress.
    "backup.move.availability",
    "backup.move.status",
    "backup.pull.status",
    // Project catalogue and membership reads are plugin-registered. Classify
    // them explicitly so read-only operator clients can use project-scoped UI.
    "project.list",
    "project.get",
    // Persistent operator instruction files. Reading is a plain file read;
    // instructions.set below gates on WRITE.
    "instructions.get",
    "instructions.limits",
    "project.links.list",
    "project.members.list",
    "project.membership.get",
    "project.chatProjects.get",
    "context_connections.inspect",
    "context_connections.entity_projects",
    "context_connections.preview",
    "fold_sources.list",
    // Memory accounts and the memories connected from them
    // (private-repo/1p/plans/memory-space-providers/sections/03-accounts-billing-and-access.md).
    "memory_accounts.list",
    "memory_accounts.copy_status",
    "memory_systems.global_access_get",
    // A coding harness's inbox (private-repo/1p/plans/easy-mcp/PLAN.md, "Player One to
    // the harness"): rows other speakers wrote in the chats addressed to the key.
    // New in core and classified for what it does: it reads and writes nothing.
    // `mcp.read` keys reach it through `inbox`; any other caller is refused by
    // the handler, which has no inbox to read for them.
    "inbox.read",
    // The arc journal (private-repo/1p/plans/arc/PLAN.md, "The journal"): reads
    // entries and writes nothing. `journal.append` is WRITE below.
    "journal.board",
    "journal.query",
    // A live arc for the operator's pages (arc-live/rpc.ts): read its tree and
    // what waits in it, and write nothing; the handler also refuses anything
    // but the operator's own connection.
    "arc.tree",
    "arc.waiting",
    // An arc's filed tasks and decisions, read from its record repo's checkout
    // (arc-live/records/handler.ts); writes nothing, and the handler answers
    // only the operator's own connection.
    "arc.records.list",
    // Which arc Live arc opens on for a project, and whether it is a pretend one (arc-live/target.ts): reads
    // the config and the chat catalogue, writes nothing, and the handler answers only the operator's own connection.
    "arc.target",
    // A session's pins, listed for the operator; `pins.add` and `pins.remove` are WRITE below.
    "pins.list",
    // Operator diagnostics (plugin-registered). These only measure or read, so
    // they belong with the other reads rather than falling through to the
    // WRITE_SCOPE default, which had them demanding write to answer a question
    // (#269). This lets a read-only operator client run them; note it does NOT
    // help shared-token CLI auth, which carries no device identity and so has
    // its scopes cleared entirely -- verified on a live host, where every
    // READ-scoped method refuses that path too. The side-effecting members of
    // the same family stay WRITE below.
    "debug.eventloop",
    "debug.meminfo",
    "debug.forge_search",
    // Transcript reads, consistent with sessions.get / chat.history above.
    "debug.session.list",
    "debug.session.read",
    "debug.session.tokenUsage",
    // A skill's accumulated notes, for the Skills page. New in core rather
    // than moved, so no migration ratchet applies and it is classified for
    // what it does: it reads NOTES.md and writes nothing. Its skills.*
    // neighbours sit under WRITE below only because that is what they
    // resolved to as plugin methods.
    "skills.notes",
  ],
  [WRITE_SCOPE]: [
    // The arc journal: one status entry for a named session; its writer, manager
    // and root come from that session's own row, never from the params.
    "journal.append",
    // The workspace surface, moved out of the plugin in chunk 08. WRITE is
    // what these resolved to before the move: plugin-registered methods are
    // absent from this table and authorizeOperatorScopesForMethod defaults
    // them to WRITE. Listing them keeps the gate identical and lets
    // least-privilege minting answer for them instead of default-denying.
    // Several are read-only in nature; classifying those as READ would
    // LOOSEN access (a READ holder could then call them), so that is a
    // product decision rather than part of a move.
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
    "workspace.mount.progress",
    "workspace.mount.preflight",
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
    "send",
    "poll",
    "agent",
    "agent.wait",
    "wake",
    "talk.mode",
    "talk.speak",
    "tts.enable",
    "tts.disable",
    "tts.convert",
    "tts.setProvider",
    "ui.prefs.set",
    "voicewake.set",
    "node.invoke",
    "chat.send",
    "chat.abort",
    // "Compact now": the operator asking their own chat to compact, as `/compact` in chat.send does.
    "chat.compact",
    "chat.deleteMessage",
    "chat.fork",
    "chat.redactCredentials",
    "chat.rewind",
    // Chunk 09 series B: core handlers since the plugin registrar went. Listed
    // at WRITE because that is what they resolved to as unclassified
    // plugin-registered methods (`resolveRequiredOperatorScopeForMethod` falls
    // back to WRITE_SCOPE), so the gate is identical and least-privilege
    // minting can answer instead of default-denying. `chat.deliveryStatus` is
    // already listed as a READ above, and stays there.
    "chat.appendMessage",
    "chat.deliveryCancel",
    "chat.queue.enqueue",
    "chat.queue.edit",
    "chat.queue.remove",
    "chat.queue.clear",
    "chat.queue.pause",
    "chat.queue.resume",
    "chat.queue.reorder",
    "sessions.create",
    "sessions.send",
    "sessions.steer",
    "sessions.abort",
    "sessions.title.set",
    "sidebar.chats.set_picture",
    // Pauses/resumes background turn dispatch (#223): a state mutation, so
    // WRITE, not ADMIN — the Active Agents page control uses the operator
    // client's ordinary write scope.
    "queue.pause",
    "browser.request",
    "push.test",
    // A Sidekick phone app registering, dropping and testing its own
    // notification token. Each acts on the calling connection's own paired
    // device and no other, and writes a registration, so WRITE like
    // `surface.presence`, the other thing a chat client says about itself.
    "push.register",
    "push.unregister",
    "push.selfTest",
    // Incoming calls (`push/incoming-call.ts`): the rung phone saying the person
    // declined or missed it, which writes that into the chat, so WRITE. Ringing
    // itself has no method: only an Urgent item the operator's mode routes to
    // the phone channel rings (`notifications/phone.ts`).
    "push.declineCall",
    // A real tool-free model request. Like ordinary dispatch it can update the
    // selected account's success/failure state, so it is not a pure READ.
    "providers.probe",
    // Test on the Accounts page: the provider's own test of one account, which
    // can be a billed request (a one-line chat, a 1-result search), so it
    // gates like providers.probe.
    "providers.testAccount",
    // One real decision-model request (the Test button on Decision Models).
    // The judge writes no account state, but the call is billed, so it gates
    // like providers.probe and not as a READ.
    "judge.probe",
    // One tiny embedding request (the Test button on Embedding Models): billed
    // like judge.probe, and written to no account state.
    "embedding.probe",
    "node.pending.enqueue",
    // Lifting a provider cooldown is an operational, reversible action (the
    // system re-applies it on the next genuine failure), so it gates like
    // chat.abort -- WRITE, not the ADMIN gate that durable provider/config
    // mutations use.
    "cooldowns.clear",
    "engram.memory.settings.update",
    "engram.queue.cancel",
    "engram.trigger",
    "instructions.set",
    "project.create",
    "project.setup.create",
    // project.avatar.* (plugin-migration chunk 23, cutover batch 1): both were
    // plugin-registered and unclassified, so both resolved to this WRITE
    // default; a core handler has to be classified by name. icons.search is a
    // read -- loosening it is a separate decision, not a cutover side effect.
    "project.avatar.icons.search",
    "project.avatar.set",
    // prompt-config.* (plugin-migration chunk 23, cutover batch 1): all nine
    // were plugin-registered and unclassified, so all resolved to this WRITE
    // default. Several are reads (get, defaults, preview, inspect,
    // system-prompt); loosening them is a separate decision. assemble joined
    // them as a core method: it runs the runner's assembly (a dry run), which
    // is heavier than a read, so it stays with its siblings on WRITE.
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
    "project.update",
    "project.pin.set",
    "project.delete",
    "project.link",
    "project.unlink",
    "project.entity.created",
    "project.entity.deleted",
    "project.entities.reconcile",
    // The domain-event tail and the search-indexer surface, moved out of the
    // plugin in chunk 20. WRITE for the same reason as the workspace block
    // above: it is what these resolved to as unclassified plugin
    // registrations, so listing them keeps the gate identical. Three of the
    // five read only, and classifying those as READ would LOOSEN access.
    // The Memory Space surface, moved out of the plugin in chunk 20. WRITE for
    // the same reason as the blocks above: it is what these resolved to as
    // unclassified plugin registrations. Several read only, and classifying
    // those as READ would LOOSEN access -- a product decision rather than part
    // of a move.
    //
    // TWENTY-ONE, not twenty-two: `memory_systems.global_access_get` was
    // already classified READ above and is pinned there by
    // `method-scopes.test.ts`. Listing it here as well would have moved a live
    // method from READ to WRITE, which the move must not do; the guard caught
    // it on the first run. `memory_systems.set_title` has since become
    // `memory_spaces.set_title`, for every kind of memory space.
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
    "memory_systems.register",
    "memory_systems.scan",
    "memory_systems.set_fold_project",
    "memory_systems.settings_get",
    "memory_systems.settings_set",
    "memory_systems.sleep_trigger",
    "memory_systems.trash_list",
    "memory_systems.trash_purge",
    "memory_systems.update_access",
    "orchestration.events.since",
    "orchestration.events.cursor",
    "search.index.status",
    "search.index.reindexFull",
    "search.query",
    "session_index.setProject",
    "session_index.assignInitial",
    // Panels (private-repo/1p/plans/panels/): the person opening, switching, closing and
    // saving the view of a chat's tabs. Each is told to the agent silently.
    "panels.open",
    "panels.focus",
    "panels.close",
    "panels.saveView",
    "panels.fileSaved",
    // Arc apps (private-repo/1p/plans/panels/ phase 4, part 1). apps.list, apps.get and
    // apps.placements read every project's workspace (its apps/ folders and each app.json: a
    // placement answers the app's title and problems), so they are WRITE as workspace.files.list
    // is: a READ-only key must not read them (operator ruling, 20 Nov 2026). Then a project's
    // apps written, and the operator's placements.
    "apps.list",
    "apps.get",
    "apps.placements",
    "apps.add",
    "apps.copy",
    "apps.remove",
    "apps.place",
    "apps.unplace",
    // Configurable sidebar pages (`apps.pages.*`): titles are workspace content, so list and
    // mutations are WRITE-scoped like `apps.placements`.
    "apps.pages.list",
    "apps.pages.create",
    "apps.pages.update",
    "apps.pages.delete",
    "apps.pages.reset",
    "apps.rail.get",
    "apps.rail.update",
    // An Arc app opened as its own client: its credential minted and renewed, from the operator's own page only
    // (`isOperatorCaller`, apps/app-session-rpc.ts). WRITE as the app's own scopes are; never reachable from an app.
    "apps.session.mint",
    "apps.session.renew",
    // One-time whole-site app confirmation, from the operator's own paired device only (never an agent or app).
    "apps.siteWide.confirm",
    // A no-op an app's host sends over the app's own connection when the person switches project, so the gateway's
    // current project for that connection follows the picker (apps/permissions/). Harmless from any other caller.
    "apps.session.context",
    // UI cards: what the person types into an open card, saved as they type so the agent can read it
    // (private-repo task card-edits-reach-the-agent). The owner chat's only, checked in `ui-cards/card-edits.ts`.
    "ui.cards.saveValues",
    // Sharing (private-repo/1p/plans/shared-documents/ D12). `shares.create`, `shares.join`,
    // `shares.requests.answer` and `shares.wake` are a person's alone, and a
    // widening `shares.update` or `shares.roster.always` too (finding 6).
    "shares.create",
    "shares.update",
    "shares.rotate",
    "shares.end",
    "shares.requests.answer",
    "shares.roster.remove",
    "shares.roster.always",
    "shares.join",
    "shares.leave",
    "shares.send",
    "shares.wake",
    // Teams (private-repo/1p/plans/teams/PLAN.md): every change, as every
    // `project.*` mutation is WRITE.
    "teams.create",
    "teams.duplicate",
    "teams.update",
    "teams.delete",
    // Unified account pools (D-1203): create/update/delete pools and assign project/agent pool bindings.
    "pools.create",
    "pools.update",
    "pools.delete",
    // D-1207: remove an account from one pool (never its last), and the Add dialog's target pool.
    "pools.removeAccount",
    "pools.setAddTarget",
    "teams.member.set",
    "teams.member.remove",
    // The rest of the session index and the typed Trash (plugin-migration
    // chunk 09). WRITE for every one of them, reads included: that is the
    // scope an unclassified plugin method resolved to before they became
    // core handlers, and loosening a read is a separate decision.
    "session_index.pin",
    "session_index.unpin",
    "session_index.archive",
    "session_index.archiveMany",
    "session_index.unarchive",
    "session_index.setProjects",
    "session_index.delete",
    "session_index.restore",
    "session_index.purge",
    "session_index.markRead",
    "session_index.list",
    "session_index.get",
    "session_index.counts",
    "session_index.mark_all_read",
    "session_index.search",
    "session_index.stats",
    "session_index.usage",
    "session_index.reindex",
    "session_index.context_usage",
    // Session-scoped conversation modes (plugin-migration chunk 12). WRITE for
    // both actions, the `get` included: that is the scope an unclassified
    // plugin method resolved to before it became a core handler, and loosening
    // a read is a separate decision. Same reasoning as the session index above.
    "chat.mode",
    // The voice surface (plugin-migration chunk 12), WRITE for all thirteen
    // (`voice.models`, added later, is a catalogue read under READ) --
    // the four reads (`session.get`, `credential.list`, `provider.listVoices`,
    // `config.get`, `tunnel.status`) included, for the same reason as
    // `chat.mode` and the session index: WRITE is what an unclassified plugin
    // method already resolved to, so classifying at it changes nothing, and
    // loosening a read to `operator.read` is a separate decision with its own
    // evidence. `session.start` prepares a live call, `bot.start` sends it to
    // the voice-bot with a short-lived HMAC voice token, so the family is not
    // a read family in any case. `voice.connections` replaced the voice key
    // store's `credential.*` methods (one-provider-connection, phase 6). `voice.bot.start`, `.end` and `.call` came later
    // (#903): they reach the voice-bot for the browser.
    "voice.session.start",
    "voice.session.prime",
    "voice.session.get",
    "voice.session.end",
    "voice.event",
    "voice.connections",
    "voice.provider.listVoices",
    "voice.config.get",
    "voice.config.set",
    "voice.tunnel.status",
    "voice.tunnel.ping",
    "voice.bot.start",
    "voice.bot.end",
    "voice.bot.call",
    "voice.dictation.start",
    "voice.dictation.audio",
    "voice.dictation.stop",
    "voice.dictation.cancel",
    "session_index.reconcile",
    "trash.move",
    "trash.cleanupAbsent",
    "trash.restore",
    "trash.purge",
    "trash.list",
    "trash.subtree",
    "trash.count",
    // The operator inbox (plugin-migration chunk 16). The three action-lease
    // verbs were already classified here while the family was still
    // plugin-registered; the other eight resolved to this same WRITE default as
    // unclassified plugin methods, and a core handler has to be classified by
    // name (`method-scopes.test.ts` fails an unclassified `coreGatewayHandlers`
    // key). WRITE for all eleven, the four reads included, keeps every existing
    // operator client working exactly as before; loosening a read to
    // `operator.read` is a separate decision with its own evidence.
    "operator.ask",
    "operator.respondToRequest",
    // Follow-up conversation turn on an inbox entry (never steers; never settles).
    "operator.replyToRequest",
    "operator.retryHeldReply",
    "operator.discardHeldReply",
    // Operator-only dismissal (with Undo) and unified inbox reads (per-project, all-projects, and entry thread).
    "operator.dismissRequest",
    "operator.undoDismiss",
    "operator.inboxList",
    "operator.inboxListAll",
    "operator.inboxThread",
    "operator.inboxThreadAll",
    // "Explain more" on a question: not an answer, but a press on the same
    // card, so the same scope as answering it.
    "operator.explainRequest",
    "operator.cancelRequest",
    "operator.claimAction",
    "operator.finaliseAction",
    "operator.releaseAction",
    "operator.listRequests",
    // The questions in a live arc that wait for the operator (arc-live/rpc.ts):
    // the inbox's pending requests of the chats in an arc, so it takes the
    // inbox's scope, as `operator.listRequests` does, and not the READ scope
    // of `arc.tree` and `arc.waiting`. It writes nothing.
    "arc.needs",
    // The operator read or dismissed notices in the bell (#880).
    "operator.markNoticesRead",
    "operator.getRequest",
    "operator.getConfig",
    "operator.setConfig",
    "operator.testChannel",
    // One-way notification; its caller is a harness through `/mcp`, whose key
    // allowlist is what admits it (private-repo/1p/plans/easy-mcp/PLAN.md).
    "operator.notify",
    "context_connections.bulk_update",
    "context_connections.inheritance_update",
    "fold_sources.create",
    "fold_sources.update",
    "fold_sources.delete",
    "memory_accounts.add",
    // Asks the provider with the account's key, which a paying provider bills.
    "memory_accounts.spaces",
    // Lists every memory space for the MCP server's `memory_spaces`, and first
    // asks the accounts whose spaces were not described lately, with their keys.
    "memory_spaces.list",
    // Renames a memory space of any kind: the Memories page's rename and memory_accounts update with title.
    "memory_spaces.set_title",
    // One file in any memory space by its ref (`memory_read` on /mcp): a
    // connected space's through its provider, with the account's key, so a
    // write like `memory_accounts.spaces`, not the read it was while it read
    // only the instance's own folders.
    "memory_systems.read_file",
    "memory_accounts.set_place",
    "memory_accounts.remove",
    "memory_accounts.connect",
    "memory_accounts.update_connection",
    "memory_accounts.disconnect",
    "memory_accounts.copy_plan",
    "memory_accounts.copy_start",
    "memory_systems.global_access_set",
    // First-party webhook RPCs already fall back to WRITE for incoming
    // authorization. Classify them explicitly so least-privilege internal
    // callers request the same scope. webhook.list intentionally stays WRITE
    // to preserve that established policy.
    "webhook.create",
    "webhook.register",
    "webhook.revoke",
    "webhook.setEnabled",
    "webhook.endpoint.revoke",
    "webhook.consumer.revoke",
    "webhook.list",
    // Moved out of the plugin in plugin-migration chunk 14. They were
    // plugin-registered, so they resolved to this same WRITE default; a core
    // handler has to be classified by name (`method-scopes.test.ts` fails an
    // unclassified `coreGatewayHandlers` key), and WRITE is the answer that
    // keeps every existing operator client working exactly as before.
    "gateway.restart",
    "agent-tags.list",
    "agent-tags.get",
    "agent-tags.set",
    // agent-usage.* (plugin-migration chunk 23, cutover batch 1): both were
    // plugin-registered and unclassified, so both resolved to this WRITE
    // default. `get` is a read -- loosening it is a separate decision.
    "agent-usage.get",
    "agent-usage.record",
    // The agent-management family, with the three agent.tools.* names its
    // registrar has always installed alongside it (plugin-migration chunk 23,
    // cutover batch 1): all fifteen were plugin-registered and unclassified,
    // so all resolved to this WRITE default. agent.delete and
    // agent.forge.commit are heavyweight writes and several others are reads;
    // tightening or loosening any of them is a separate decision, not a
    // cutover side effect.
    "agent.avatar.upload",
    "agent.delete",
    "agent.forge.commit",
    // A harness agent's settings on its page (agents/agent-harness/rpc.ts),
    // registered beside the family: the operator's read. Its write is admin.
    "agent.harness.get",
    // A harness chat's models for the composer's picker (agents/harness-chat-model/chat-models.ts): the operator's
    // read beside agent.harness.get, at its scope.
    "agent.harness.models",
    "agent.profile.update",
    "agent.sandbox.list",
    "agent.templates.get",
    "agent.templates.list",
    "agent.tools.catalogue",
    "agent.tools.get",
    "agent.tools.set",
    // The stale-name cleanup pair (#658). Both are operator surfaces on the
    // same per-agent policy the three names above own; the preview only
    // reads, and it stays on WRITE with them because tool policy is
    // operator-managed and the preview enumerates every agent on the
    // instance. Loosening it is a separate decision with its own evidence.
    "agent.tools.staleName.preview",
    "agent.tools.staleName.remove",
    "agents.profiles",
    "flowEditor.session.activate",
    "forge.session.activate",
    "forge.session.deactivate",
    // The skills and project.skills families (plugin-migration chunk 23,
    // cutover batch 1): all thirteen were plugin-registered and unclassified,
    // so all resolved to this WRITE default (four of them register through
    // the mutation-pair loops, which is why a name census must read the
    // handler MAP, not the register() literals). content/files/search/list
    // are reads; loosening them is a separate decision.
    "project.skills.copy",
    "project.skills.create",
    "project.skills.delete_permanently",
    "project.skills.list",
    "project.skills.move",
    "project.skills.restore",
    "project.skills.trash",
    "project.skills.update",
    "project.skills.visibility",
    "skills.content",
    "skills.files",
    "skills.refresh",
    "skills.search",
    "agent-tags.reorder",
    "agent-tags.bulk",
    "surface.presence",
    // Plugin-registered until chunk 11 unit 2, so it resolved to the WRITE
    // default. It is listed WRITE and NOT with the admin-gated `providers.*`
    // family beside it: the ratchet for a migration is that a method resolves
    // to exactly what it resolved to before, and tightening it to ADMIN here
    // would lock out every operator client that can call it today.
    "providers.migrateFromEnv",
    // Plugin-registered until chunk 11 unit 3, so it too resolved to the WRITE
    // default. A status READ needing WRITE looks wrong, and it is not: the
    // handler runs the account-identity backfill, which writes profiles. The
    // ratchet is the answer, not the tidier answer -- read-only clients cannot
    // call this today and must not start.
    "onboard.status",
    // Same ratchet, unit 4: plugin-registered, so it resolved to the WRITE
    // default. It genuinely writes -- a pending session with a PKCE verifier --
    // and it is the first half of granting this instance a credential.
    "onboard.oauth.start",
    // Unit 5, same ratchet. This is the half that actually stores a
    // credential, so WRITE is the floor rather than a formality.
    "onboard.oauth.callback",
    // GitHub Copilot's device sign-in (lane O): the state of a sign-in this gateway started, its user code included.
    "onboard.oauth.status",
    // Unit 6, the last two. Both plugin-registered, so both resolved to the
    // WRITE default; remove deletes a credential and refresh rotates one.
    "onboard.auth.remove",
    "onboard.oauth.refresh",
    "todo.get",
    "todo.summary",
    // The platform status surface (plugin-migration chunk 23): plugin-registered
    // until then, so they resolved to this WRITE default; a core handler has to
    // be classified by name. `health.ready` is the readiness probe target and
    // `onboarding.status` a read, and WRITE keeps every existing client working
    // exactly as before; loosening either to READ is a separate decision. The
    // four `update.*` verbs of the same family are ADMIN through
    // ADMIN_METHOD_PREFIXES, as they always were.
    "health.ready",
    "onboarding.status",
    "onboarding.kickoff",
    "onboarding.ownAccount",
    // The fold.* family (plugin-migration chunk 23, cutover batch 2): all
    // fifteen were plugin-registered and, unlike their fold_sources.* and
    // context_connections.* siblings (already classified above by name, reads
    // as READ), never classified -- so all fifteen resolved to this WRITE
    // default, and WRITE keeps every existing client working exactly as
    // before. Several are reads (fold.status, fold.projects) and three are
    // cluster-wide mutations (fold.runtime.pause/resume/reindex); loosening
    // the reads or tightening the runtime verbs is a separate decision, not a
    // cutover side effect.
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
    "observe.enabled",
    "observe.sessions.list",
    "observe.session.get",
    "site.settings.get",
    "site.settings.set",
    // The side-effecting half of the debug family. The profiler pair mutates
    // process-wide inspector state and writes a profile (WRITE); heap snapshots
    // hold live tokens and secrets from the gateway's memory and gate on ADMIN
    // below.
    "debug.profile.start",
    "debug.profile.stop",

    // THE FLIP (plugin-migration chunk 23): the whole team-orchestration
    // registration surface, run by the runtime itself
    // (gateway/player-one-registrations/install.ts). Every one of these was a
    // plugin-registered, unclassified method resolving to this WRITE default;
    // listing them keeps the gate identical and makes the classification
    // deliberate. The ordered authority is registration-order.json beside the
    // installer.
    "platform.versions",
    "models.flushCaches",
    "flowdown.lint",
    "flowdown.checkCapabilities",
    "flow.build",
    "flow.builds.get",
    "flow.builds.list",
    "flow.builds.cleanup",
    "flow.runs.start",
    "flow.runs.stop",
    "flow.runs.get",
    "flow.runs.list",
    "flow.runs.events",
    "flow.runs.clear",
    "flow.conversation-locks.list",
    "flow.conversation-locks.clear",
    "flow.runtime.doctor",
    "flow.runtime.tools.list",
    "flow.runtime.tools.describe",
    "flow.runtime.tools.probe",
    "flow.runtime.tools.call",
    "flow.runtime.log",
    "flow.runtime.updateStatus",
    "flow.runtime.setProgress",
    "flow.runtime.emitEvent",
    "flow.runtime.saveResult",
    "flow.runtime.heartbeat",
    "flow.runtime.credentials.request",
    "flow.runtime.credentials.use",
    "flow.runtime.credentials.release",
    "flow.runtime.callAgent",
    "flow.runtime.injectIntoSession",
    "flow.runtime.skills.resolve",
    "flowdown.triggers.list",
    "flowdown.triggers.setState",
    "flowdown.triggers.killAll",
    "flowdown.triggers.testFire",
    "flowdown.triggers.reregisterFlow",
    "flowdown.triggers.unregisterFlow",
    "flowdown.dispatch_channel_event",
    "flow.providers.list",
    "flow.providers.get",
    "flow.providers.register",
    "flow.providers.killAll",
    "flow.providers.sample",
    "flow.providers.start",
    "flow.providers.stop",
    "flow.providers.restart",
    "flow.providers.runs",
    "flow.providers.approval",
    "flow.providers.setState",
    "flow.providers.events",
    "flow.events.list",
    "flow.events.emit",
    "flow.providerState.get",
    "flow.providerState.set",
    "flow.providerState.delete",
    "flow.runtime.state.get",
    "flow.runtime.state.set",
    "flow.runtime.state.delete",
    "flow.runtime.awaitRegister",
    "flow.runtime.capabilities",
    "flow.runtime.askAgent",
    "flow.runtime.askFlow",
    "flow.runtime.asks.list",
    "flow.runtime.askHuman",
    "flow.runtime.notifyHuman",
    "flow.runtime.contacts.find",
    "flow.runtime.contacts.get",
    "flow.runtime.contacts.primary",
    "flow.runtime.contacts.findByAddress",
    "contacts.lists.list",
    "contacts.lists.get",
    "contacts.lists.getByName",
    "contacts.lists.create",
    "contacts.lists.update",
    "contacts.lists.delete",
    "contacts.list",
    "contacts.get",
    "contacts.create",
    "contacts.update",
    "contacts.delete",
    "contacts.merge",
    "contacts.findByAddress",
    "contacts.findProviderForAddress",
    "contacts.channels.add",
    "contacts.channels.update",
    "contacts.channels.delete",
    "contacts.channels.reorder",
    "contacts.channels.test",
    "contacts.avatar.set",
    "contacts.avatar.remove",
    "contacts.operator.get",
    "contacts.operator.timezoneHint.set",
    "contacts.operator.languageHint.set",
    "contacts.modes.list",
    "contacts.modes.get",
    "contacts.modes.create",
    "contacts.modes.update",
    "contacts.modes.delete",
    "contacts.modes.switch",
    "contacts.modes.end",
    "session.participants.get",
    "flowdown.startRun",
    "flowdown.getRun",
    "flowdown.getRunEvents",
    "flowdown.getRunTree",
    "flowdown.listRuns",
    "flowdown.respondToWait",
    "flowdown.cancelRun",
    "flowdown.listFlows",
    "flowdown.deleteFlow",
    "flowdown.resolveFlow",
    "provider.test",
    "flowdown.invalidateFlowIndex",
    "job.ping",
    "job.list",
    "job.stats",
    "job.clear",
    "job.delete",
    "job.runDelete",
    "job.close",
    "job.cancel",
    "job.resume",
    "job.workspaces.update",
    "job.get",
    "job.runs",
    "job.runStart",
    "job.workspace.list",
    "job.workspace.search",
    "job.workspace.download",
    "job.workspace.upload",
    "job.tasks",
    "agent.tasks",
    "job.messages",
    "job.activities",
    "job.sessions",
    "job.taskDetail",
    "job.approvePlan",
    "job.rejectPlan",
    "job.retryTask",
    "job.operatorInbox",
    "job.operatorMarkRead",
    "job.run",
    "job.taskAdd",
    "job.usage",
    "job.healthCheck",
    "backup.export.candidates",
    // Sizes a backup before it starts by packing it into a writer that keeps
    // nothing: it reads what a backup reads (shared and cached, so a busy
    // page costs one run). One with secrets asks for operator.admin in its
    // handler, as an export with secrets does.
    "backup.export.estimate",
    // Lets that measuring go when the Backup tab closes: no more than the
    // estimate itself may do.
    "backup.export.estimate.release",
  ],
  [ADMIN_SCOPE]: [
    // Gateway heap snapshots dump the gateway process's full JS heap, including
    // live tokens and secrets in memory, and block the event loop while writing.
    // Operator-admin only.
    "debug.heapsnapshot",
    // "Search chats by meaning": the switch and the confirmed rebuild onto another model. Each embeds every chat's
    // title and summaries on the operator's embedding account, so ADMIN like the kind lists' writes.
    "chatMeaning.set",
    "chatMeaning.rebuild",
    // A session's pins, added or removed as the operator: text that reads as the
    // operator's after every compaction, and tools loaded by the session's own
    // stamp, so ADMIN like `sessions.patch` and `chat.inject` (review of pins).
    "pins.add",
    "pins.update",
    "pins.remove",
    // The operator's go-ahead for an arc (sessions/arc-approval.ts): given only from an operator connection,
    // which the handler checks, so ADMIN like `routing.agentsMayAsk.set`.
    "arc.approve",
    // The operator brings an existing chat into a division (sessions/arc-move-rpc.ts): operator-only in the
    // handler as well, like `arc.approve`.
    "arc.move",
    // The install's spoken phone PIN (voice/telephony/admin-methods.ts): operator-only UI sign-in, never agent-accessible.
    "phoneLines.pin.status",
    "phoneLines.pin.set",
    "phoneLines.pin.clear",
    // Which services this instance signs requests to (signed-requests/). The
    // operator's alone: person-only in the handler as well.
    "signedRequests.destination.set",
    "signedRequests.destination.remove",
    // The platform link (private-repo/1p/plans/platform-sign-in/): asks the control plane to
    // upgrade this instance, which replaces the pod. A mutation of a customer
    // instance is the operator's to start, like `update.run` (ADMIN by prefix),
    // and the call is audited with the signed-in user.
    "platform.upgrade.start",
    // Self-hosted update consent, manual check, choice-notice dismissal, model-list
    // preview, and live model-list apply: strictly direct owner operator only (also
    // checked inside each handler via `isDirectOwnerOperatorCaller`).
    "updates.checkNow",
    "updates.dismissChoicePrompt",
    "updates.setPolicy",
    "updates.previewModels",
    "updates.applyModels",
    // Backup and restore writes. A backup can carry every secret this instance
    // holds and a restore replaces its stores, so both are the operator's
    // admin territory (private-repo/1p/plans/backup-restore/sections/03-full-export-import.md, "Who may
    // press the buttons"). import.preview extracts the staged archive to disk,
    // validates it, and flips import state; import.unlock takes an encrypted
    // backup's passphrase (backup/import-unlock.ts), the first step of a restore.
    "backup.export.start",
    "backup.export.hostStart",
    "backup.export.revealCode",
    "backup.export.delete",
    "backup.export.rerun",
    "backup.import.create",
    "backup.import.preview",
    "backup.import.plan",
    "backup.import.apply",
    "backup.import.golive",
    "backup.import.cancel",
    "backup.import.unlock",
    // The backup move: a code is a key to the whole backup, and a pull ends in a
    // restore, so issuing, revoking and pulling are admin, with the password asked again.
    "backup.move.issue",
    "backup.move.issueToVault",
    "backup.move.revoke",
    "backup.pull.start",
    "backup.pull.confirm",
    "channels.logout",
    "agents.create",
    "agents.update",
    // Both set a harness agent's block as the operator, as agents.create and
    // agents.update do, so they take the same scope: an app's credential or a
    // write connection is never the operator here (security review of
    // arc/ha-int, H1).
    "agent.createFromTemplate",
    "agent.harness.set",
    // Per-agent paired-computer unsandboxed consent for ordinary agents: operator-only read/revoke.
    "agent.harnessComputerConsent.list",
    "agent.harnessComputerConsent.revoke",
    // Per-agent outsideRelayTargets (agents/outside-relay-targets.ts): operator-only
    // security boundary on the Agents page; neither software callers nor agents reach it.
    "agent.outsideRelayTargets.get",
    "agent.outsideRelayTargets.set",
    // Who may write into the operator's own chats (flowdown/runtime/contact-trust.ts): the owner's alone.
    "contacts.trust.get",
    "contacts.trust.set",
    "agents.delete",
    // Model Router mutations gate like sessions.patch (model choice is
    // owner/admin territory).
    "routing.set",
    // Routing profiles (agents/routing/profiles.ts): writes of the same table as routing.set, and an agent's profile
    // as agent.harness.set sets it, so ADMIN like both. Their list is a read beside routing.get.
    "routing.profiles.set",
    "routing.profiles.remove",
    "routing.profiles.assign",
    "routing.model.setIgnored",
    "routing.model.setNotRoutable",
    "routing.kind.set",
    "routing.kind.order.set",
    "routing.model.setSwitch",
    "routing.agentsMayAsk.set",
    "routing.kind.reset",
    "routing.session.set",
    "routing.activate",
    "routing.deactivate",
    // Providers store mutations gate like routing.set (provider connection is
    // owner/admin territory). Reads + the connectivity probe are READ-scoped.
    "providers.set",
    "providers.delete",
    // Asks the platform for this install's Player One AI plans and writes their accounts (A-1201-11).
    "providers.plans.check",
    // Brings back a plan the operator removed and writes its account (A-1201-11).
    "providers.plans.use",
    "providers.setEnabled",
    "providers.setAccountOrder",
    "providers.setAccountName",
    "providers.setAccountDisabled",
    "providers.clearAccountDisabled",
    "providers.setAccountPlace",
    // An account's "Let my agents use it" switch (A-1127-11): the operator's own connection alone, checked inside the
    // method too, since an agent's tool reaches the gateway over the loopback with this scope. Agents turn it on only
    // with the operator's yes on the `providers` tool's card.
    "providers.setAgentUse",
    // An account's use switches (Use in Arc, T-1206; `providers.setAgentUse` is its `agents` switch under its first
    // name) and pausing a router account in its router: the operator's own connection alone, checked inside the method
    // too. Agents use the `providers` tool's account_use, whose turning on asks the operator on a card; no agent tool pauses in the router.
    "providers.setAccountUse",
    "providers.pauseInRouter",
    // Using a limit reset a provider granted an account can't be undone: the owner's own connection alone, checked
    // inside the method too. Agents ask with the `providers` tool's use_reset, which needs the operator's yes on a card.
    "providers.useLimitReset",
    // Moving one connection's references onto another (router plan B-7): it moves where chats bill, so the operator's
    // own connection alone, checked inside the method too; agents move them through the `providers` tool's retarget,
    // which asks them to confirm.
    "providers.retarget",
    // Owner-set router/custom connection billing (A-1129-01, D-1130): strictly operator-only, also checked via
    // `isOperatorCaller(client)` inside the handlers so loopback agent tools and non-owner apps are refused.
    "providers.setBilling",
    "providers.setModelBilling",
    // Isolated CLIProxyAPI Management UI (A-1128-06 Step 4): operator-only
    // Vault management-key binding and one-time sign-in handoff. Each handler
    // also enforces `isOperatorCaller(client)` so tools over loopback are refused.
    "routers.panel.status",
    "routers.panel.setManagementKey",
    "routers.panel.clearManagementKey",
    "routers.panel.signin",
    // Arc names the router's unnamed accounts through its management key (A-1201-12): the operator's dialog is the
    // confirm; agents use the providers tool's name_router_accounts, which asks its own.
    "routers.panel.nameAccounts",
    // Operator-only forced router account sync from Admin -> Accounts (T-1203): bypasses the 5-minute management read
    // floor while keeping the 401/403 ban hold and single-flight dedupe.
    "routers.panel.sync",
    // Operator-only in-place rotation of an Arc-minted CLIProxyAPI client key from Router Settings (T-1212).
    "routers.panel.rotateClientKey",
    // A coding harness's own list of accounts (Admin, Harnesses and the harness_pools tool): which accounts it may
    // use and in what order, account placement like the above. An account that bills goes in only with the
    // operator's yes, checked inside the method.
    "harnesses.pool.add",
    "harnesses.pool.remove",
    "harnesses.pool.order",
    // A harness's settings: whether its sessions report to its maker and load its maker's connectors. The tool sets
    // them only on the operator's own message in the turn, checked in the tool.
    "harnesses.settings.set",
    // Replaces a harness's damaged settings, naming the pool that pays from then on; the operator's own connection only.
    "harnesses.settings.reset",
    // Starts interactive sign-in on a paired computer for a coder store (refuses desktop store); operator admin only.
    "harnesses.signIns.reauth",
    // Confirms which account a machine sign-in now is, clearing an identity drift; operator's own connection only.
    "harnesses.signIns.confirmIdentity",
    "providers.confirmPlaces",
    "providers.redeemPlaceGrant",
    // Accepts a credential (writes the api_key to auth-profiles) + saves the
    // connection, so it is admin-gated like the other provider mutations.
    "providers.connect",
    // Fault injection changes live routing behaviour for the whole instance
    // (an operator drill: set a provider/account/model into a canonical
    // failure state, in-memory + TTL-bound) -- more than cooldowns.clear's
    // WRITE-grade reversible lift, so the whole family gates ADMIN, list
    // included: broad visibility of an active drill rides providers.health
    // instead. private-repo/1p/plans/single-source-of-truth/sections/09-fault-injection.md s6.
    "faults.set",
    "faults.clear",
    "faults.list",
    // API-key lifecycle mutates runtime auth material (creates, reissues and
    // revokes credential grants) -- owner/admin territory, same gate as
    // provider writes.
    "apikeys.create",
    "apikeys.reissue",
    "apikeys.revoke",
    "apikeys.setOwner",
    "apikeys.setPreview",
    "apikeys.update",
    "skills.install",
    "skills.update",
    "secrets.reload",
    "secrets.resolve",
    "cron.add",
    "cron.update",
    "cron.remove",
    "cron.run",
    "cron.attempt",
    "cron.resetAttempts",
    "sessions.patch",
    "device.phoneControl.lock",
    "sessions.bindings.list",
    "sessions.bindings.unbind",
    "sessions.execOverrides.list",
    // A press on the card of a failed message: it switches the chat's model and account as `sessions.patch` does.
    "chat.answerFailed",
    // Which pool pays for a project's or an agent's chats: the same decision `sessions.patch` makes for one chat (its
    // account pool binding is stored as the operator's own pick), so the same scope. A write-scope caller could
    // otherwise widen a project's allowed pools, which is what makes an agent's pool pick ask first (T-1208).
    "pools.assignProject",
    "pools.assignAgent",
    // Reading the model's own copy of a session is owner territory: the capture
    // holds the exact provider-bound message array, prompts and all.
    "sessions.modelCopy.list",
    "sessions.modelCopy.read",
    // The harness fixture's recording is the same material from the other side:
    // the exact provider-bound payload, prompts and all. Same gate.
    "sessions.harnessRequests.list",
    "sessions.harnessRequests.read",
    "sessions.reload",
    "sessions.repoint",
    "sessions.reset",
    "sessions.delete",
    "connect",
    "chat.inject",
    // Starts an operator-requested cleanup turn. WRITE, not ADMIN: it is the
    // operator asking their own agent to tidy their own disk, and the agent
    // deletes nothing outside the storage-cleanup allowlist without asking.
    "system.resources.cleanup.request",
    "web.login.start",
    "web.login.wait",
    "set-sentry",
    "system-event",
    "agents.files.set",
    // Releasing an OOM safe-mode hold / breaker lock (#138 Phase 4) undoes a
    // crash-loop protection — owner/admin territory.
    "system.resources.safeMode.clear",
    "system.resources.diskTestOverride.set",
    "system.resources.diskTestOverride.clear",
    "system.resources.cpuTestOverride.set",
    "system.resources.cpuTestOverride.clear",
    // Pausing, resuming or running a maintenance task now (#69) changes what
    // the runtime does in the background for every user of the installation,
    // so it is the owner's call, as the safe-mode release above is.
    "maintenance.tasks.pause",
    "maintenance.tasks.resume",
    "maintenance.tasks.runNow",
    // Breaking a lock releases another session's claim on a shared resource:
    // the operator's call alone (the agent tool refuses it to any other turn).
    "locks.break",
    // Setting or clearing a machine's optional concurrent seat ceiling: operator admin only.
    "machines.seatLimit.set",
    "engram.coordinator.settings.update",
    "engram.coordinator.cooldown.clear",
    "engram.coordinator.reenable",
    // Lifting one parked Memory Space early is the per-Space form of the
    // cooldown clear above, so it carries the same scope (#775).
    "engram.memory.cooldown.clear",
    // Starts an owner-facing connection setup turn whose `connections` tool is
    // itself owner-only. A write-only request must not seed an ordinary durable
    // row under the stable setup idempotency key before an owner retries.
    "workspace.cloudDrive.connect",
    // The Connections page starts and ends a connection the same way the owner's main agent does.
    "connections.start",
    "connections.disconnect",
    "connections.vaultClients",
    "connections.bindCustomOAuthClient",
    // Extension admin RPCs: explicitly classified so least-privilege
    // loopback callers (e.g. channel_inbound test_filters -> channels.email.filters.test)
    // request operator.admin and succeed instead of getting empty scopes.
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
    // Owner-only telephony admin methods (handlers also enforce ADMIN_SCOPE).
    "phoneLine.end",
    "phoneLine.list",
    "phoneLine.calls",
    "phoneLine.update",
    "phoneLine.test",
    "phoneLine.remove",
    // Dev-only fake operator channel methods (gated on dev fake provider outside k8s).
    "devFakeChannel.inbound",
    "devFakeChannel.outbox",
    "devFakeChannel.reset",
  ],
};

// `permission.request.` is the operator's answer to an agent asking for more
// access (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 9): an
// approval changes a mode, tools or shares, as `exec.approvals.set` and the
// Tools tab do, so it is admin like them.
const ADMIN_METHOD_PREFIXES = ["exec.approvals.", "permission.request.", "config.", "wizard.", "update."] as const;

const METHOD_SCOPE_BY_NAME = new Map<string, OperatorScope>(
  Object.entries(METHOD_SCOPE_GROUPS).flatMap(([scope, methods]) =>
    methods.map((method) => [method, scope as OperatorScope]),
  ),
);

/** Every method named in the scope table: the registry's declarations are held to this list (`method-project-scope.test.ts`). */
export function listClassifiedGatewayMethods(): string[] {
  return [...METHOD_SCOPE_BY_NAME.keys()];
}

function resolveStaticScopedMethod(method: string): OperatorScope | undefined {
  const explicitScope = METHOD_SCOPE_BY_NAME.get(method);
  if (explicitScope) {
    return explicitScope;
  }
  if (ADMIN_METHOD_PREFIXES.some((prefix) => method.startsWith(prefix))) {
    return ADMIN_SCOPE;
  }
  return undefined;
}

function resolveScopedMethod(method: string): OperatorScope | undefined {
  // Static table and prefix classifications always win so a plugin can never
  // lower or override a core or pre-classified method's scope.
  return resolveStaticScopedMethod(method) ?? getPluginGatewayMethodScopesMap().get(method);
}

export function isApprovalMethod(method: string): boolean {
  return resolveScopedMethod(method) === APPROVALS_SCOPE;
}

export function isPairingMethod(method: string): boolean {
  return resolveScopedMethod(method) === PAIRING_SCOPE;
}

export function isReadMethod(method: string): boolean {
  return resolveScopedMethod(method) === READ_SCOPE;
}

export function isWriteMethod(method: string): boolean {
  return resolveScopedMethod(method) === WRITE_SCOPE;
}

export function isNodeRoleMethod(method: string): boolean {
  return NODE_ROLE_METHODS.has(method);
}

export function isDualRoleMethod(method: string): boolean {
  return DUAL_ROLE_METHODS.has(method);
}

export function isAdminOnlyMethod(method: string): boolean {
  return resolveScopedMethod(method) === ADMIN_SCOPE;
}

export function resolveRequiredOperatorScopeForMethod(method: string): OperatorScope | undefined {
  return resolveScopedMethod(method);
}

export function resolveLeastPrivilegeOperatorScopesForMethod(method: string): OperatorScope[] {
  const requiredScope = resolveRequiredOperatorScopeForMethod(method);
  if (requiredScope) {
    return [requiredScope];
  }
  // Default-deny for unclassified methods.
  return [];
}

/**
 * Whether granted operator scopes cover a required one: the admin scope covers
 * every scope, and the write scope covers the read scope. The HTTP routes that
 * take a paired device's token ask the same question the gateway methods do.
 */
export function operatorScopesSatisfy(scopes: readonly string[], required: OperatorScope): boolean {
  if (scopes.includes(ADMIN_SCOPE)) {
    return true;
  }
  if (required === READ_SCOPE) {
    return scopes.includes(READ_SCOPE) || scopes.includes(WRITE_SCOPE);
  }
  return scopes.includes(required);
}

export function authorizeOperatorScopesForMethod(
  method: string,
  scopes: readonly string[],
): { allowed: true } | { allowed: false; missingScope: OperatorScope } {
  // Unclassified methods with no plugin-declared scope fail closed to
  // ADMIN_SCOPE so write-only devices or clients cannot invoke privileged
  // plugin actions. Plugins that intend write or read callers to invoke a
  // method can declare `scope` at registration; core/table entries still win.
  const requiredScope = resolveRequiredOperatorScopeForMethod(method) ?? ADMIN_SCOPE;
  if (operatorScopesSatisfy(scopes, requiredScope)) {
    return { allowed: true };
  }
  return { allowed: false, missingScope: requiredScope };
}

export function formatMissingScopeError(method: string, missingScope: OperatorScope): string {
  if (resolveRequiredOperatorScopeForMethod(method) === undefined && missingScope === ADMIN_SCOPE) {
    return `plugin method ${method} has no declared scope, so it needs ${ADMIN_SCOPE}; the plugin can declare scope: "operator.write" at registration`;
  }
  return `missing scope: ${missingScope}`;
}

export function isGatewayMethodClassified(method: string): boolean {
  if (isNodeRoleMethod(method)) {
    return true;
  }
  return resolveRequiredOperatorScopeForMethod(method) !== undefined;
}
