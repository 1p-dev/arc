import AjvPkg, { type AnySchema, type ErrorObject, type ValidateFunction } from "ajv";
import type { SessionsPatchResult } from "../session-utils.types.js";
import {
  type AgentEvent,
  AgentEventSchema,
  type AgentIdentityParams,
  AgentIdentityParamsSchema,
  type AgentIdentityResult,
  AgentIdentityResultSchema,
  type AuthRenewParams,
  AuthRenewParamsSchema,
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
  type ChatQueueClearParams,
  ChatQueueClearParamsSchema,
  type ChatQueueEditParams,
  ChatQueueEditParamsSchema,
  type ChatQueueEnqueueParams,
  ChatQueueEnqueueParamsSchema,
  type ChatQueueHeldParams,
  ChatQueueHeldParamsSchema,
  type ChatQueueListParams,
  ChatQueueListParamsSchema,
  type ChatQueuePauseParams,
  ChatQueuePauseParamsSchema,
  type ChatQueueRemoveParams,
  ChatQueueRemoveParamsSchema,
  type ChatQueueReorderParams,
  ChatQueueReorderParamsSchema,
  type ChatQueueResumeParams,
  ChatQueueResumeParamsSchema,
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
  type RoutingEligibleHarnessesParams,
  RoutingEligibleHarnessesParamsSchema,
  type RoutingFlagshipsParams,
  RoutingFlagshipsParamsSchema,
  type RoutingGetParams,
  RoutingGetParamsSchema,
  type RoutingModelSetIgnoredParams,
  RoutingModelSetIgnoredParamsSchema,
  type RoutingKindResetParams,
  RoutingKindResetParamsSchema,
  type RoutingKindSetParams,
  RoutingKindSetParamsSchema,
  type RoutingKindOrderSetParams,
  RoutingKindOrderSetParamsSchema,
  type RoutingModelSetSwitchParams,
  RoutingModelSetSwitchParamsSchema,
  type RoutingAgentsMayAskSetParams,
  RoutingAgentsMayAskSetParamsSchema,
  type RoutingModelSetNotRoutableParams,
  RoutingModelSetNotRoutableParamsSchema,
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
  type ProvidersSetAccountOrderParams,
  ProvidersSetAccountOrderParamsSchema,
  type ProvidersSetAccountNameParams,
  ProvidersSetAccountNameParamsSchema,
  type ProvidersSetAccountDisabledParams,
  ProvidersSetAccountDisabledParamsSchema,
  type ProvidersClearAccountDisabledParams,
  ProvidersClearAccountDisabledParamsSchema,
  type ProvidersSetAccountPlaceParams,
  ProvidersSetAccountPlaceParamsSchema,
  type ProvidersUsedForParams,
  ProvidersUsedForParamsSchema,
  type ProvidersConfirmPlacesParams,
  ProvidersConfirmPlacesParamsSchema,
  type ProvidersSetAgentUseParams,
  ProvidersSetAgentUseParamsSchema,
  type ProvidersSetAccountUseParams,
  ProvidersSetAccountUseParamsSchema,
  type ProvidersPauseInRouterParams,
  ProvidersPauseInRouterParamsSchema,
  type ProvidersUseLimitResetParams,
  ProvidersUseLimitResetParamsSchema,
  type ProvidersRetargetParams,
  ProvidersRetargetParamsSchema,
  type ProvidersSetBillingParams,
  ProvidersSetBillingParamsSchema,
  type ProvidersSetModelBillingParams,
  ProvidersSetModelBillingParamsSchema,
  type ProvidersRedeemPlaceGrantParams,
  ProvidersRedeemPlaceGrantParamsSchema,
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
  type PushDeclineCallParams,
  PushDeclineCallParamsSchema,
  type PushRegisterParams,
  PushRegisterParamsSchema,
  type PushSelfTestParams,
  PushSelfTestParamsSchema,
  type PushTestParams,
  PushTestParamsSchema,
  PushTestResultSchema,
  type PushUnregisterParams,
  PushUnregisterParamsSchema,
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

/**
 * A validator that compiles its schema on its first call. Compiling all of the
 * validators below when this module loads cost about 0.3 s of the gateway's
 * module load on a dev box (2026-09-28, about four times that on a contended
 * tenant), before the gateway could listen, and most methods are never called
 * in a given run. Callers read two members besides calling it: `schema`, set
 * from the start, and `errors`, mirrored from the compiled validator after
 * every call. `protocol/lazy-validators.test.ts` compiles every one of them.
 */
function compileLazily<T = unknown>(schema: AnySchema): ValidateFunction<T> {
  let compiled: ValidateFunction<T> | undefined;
  const validate = function (this: unknown, data: unknown, dataCxt?: Parameters<ValidateFunction<T>>[1]) {
    compiled ??= ajv.compile<T>(schema);
    const valid = compiled.call(this, data, dataCxt);
    validate.errors = compiled.errors;
    return valid;
  } as ValidateFunction<T>;
  validate.schema = schema;
  validate.errors = null;
  return validate;
}

export const validateConnectParams = compileLazily<ConnectParams>(ConnectParamsSchema);
export const validateRequestFrame = compileLazily<RequestFrame>(RequestFrameSchema);
export const validateResponseFrame = compileLazily<ResponseFrame>(ResponseFrameSchema);
export const validateEventFrame = compileLazily<EventFrame>(EventFrameSchema);
export const validateSendParams = compileLazily(SendParamsSchema);
export const validatePollParams = compileLazily<PollParams>(PollParamsSchema);
export const validateAgentParams = compileLazily(AgentParamsSchema);
export const validateSessionOverrides = compileLazily<SessionOverrides>(SessionOverridesSchema);
export const validateAgentIdentityParams = compileLazily<AgentIdentityParams>(AgentIdentityParamsSchema);
export const validateAgentWaitParams = compileLazily<AgentWaitParams>(AgentWaitParamsSchema);
export const validateWakeParams = compileLazily<WakeParams>(WakeParamsSchema);
export const validateAgentsListParams = compileLazily<AgentsListParams>(AgentsListParamsSchema);
export const validateAgentsCreateParams = compileLazily<AgentsCreateParams>(AgentsCreateParamsSchema);
export const validateAgentsUpdateParams = compileLazily<AgentsUpdateParams>(AgentsUpdateParamsSchema);
export const validateAgentsDeleteParams = compileLazily<AgentsDeleteParams>(AgentsDeleteParamsSchema);
export const validateAgentsFilesListParams = compileLazily<AgentsFilesListParams>(AgentsFilesListParamsSchema);
export const validateAgentsFilesGetParams = compileLazily<AgentsFilesGetParams>(AgentsFilesGetParamsSchema);
export const validateAgentsFilesSetParams = compileLazily<AgentsFilesSetParams>(AgentsFilesSetParamsSchema);
export const validateNodePairRequestParams = compileLazily<NodePairRequestParams>(NodePairRequestParamsSchema);
export const validateNodePairListParams = compileLazily<NodePairListParams>(NodePairListParamsSchema);
export const validateNodePairApproveParams = compileLazily<NodePairApproveParams>(NodePairApproveParamsSchema);
export const validateNodePairRejectParams = compileLazily<NodePairRejectParams>(NodePairRejectParamsSchema);
export const validateNodePairVerifyParams = compileLazily<NodePairVerifyParams>(NodePairVerifyParamsSchema);
export const validateNodeRenameParams = compileLazily<NodeRenameParams>(NodeRenameParamsSchema);
export const validateNodeListParams = compileLazily<NodeListParams>(NodeListParamsSchema);
export const validateNodePendingAckParams = compileLazily<NodePendingAckParams>(NodePendingAckParamsSchema);
export const validateNodeDescribeParams = compileLazily<NodeDescribeParams>(NodeDescribeParamsSchema);
export const validateNodeInvokeParams = compileLazily<NodeInvokeParams>(NodeInvokeParamsSchema);
export const validateNodeInvokeResultParams = compileLazily<NodeInvokeResultParams>(NodeInvokeResultParamsSchema);
export const validateNodeEventParams = compileLazily<NodeEventParams>(NodeEventParamsSchema);
export const validateNodePendingDrainParams = compileLazily<NodePendingDrainParams>(NodePendingDrainParamsSchema);
export const validateNodePendingEnqueueParams = compileLazily<NodePendingEnqueueParams>(NodePendingEnqueueParamsSchema);
export const validatePushTestParams = compileLazily<PushTestParams>(PushTestParamsSchema);
export const validatePushRegisterParams = compileLazily<PushRegisterParams>(PushRegisterParamsSchema);
export const validateAuthRenewParams = compileLazily<AuthRenewParams>(AuthRenewParamsSchema);
export const validatePushUnregisterParams = compileLazily<PushUnregisterParams>(PushUnregisterParamsSchema);
export const validatePushSelfTestParams = compileLazily<PushSelfTestParams>(PushSelfTestParamsSchema);
export const validatePushDeclineCallParams = compileLazily<PushDeclineCallParams>(PushDeclineCallParamsSchema);
export const validateSecretsResolveParams = compileLazily<SecretsResolveParams>(SecretsResolveParamsSchema);
export const validateSecretsResolveResult = compileLazily<SecretsResolveResult>(SecretsResolveResultSchema);
export const validateSessionsActiveParams = compileLazily<SessionsActiveParams>(SessionsActiveParamsSchema);
export const validateQueuePauseParams = compileLazily<QueuePauseParams>(QueuePauseParamsSchema);
export const validateSessionsListParams = compileLazily<SessionsListParams>(SessionsListParamsSchema);
export const validateSessionsPreviewParams = compileLazily<SessionsPreviewParams>(SessionsPreviewParamsSchema);
export const validateSessionsResolveParams = compileLazily<SessionsResolveParams>(SessionsResolveParamsSchema);
export const validateSessionsCreateParams = compileLazily<SessionsCreateParams>(SessionsCreateParamsSchema);
export const validateSessionsSendParams = compileLazily<SessionsSendParams>(SessionsSendParamsSchema);
export const validateSessionsMessagesOpenParams = compileLazily<SessionsMessagesOpenParams>(
  SessionsMessagesOpenParamsSchema,
);
export const validateSessionsMessagesSubscribeParams = compileLazily<SessionsMessagesSubscribeParams>(
  SessionsMessagesSubscribeParamsSchema,
);
export const validateSessionsMessagesUnsubscribeParams = compileLazily<SessionsMessagesUnsubscribeParams>(
  SessionsMessagesUnsubscribeParamsSchema,
);
export const validateSessionsAbortParams = compileLazily<SessionsAbortParams>(SessionsAbortParamsSchema);
export const validateSessionsCacheStatusParams = compileLazily<SessionsCacheStatusParams>(
  SessionsCacheStatusParamsSchema,
);
export const validateSessionsModelCopyListParams = compileLazily<SessionsModelCopyListParams>(
  SessionsModelCopyListParamsSchema,
);
export const validateSessionsModelCopyReadParams = compileLazily<SessionsModelCopyReadParams>(
  SessionsModelCopyReadParamsSchema,
);
export const validateSessionsHarnessRequestsListParams = compileLazily<SessionsHarnessRequestsListParams>(
  SessionsHarnessRequestsListParamsSchema,
);
export const validateSessionsHarnessRequestsReadParams = compileLazily<SessionsHarnessRequestsReadParams>(
  SessionsHarnessRequestsReadParamsSchema,
);
export const validateSessionGroupGetParams = compileLazily<SessionGroupGetParams>(SessionGroupGetParamsSchema);
export const validateSessionsPatchParams = compileLazily<SessionsPatchParams>(SessionsPatchParamsSchema);
export const validateSessionsReloadParams = compileLazily<SessionsReloadParams>(SessionsReloadParamsSchema);
export const validateSessionsRepointParams = compileLazily<SessionsRepointParams>(SessionsRepointParamsSchema);
export const validateSessionsResetParams = compileLazily<SessionsResetParams>(SessionsResetParamsSchema);
export const validateSessionsDeleteParams = compileLazily<SessionsDeleteParams>(SessionsDeleteParamsSchema);
export const validateSessionsUsageParams = compileLazily<SessionsUsageParams>(SessionsUsageParamsSchema);
export const validateConfigGetParams = compileLazily<ConfigGetParams>(ConfigGetParamsSchema);
export const validateConfigSetParams = compileLazily<ConfigSetParams>(ConfigSetParamsSchema);
export const validateConfigApplyParams = compileLazily<ConfigApplyParams>(ConfigApplyParamsSchema);
export const validateConfigPatchParams = compileLazily<ConfigPatchParams>(ConfigPatchParamsSchema);
export const validateConfigSchemaParams = compileLazily<ConfigSchemaParams>(ConfigSchemaParamsSchema);
export const validateConfigSchemaLookupParams = compileLazily<ConfigSchemaLookupParams>(ConfigSchemaLookupParamsSchema);
export const validateConfigSchemaLookupResult = compileLazily<ConfigSchemaLookupResult>(ConfigSchemaLookupResultSchema);
export const validateWizardStartParams = compileLazily<WizardStartParams>(WizardStartParamsSchema);
export const validateWizardNextParams = compileLazily<WizardNextParams>(WizardNextParamsSchema);
export const validateWizardCancelParams = compileLazily<WizardCancelParams>(WizardCancelParamsSchema);
export const validateWizardStatusParams = compileLazily<WizardStatusParams>(WizardStatusParamsSchema);
export const validateTalkModeParams = compileLazily<TalkModeParams>(TalkModeParamsSchema);
export const validateTalkConfigParams = compileLazily<TalkConfigParams>(TalkConfigParamsSchema);
export const validateTalkConfigResult = compileLazily<TalkConfigResult>(TalkConfigResultSchema);
export const validateTalkSpeakParams = compileLazily<TalkSpeakParams>(TalkSpeakParamsSchema);
export const validateTalkSpeakResult = compileLazily<TalkSpeakResult>(TalkSpeakResultSchema);
export const validateChannelsStatusParams = compileLazily<ChannelsStatusParams>(ChannelsStatusParamsSchema);
export const validateChannelsIngressCheckParams = compileLazily<ChannelsIngressCheckParams>(
  ChannelsIngressCheckParamsSchema,
);
export const validateChannelsLogoutParams = compileLazily<ChannelsLogoutParams>(ChannelsLogoutParamsSchema);
export const validateChannelsInboundGetParams = compileLazily<ChannelsInboundGetParams>(ChannelsInboundGetParamsSchema);
export const validateChannelPairListParams = compileLazily<ChannelPairListParams>(ChannelPairListParamsSchema);
export const validateChannelPairApproveParams = compileLazily<ChannelPairApproveParams>(ChannelPairApproveParamsSchema);
export const validateModelsListParams = compileLazily<ModelsListParams>(ModelsListParamsSchema);
export const validateRoutingGetParams = compileLazily<RoutingGetParams>(RoutingGetParamsSchema);
export const validateRoutingEligibleHarnessesParams = compileLazily<RoutingEligibleHarnessesParams>(
  RoutingEligibleHarnessesParamsSchema,
);
export const validateRoutingSetParams = compileLazily<RoutingSetParams>(RoutingSetParamsSchema);
export const validateRoutingModelSetIgnoredParams = compileLazily<RoutingModelSetIgnoredParams>(
  RoutingModelSetIgnoredParamsSchema,
);
export const validateRoutingModelSetNotRoutableParams = compileLazily<RoutingModelSetNotRoutableParams>(
  RoutingModelSetNotRoutableParamsSchema,
);
export const validateRoutingKindSetParams = compileLazily<RoutingKindSetParams>(RoutingKindSetParamsSchema);
export const validateRoutingKindOrderSetParams = compileLazily<RoutingKindOrderSetParams>(
  RoutingKindOrderSetParamsSchema,
);
export const validateRoutingModelSetSwitchParams = compileLazily<RoutingModelSetSwitchParams>(
  RoutingModelSetSwitchParamsSchema,
);
export const validateRoutingAgentsMayAskSetParams = compileLazily<RoutingAgentsMayAskSetParams>(
  RoutingAgentsMayAskSetParamsSchema,
);
export const validateRoutingKindResetParams = compileLazily<RoutingKindResetParams>(RoutingKindResetParamsSchema);
export const validateRoutingTestParams = compileLazily<RoutingTestParams>(RoutingTestParamsSchema);
export const validateRoutingProvidersParams = compileLazily<RoutingProvidersParams>(RoutingProvidersParamsSchema);
export const validateRoutingFlagshipsParams = compileLazily<RoutingFlagshipsParams>(RoutingFlagshipsParamsSchema);
export const validateRoutingSessionGetParams = compileLazily<RoutingSessionGetParams>(RoutingSessionGetParamsSchema);
export const validateRoutingSessionSetParams = compileLazily<RoutingSessionSetParams>(RoutingSessionSetParamsSchema);
export const validateRoutingActivateParams = compileLazily<RoutingActivateParams>(RoutingActivateParamsSchema);
export const validateRoutingDeactivateParams = compileLazily<RoutingDeactivateParams>(RoutingDeactivateParamsSchema);
export const validateProvidersListParams = compileLazily<ProvidersListParams>(ProvidersListParamsSchema);
export const validateProvidersGetParams = compileLazily<ProvidersGetParams>(ProvidersGetParamsSchema);
export const validateProvidersSetParams = compileLazily<ProvidersSetParams>(ProvidersSetParamsSchema);
export const validateProvidersDeleteParams = compileLazily<ProvidersDeleteParams>(ProvidersDeleteParamsSchema);
export const validateProvidersSetEnabledParams = compileLazily<ProvidersSetEnabledParams>(
  ProvidersSetEnabledParamsSchema,
);
export const validateProvidersSetAccountOrderParams = compileLazily<ProvidersSetAccountOrderParams>(
  ProvidersSetAccountOrderParamsSchema,
);
export const validateProvidersSetAccountNameParams = compileLazily<ProvidersSetAccountNameParams>(
  ProvidersSetAccountNameParamsSchema,
);
export const validateProvidersSetAccountDisabledParams = compileLazily<ProvidersSetAccountDisabledParams>(
  ProvidersSetAccountDisabledParamsSchema,
);
export const validateProvidersClearAccountDisabledParams = compileLazily<ProvidersClearAccountDisabledParams>(
  ProvidersClearAccountDisabledParamsSchema,
);
export const validateProvidersSetAccountPlaceParams = compileLazily<ProvidersSetAccountPlaceParams>(
  ProvidersSetAccountPlaceParamsSchema,
);
export const validateProvidersUsedForParams = compileLazily<ProvidersUsedForParams>(ProvidersUsedForParamsSchema);
export const validateProvidersConfirmPlacesParams = compileLazily<ProvidersConfirmPlacesParams>(
  ProvidersConfirmPlacesParamsSchema,
);
export const validateProvidersSetAgentUseParams = compileLazily<ProvidersSetAgentUseParams>(
  ProvidersSetAgentUseParamsSchema,
);
export const validateProvidersSetAccountUseParams = compileLazily<ProvidersSetAccountUseParams>(
  ProvidersSetAccountUseParamsSchema,
);
export const validateProvidersPauseInRouterParams = compileLazily<ProvidersPauseInRouterParams>(
  ProvidersPauseInRouterParamsSchema,
);
export const validateProvidersUseLimitResetParams = compileLazily<ProvidersUseLimitResetParams>(
  ProvidersUseLimitResetParamsSchema,
);
export const validateProvidersRetargetParams = compileLazily<ProvidersRetargetParams>(ProvidersRetargetParamsSchema);
export const validateProvidersSetBillingParams = compileLazily<ProvidersSetBillingParams>(
  ProvidersSetBillingParamsSchema,
);
export const validateProvidersSetModelBillingParams = compileLazily<ProvidersSetModelBillingParams>(
  ProvidersSetModelBillingParamsSchema,
);
export const validateProvidersRedeemPlaceGrantParams = compileLazily<ProvidersRedeemPlaceGrantParams>(
  ProvidersRedeemPlaceGrantParamsSchema,
);
export const validateProvidersTestParams = compileLazily<ProvidersTestParams>(ProvidersTestParamsSchema);
export const validateProvidersDiscoverParams = compileLazily<ProvidersDiscoverParams>(ProvidersDiscoverParamsSchema);
export const validateProvidersConnectParams = compileLazily<ProvidersConnectParams>(ProvidersConnectParamsSchema);
export const validateSkillsStatusParams = compileLazily<SkillsStatusParams>(SkillsStatusParamsSchema);
export const validateToolsCatalogParams = compileLazily<ToolsCatalogParams>(ToolsCatalogParamsSchema);
export const validateSkillsBinsParams = compileLazily<SkillsBinsParams>(SkillsBinsParamsSchema);
export const validateSkillsInstallParams = compileLazily<SkillsInstallParams>(SkillsInstallParamsSchema);
export const validateSkillsUpdateParams = compileLazily<SkillsUpdateParams>(SkillsUpdateParamsSchema);
export const validateCronListParams = compileLazily<CronListParams>(CronListParamsSchema);
export const validateCronStatusParams = compileLazily<CronStatusParams>(CronStatusParamsSchema);
export const validateCronAddParams = compileLazily<CronAddParams>(CronAddParamsSchema);
export const validateCronUpdateParams = compileLazily<CronUpdateParams>(CronUpdateParamsSchema);
export const validateCronRemoveParams = compileLazily<CronRemoveParams>(CronRemoveParamsSchema);
export const validateCronRunParams = compileLazily<CronRunParams>(CronRunParamsSchema);
export const validateCronRunsParams = compileLazily<CronRunsParams>(CronRunsParamsSchema);
export const validateDevicePairListParams = compileLazily<DevicePairListParams>(DevicePairListParamsSchema);
export const validateDevicePairApproveParams = compileLazily<DevicePairApproveParams>(DevicePairApproveParamsSchema);
export const validateDevicePairRejectParams = compileLazily<DevicePairRejectParams>(DevicePairRejectParamsSchema);
export const validateDevicePairRemoveParams = compileLazily<DevicePairRemoveParams>(DevicePairRemoveParamsSchema);
export const validateDevicePairForgetParams = compileLazily<DevicePairForgetParams>(DevicePairForgetParamsSchema);
export const validateDevicePairForgetStaleParams = compileLazily<DevicePairForgetStaleParams>(
  DevicePairForgetStaleParamsSchema,
);
export const validateDevicePairRenameParams = compileLazily<DevicePairRenameParams>(DevicePairRenameParamsSchema);
export const validateDeviceTokenRotateParams = compileLazily<DeviceTokenRotateParams>(DeviceTokenRotateParamsSchema);
export const validateDeviceTokenRevokeParams = compileLazily<DeviceTokenRevokeParams>(DeviceTokenRevokeParamsSchema);
export const validateExecApprovalsGetParams = compileLazily<ExecApprovalsGetParams>(ExecApprovalsGetParamsSchema);
export const validateExecApprovalsSetParams = compileLazily<ExecApprovalsSetParams>(ExecApprovalsSetParamsSchema);
export const validateExecApprovalRequestParams = compileLazily<ExecApprovalRequestParams>(
  ExecApprovalRequestParamsSchema,
);
export const validateExecApprovalResolveParams = compileLazily<ExecApprovalResolveParams>(
  ExecApprovalResolveParamsSchema,
);
export const validateExecApprovalsNodeGetParams = compileLazily<ExecApprovalsNodeGetParams>(
  ExecApprovalsNodeGetParamsSchema,
);
export const validateExecApprovalsNodeSetParams = compileLazily<ExecApprovalsNodeSetParams>(
  ExecApprovalsNodeSetParamsSchema,
);
export const validateLogsTailParams = compileLazily<LogsTailParams>(LogsTailParamsSchema);
export const validateChatActivityParams = compileLazily(ChatActivityParamsSchema);
export const validateChatDeliveryStatusParams = compileLazily<ChatDeliveryStatusParams>(ChatDeliveryStatusParamsSchema);
export const validateChatDeliveryStatusResult = compileLazily<ChatDeliveryStatusResult>(ChatDeliveryStatusResultSchema);
export const validateChatHistoryParams = compileLazily(ChatHistoryParamsSchema);
export const validateChatHistoryPageParams = compileLazily(ChatHistoryPageParamsSchema);
export const validateChatSendParams = compileLazily(ChatSendParamsSchema);
export type {
  ChatQueueClearParams,
  ChatQueueEditParams,
  ChatQueueEnqueueParams,
  ChatQueueHeldParams,
  ChatQueueListParams,
  ChatQueuePauseParams,
  ChatQueueRemoveParams,
  ChatQueueReorderParams,
  ChatQueueResumeParams,
};

export const validateChatAbortParams = compileLazily<ChatAbortParams>(ChatAbortParamsSchema);
export const validateChatQueueHeldParams = compileLazily<ChatQueueHeldParams>(ChatQueueHeldParamsSchema);
export const validateChatQueueListParams = compileLazily<ChatQueueListParams>(ChatQueueListParamsSchema);
export const validateChatQueueEnqueueParams = compileLazily<ChatQueueEnqueueParams>(ChatQueueEnqueueParamsSchema);
export const validateChatQueueEditParams = compileLazily<ChatQueueEditParams>(ChatQueueEditParamsSchema);
export const validateChatQueueRemoveParams = compileLazily<ChatQueueRemoveParams>(ChatQueueRemoveParamsSchema);
export const validateChatQueueClearParams = compileLazily<ChatQueueClearParams>(ChatQueueClearParamsSchema);
export const validateChatQueuePauseParams = compileLazily<ChatQueuePauseParams>(ChatQueuePauseParamsSchema);
export const validateChatQueueResumeParams = compileLazily<ChatQueueResumeParams>(ChatQueueResumeParamsSchema);
export const validateChatQueueReorderParams = compileLazily<ChatQueueReorderParams>(ChatQueueReorderParamsSchema);
export const validateChatInjectParams = compileLazily<ChatInjectParams>(ChatInjectParamsSchema);
export const validateChatEvent = compileLazily(ChatEventSchema);
export const validateUpdateRunParams = compileLazily<UpdateRunParams>(UpdateRunParamsSchema);
export const validateWebLoginStartParams = compileLazily<WebLoginStartParams>(WebLoginStartParamsSchema);
export const validateWebLoginWaitParams = compileLazily<WebLoginWaitParams>(WebLoginWaitParamsSchema);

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
