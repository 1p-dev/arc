import type { RunModelChoice } from "../../agents/agent-scope.js";
import type { AuthProfileCredential } from "../../agents/auth-profiles/types.js";
import type { BlockReplyChunking } from "../../agents/pi-embedded-block-chunker.js";
import type { ResolvedRoute } from "../../agents/routing/router.js";
import type { SessionOwnerAuthoritySource } from "../../agents/session-owner-authority.js";
import type { SkillCommandSpec } from "../../agents/skills.js";
import type { ChannelId } from "../../channels/plugins/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry, SessionScope } from "../../config/sessions.js";
import type { MsgContext } from "../templating.js";
import type { ElevatedLevel, ReasoningLevel, ThinkLevel, VerboseLevel } from "../thinking.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import type { InlineDirectives } from "./directive-handling.js";
import type { TypingController } from "./typing.js";

export type CommandContext = {
  surface: string;
  channel: string;
  channelId?: ChannelId;
  ownerList: string[];
  senderIsOwner: boolean;
  /** Which arm of the owner-authority resolver made this an owner turn. */
  ownerAuthoritySource: SessionOwnerAuthoritySource;
  isAuthorizedSender: boolean;
  senderId?: string;
  abortKey?: string;
  rawBodyNormalized: string;
  commandBodyNormalized: string;
  from?: string;
  to?: string;
};

export type HandleCommandsParams = {
  ctx: MsgContext;
  cfg: PlayerOneConfig;
  command: CommandContext;
  agentId?: string;
  agentDir?: string;
  directives: InlineDirectives;
  elevated: {
    enabled: boolean;
    allowed: boolean;
    failures: Array<{ gate: string; key: string }>;
  };
  sessionEntry?: SessionEntry;
  previousSessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey: string;
  storePath?: string;
  sessionScope?: SessionScope;
  workspaceDir: string;
  opts?: GetReplyOptions;
  defaultGroupActivation: () => "always" | "mention";
  resolvedThinkLevel?: ThinkLevel;
  resolvedVerboseLevel: VerboseLevel;
  resolvedReasoningLevel: ReasoningLevel;
  resolvedElevatedLevel?: ElevatedLevel;
  blockReplyChunking?: BlockReplyChunking;
  resolvedBlockStreamingBreak?: "text_end" | "message_end";
  resolveDefaultThinkingLevel: () => Promise<ThinkLevel | undefined>;
  /** The route this message was given, with its channel and surface. */
  route?: ResolvedRoute;
  /** Who chose this message's model, and the channel its route was read for. */
  modelChoice?: RunModelChoice;
  /** The picked account the message is refused for, its chat's or a parent's (`ModelSelectionState.waitingPickAlone`). */
  waitingPickAlone?: string;
  /** The picked account that can't run, its chat's or a parent's (`ModelSelectionState.missingExtensionPin`). */
  missingExtensionPin?: { profileId: string; credential: AuthProfileCredential };
  provider: string;
  model: string;
  contextTokens: number;
  isGroup: boolean;
  skillCommands?: SkillCommandSpec[];
  typing?: TypingController;
};

export type CommandHandlerResult = {
  reply?: ReplyPayload;
  shouldContinue: boolean;
};

export type CommandHandler = (
  params: HandleCommandsParams,
  allowTextCommands: boolean,
) => Promise<CommandHandlerResult | null>;
