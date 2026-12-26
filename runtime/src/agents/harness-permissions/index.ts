/**
 * Who may start, message, drive, make or change a coding-harness agent, and
 * give it keys and MCP servers: the one place each rule is read, and the only
 * entry every door imports (Frank, 21 Nov 2026: "make sure all that
 * permissions code is properly centralized btw, so we dont have bits and pieces
 * of it everywhere"). The parts beside this file are private to it
 * (`harness-permissions.guard.test.ts` fails an import of one from outside).
 * This round only brings the existing checks here, unchanged; a finer-grained
 * permission system comes later, and lands here.
 *
 * The parts:
 *
 * - `policy.ts`: the installation's switches (`acp.enabled`,
 *   `acp.dispatch.enabled`), the harnesses the operator allows
 *   (`acp.allowedAgents`) and the harness an agent runs on as they read it,
 *   and who counts as a harness recipient in the Vault (`harnessRecipientOf`).
 * - `session.ts`: whose chat an ACP session key is (round contract 3), and a
 *   harness agent's key that is no ACP chat.
 * - `arc-execution.ts`: whether a harness agent may run natively on Arc under
 *   its read-only setting (`readOnlyHarnessArcCheck`, `assertAgentMayRunOnArc`).
 * - `start.ts`: who may start one (a `teammate` start, the spawn, a person
 *   opening a chat) and who may make or change one; "coding harnesses among
 *   its tools" is read here alone.
 * - `drive.ts`: who may give one work: nobody outside, at delivery; a
 *   teammate's message meets a start's guards.
 * - `scheduled.ts`: a scheduled job's turn gives one work only when the job's
 *   maker could start it, and who that maker is (`scheduledJobMaker`).
 * - `job-maker.ts`: what an edit does to a job's maker stamp and lineage
 *   (`makerStampAfterEdit`, `parentJobsAfterEdit`, `patchReshapesJob`), which
 *   chats a job may be bound to (`jobTargetRefusal`) and where a main job
 *   runs (`mainJobRunsIsolated`); cron keeps the stamps.
 * - `settings.ts`: what an agent may not widen of what the operator set (the
 *   machine, a server that needs a secret), who may set what a harness agent
 *   may change and when that waits for the operator's card
 *   (`harnessScopeVerdict`), and which change ends an agent's open sessions
 *   (`harnessChangeTightens`).
 * - `computer.ts`: whether a session runs on its paired computer, with which
 *   reach, and what else holds a `folder` session to its folder
 *   (`harnessFolderReachSettings`).
 * - `arc-mcp.ts`: whether a session has Arc's own MCP now (every harness has it,
 *   here and on a paired computer, while its credential lives).
 * - `approvals.ts`: how the harness's own approval prompts are answered.
 * - `agent-use.ts`: who may give a harness agent work while its account's "Let my agents use it" switch is off (only a
 *   person's own chat, `isPersonsOwnChatTurn`), and `agent-use-confirm.ts`, the confirm step an agent takes to set
 *   that switch (`harness:agent-use`).
 * - `tools.ts`: the tools its session MCP never serves, and as whom it serves
 *   the rest.
 * - `mcp-servers.ts`: who may give it which MCP server.
 * - `projects.ts`: what being in a project lets it change there: a project's
 *   knowledge connections and a shared Fold source only through a `manage`
 *   link (`harnessProjectChangeRefusal`).
 * - `agent-reading.ts`: whether an agent counts as a harness agent for a
 *   refusal when its row cannot be read (`readHarnessAgentForRefusal`): a
 *   seeded id, or a `harness` profile; never every agent during a fault.
 *
 * Every door that asks it:
 *
 * - `agents/session-agent-authority.ts`: `harnessSessionKeyAuthority`, inside
 *   the one session-principal check every execution door asks.
 * - `agents/team-chat/runtime-thread.ts`, `gateway/server-methods/agent.ts`,
 *   `gateway/server-methods/sessions.ts`,
 *   `gateway/server-methods/reserved-engram-session.ts`:
 *   `isAuthorizedAcpSession`.
 * - `agents/team-chat/start-harness.ts`: `harnessTeammateStartRefusal`,
 *   `sessionMayStartHarness`.
 * - `agents/acp-spawn.ts`: `harnessSpawnRequesterRefusal`, the switches and
 *   the allowed list.
 * - `agents/agent-harness/open-chat.ts`: `harnessChatOpenRefusal`.
 * - `agents/agent-harness/session-target-decision.ts`: `isAcpEnabledByPolicy`,
 *   `isAcpAgentAllowedByPolicy`.
 * - `agents/agent-harness/passed-over-harness.ts`: `ALLOWED_HARNESSES_SETTING`,
 *   the setting's name only, for the line that says how to allow a harness.
 * - `agents/harnesses/setup-readiness-deps.ts`: the allowed list, for
 *   `harness_setup`'s answer on whether a harness agent works now.
 * - `agents/agent-harness/creation.ts`, `agents/agent-harness/creation-deps.ts`,
 *   `agents/agent-harness/update.ts`, `agents/agent-harness/rpc.ts`:
 *   `harnessCreatorRefusal`, `harnessSettingRefusal`, `harnessScopeVerdict`,
 *   `mcpServerNeedsSecret`, and for a change `harnessChangeTightens`.
 * - `agents/agent-harness/reach-request.ts`: `harnessScopeVerdict`, as the
 *   `harness-reach` card is raised and approved.
 * - `auto-reply/reply/dispatch-acp.ts`: `harnessTurnIsInside`, for whether a
 *   command in a harness's chat may start Arc's own model.
 * - `commands/agent.ts`, `auto-reply/reply/dispatch-acp.ts`: the switches,
 *   the allowed list, `harnessTurnOutsideRefusal`,
 *   `scheduledHarnessTurnRefusal` and `harnessAgentUseRefusal`, where a
 *   harness's prompt is delivered: every turn, a job's and a flow's included;
 *   and `isPersonsOwnChatTurn`, held with the turn for the harness's pool
 *   (`gateway/harness-pool/pool.ts` skips the accounts agents may not use).
 * - `auto-reply/reply/commands-compact.ts`: `isPersonsOwnChatTurn`, so `/compact` takes the same
 *   agent-use rule as a turn when it picks the compaction account.
 * - `agents/tools/providers-agent-use.ts`: `harnessAgentUseConfirmRefusal`,
 *   the confirm step of `providers` action=agent_use.
 * - `acp/harness-steer.ts`: `harnessTurnOutsideRefusal` and
 *   `harnessAgentUseRefusal`, so a message whose own turn would be refused
 *   never joins a running harness turn; `agents/subagent-control.ts` tells a
 *   controller its steer was refused by the agent-use switch.
 * - `gateway/inbox-reply-bridge.ts`: `harnessTurnOutsideRefusal`, so an Inbox
 *   reply whose turn the harness would refuse is refused before it is queued.
 * - `auto-reply/reply/commands-acp/lifecycle.ts`: the dispatch switch, for
 *   `/acp steer`.
 * - `auto-reply/reply/commands-acp/gate.ts`: `harnessTargetRefusal`, for
 *   every `/acp` action that names a session, and `isHarnessSession`, for
 *   `/stop` and the abort words on a harness's turn.
 * - `sharing/files/deps.ts`: `isHarnessSession`, for whether a share's chat runs
 *   on a harness, where a share starts no turn.
 * - `agents/team-chat/target.ts`: `harnessTargetRefusal`, for every send.
 * - `agents/team-chat/runtime.ts`, `agents/team-chat/runtime-thread.ts`,
 *   `agents/subagent-control.ts`: `harnessDriverStamp`, on a teammate message or
 *   a steer to a harness, for the inside rule at the delivering door; and the
 *   first, `harnessTakeOverAvailable`, for taking on a send refused for its
 *   outside label alone.
 * - `gateway/harness-heartbeat.ts`: the dispatch switch.
 * - `infra/sentry-runner.ts`: `isHarnessSession`, for whether waiting outside events may start a heartbeat.
 * - `acp/harness-client/connection.ts`: `decideHarnessPermission`.
 * - `acp/harness-client/computer-session.ts`: the `HarnessComputerFacts` type (its place checks via
 *   `sidekickPlace`).
 * - `acp/harness-client/place/sidekick-posix-place.ts` and `acp/harness-client/place/sidekick-windows-place.ts`:
 *   `checkHarnessComputer`, as a computer's place check; `acp/harness-client/place/place-for.ts`: the
 *   `HarnessComputerFacts` type only (a value import from here made the build's lazy imports ineffective, 27 Nov 2026).
 * - `mcp-server/tools/session-agent-tools.ts`: `harnessSessionHasPolicy`,
 *   `harnessToolDoorLimits`, `harnessToolServed`.
 * - `acp/harness-client/delivery.ts`: `harnessReachModeApplies`,
 *   `harnessFolderReachSettings`.
 * - `acp/harness-client/runtime.ts`, `agents/agent-harness/hand-over.ts`:
 *   `harnessSessionHasArcMcp`, for what a session is told of Arc's tools;
 *   `agents/acp-restart-relay.ts`, for whether a harness started with a task
 *   reports for itself.
 * - `mcp-server/harness-session/standing.ts`: the switches and the harness
 *   an agent runs on, at every use of a session's credential.
 * - `mcp-server/tools/session-mcp-servers.ts`, `agents/harness-mcp-own.ts`,
 *   `acp/control-plane/harness-mcp-session.ts`: an agent's own servers.
 * - `vault/access.ts`: `harnessRecipientOf`, as `resolveVaultHarnessId`.
 * - `gateway/server-methods/cron.ts`, `agents/tools/cron-tool.ts`:
 *   `jobTargetRefusal`, `makerStampAfterEdit`, `parentJobsAfterEdit`,
 *   `patchReshapesJob`, as a job is made or edited.
 * - `gateway/server-cron.ts`: `mainJobRunsIsolated`, as a main job fires, and
 *   `readOnlyHarnessArcCheck`, when picking a chat for a scheduler owner notice.
 * - `context-connections/default-service.ts`,
 *   `knowledge/fold-sources/default-service.ts`: `harnessProjectChangeRefusal`,
 *   which their services ask before every changing action.
 * - `agents/tools/teammate-tool.ts`: `readHarnessAgentForRefusal`, whether a
 *   start names a harness agent, and none while that cannot be read.
 * - `agents/pi-embedded-runner/run.ts`, `agents/pi-embedded-runner/compact.ts`,
 *   `agents/cli-runner.ts`: `assertAgentMayRunOnArc`, shared native-runner gate.
 * - `cron/isolated-agent/run.ts`, `cron/service/timer.ts`:
 *   `readOnlyHarnessArcCheck`, `readOnlyCronJobCheck`, scheduled-run gate.
 * - `cron/arc-refusal.ts`: `RefusedArcCheck`, a refused scheduled run's
 *   outcome.
 *
 * Enforced by the service that owns the data, and so not here (AGENTS.md: a
 * permission is enforced in the service that owns the data): the Vault's grant
 * rules for a harness recipient (`vault/policy.ts`, `vault/service.ts`:
 * discover and use only, as a file, no share, and no project-wide or
 * all-agents grant reaches it). What an MCP server entry may contain is the
 * entry checker's (`config/agent-mcp-server-check.ts`).
 *
 * A new door is added to this list in the change that adds it:
 * `harness-permissions.guard.test.ts` fails an import of this file from a
 * file the header does not name, and a rule read by hand outside it.
 */

export {
  type ApprovalRefusal,
  decideHarnessPermission,
  type PermissionDecision,
  type PermissionOptionView,
} from "./approvals.js";
export { harnessSessionHasArcMcp } from "./arc-mcp.js";
export {
  arcRefusalOf,
  ArcRunRefusedError,
  assertAgentMayRunOnArc,
  type ReadOnlyCheckRetryOptions,
  readOnlyCronJobCheck,
  readOnlyCronJobCheckAsync,
  type ReadOnlyHarnessArcCheck,
  readOnlyHarnessArcCheck,
  readOnlyHarnessArcCheckAsync,
  type ReadOnlyHarnessInfo,
  type RefusedArcCheck,
} from "./arc-execution.js";
export {
  checkHarnessComputer,
  harnessFolderReachSettings,
  harnessReachModeApplies,
  harnessWindowsRefusal,
  platformOf,
  type HarnessComputerFacts,
  type HarnessComputerPlan,
  type HarnessComputerVerdict,
} from "./computer.js";
export {
  fixedAccountAgentUseRefusal,
  harnessAgentUseRefusal,
  type HarnessAgentUseDeps,
  type HarnessAgentUseFacts,
  type HarnessTurnEntry,
  isPersonsOwnChatTurn,
  pooledAccountsAgentUseRefusal,
} from "./agent-use.js";
export { HARNESS_AGENT_USE_CONFIRM_KIND, harnessAgentUseConfirmRefusal } from "./agent-use-confirm.js";
export {
  harnessDriverStamp,
  type HarnessTargetSender,
  harnessTargetRefusal,
  harnessTurnIsInside,
  harnessTurnOutsideRefusal,
  isHarnessSession,
} from "./drive.js";
export {
  mayHaveOwnMcpServers,
  mcpServerNeedsSecret,
  OWN_MCP_SERVERS_REFUSAL,
  type OwnMcpServerAgent,
  type OwnMcpServerFacts,
  ownMcpServerMayRun,
  ownMcpServerNeedsOperator,
} from "./mcp-servers.js";
export {
  acpPolicyHarnessOf,
  type AcpDispatchPolicyState,
  ALLOWED_HARNESSES_SETTING,
  harnessRecipientOf,
  isAcpAgentAllowedByPolicy,
  isAcpDispatchEnabledByPolicy,
  isAcpEnabledByPolicy,
  resolveAcpAgentPolicyError,
  resolveAcpDispatchPolicyError,
  resolveAcpDispatchPolicyMessage,
  resolveAcpDispatchPolicyState,
} from "./policy.js";
export {
  jobTargetRefusal,
  mainJobRunsIsolated,
  makerStampAfterEdit,
  parentJobsAfterEdit,
  patchReshapesJob,
} from "./job-maker.js";
export {
  type ScheduledHarnessTurn,
  scheduledHarnessTurnRefusal,
  type ScheduledJobMaker,
  scheduledJobMaker,
  type ScheduledMakerDeps,
} from "./scheduled.js";
export {
  type HarnessAgentReading,
  type HarnessAgentReadingFacts,
  readHarnessAgentForRefusal,
} from "./agent-reading.js";
export { harnessProjectChangeRefusal, type HarnessProjectFacts } from "./projects.js";
export { harnessSessionKeyAuthority, isAuthorizedAcpSession } from "./session.js";
export {
  decideHarnessTakeOver,
  harnessTakeOnCardLine,
  harnessTakeOnTarget,
  type HarnessTakeOnTarget,
  harnessTakeOverAvailable,
  harnessTakeOverOffered,
  HARNESS_TAKE_OVER_CONFIRM_KIND,
  withQuotedText,
} from "./take-over.js";
export { readRecentInboundTexts } from "./take-over-inbound.js";
export {
  agentConfirmsHarnessSettings,
  harnessChangeTightens,
  type HarnessPermissionRefusal,
  type HarnessScopeVerdict,
  harnessScopeVerdict,
  type HarnessSettingChange,
  harnessSettingRefusal,
} from "./settings.js";
export {
  harnessChatOpenRefusal,
  type HarnessCreator,
  type HarnessCreatorDeps,
  type HarnessSettingsConfirm,
  harnessCreatorRefusal,
  harnessSpawnRequesterRefusal,
  type HarnessStarterDeps,
  type HarnessStartRefusal,
  harnessTeammateStartRefusal,
  sessionMayStartHarness,
} from "./start.js";
export {
  HARNESS_SESSION_MCP_TOOL_DENY,
  harnessSessionHasPolicy,
  harnessToolDoorLimits,
  harnessToolServed,
} from "./tools.js";
export { HARNESS_SETTINGS_CONFIRM_KIND, harnessSettingsConfirmRefusal } from "./confirm.js";
