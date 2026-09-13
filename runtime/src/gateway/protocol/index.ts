import AjvPkg, { type ErrorObject } from "ajv";
import type { SessionsPatchResult } from "../session-utils.types.js";
import {
  type AgentEvent,
  AgentEventSchema,
  type AgentIdentityParams,
  AgentIdentityParamsSchema,
  type AgentIdentityResult,
  AgentIdentityResultSchema,
  AgentParamsSchema,
  type SessionOverrides,
  SessionOverridesSchema,
  type AgentSummary,
  AgentSummarySchema,
  type AgentsFileEntry,
  AgentsFileEntrySchema,
  type AgentsCreateParams,
  AgentsCreateParamsSchema,
  type AgentsCreateResult,
  AgentsCreateResultSchema,
  type AgentsUpdateParams,
  AgentsUpdateParamsSchema,
  type AgentsUpdateResult,
  AgentsUpdateResultSchema,
  type AgentsDeleteParams,
  AgentsDeleteParamsSchema,
  type AgentsDeleteResult,
  AgentsDeleteResultSchema,
  type AgentsFilesGetParams,
  AgentsFilesGetParamsSchema,
  type AgentsFilesGetResult,
  AgentsFilesGetResultSchema,
  type AgentsFilesListParams,
  AgentsFilesListParamsSchema,
  type AgentsFilesListResult,
  AgentsFilesListResultSchema,
  type AgentsFilesSetParams,
  AgentsFilesSetParamsSchema,
  type AgentsFilesSetResult,
  AgentsFilesSetResultSchema,
  type AgentsListParams,
  AgentsListParamsSchema,
  type AgentsListResult,
  AgentsListResultSchema,
  type AgentWaitParams,
  AgentWaitParamsSchema,
  type ChannelsInboundGetParams,
  type ChannelsLogoutParams,
  ChannelsInboundGetParamsSchema,
  ChannelsLogoutParamsSchema,
  type ChannelPairListParams,
  ChannelPairListParamsSchema,
  type ChannelPairListResult,
  ChannelPairListResultSchema,
  type ChannelPairApproveParams,
  ChannelPairApproveParamsSchema,
  type ChannelPairApproveResult,
  ChannelPairApproveResultSchema,
  type ChannelsIngressCheckParams,
  ChannelsIngressCheckParamsSchema,
  type ChannelsIngressCheckResult,
  ChannelsIngressCheckResultSchema,
  type TalkConfigParams,
  TalkConfigParamsSchema,
  type TalkConfigResult,
  TalkConfigResultSchema,
  type TalkSpeakParams,
  TalkSpeakParamsSchema,
  type TalkSpeakResult,
  TalkSpeakResultSchema,
  type ChannelsStatusParams,
  ChannelsStatusParamsSchema,
  type ChannelsStatusResult,
  ChannelsStatusResultSchema,
  type ChatAbortParams,
  ChatAbortParamsSchema,
  ChatActivityParamsSchema,
  type ChatDeliveryStatusParams,
  ChatDeliveryStatusParamsSchema,
  type ChatDeliveryStatusResult,
  ChatDeliveryStatusResultSchema,
  type ChatEvent,
  ChatEventSchema,
  ChatHistoryParamsSchema,
  ChatHistoryPageParamsSchema,
  type ChatInjectParams,
  ChatInjectParamsSchema,
  ChatSendParamsSchema,
  type ConfigApplyParams,
  ConfigApplyParamsSchema,
  type ConfigGetParams,
  ConfigGetParamsSchema,
  type ConfigPatchParams,
  ConfigPatchParamsSchema,
  type ConfigSchemaLookupParams,
  ConfigSchemaLookupParamsSchema,
  type ConfigSchemaLookupResult,
  ConfigSchemaLookupResultSchema,
  type ConfigSchemaParams,
  ConfigSchemaParamsSchema,
  type ConfigSchemaResponse,
  ConfigSchemaResponseSchema,
  type ConfigSetParams,
  ConfigSetParamsSchema,
  type ConnectParams,
  ConnectParamsSchema,
  type CronAddParams,
  CronAddParamsSchema,
  type CronJob,
  CronJobSchema,
  type CronListParams,
  CronListParamsSchema,
  type CronRemoveParams,
  CronRemoveParamsSchema,
  type CronRunLogEntry,
  type CronRunParams,
  CronRunParamsSchema,
  type CronRunsParams,
  CronRunsParamsSchema,
  type CronStatusParams,
  CronStatusParamsSchema,
  type CronUpdateParams,
  CronUpdateParamsSchema,
  type DevicePairApproveParams,
  DevicePairApproveParamsSchema,
  type DevicePairListParams,
  DevicePairListParamsSchema,
  type DevicePairRemoveParams,
  DevicePairRemoveParamsSchema,
  type DevicePairForgetParams,
  DevicePairForgetParamsSchema,
  type DevicePairForgetStaleParams,
  DevicePairForgetStaleParamsSchema,
  type DevicePairRenameParams,
  DevicePairRenameParamsSchema,
  type DevicePairRejectParams,
  DevicePairRejectParamsSchema,
  type DeviceTokenRevokeParams,
  DeviceTokenRevokeParamsSchema,
  type DeviceTokenRotateParams,
  DeviceTokenRotateParamsSchema,
  type ExecApprovalsGetParams,
  ExecApprovalsGetParamsSchema,
  type ExecApprovalsNodeGetParams,
  ExecApprovalsNodeGetParamsSchema,
  type ExecApprovalsNodeSetParams,
  ExecApprovalsNodeSetParamsSchema,
  type ExecApprovalsSetParams,
  ExecApprovalsSetParamsSchema,
  type ExecApprovalsSnapshot,
  type ExecApprovalRequestParams,
  ExecApprovalRequestParamsSchema,
  type ExecApprovalResolveParams,
  ExecApprovalResolveParamsSchema,
  ErrorCodes,
  type ErrorShape,
  ErrorShapeSchema,
  type EventFrame,
  EventFrameSchema,
  errorShape,
  type GatewayFrame,
  GatewayFrameSchema,
  type HelloOk,
  HelloOkSchema,
  type LogsTailParams,
  LogsTailParamsSchema,
  type LogsTailResult,
  LogsTailResultSchema,
  type ModelsListParams,
  ModelsListParamsSchema,
  type RoutingActivateParams,
  RoutingActivateParamsSchema,
  type RoutingDeactivateParams,
  RoutingDeactivateParamsSchema,
  type RoutingFlagshipsParams,
  RoutingFlagshipsParamsSchema,
  type RoutingGetParams,
  RoutingGetParamsSchema,
  type RoutingModelSetIgnoredParams,
  RoutingModelSetIgnoredParamsSchema,
  type RoutingProvidersParams,
  RoutingProvidersParamsSchema,
  type RoutingSessionGetParams,
  RoutingSessionGetParamsSchema,
  type RoutingSessionSetParams,
  RoutingSessionSetParamsSchema,
  type RoutingSetParams,
  RoutingSetParamsSchema,
  type RoutingTestParams,
  RoutingTestParamsSchema,
  type ProvidersListParams,
  ProvidersListParamsSchema,
  type ProvidersGetParams,
  ProvidersGetParamsSchema,
  type ProvidersSetParams,
  ProvidersSetParamsSchema,
  type ProvidersDeleteParams,
  ProvidersDeleteParamsSchema,
  type ProvidersSetEnabledParams,
  ProvidersSetEnabledParamsSchema,
  type ProvidersSetOrderParams,
  ProvidersSetOrderParamsSchema,
  type ProvidersSetAccountOrderParams,
  ProvidersSetAccountOrderParamsSchema,
  type ProvidersSetAccountNameParams,
  ProvidersSetAccountNameParamsSchema,
  type ProvidersSetAccountDisabledParams,
  ProvidersSetAccountDisabledParamsSchema,
  type ProvidersClearAccountDisabledParams,
  ProvidersClearAccountDisabledParamsSchema,
  type ProvidersTestParams,
  ProvidersTestParamsSchema,
  type ProvidersDiscoverParams,
  ProvidersDiscoverParamsSchema,
  type ProvidersConnectParams,
  ProvidersConnectParamsSchema,
  type NodeDescribeParams,
  NodeDescribeParamsSchema,
  type NodeEventParams,
  NodeEventParamsSchema,
  type NodePendingDrainParams,
  NodePendingDrainParamsSchema,
  type NodePendingDrainResult,
  NodePendingDrainResultSchema,
  type NodePendingEnqueueParams,
  NodePendingEnqueueParamsSchema,
  type NodePendingEnqueueResult,
  NodePendingEnqueueResultSchema,
  type NodeInvokeParams,
  NodeInvokeParamsSchema,
  type NodeInvokeResultParams,
  NodeInvokeResultParamsSchema,
  type NodeListParams,
  NodeListParamsSchema,
  type NodePendingAckParams,
  NodePendingAckParamsSchema,
  type NodePairApproveParams,
  NodePairApproveParamsSchema,
  type NodePairListParams,
  NodePairListParamsSchema,
  type NodePairRejectParams,
  NodePairRejectParamsSchema,
  type NodePairRequestParams,
  NodePairRequestParamsSchema,
  type NodePairVerifyParams,
  NodePairVerifyParamsSchema,
  type NodeRenameParams,
  NodeRenameParamsSchema,
  type PollParams,
  PollParamsSchema,
  PROTOCOL_VERSION,
  type PushTestParams,
  PushTestParamsSchema,
  PushTestResultSchema,
  type PresenceEntry,
  PresenceEntrySchema,
  ProtocolSchemas,
  type RequestFrame,
  RequestFrameSchema,
  type ResponseFrame,
  ResponseFrameSchema,
  SendParamsSchema,
  type SecretsResolveParams,
  type SecretsResolveResult,
  SecretsResolveParamsSchema,
  SecretsResolveResultSchema,
  type QueuePauseParams,
  QueuePauseParamsSchema,
  type SessionsActiveParams,
  SessionsActiveParamsSchema,
  type SessionsAbortParams,
  SessionsAbortParamsSchema,
  type SessionsCompactParams,
  SessionsCompactParamsSchema,
  type SessionsCreateParams,
  SessionsCreateParamsSchema,
  type SessionsDeleteParams,
  SessionsDeleteParamsSchema,
  type SessionsListParams,
  SessionsListParamsSchema,
  type SessionsMessagesOpenParams,
  SessionsMessagesOpenParamsSchema,
  type SessionsMessagesSubscribeParams,
  SessionsMessagesSubscribeParamsSchema,
  type SessionsMessagesUnsubscribeParams,
  SessionsMessagesUnsubscribeParamsSchema,
  type SessionsCacheStatusParams,
  SessionsCacheStatusParamsSchema,
  type SessionsModelCopyListParams,
  SessionsModelCopyListParamsSchema,
  type SessionsModelCopyReadParams,
  SessionsModelCopyReadParamsSchema,
  type SessionsHarnessRequestsListParams,
  SessionsHarnessRequestsListParamsSchema,
  type SessionsHarnessRequestsReadParams,
  SessionsHarnessRequestsReadParamsSchema,
  type SessionGroupGetParams,
  SessionGroupGetParamsSchema,
  type SessionsPatchParams,
  SessionsPatchParamsSchema,
  type SessionsPreviewParams,
  SessionsPreviewParamsSchema,
  type SessionsReloadParams,
  SessionsReloadParamsSchema,
  type SessionsRepointParams,
  SessionsRepointParamsSchema,
  type SessionsResetParams,
  SessionsResetParamsSchema,
  type SessionsResolveParams,
  SessionsResolveParamsSchema,
  type SessionsSendParams,
  SessionsSendParamsSchema,
  type SessionsUsageParams,
  SessionsUsageParamsSchema,
  type ShutdownEvent,
  ShutdownEventSchema,
  type SkillsBinsParams,
  SkillsBinsParamsSchema,
  type SkillsBinsResult,
  type SkillsInstallParams,
  SkillsInstallParamsSchema,
  type SkillsStatusParams,
  SkillsStatusParamsSchema,
  type SkillsUpdateParams,
  SkillsUpdateParamsSchema,
  type ToolsCatalogParams,
  ToolsCatalogParamsSchema,
  type ToolsCatalogResult,
  type Snapshot,
  SnapshotSchema,
  type StateVersion,
  StateVersionSchema,
  type TalkModeParams,
  TalkModeParamsSchema,
  type TickEvent,
  TickEventSchema,
  type UpdateRunParams,
  UpdateRunParamsSchema,
  type WakeParams,
  WakeParamsSchema,
  type WebLoginStartParams,
  WebLoginStartParamsSchema,
  type WebLoginWaitParams,
  WebLoginWaitParamsSchema,
  type WizardCancelParams,
  WizardCancelParamsSchema,
  type WizardNextParams,
  WizardNextParamsSchema,
  type WizardNextResult,
  WizardNextResultSchema,
  type WizardStartParams,
  WizardStartParamsSchema,
  type WizardStartResult,
  WizardStartResultSchema,
  type WizardStatusParams,
  WizardStatusParamsSchema,
  type WizardStatusResult,
  WizardStatusResultSchema,
  type WizardStep,
  WizardStepSchema,
} from "./schema.js";

const ajv = new (AjvPkg as unknown as new (opts?: object) => import("ajv").default)({
  allErrors: true,
  strict: false,
  removeAdditional: false,
});

export const validateConnectParams = ajv.compile<ConnectParams>(ConnectParamsSchema);
export const validateRequestFrame = ajv.compile<RequestFrame>(RequestFrameSchema);
export const validateResponseFrame = ajv.compile<ResponseFrame>(ResponseFrameSchema);
export const validateEventFrame = ajv.compile<EventFrame>(EventFrameSchema);
export const validateSendParams = ajv.compile(SendParamsSchema);
export const validatePollParams = ajv.compile<PollParams>(PollParamsSchema);
export const validateAgentParams = ajv.compile(AgentParamsSchema);
export const validateSessionOverrides = ajv.compile<SessionOverrides>(SessionOverridesSchema);
export const validateAgentIdentityParams = ajv.compile<AgentIdentityParams>(AgentIdentityParamsSchema);
export const validateAgentWaitParams = ajv.compile<AgentWaitParams>(AgentWaitParamsSchema);
export const validateWakeParams = ajv.compile<WakeParams>(WakeParamsSchema);
export const validateAgentsListParams = ajv.compile<AgentsListParams>(AgentsListParamsSchema);
export const validateAgentsCreateParams = ajv.compile<AgentsCreateParams>(AgentsCreateParamsSchema);
export const validateAgentsUpdateParams = ajv.compile<AgentsUpdateParams>(AgentsUpdateParamsSchema);
export const validateAgentsDeleteParams = ajv.compile<AgentsDeleteParams>(AgentsDeleteParamsSchema);
export const validateAgentsFilesListParams = ajv.compile<AgentsFilesListParams>(AgentsFilesListParamsSchema);
export const validateAgentsFilesGetParams = ajv.compile<AgentsFilesGetParams>(AgentsFilesGetParamsSchema);
export const validateAgentsFilesSetParams = ajv.compile<AgentsFilesSetParams>(AgentsFilesSetParamsSchema);
export const validateNodePairRequestParams = ajv.compile<NodePairRequestParams>(NodePairRequestParamsSchema);
export const validateNodePairListParams = ajv.compile<NodePairListParams>(NodePairListParamsSchema);
export const validateNodePairApproveParams = ajv.compile<NodePairApproveParams>(NodePairApproveParamsSchema);
export const validateNodePairRejectParams = ajv.compile<NodePairRejectParams>(NodePairRejectParamsSchema);
export const validateNodePairVerifyParams = ajv.compile<NodePairVerifyParams>(NodePairVerifyParamsSchema);
export const validateNodeRenameParams = ajv.compile<NodeRenameParams>(NodeRenameParamsSchema);
export const validateNodeListParams = ajv.compile<NodeListParams>(NodeListParamsSchema);
export const validateNodePendingAckParams = ajv.compile<NodePendingAckParams>(NodePendingAckParamsSchema);
export const validateNodeDescribeParams = ajv.compile<NodeDescribeParams>(NodeDescribeParamsSchema);
export const validateNodeInvokeParams = ajv.compile<NodeInvokeParams>(NodeInvokeParamsSchema);
export const validateNodeInvokeResultParams = ajv.compile<NodeInvokeResultParams>(NodeInvokeResultParamsSchema);
export const validateNodeEventParams = ajv.compile<NodeEventParams>(NodeEventParamsSchema);
export const validateNodePendingDrainParams = ajv.compile<NodePendingDrainParams>(NodePendingDrainParamsSchema);
export const validateNodePendingEnqueueParams = ajv.compile<NodePendingEnqueueParams>(NodePendingEnqueueParamsSchema);
export const validatePushTestParams = ajv.compile<PushTestParams>(PushTestParamsSchema);
export const validateSecretsResolveParams = ajv.compile<SecretsResolveParams>(SecretsResolveParamsSchema);
export const validateSecretsResolveResult = ajv.compile<SecretsResolveResult>(SecretsResolveResultSchema);
export const validateSessionsActiveParams = ajv.compile<SessionsActiveParams>(SessionsActiveParamsSchema);
export const validateQueuePauseParams = ajv.compile<QueuePauseParams>(QueuePauseParamsSchema);
export const validateSessionsListParams = ajv.compile<SessionsListParams>(SessionsListParamsSchema);
export const validateSessionsPreviewParams = ajv.compile<SessionsPreviewParams>(SessionsPreviewParamsSchema);
export const validateSessionsResolveParams = ajv.compile<SessionsResolveParams>(SessionsResolveParamsSchema);
export const validateSessionsCreateParams = ajv.compile<SessionsCreateParams>(SessionsCreateParamsSchema);
export const validateSessionsSendParams = ajv.compile<SessionsSendParams>(SessionsSendParamsSchema);
export const validateSessionsMessagesOpenParams = ajv.compile<SessionsMessagesOpenParams>(
  SessionsMessagesOpenParamsSchema,
);
export const validateSessionsMessagesSubscribeParams = ajv.compile<SessionsMessagesSubscribeParams>(
  SessionsMessagesSubscribeParamsSchema,
);
export const validateSessionsMessagesUnsubscribeParams = ajv.compile<SessionsMessagesUnsubscribeParams>(
  SessionsMessagesUnsubscribeParamsSchema,
);
export const validateSessionsAbortParams = ajv.compile<SessionsAbortParams>(SessionsAbortParamsSchema);
export const validateSessionsCacheStatusParams = ajv.compile<SessionsCacheStatusParams>(
  SessionsCacheStatusParamsSchema,
);
export const validateSessionsModelCopyListParams = ajv.compile<SessionsModelCopyListParams>(
  SessionsModelCopyListParamsSchema,
);
export const validateSessionsModelCopyReadParams = ajv.compile<SessionsModelCopyReadParams>(
  SessionsModelCopyReadParamsSchema,
);
export const validateSessionsHarnessRequestsListParams = ajv.compile<SessionsHarnessRequestsListParams>(
  SessionsHarnessRequestsListParamsSchema,
);
export const validateSessionsHarnessRequestsReadParams = ajv.compile<SessionsHarnessRequestsReadParams>(
  SessionsHarnessRequestsReadParamsSchema,
);
export const validateSessionGroupGetParams = ajv.compile<SessionGroupGetParams>(SessionGroupGetParamsSchema);
export const validateSessionsPatchParams = ajv.compile<SessionsPatchParams>(SessionsPatchParamsSchema);
export const validateSessionsReloadParams = ajv.compile<SessionsReloadParams>(SessionsReloadParamsSchema);
export const validateSessionsRepointParams = ajv.compile<SessionsRepointParams>(SessionsRepointParamsSchema);
export const validateSessionsResetParams = ajv.compile<SessionsResetParams>(SessionsResetParamsSchema);
export const validateSessionsDeleteParams = ajv.compile<SessionsDeleteParams>(SessionsDeleteParamsSchema);
export const validateSessionsCompactParams = ajv.compile<SessionsCompactParams>(SessionsCompactParamsSchema);
export const validateSessionsUsageParams = ajv.compile<SessionsUsageParams>(SessionsUsageParamsSchema);
export const validateConfigGetParams = ajv.compile<ConfigGetParams>(ConfigGetParamsSchema);
export const validateConfigSetParams = ajv.compile<ConfigSetParams>(ConfigSetParamsSchema);
export const validateConfigApplyParams = ajv.compile<ConfigApplyParams>(ConfigApplyParamsSchema);
export const validateConfigPatchParams = ajv.compile<ConfigPatchParams>(ConfigPatchParamsSchema);
export const validateConfigSchemaParams = ajv.compile<ConfigSchemaParams>(ConfigSchemaParamsSchema);
export const validateConfigSchemaLookupParams = ajv.compile<ConfigSchemaLookupParams>(ConfigSchemaLookupParamsSchema);
export const validateConfigSchemaLookupResult = ajv.compile<ConfigSchemaLookupResult>(ConfigSchemaLookupResultSchema);
export const validateWizardStartParams = ajv.compile<WizardStartParams>(WizardStartParamsSchema);
export const validateWizardNextParams = ajv.compile<WizardNextParams>(WizardNextParamsSchema);
export const validateWizardCancelParams = ajv.compile<WizardCancelParams>(WizardCancelParamsSchema);
export const validateWizardStatusParams = ajv.compile<WizardStatusParams>(WizardStatusParamsSchema);
export const validateTalkModeParams = ajv.compile<TalkModeParams>(TalkModeParamsSchema);
export const validateTalkConfigParams = ajv.compile<TalkConfigParams>(TalkConfigParamsSchema);
export const validateTalkConfigResult = ajv.compile<TalkConfigResult>(TalkConfigResultSchema);
export const validateTalkSpeakParams = ajv.compile<TalkSpeakParams>(TalkSpeakParamsSchema);
export const validateTalkSpeakResult = ajv.compile<TalkSpeakResult>(TalkSpeakResultSchema);
export const validateChannelsStatusParams = ajv.compile<ChannelsStatusParams>(ChannelsStatusParamsSchema);
export const validateChannelsIngressCheckParams = ajv.compile<ChannelsIngressCheckParams>(
  ChannelsIngressCheckParamsSchema,
);
export const validateChannelsLogoutParams = ajv.compile<ChannelsLogoutParams>(ChannelsLogoutParamsSchema);
export const validateChannelsInboundGetParams = ajv.compile<ChannelsInboundGetParams>(ChannelsInboundGetParamsSchema);
export const validateChannelPairListParams = ajv.compile<ChannelPairListParams>(ChannelPairListParamsSchema);
export const validateChannelPairApproveParams = ajv.compile<ChannelPairApproveParams>(ChannelPairApproveParamsSchema);
export const validateModelsListParams = ajv.compile<ModelsListParams>(ModelsListParamsSchema);
export const validateRoutingGetParams = ajv.compile<RoutingGetParams>(RoutingGetParamsSchema);
export const validateRoutingSetParams = ajv.compile<RoutingSetParams>(RoutingSetParamsSchema);
export const validateRoutingModelSetIgnoredParams = ajv.compile<RoutingModelSetIgnoredParams>(
  RoutingModelSetIgnoredParamsSchema,
);
export const validateRoutingTestParams = ajv.compile<RoutingTestParams>(RoutingTestParamsSchema);
export const validateRoutingProvidersParams = ajv.compile<RoutingProvidersParams>(RoutingProvidersParamsSchema);
export const validateRoutingFlagshipsParams = ajv.compile<RoutingFlagshipsParams>(RoutingFlagshipsParamsSchema);
export const validateRoutingSessionGetParams = ajv.compile<RoutingSessionGetParams>(RoutingSessionGetParamsSchema);
export const validateRoutingSessionSetParams = ajv.compile<RoutingSessionSetParams>(RoutingSessionSetParamsSchema);
export const validateRoutingActivateParams = ajv.compile<RoutingActivateParams>(RoutingActivateParamsSchema);
export const validateRoutingDeactivateParams = ajv.compile<RoutingDeactivateParams>(RoutingDeactivateParamsSchema);
export const validateProvidersListParams = ajv.compile<ProvidersListParams>(ProvidersListParamsSchema);
export const validateProvidersGetParams = ajv.compile<ProvidersGetParams>(ProvidersGetParamsSchema);
export const validateProvidersSetParams = ajv.compile<ProvidersSetParams>(ProvidersSetParamsSchema);
export const validateProvidersDeleteParams = ajv.compile<ProvidersDeleteParams>(ProvidersDeleteParamsSchema);
export const validateProvidersSetEnabledParams = ajv.compile<ProvidersSetEnabledParams>(
  ProvidersSetEnabledParamsSchema,
);
export const validateProvidersSetOrderParams = ajv.compile<ProvidersSetOrderParams>(ProvidersSetOrderParamsSchema);
export const validateProvidersSetAccountOrderParams = ajv.compile<ProvidersSetAccountOrderParams>(
  ProvidersSetAccountOrderParamsSchema,
);
export const validateProvidersSetAccountNameParams = ajv.compile<ProvidersSetAccountNameParams>(
  ProvidersSetAccountNameParamsSchema,
);
export const validateProvidersSetAccountDisabledParams = ajv.compile<ProvidersSetAccountDisabledParams>(
  ProvidersSetAccountDisabledParamsSchema,
);
export const validateProvidersClearAccountDisabledParams = ajv.compile<ProvidersClearAccountDisabledParams>(
  ProvidersClearAccountDisabledParamsSchema,
);
export const validateProvidersTestParams = ajv.compile<ProvidersTestParams>(ProvidersTestParamsSchema);
export const validateProvidersDiscoverParams = ajv.compile<ProvidersDiscoverParams>(ProvidersDiscoverParamsSchema);
export const validateProvidersConnectParams = ajv.compile<ProvidersConnectParams>(ProvidersConnectParamsSchema);
export const validateSkillsStatusParams = ajv.compile<SkillsStatusParams>(SkillsStatusParamsSchema);
export const validateToolsCatalogParams = ajv.compile<ToolsCatalogParams>(ToolsCatalogParamsSchema);
export const validateSkillsBinsParams = ajv.compile<SkillsBinsParams>(SkillsBinsParamsSchema);
export const validateSkillsInstallParams = ajv.compile<SkillsInstallParams>(SkillsInstallParamsSchema);
export const validateSkillsUpdateParams = ajv.compile<SkillsUpdateParams>(SkillsUpdateParamsSchema);
export const validateCronListParams = ajv.compile<CronListParams>(CronListParamsSchema);
export const validateCronStatusParams = ajv.compile<CronStatusParams>(CronStatusParamsSchema);
export const validateCronAddParams = ajv.compile<CronAddParams>(CronAddParamsSchema);
export const validateCronUpdateParams = ajv.compile<CronUpdateParams>(CronUpdateParamsSchema);
export const validateCronRemoveParams = ajv.compile<CronRemoveParams>(CronRemoveParamsSchema);
export const validateCronRunParams = ajv.compile<CronRunParams>(CronRunParamsSchema);
export const validateCronRunsParams = ajv.compile<CronRunsParams>(CronRunsParamsSchema);
export const validateDevicePairListParams = ajv.compile<DevicePairListParams>(DevicePairListParamsSchema);
export const validateDevicePairApproveParams = ajv.compile<DevicePairApproveParams>(DevicePairApproveParamsSchema);
export const validateDevicePairRejectParams = ajv.compile<DevicePairRejectParams>(DevicePairRejectParamsSchema);
export const validateDevicePairRemoveParams = ajv.compile<DevicePairRemoveParams>(DevicePairRemoveParamsSchema);
export const validateDevicePairForgetParams = ajv.compile<DevicePairForgetParams>(DevicePairForgetParamsSchema);
export const validateDevicePairForgetStaleParams = ajv.compile<DevicePairForgetStaleParams>(
  DevicePairForgetStaleParamsSchema,
);
export const validateDevicePairRenameParams = ajv.compile<DevicePairRenameParams>(DevicePairRenameParamsSchema);
export const validateDeviceTokenRotateParams = ajv.compile<DeviceTokenRotateParams>(DeviceTokenRotateParamsSchema);
export const validateDeviceTokenRevokeParams = ajv.compile<DeviceTokenRevokeParams>(DeviceTokenRevokeParamsSchema);
export const validateExecApprovalsGetParams = ajv.compile<ExecApprovalsGetParams>(ExecApprovalsGetParamsSchema);
export const validateExecApprovalsSetParams = ajv.compile<ExecApprovalsSetParams>(ExecApprovalsSetParamsSchema);
export const validateExecApprovalRequestParams = ajv.compile<ExecApprovalRequestParams>(
  ExecApprovalRequestParamsSchema,
);
export const validateExecApprovalResolveParams = ajv.compile<ExecApprovalResolveParams>(
  ExecApprovalResolveParamsSchema,
);
export const validateExecApprovalsNodeGetParams = ajv.compile<ExecApprovalsNodeGetParams>(
  ExecApprovalsNodeGetParamsSchema,
);
export const validateExecApprovalsNodeSetParams = ajv.compile<ExecApprovalsNodeSetParams>(
  ExecApprovalsNodeSetParamsSchema,
);
export const validateLogsTailParams = ajv.compile<LogsTailParams>(LogsTailParamsSchema);
export const validateChatActivityParams = ajv.compile(ChatActivityParamsSchema);
export const validateChatDeliveryStatusParams = ajv.compile<ChatDeliveryStatusParams>(ChatDeliveryStatusParamsSchema);
export const validateChatDeliveryStatusResult = ajv.compile<ChatDeliveryStatusResult>(ChatDeliveryStatusResultSchema);
export const validateChatHistoryParams = ajv.compile(ChatHistoryParamsSchema);
export const validateChatHistoryPageParams = ajv.compile(ChatHistoryPageParamsSchema);
export const validateChatSendParams = ajv.compile(ChatSendParamsSchema);
export const validateChatAbortParams = ajv.compile<ChatAbortParams>(ChatAbortParamsSchema);
export const validateChatInjectParams = ajv.compile<ChatInjectParams>(ChatInjectParamsSchema);
export const validateChatEvent = ajv.compile(ChatEventSchema);
export const validateUpdateRunParams = ajv.compile<UpdateRunParams>(UpdateRunParamsSchema);
export const validateWebLoginStartParams = ajv.compile<WebLoginStartParams>(WebLoginStartParamsSchema);
export const validateWebLoginWaitParams = ajv.compile<WebLoginWaitParams>(WebLoginWaitParamsSchema);

export function formatValidationErrors(errors: ErrorObject[] | null | undefined) {
  if (!errors?.length) {
    return "unknown validation error";
  }

  const parts: string[] = [];

  for (const err of errors) {
    const keyword = typeof err?.keyword === "string" ? err.keyword : "";
    const instancePath = typeof err?.instancePath === "string" ? err.instancePath : "";

    if (keyword === "additionalProperties") {
      const params = err?.params as { additionalProperty?: unknown } | undefined;
      const additionalProperty = params?.additionalProperty;
      if (typeof additionalProperty === "string" && additionalProperty.trim()) {
        const where = instancePath ? `at ${instancePath}` : "at root";
        parts.push(`${where}: unexpected property '${additionalProperty}'`);
        continue;
      }
    }

    const message = typeof err?.message === "string" && err.message.trim() ? err.message : "validation error";
    const where = instancePath ? `at ${instancePath}: ` : "";
    parts.push(`${where}${message}`);
  }

  // De-dupe while preserving order.
  const unique = Array.from(new Set(parts.filter((part) => part.trim())));
  if (!unique.length) {
    const fallback = ajv.errorsText(errors, { separator: "; " });
    return fallback || "unknown validation error";
  }
  return unique.join("; ");
}

export {
  ConnectParamsSchema,
  HelloOkSchema,
  RequestFrameSchema,
  ResponseFrameSchema,
  EventFrameSchema,
  GatewayFrameSchema,
  PresenceEntrySchema,
  SnapshotSchema,
  ErrorShapeSchema,
  StateVersionSchema,
  AgentEventSchema,
  ChatEventSchema,
  SendParamsSchema,
  PollParamsSchema,
  AgentParamsSchema,
  SessionOverridesSchema,
  AgentIdentityParamsSchema,
  AgentIdentityResultSchema,
  WakeParamsSchema,
  PushTestParamsSchema,
  PushTestResultSchema,
  NodePairRequestParamsSchema,
  NodePairListParamsSchema,
  NodePairApproveParamsSchema,
  NodePairRejectParamsSchema,
  NodePairVerifyParamsSchema,
  NodeListParamsSchema,
  NodePendingAckParamsSchema,
  NodeInvokeParamsSchema,
  NodePendingDrainParamsSchema,
  NodePendingDrainResultSchema,
  NodePendingEnqueueParamsSchema,
  NodePendingEnqueueResultSchema,
  QueuePauseParamsSchema,
  SessionsActiveParamsSchema,
  SessionsListParamsSchema,
  SessionsPreviewParamsSchema,
  SessionsResolveParamsSchema,
  SessionsCreateParamsSchema,
  SessionsSendParamsSchema,
  SessionsAbortParamsSchema,
  SessionsCacheStatusParamsSchema,
  SessionsModelCopyListParamsSchema,
  SessionsModelCopyReadParamsSchema,
  SessionsHarnessRequestsListParamsSchema,
  SessionsHarnessRequestsReadParamsSchema,
  SessionGroupGetParamsSchema,
  SessionsPatchParamsSchema,
  SessionsReloadParamsSchema,
  SessionsRepointParamsSchema,
  SessionsResetParamsSchema,
  SessionsDeleteParamsSchema,
  SessionsCompactParamsSchema,
  SessionsUsageParamsSchema,
  ConfigGetParamsSchema,
  ConfigSetParamsSchema,
  ConfigApplyParamsSchema,
  ConfigPatchParamsSchema,
  ConfigSchemaParamsSchema,
  ConfigSchemaLookupParamsSchema,
  ConfigSchemaResponseSchema,
  ConfigSchemaLookupResultSchema,
  WizardStartParamsSchema,
  WizardNextParamsSchema,
  WizardCancelParamsSchema,
  WizardStatusParamsSchema,
  WizardStepSchema,
  WizardNextResultSchema,
  WizardStartResultSchema,
  WizardStatusResultSchema,
  TalkConfigParamsSchema,
  TalkConfigResultSchema,
  TalkSpeakParamsSchema,
  TalkSpeakResultSchema,
  ChannelsStatusParamsSchema,
  ChannelsStatusResultSchema,
  ChannelsIngressCheckParamsSchema,
  ChannelsIngressCheckResultSchema,
  ChannelsInboundGetParamsSchema,
  ChannelsLogoutParamsSchema,
  ChannelPairListParamsSchema,
  ChannelPairListResultSchema,
  ChannelPairApproveParamsSchema,
  ChannelPairApproveResultSchema,
  WebLoginStartParamsSchema,
  WebLoginWaitParamsSchema,
  AgentSummarySchema,
  AgentsFileEntrySchema,
  AgentsCreateParamsSchema,
  AgentsCreateResultSchema,
  AgentsUpdateParamsSchema,
  AgentsUpdateResultSchema,
  AgentsDeleteParamsSchema,
  AgentsDeleteResultSchema,
  AgentsFilesListParamsSchema,
  AgentsFilesListResultSchema,
  AgentsFilesGetParamsSchema,
  AgentsFilesGetResultSchema,
  AgentsFilesSetParamsSchema,
  AgentsFilesSetResultSchema,
  AgentsListParamsSchema,
  AgentsListResultSchema,
  ModelsListParamsSchema,
  SkillsStatusParamsSchema,
  ToolsCatalogParamsSchema,
  SkillsInstallParamsSchema,
  SkillsUpdateParamsSchema,
  CronJobSchema,
  CronListParamsSchema,
  CronStatusParamsSchema,
  CronAddParamsSchema,
  CronUpdateParamsSchema,
  CronRemoveParamsSchema,
  CronRunParamsSchema,
  CronRunsParamsSchema,
  LogsTailParamsSchema,
  LogsTailResultSchema,
  ChatActivityParamsSchema,
  ChatDeliveryStatusParamsSchema,
  ChatDeliveryStatusResultSchema,
  ChatHistoryParamsSchema,
  ChatHistoryPageParamsSchema,
  ChatSendParamsSchema,
  ChatInjectParamsSchema,
  UpdateRunParamsSchema,
  TickEventSchema,
  ShutdownEventSchema,
  ProtocolSchemas,
  PROTOCOL_VERSION,
  ErrorCodes,
  errorShape,
};

export type {
  GatewayFrame,
  ConnectParams,
  HelloOk,
  RequestFrame,
  ResponseFrame,
  EventFrame,
  PresenceEntry,
  Snapshot,
  ErrorShape,
  StateVersion,
  AgentEvent,
  AgentIdentityParams,
  AgentIdentityResult,
  AgentWaitParams,
  ChatDeliveryStatusParams,
  ChatDeliveryStatusResult,
  ChatEvent,
  TickEvent,
  ShutdownEvent,
  WakeParams,
  NodePairRequestParams,
  NodePairListParams,
  NodePairApproveParams,
  DevicePairListParams,
  DevicePairApproveParams,
  DevicePairRejectParams,
  DevicePairForgetParams,
  DevicePairForgetStaleParams,
  DevicePairRenameParams,
  ConfigGetParams,
  ConfigSetParams,
  ConfigApplyParams,
  ConfigPatchParams,
  ConfigSchemaParams,
  ConfigSchemaResponse,
  WizardStartParams,
  WizardNextParams,
  WizardCancelParams,
  WizardStatusParams,
  WizardStep,
  WizardNextResult,
  WizardStartResult,
  WizardStatusResult,
  TalkConfigParams,
  TalkConfigResult,
  TalkSpeakParams,
  TalkSpeakResult,
  TalkModeParams,
  ChannelsStatusParams,
  ChannelsStatusResult,
  ChannelsIngressCheckParams,
  ChannelsIngressCheckResult,
  ChannelsInboundGetParams,
  ChannelsLogoutParams,
  ChannelPairListParams,
  ChannelPairListResult,
  ChannelPairApproveParams,
  ChannelPairApproveResult,
  WebLoginStartParams,
  WebLoginWaitParams,
  AgentSummary,
  AgentsFileEntry,
  AgentsCreateParams,
  AgentsCreateResult,
  AgentsUpdateParams,
  AgentsUpdateResult,
  AgentsDeleteParams,
  AgentsDeleteResult,
  AgentsFilesListParams,
  AgentsFilesListResult,
  AgentsFilesGetParams,
  AgentsFilesGetResult,
  AgentsFilesSetParams,
  AgentsFilesSetResult,
  AgentsListParams,
  AgentsListResult,
  SkillsStatusParams,
  ToolsCatalogParams,
  ToolsCatalogResult,
  SkillsBinsParams,
  SkillsBinsResult,
  SkillsInstallParams,
  SkillsUpdateParams,
  NodePairRejectParams,
  NodePairVerifyParams,
  NodeListParams,
  NodeInvokeParams,
  NodeInvokeResultParams,
  NodeEventParams,
  NodePendingDrainParams,
  NodePendingDrainResult,
  NodePendingEnqueueParams,
  NodePendingEnqueueResult,
  QueuePauseParams,
  SessionsActiveParams,
  SessionsListParams,
  SessionsPreviewParams,
  SessionsResolveParams,
  SessionsCacheStatusParams,
  SessionsModelCopyListParams,
  SessionsModelCopyReadParams,
  SessionsHarnessRequestsListParams,
  SessionsHarnessRequestsReadParams,
  SessionGroupGetParams,
  SessionsPatchParams,
  SessionsPatchResult,
  SessionsReloadParams,
  SessionsRepointParams,
  SessionsResetParams,
  SessionsDeleteParams,
  SessionsCompactParams,
  SessionsUsageParams,
  CronJob,
  CronListParams,
  CronStatusParams,
  CronAddParams,
  CronUpdateParams,
  CronRemoveParams,
  CronRunParams,
  CronRunsParams,
  CronRunLogEntry,
  ExecApprovalsGetParams,
  ExecApprovalsSetParams,
  ExecApprovalsSnapshot,
  LogsTailParams,
  LogsTailResult,
  PollParams,
  UpdateRunParams,
  ChatInjectParams,
};
