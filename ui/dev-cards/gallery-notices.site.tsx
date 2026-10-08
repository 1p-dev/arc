/**
 * The site's notices for the notices gallery (gallery-notices.tsx): banners, alerts, inline errors and warnings,
 * status rows and empty states around the app, outside the chat thread.
 *
 * A widget that mounts from plain props (no data hook, no provider) is drawn by its real component, so the same page
 * shoots the "before" on main and the "after" on the lane. The rest are markup inside a page or a data-reading
 * component, copied in gallery-notices.site-markup.tsx with the file and line they come from. Boxes that share one
 * class string and shape across several files are one case, and its `where` names every file and line.
 */
import { Phone, Search, Share2 } from "lucide-react";
import { Button } from "../src/components/ui/button";
import { EmptyState } from "../src/components/EmptyState";
import TaskAssignmentNote from "../src/components/TaskAssignmentNote";
import { ConnectionsEmpty } from "../src/components/connections/ConnectionsSection";
import { OutgoingRequestRow } from "../src/components/connections/OutgoingRequestRow";
import { EngramPauseBanner } from "../src/components/engram/EngramPrimitives";
import { FoldPausedNote } from "../src/components/fold/FoldRuntimeUi";
import { RoutingDiagnostics } from "../src/components/settings/RoutingDiagnostics";
import { SettledRequestNotice } from "../src/components/settings/VaultAccessPanels";
import { ErrorInfoBox, INSTANCE_RECONNECTING, INSTANCE_UNAVAILABLE } from "../src/components/setup/setupErrors";
import UnresolvedSkillsNotice from "../src/components/skills/UnresolvedSkillsNotice";
import type { ImportPreviewSummary } from "../src/gateway/backupContracts";
import type { EngramCoordinatorSettings, EngramCoordinatorSnapshot, EngramDispatchPause } from "../src/gateway/engramCoordinatorApi";
import type { A2aPublicationRow } from "../src/lib/a2a-connections";
import { BuiltInsReplaced, ItemProblems } from "../src/pages/backups/restore/PreviewLists";
import {
  AccessRequestMarkup,
  AlertsWaitingMarkup,
  ApprovalNoteMarkup,
  ApprovalUnavailableMarkup,
  BootstrapErrorBannerMarkup,
  BroadRightsMarkup,
  BulkResultAlert,
  CallErrorMarkup,
  CallLogErrorMarkup,
  CapabilityRequestMarkup,
  ChainBlockedMarkup,
  ContactErrorMarkup,
  CronJobsErrorMarkup,
  DangerZoneMarkup,
  DeadProviderAlertMarkup,
  DeleteHeadsUpMarkup,
  DeleteProjectMarkup,
  DiskTestAlert,
  DropZoneNoticeMarkup,
  EarlyAccessMarkup,
  EngramCoordinatorAlertMarkup,
  EngramHistoryErrorMarkup,
  EngramLastFailureMarkup,
  EngramLoadErrorMarkup,
  EngramRefreshErrorMarkup,
  EngramSettingsInvalidMarkup,
  EntityProjectsErrorMarkup,
  EntryNavigationMarkup,
  EntryPointErrorsMarkup,
  ErrorCardMarkup,
  ErrorLineMarkup,
  ExportNotesMarkup,
  FlowBuildNoticeMarkup,
  FoldNotConnectedAlert,
  FoldRefreshAlert,
  FoldSourceNotSavedAlert,
  FoldSourcesErrorAlert,
  FoldUnindexedMarkup,
  FreshLinkMarkup,
  GlobalWriteMarkup,
  HarnessNoKeyMarkup,
  HeldKeyMarkup,
  HoldPanelMarkup,
  IncomingRequestMarkup,
  IndexLastErrorMarkup,
  IndexRunErrorMarkup,
  InstructionsCostMarkup,
  InstructionsCutMarkup,
  InstructionsEmptyMarkup,
  JobNeedsAttentionMarkup,
  JobNeedsInputMarkup,
  KeysMovedMarkup,
  LinkLimitsMarkup,
  LoadErrorRetryMarkup,
  MemoryAccessErrorMarkup,
  MemoryDetailErrorMarkup,
  MemorySleepFaultsMarkup,
  NoFailoverMarkup,
  NonAgenticMarkup,
  PausedSpaceMarkup,
  PendingDevicesMarkup,
  PhoneCallsErrorMarkup,
  PhoneLinesUnavailableMarkup,
  PressureBannerMarkup,
  ProjectScopedEmptyMarkup,
  ProviderAlertNoticeMarkup,
  ProviderSetupErrorMarkup,
  RefusalLineMarkup,
  RemoteAgentMarkup,
  RequestsWaitingMarkup,
  RestoreNoticeMarkup,
  RoutingDefaultMarkup,
  RuntimeUnsupportedMarkup,
  SafeModeBannerMarkup,
  ServerRefusalMarkup,
  SleepFaultMarkup,
  SleepingMarkup,
  StorageFullMarkup,
  TitledErrorMarkup,
  UpdateBannerMarkup,
  UsageEstimateNoticeMarkup,
  VaultCheckFailedMarkup,
  VaultNoReferencesMarkup,
  VaultReferencesMarkup,
  VaultRequestsWaitingMarkup,
  VoiceCredentialErrorMarkup,
  VoicePlanRefusedMarkup,
  VoiceUnavailableMarkup,
  WakingUpMarkup,
  WorkloadProtectionMarkup,
} from "./gallery-notices.site-markup";
import type { NoticeCase } from "./gallery-notices.types";

const T = Date.parse("2026-10-08T09:14:00Z");
const noop = () => {};

/** An Engram snapshot carrying only what EngramPauseBanner reads (settings and pause). */
function engram(settings: Partial<EngramCoordinatorSettings>, pause: Partial<EngramDispatchPause> = {}): EngramCoordinatorSnapshot {
  return {
    settings: { enabled: true, circuitDisabledAt: null, circuitDisabledReason: null, cooldownUntil: null, lastFailureReason: null, ...settings },
    pause: { paused: false, code: null, reason: null, ...pause },
  } as unknown as EngramCoordinatorSnapshot;
}

/** The publication a request is for. Its picture is one the dev server serves: the generated faces come from the runtime. */
const LEDGER = {
  displayName: "Ledger",
  description: "Books, invoices and VAT returns for the studio.",
  avatarPath: "/icon-192.png",
} as unknown as A2aPublicationRow;

const ITEM_PROBLEMS = {
  itemProblems: [
    { type: "agent", id: "a1", name: "Archivist", problem: "missing_file" },
    { type: "workspace", id: "w1", name: "Design assets", problem: "too_large" },
  ],
  itemProblemCount: 3,
} as unknown as ImportPreviewSummary;

export const SITE_CASES: NoticeCase[] = [
  // Banners: a page, a tab or the app shell speaking for itself
  { id: "site-update-banner", group: "Banners", where: "UpdateBanner, components/setup/UpdateGate.tsx:541", node: <UpdateBannerMarkup /> },
  { id: "site-safe-mode", group: "Banners", where: "SafeModeBanner, components/system-resources/SafeModeBanner.tsx:47", node: <SafeModeBannerMarkup /> },
  { id: "site-bootstrap-error", group: "Banners", where: "BootstrapErrorBanner, components/setup/BootstrapGate.tsx:396", node: <BootstrapErrorBannerMarkup /> },
  { id: "site-pressure-critical", group: "Banners", where: "PressureBanner (critical), components/system-resources/PressureBanner.tsx:31 (was :34)", node: <PressureBannerMarkup critical /> },
  { id: "site-pressure-high", group: "Banners", where: "PressureBanner (high), components/system-resources/PressureBanner.tsx:31 (was :34)", node: <PressureBannerMarkup critical={false} /> },
  {
    id: "site-dead-provider",
    group: "Banners",
    where: "DeadProviderAlert, components/dashboard/DeadProviderAlert.tsx:55 (was :52); EngramCoordinatorAlert (error branch), components/dashboard/EngramCoordinatorAlert.tsx:18 (was :15)",
    node: <DeadProviderAlertMarkup />,
  },
  { id: "site-engram-alert-locked", group: "Banners", where: "EngramCoordinatorAlert (safety-locked), components/dashboard/EngramCoordinatorAlert.tsx:79 (was :73)", node: <EngramCoordinatorAlertMarkup tone="locked" /> },
  { id: "site-engram-alert-off", group: "Banners", where: "EngramCoordinatorAlert (switched off), components/dashboard/EngramCoordinatorAlert.tsx:79 (was :73)", node: <EngramCoordinatorAlertMarkup tone="off" /> },
  { id: "site-engram-alert-cooldown", group: "Banners", where: "EngramCoordinatorAlert (cooldown, runtime unavailable), components/dashboard/EngramCoordinatorAlert.tsx:79 (was :73)", node: <EngramCoordinatorAlertMarkup tone="cooldown" /> },
  { id: "site-memory-sleep-faults", group: "Banners", where: "MemorySleepFaults, components/dashboard/MemorySleepFaults.tsx:50", node: <MemorySleepFaultsMarkup /> },
  { id: "site-job-needs-attention", group: "Banners", where: "Jobs (attentionBanner), pages/Jobs.tsx:855", node: <JobNeedsAttentionMarkup /> },
  { id: "site-job-needs-input", group: "Banners", where: "Jobs (attentionBanner), pages/Jobs.tsx:883 (was :880)", node: <JobNeedsInputMarkup /> },
  { id: "site-voice-unavailable", group: "Banners", where: "AgentVoiceEditor, components/AgentVoiceEditor.tsx:309", node: <VoiceUnavailableMarkup /> },
  { id: "site-early-access", group: "Banners", where: "Endpoints, pages/Endpoints.tsx:302; FlowRuns, pages/FlowRuns.tsx:169 (adds mb-4)", node: <EarlyAccessMarkup /> },
  { id: "site-runtime-unsupported", group: "Banners", where: "Endpoints, pages/Endpoints.tsx:314", node: <RuntimeUnsupportedMarkup /> },
  { id: "site-phone-lines-unavailable", group: "Banners", where: "AdminPhoneLines, pages/admin/AdminPhoneLines.tsx:388", node: <PhoneLinesUnavailableMarkup /> },
  { id: "site-usage-estimate", group: "Banners", where: "EstimateNotice, pages/Usage.tsx:40", node: <UsageEstimateNoticeMarkup /> },
  { id: "site-workload-halt", group: "Banners", where: "SystemResources (halt or shed), pages/SystemResources.tsx:1184 (was :1185)", node: <WorkloadProtectionMarkup posture="halt" /> },
  { id: "site-workload-conserve", group: "Banners", where: "SystemResources (conserve), pages/SystemResources.tsx:1184 (was :1185)", node: <WorkloadProtectionMarkup posture="conserve" /> },
  { id: "site-engram-load-error", group: "Banners", where: "EngramCoordinator, pages/EngramCoordinator.tsx:126", node: <EngramLoadErrorMarkup /> },
  { id: "site-engram-refresh-error", group: "Banners", where: "EngramCoordinator, pages/EngramCoordinator.tsx:160 (was :157)", node: <EngramRefreshErrorMarkup /> },
  {
    id: "site-load-error-retry",
    group: "Banners",
    where: "ApiKeys, pages/ApiKeys.tsx:522; AdminPhoneLines, pages/admin/AdminPhoneLines.tsx:394; Endpoints, pages/Endpoints.tsx:321 (the same box on main; now one danger notice in all three)",
    node: <LoadErrorRetryMarkup />,
  },
  { id: "site-load-error", group: "Banners", where: "UsageCallsTab, pages/usage/UsageCallsTab.tsx:132", node: <CallLogErrorMarkup /> },
  { id: "site-error-titled", group: "Banners", where: "Messaging, pages/Messaging.tsx:563; Alerts, pages/Alerts.tsx:404", node: <TitledErrorMarkup /> },
  { id: "site-error-card", group: "Banners", where: "ResolvedActiveAgents, pages/ActiveAgents.tsx:595", node: <ErrorCardMarkup /> },
  { id: "site-error-block", group: "Banners", where: "ResolvedCronJobs, pages/CronJobs.tsx:476", node: <CronJobsErrorMarkup /> },
  { id: "site-memory-detail-error", group: "Banners", where: "MemoryDetail, pages/Memories.tsx:1855", node: <MemoryDetailErrorMarkup /> },
  { id: "site-error-retry-block", group: "Banners", where: "EntityProjectsTab, components/projects/EntityProjectsTab.tsx:492", node: <EntityProjectsErrorMarkup /> },
  { id: "site-settings-invalid-strip", group: "Banners", where: "CoordinatorSettingsForm, components/engram/EngramSettings.tsx:252", node: <EngramSettingsInvalidMarkup /> },
  { id: "site-history-error-strip", group: "Banners", where: "RunHistoryList, components/engram/EngramHistory.tsx:375", node: <EngramHistoryErrorMarkup /> },

  // Inline errors: inside a form, a dialog, a card or a list
  {
    id: "site-error-line",
    group: "Inline errors",
    where: "Devices, pages/Devices.tsx:516; Connections, pages/Connections.tsx:181 (adds mb-6); VoicePage, pages/Voice.tsx:626; PeopleSection, components/connections/PeopleSection.tsx:305",
    node: <ErrorLineMarkup />,
  },
  { id: "site-call-error", group: "Inline errors", where: "VoicePage, pages/Voice.tsx:632", node: <CallErrorMarkup /> },
  {
    id: "site-refusal-line",
    group: "Inline errors",
    where: "JoinChatSection, components/connections/JoinChatSection.tsx:78; RequestAccessSection, components/connections/RequestAccessSection.tsx:285; InviteToChatDialog, components/chat/InviteToChatDialog.tsx:84",
    node: <RefusalLineMarkup />,
  },
  { id: "site-server-refusal", group: "Inline errors", where: "PhoneLineEditor, components/phone-lines/PhoneLineEditor.tsx:215 (region at 213)", node: <ServerRefusalMarkup /> },
  { id: "site-error-line-compact", group: "Inline errors", where: "VoiceCredentialSetup, components/voice/VoiceCredentialSetup.tsx:146", node: <VoiceCredentialErrorMarkup /> },
  { id: "site-storage-full", group: "Inline errors", where: "CloudFoldersDialog, components/workspace/CloudFoldersDialog.tsx:658", node: <StorageFullMarkup /> },
  { id: "site-contact-error", group: "Inline errors", where: "ContactEditor, pages/Contacts.tsx:1436", node: <ContactErrorMarkup /> },
  { id: "site-memory-access-error", group: "Inline errors", where: "MemoryAccessPanel, pages/Memories.tsx:2875", node: <MemoryAccessErrorMarkup /> },
  { id: "site-phone-calls-error", group: "Inline errors", where: "AdminPhoneLines, pages/admin/AdminPhoneLines.tsx:559", node: <PhoneCallsErrorMarkup /> },
  { id: "site-index-run-error", group: "Inline errors", where: "SearchIndexPanel, pages/admin/search/SearchIndexPanel.tsx:163", node: <IndexRunErrorMarkup /> },
  { id: "site-index-last-error", group: "Inline errors", where: "SearchIndexPanel, pages/admin/search/SearchIndexPanel.tsx:283", node: <IndexLastErrorMarkup /> },
  { id: "site-entry-point-errors", group: "Inline errors", where: "EntryPointInputDialog, pages/flows/EntryPointInputDialog.tsx:135", node: <EntryPointErrorsMarkup /> },
  { id: "site-flow-parse-error", group: "Inline errors", where: "FlowRow, pages/flows/FlowLibraryTable.tsx:917", node: <FlowBuildNoticeMarkup tone="error" /> },
  { id: "site-approval-unavailable", group: "Inline errors", where: "AccessRequestsPanel (review dialog), components/settings/VaultAccessPanels.tsx:575", node: <ApprovalUnavailableMarkup /> },
  { id: "site-vault-check-failed", group: "Inline errors", where: "VaultDeleteReferences, components/settings/VaultSection.tsx:1100 (was :1097)", node: <VaultCheckFailedMarkup /> },
  {
    id: "site-routing-diagnostic-error",
    group: "Inline errors",
    where: "RoutingDiagnostics (error), components/settings/RoutingDiagnostics.tsx:23 (was :24), real component",
    node: <RoutingDiagnostics diagnostics={[{ severity: "error", code: "unknown_model", ruleIndex: 1, message: "Rule 2 sends to openai/gpt-5, which no connected provider serves." }]} />,
  },
  { id: "site-setup-error", group: "Inline errors", where: "ErrorInfoBox (error), components/setup/setupErrors.tsx:172, real component", node: <ErrorInfoBox info={INSTANCE_UNAVAILABLE} /> },
  {
    id: "site-provider-setup-error",
    group: "Inline errors",
    where: "ProviderSetupScreen, components/setup/ProviderSetupScreen.tsx:1882 (error phase); 1248 (oauth notice, the same box on main; both now one danger notice)",
    node: <ProviderSetupErrorMarkup />,
  },

  // Inline warnings
  { id: "site-voice-plan-refused", group: "Inline warnings", where: "AgentVoiceEditor, components/AgentVoiceEditor.tsx:316", node: <VoicePlanRefusedMarkup /> },
  { id: "site-no-failover", group: "Inline warnings", where: "ModelRoutingEditor, components/ModelRoutingEditor.tsx:488", node: <NoFailoverMarkup /> },
  { id: "site-non-agentic", group: "Inline warnings", where: "ModelRoutingEditor, components/ModelRoutingEditor.tsx:505", node: <NonAgenticMarkup /> },
  { id: "site-chain-blocked", group: "Inline warnings", where: "RoutingSection (Default tab), components/settings/RoutingSection.tsx:1261", node: <ChainBlockedMarkup /> },
  {
    id: "site-routing-diagnostic-warning",
    group: "Inline warnings",
    where: "RoutingDiagnostics (warning), components/settings/RoutingDiagnostics.tsx:23 (was :24), real component",
    node: <RoutingDiagnostics diagnostics={[{ severity: "warning", code: "shadowed_rule", ruleIndex: 3, message: "Rule 4 never runs: rule 2 already matches every message it would." }]} />,
  },
  { id: "site-flow-no-build", group: "Inline warnings", where: "FlowRow, pages/flows/FlowLibraryTable.tsx:923", node: <FlowBuildNoticeMarkup tone="warn" /> },
  { id: "site-broad-rights", group: "Inline warnings", where: "AccessRequestsPanel (review dialog), components/settings/VaultAccessPanels.tsx:569", node: <BroadRightsMarkup /> },
  { id: "site-waking-up", group: "Inline warnings", where: "SetupForm, components/setup/SetupForm.tsx:464", node: <WakingUpMarkup /> },
  { id: "site-engram-last-failure", group: "Inline warnings", where: "EngramSettings, components/engram/EngramSettings.tsx:872", node: <EngramLastFailureMarkup /> },
  { id: "site-delete-heads-up", group: "Inline warnings", where: "TrashView (purge dialog), pages/Memories.tsx:854; RemoveSpaceDialog, pages/Memories.tsx:2021", node: <DeleteHeadsUpMarkup /> },
  { id: "site-global-write", group: "Inline warnings", where: "MemoryAccessPanel, pages/Memories.tsx:2973", node: <GlobalWriteMarkup /> },
  { id: "site-vault-references", group: "Inline warnings", where: "VaultDeleteReferences, components/settings/VaultSection.tsx:1113", node: <VaultReferencesMarkup /> },

  // Info callouts
  {
    id: "site-task-assignment-flagged",
    group: "Info callouts",
    where: "TaskAssignmentNote (flagged), components/TaskAssignmentNote.tsx:20, real component",
    node: <TaskAssignmentNote assignee="Generic worker" note={{ namedAgents: ["Ledger", "Nova"], reason: "Ledger was busy with the VAT return." }} />,
  },
  {
    id: "site-task-assignment-plain",
    group: "Info callouts",
    where: "TaskAssignmentNote (neutral), components/TaskAssignmentNote.tsx:20, real component",
    node: <TaskAssignmentNote assignee="Nova" note={{ reason: "The task needed the calendar, which only Nova can use." }} />,
  },
  { id: "site-link-limits", group: "Info callouts", where: "OpenLinkLimitsForm, components/connections/OpenLinkLimitsForm.tsx:116", node: <LinkLimitsMarkup /> },
  {
    id: "site-no-longer-pending",
    group: "Info callouts",
    where: "SettledRequestNotice, components/settings/VaultAccessPanels.tsx:931, real component; VaultItemDetails, components/settings/VaultItemDetails.tsx:784 (same box, mb-2)",
    node: <SettledRequestNotice requestId="vreq_7f3c2a91e04b" />,
  },
  { id: "site-setup-info", group: "Info callouts", where: "ErrorInfoBox (info), components/setup/setupErrors.tsx:172, real component", node: <ErrorInfoBox info={INSTANCE_RECONNECTING} tone="info" /> },
  { id: "site-routing-default", group: "Info callouts", where: "RoutingSection (Default tab), components/settings/RoutingSection.tsx:1297 (was :1300); 1314 (was :1320; no default chosen, same box)", node: <RoutingDefaultMarkup /> },
  { id: "site-sleeping", group: "Info callouts", where: "SleepEditor, pages/Memories.tsx:2379", node: <SleepingMarkup /> },
  { id: "site-keys-moved", group: "Info callouts", where: "Endpoints, pages/Endpoints.tsx:336", node: <KeysMovedMarkup /> },
  { id: "site-approval-note", group: "Info callouts", where: "AccessRequestsPanel (review dialog), components/settings/VaultAccessPanels.tsx:586", node: <ApprovalNoteMarkup /> },

  // Accent rows: a coloured bar at the left
  { id: "site-instructions-cost", group: "Accent rows", where: "InstructionsEditor, components/InstructionsEditor.tsx:160", node: <InstructionsCostMarkup /> },
  { id: "site-instructions-cut", group: "Accent rows", where: "InstructionsEditor, components/InstructionsEditor.tsx:194 (was :203); InfoTab, pages/AgentDetail.tsx:1982 (was :1979; adds mb-4)", node: <InstructionsCutMarkup /> },
  { id: "site-remote-agent", group: "Accent rows", where: "AgentDetailContent, pages/AgentDetail.tsx:609", node: <RemoteAgentMarkup /> },
  {
    id: "site-engram-pause-locked",
    group: "Accent rows",
    where: "EngramPauseBanner (safety-locked), components/engram/EngramPrimitives.tsx:81, real component",
    node: <EngramPauseBanner snapshot={engram({ circuitDisabledAt: T, circuitDisabledReason: "Seven runs in a row ended with: the provider answered 429 Too Many Requests." }, { paused: true, code: "circuit_disabled" })} />,
  },
  {
    id: "site-engram-pause-off",
    group: "Accent rows",
    where: "EngramPauseBanner (switched off), components/engram/EngramPrimitives.tsx:97, real component",
    node: <EngramPauseBanner snapshot={engram({ enabled: false }, { paused: true, code: "disabled" })} />,
  },
  {
    id: "site-engram-pause-cooldown",
    group: "Accent rows",
    where: "EngramPauseBanner (cooldown), components/engram/EngramPrimitives.tsx:105 (was :108), real component",
    node: <EngramPauseBanner snapshot={engram({ cooldownUntil: T + 45 * 60_000, lastFailureReason: "Sleep run for studio-notes stopped: context window exceeded." }, { paused: true, code: "cooldown" })} />,
  },
  {
    id: "site-engram-pause-paused",
    group: "Accent rows",
    where: "EngramPauseBanner (paused), components/engram/EngramPrimitives.tsx:119 (was :124), real component (with the action a caller passes)",
    node: (
      <EngramPauseBanner
        snapshot={engram({}, { paused: true, code: "resource_pressure", reason: "Memory pressure is high, so new sleep runs wait until it drops." })}
        action={<Button type="button" size="sm" variant="outline" onClick={noop}>Resume now</Button>}
      />
    ),
  },
  { id: "site-sleep-fault", group: "Accent rows", where: "SleepEditor, pages/Memories.tsx:2399", node: <SleepFaultMarkup /> },
  {
    id: "site-unresolved-skills",
    group: "Accent rows",
    where: "UnresolvedSkillsNotice, components/skills/UnresolvedSkillsNotice.tsx:33, real component",
    node: (
      <UnresolvedSkillsNotice
        unresolved={[
          { name: "invoice-chaser", declaredIn: ["force-loaded"] },
          { name: "vat-returns", declaredIn: ["skills", "preloadSkills"] },
        ]}
        onRemove={noop}
      />
    ),
  },
  { id: "site-harness-no-key", group: "Accent rows", where: "HarnessConnect, components/mcp/HarnessSetup.tsx:118", node: <HarnessNoKeyMarkup /> },
  { id: "site-held-key", group: "Accent rows", where: "HeldKey, components/mcp/HarnessKeyPicker.tsx:472", node: <HeldKeyMarkup /> },
  {
    id: "site-fresh-link",
    group: "Accent rows",
    where: "OpenLinksSection, components/connections/OpenLinksSection.tsx:233; PublishSection, components/connections/PublishSection.tsx:365",
    node: <FreshLinkMarkup />,
  },
  { id: "site-requests-waiting", group: "Accent rows", where: "Connections, pages/Connections.tsx:197", node: <RequestsWaitingMarkup /> },
  { id: "site-incoming-request", group: "Accent rows", where: "IncomingRequestRow, components/connections/IncomingRequestsSection.tsx:179", node: <IncomingRequestMarkup /> },
  {
    id: "site-outgoing-request",
    group: "Accent rows",
    where: "OutgoingRequestRow, components/connections/OutgoingRequestRow.tsx:72, real component",
    node: (
      <ul className="space-y-2">
        <OutgoingRequestRow
          row={{
            requestId: "req-2",
            direction: "import",
            granteePeerId: "peer-1",
            publicationId: "",
            askedOrigin: "https://studio-north.host.example.com",
            attempts: 1,
            maxAttempts: 5,
            createdAtMs: T,
            expiresAtMs: T + 14 * 60_000,
            holdsCode: true,
          }}
          hostName="Studio North"
          publication={LEDGER}
          now={T}
          askedUrl="https://studio-north.host.example.com/a2a/agents/ledger"
          shown={undefined}
          warning={undefined}
          busy={false}
          onReveal={noop}
          onPoll={noop}
        />
      </ul>
    ),
  },
  { id: "site-access-request", group: "Accent rows", where: "AccessRequestsPanel (allow), components/settings/VaultAccessPanels.tsx:430 (was :429)", node: <AccessRequestMarkup effect="allow" /> },
  { id: "site-access-request-deny", group: "Accent rows", where: "AccessRequestsPanel (deny), components/settings/VaultAccessPanels.tsx:430 (was :429)", node: <AccessRequestMarkup effect="deny" /> },
  { id: "site-access-request-highlight", group: "Accent rows", where: "AccessRequestsPanel (linked request), components/settings/VaultAccessPanels.tsx:430 (was :429; highlight at 433)", node: <AccessRequestMarkup effect="allow" highlighted /> },
  { id: "site-capability-request", group: "Accent rows", where: "CapabilityAccessPanel, components/settings/VaultAccessPanels.tsx:776 (was :774; highlight at 779 raises the tier)", node: <CapabilityRequestMarkup /> },
  { id: "site-paused-space", group: "Accent rows", where: "SafetyControls, components/engram/EngramSettings.tsx:487", node: <PausedSpaceMarkup /> },
  { id: "site-export-notes-skipped", group: "Accent rows", where: "ExportNotes (box, items left out), pages/backups/ExportNotes.tsx:154 (was :152)", node: <ExportNotesMarkup skipped /> },
  { id: "site-export-notes-flagged", group: "Accent rows", where: "ExportNotes (box, files flagged), pages/backups/ExportNotes.tsx:154 (was :152)", node: <ExportNotesMarkup skipped={false} /> },
  { id: "site-drop-zone-notice", group: "Accent rows", where: "DropZone, pages/backups/restore/DropZone.tsx:171", node: <DropZoneNoticeMarkup /> },
  {
    id: "site-built-ins-replaced",
    group: "Accent rows",
    where: "BuiltInsReplaced, pages/backups/restore/PreviewLists.tsx:45, real component",
    node: <BuiltInsReplaced replaces={{ agents: ["Nova"], memorySpaces: ["Studio notes"], contactLists: ["Clients"], workspaces: [] }} />,
  },
  { id: "site-item-problems", group: "Accent rows", where: "ItemProblems, pages/backups/restore/PreviewLists.tsx:69, real component", node: <ItemProblems preview={ITEM_PROBLEMS} /> },
  { id: "site-restore-error", group: "Accent rows", where: "RestoreNotice (error), pages/backups/restore/RestoreTab.tsx:193 (was :189; used at 377)", node: <RestoreNoticeMarkup tone="error" /> },
  { id: "site-restore-warn", group: "Accent rows", where: "RestoreNotice (warn), pages/backups/restore/RestoreTab.tsx:193 (was :189; used at 470)", node: <RestoreNoticeMarkup tone="warn" /> },
  { id: "site-restore-info", group: "Accent rows", where: "RestoreNotice (info), pages/backups/restore/RestoreTab.tsx:193 (was :189; used at 572)", node: <RestoreNoticeMarkup tone="info" /> },
  { id: "site-hold-panel", group: "Accent rows", where: "HoldPanel, pages/backups/restore/RestoreTab.tsx:593 (was :596)", node: <HoldPanelMarkup /> },

  // The Alert primitive (components/ui/alert.tsx), with the props and children each site passes
  { id: "site-alert-unindexed", group: "Alert primitive", where: "FoldUnindexedStrip, components/fold/FoldUnindexedStrip.tsx:151", node: <FoldUnindexedMarkup /> },
  {
    id: "site-alert-destructive-line",
    group: "Alert primitive",
    where: "Fold, pages/Fold.tsx:720; PauseIndexingDialog, components/fold/FoldRuntimeUi.tsx:397 (AlertTriangle)",
    node: <FoldNotConnectedAlert />,
  },
  { id: "site-alert-default-line", group: "Alert primitive", where: "Fold, pages/Fold.tsx:728 (now the warning tone with its bar); :734 was the same box and is now neutral with no bar", node: <FoldRefreshAlert /> },
  { id: "site-alert-sources-error", group: "Alert primitive", where: "FoldSourcesPanel, pages/projects/FoldSourcesPanel.tsx:255", node: <FoldSourcesErrorAlert /> },
  { id: "site-alert-source-not-saved", group: "Alert primitive", where: "FoldSourceEditor, pages/projects/FoldSourcesPanel.tsx:698", node: <FoldSourceNotSavedAlert /> },
  { id: "site-alert-bulk-failed", group: "Alert primitive", where: "BulkResultSummary (some failed), pages/projects/ProjectContextPanel.tsx:822", node: <BulkResultAlert failed /> },
  { id: "site-alert-bulk-done", group: "Alert primitive", where: "BulkResultSummary (all done), pages/projects/ProjectContextPanel.tsx:822", node: <BulkResultAlert failed={false} /> },
  {
    id: "site-alert-fold-paused",
    group: "Alert primitive",
    where: "FoldPausedNote, components/fold/FoldRuntimeUi.tsx:475, real component",
    node: <FoldPausedNote until="2026-10-08T18:00:00Z" fullReindexWaiting />,
  },
  { id: "site-alert-disk-test", group: "Alert primitive", where: "DevelopmentTestingSection, components/settings/DevelopmentTestingSection.tsx:255", node: <DiskTestAlert /> },
  { id: "site-alert-entry-missing", group: "Alert primitive", where: "EntryNavigationNotice, components/assistant-ui/thread/Thread.tsx:194", node: <EntryNavigationMarkup /> },

  // Other notices
  { id: "site-provider-issue", group: "Other notices", where: "ProviderStatusTab, components/Layout.tsx:1147 (was :1156)", node: <ProviderAlertNoticeMarkup kind="issue" /> },
  { id: "site-provider-cooldown", group: "Other notices", where: "ProviderStatusTab, components/Layout.tsx:1170 (was :1183)", node: <ProviderAlertNoticeMarkup kind="cooldown" /> },
  { id: "site-provider-usage", group: "Other notices", where: "ProviderStatusTab, components/Layout.tsx:1198 (was :1215)", node: <ProviderAlertNoticeMarkup kind="usage" /> },
  { id: "site-pending-devices", group: "Other notices", where: "Devices, pages/Devices.tsx:526", node: <PendingDevicesMarkup /> },
  { id: "site-vault-requests-waiting", group: "Other notices", where: "VaultSection (Items tab), components/settings/VaultSection.tsx:879", node: <VaultRequestsWaitingMarkup /> },
  { id: "site-danger-zone", group: "Other notices", where: "AgentDetailContent, pages/AgentDetail.tsx:804 (was :798)", node: <DangerZoneMarkup /> },
  { id: "site-delete-project", group: "Other notices", where: "ProjectAdvanced, pages/projects/ProjectDashboard.tsx:1425 (card at 1424)", node: <DeleteProjectMarkup /> },
  { id: "site-alerts-waiting", group: "Other notices", where: "Alerts (Waiting for you), pages/Alerts.tsx:412 (PendingRow at 773)", node: <AlertsWaitingMarkup /> },

  // Empty states
  {
    id: "site-empty-state",
    group: "Empty states",
    where: "EmptyState (md), components/EmptyState.tsx:50, real component (22 files, e.g. pages/admin/AdminPhoneLines.tsx:568)",
    node: <EmptyState icon={Phone} title="No calls yet" description="The list fills as your lines take and make calls." />,
  },
  {
    id: "site-empty-state-lg",
    group: "Empty states",
    where: "EmptyState (lg), components/EmptyState.tsx:36, real component (pages/Search.tsx:713, 961)",
    node: (
      <EmptyState
        size="lg"
        icon={Search}
        title="No chats found for “venue deposit”"
        description={<>Try a different search term. Only the &ldquo;Studio&rdquo; project is searched right now.</>}
        action={<Button size="sm" variant="outline" onClick={noop}>Search all projects</Button>}
      />
    ),
  },
  {
    id: "site-connections-empty",
    group: "Empty states",
    where: "ConnectionsEmpty, components/connections/ConnectionsSection.tsx:85, real component (OpenLinksSection.tsx:267, PublishSection.tsx:373, RequestAccessSection.tsx:291 and others)",
    node: (
      <ConnectionsEmpty icon={Share2} title="You are not sharing any agents">
        Choose an agent above and publish it. You get a link to send to the person you want to share it with.
      </ConnectionsEmpty>
    ),
  },
  { id: "site-project-scoped-empty", group: "Empty states", where: "ProjectScopedEmptyState, components/ProjectScopedEmptyState.tsx:32 (reads useProject, so copied around the real EmptyState)", node: <ProjectScopedEmptyMarkup /> },
  { id: "site-vault-no-references", group: "Empty states", where: "VaultDeleteReferences, components/settings/VaultSection.tsx:1107", node: <VaultNoReferencesMarkup /> },
  { id: "site-instructions-empty", group: "Empty states", where: "InstructionsEditor, components/InstructionsEditor.tsx:236", node: <InstructionsEmptyMarkup /> },
];
