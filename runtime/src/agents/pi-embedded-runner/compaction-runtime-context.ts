import type { ReasoningLevel, ThinkLevel } from "../../auto-reply/thinking.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ExecElevatedDefaults } from "../bash-tools.js";
import type { SessionOwnerAuthoritySource } from "../session-owner-authority.js";
import type { SkillSnapshot } from "../skills.js";

export type EmbeddedCompactionRuntimeContext = {
  sessionKey?: string;
  messageChannel?: string;
  messageProvider?: string;
  agentAccountId?: string;
  currentChannelId?: string;
  currentThreadTs?: string;
  currentMessageId?: string | number;
  authProfileId?: string;
  workspaceDir: string;
  agentDir: string;
  config?: PlayerOneConfig;
  skillsSnapshot?: SkillSnapshot;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  senderId?: string;
  provider?: string;
  model?: string;
  thinkLevel?: ThinkLevel;
  reasoningLevel?: ReasoningLevel;
  bashElevated?: ExecElevatedDefaults;
  extraSystemPrompt?: string;
  ownerNumbers?: string[];
  /** `CompactEmbeddedPiSessionParams.operatorPickedModel`. */
  operatorPickedModel?: true;
  /** `CompactEmbeddedPiSessionParams.allowedProfileIds`, `.poolId` and `.keepSessionAccount`, of a held turn. */
  allowedProfileIds?: readonly string[];
  poolId?: string;
  keepSessionAccount?: true;
};

export function buildEmbeddedCompactionRuntimeContext(params: {
  sessionKey?: string | null;
  messageChannel?: string | null;
  messageProvider?: string | null;
  agentAccountId?: string | null;
  currentChannelId?: string | null;
  currentThreadTs?: string | null;
  currentMessageId?: string | number | null;
  authProfileId?: string | null;
  workspaceDir: string;
  agentDir: string;
  config?: PlayerOneConfig;
  skillsSnapshot?: SkillSnapshot;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  senderId?: string | null;
  provider?: string | null;
  modelId?: string | null;
  thinkLevel?: ThinkLevel;
  reasoningLevel?: ReasoningLevel;
  bashElevated?: ExecElevatedDefaults;
  extraSystemPrompt?: string;
  ownerNumbers?: string[];
  operatorPickedModel?: boolean;
  /**
   * The turn is held to this account (`RunEmbeddedPiAgentParams.onlyAccountId`): its summaries are paid by that account
   * too, inside the turn's pool, and move the chat to no other.
   */
  onlyAccountId?: string;
  poolId?: string;
}): EmbeddedCompactionRuntimeContext {
  return {
    sessionKey: params.sessionKey ?? undefined,
    messageChannel: params.messageChannel ?? undefined,
    messageProvider: params.messageProvider ?? undefined,
    agentAccountId: params.agentAccountId ?? undefined,
    currentChannelId: params.currentChannelId ?? undefined,
    currentThreadTs: params.currentThreadTs ?? undefined,
    currentMessageId: params.currentMessageId ?? undefined,
    authProfileId: params.authProfileId ?? undefined,
    workspaceDir: params.workspaceDir,
    agentDir: params.agentDir,
    config: params.config,
    skillsSnapshot: params.skillsSnapshot,
    senderIsOwner: params.senderIsOwner,
    ownerAuthoritySource: params.ownerAuthoritySource,
    senderId: params.senderId ?? undefined,
    provider: params.provider ?? undefined,
    model: params.modelId ?? undefined,
    thinkLevel: params.thinkLevel,
    reasoningLevel: params.reasoningLevel,
    bashElevated: params.bashElevated,
    extraSystemPrompt: params.extraSystemPrompt,
    ownerNumbers: params.ownerNumbers,
    ...(params.operatorPickedModel ? { operatorPickedModel: true as const } : {}),
    ...(params.onlyAccountId
      ? {
          allowedProfileIds: [params.onlyAccountId],
          keepSessionAccount: true as const,
          ...(params.poolId ? { poolId: params.poolId } : {}),
        }
      : {}),
  };
}
