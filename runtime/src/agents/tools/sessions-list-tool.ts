import path from "node:path";
import { Type } from "@sinclair/typebox";
import { type PlayerOneConfig, loadConfig } from "../../config/config.js";
import { resolveSessionFilePath, resolveSessionFilePathOptions, resolveStorePath } from "../../config/sessions.js";
import { callGateway } from "../../gateway/call.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import {
  PUBLIC_CHATS_PARAM,
  PUBLIC_CHATS_PARAM_DESCRIPTION,
  UNTRUSTED_CHAT_NOTICE,
} from "../../sessions/public-chat.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readStringArrayParam } from "./common.js";
import {
  createSessionVisibilityGuard,
  createAgentToAgentPolicy,
  classifySessionKind,
  deriveChannel,
  resolveDisplaySessionKey,
  resolveEffectiveSessionToolsVisibility,
  resolveInternalSessionKey,
  resolveSandboxedSessionToolContext,
  type SessionListRow,
  stripToolMessages,
} from "./sessions-helpers.js";
import { fencePublicChatListField, projectPublicChatMessage } from "./sessions-public-chat.js";

/**
 * The most sessions one call returns to the model. A larger `limit` is
 * clamped, and the rest come by `cursor`: every row lands in the model's
 * context, and `messageLimit` turns each row into a history read. Under the
 * gateway's own page bound (`SESSIONS_LIST_MAX_LIMIT`), so one gateway page
 * always fills one tool page.
 */
export const SESSIONS_LIST_TOOL_MAX_LIMIT = 100;
const SESSIONS_LIST_TOOL_DEFAULT_LIMIT = 20;

const SessionsListToolSchema = Type.Object({
  kinds: Type.Optional(Type.Array(Type.String())),
  agentId: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Number({ minimum: 1 })),
  cursor: Type.Optional(Type.String()),
  skip: Type.Optional(Type.Number({ minimum: 0 })),
  activeMinutes: Type.Optional(Type.Number({ minimum: 1 })),
  updatedAfter: Type.Optional(Type.Union([Type.Number(), Type.String()])),
  updatedBefore: Type.Optional(Type.Union([Type.Number(), Type.String()])),
  search: Type.Optional(Type.String()),
  regex: Type.Optional(Type.Boolean()),
  includeDerivedTitles: Type.Optional(Type.Boolean()),
  messageLimit: Type.Optional(Type.Number({ minimum: 0 })),
  [PUBLIC_CHATS_PARAM]: Type.Optional(Type.Boolean({ description: PUBLIC_CHATS_PARAM_DESCRIPTION })),
});

/** Coerce an epoch-ms number or an ISO date string to epoch ms; undefined if unusable. */
function toEpochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value.trim());
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  return undefined;
}

type GatewayCaller = typeof callGateway;

export function createSessionsListTool(opts?: {
  agentSessionKey?: string;
  sandboxed?: boolean;
  config?: PlayerOneConfig;
  callGateway?: GatewayCaller;
}): AnyAgentTool {
  return {
    label: "Sessions",
    name: "sessions_list",
    description:
      "List sessions with optional filters (all AND-combined): `agentId` (restrict to one " +
      "agent), `kinds`, `activeMinutes` (updated within the last N minutes), " +
      "`updatedAfter`/`updatedBefore` (absolute time range -- epoch ms or an ISO date " +
      "string), and `search`. `search` matches these STORED fields: the session key, the " +
      "saved title, label, subject, sessionId, displayName, groupChannel, space, the " +
      "origin label, and the opening lines of the chat's first message as the chat list " +
      "stored them. It reads no transcript, so later messages are not searched. Set " +
      "`includeDerivedTitles` to RETURN the saved `title` and the gateway `derivedTitle` " +
      "on each row (a file read per row); it does not widen what `search` matches. " +
      "`regex: true` to treat `search` as a case-insensitive regular expression. " +
      `Paginate with \`limit\` (default ${SESSIONS_LIST_TOOL_DEFAULT_LIMIT}, at most ${SESSIONS_LIST_TOOL_MAX_LIMIT}; ` +
      "a larger value is clamped) and `cursor`: when the result has `nextCursor`, more " +
      "sessions match, and passing it back as `cursor` returns the next page. `skip` is " +
      "an offset that applies after the cursor. The result also includes `total` " +
      "(matching sessions) and `count` (sessions in this page). " +
      "`messageLimit` attaches the last N messages per session. A coding-harness chat (Claude Code, " +
      "Codex) is listed under the harness's own agent id, `agentId: \"claude\"` or `\"codex\"`, with " +
      "a key like `agent:claude:acp:<uuid>`; `sessions_history` reads its transcript, steps included.",
    parameters: SessionsListToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const cfg = opts?.config ?? loadConfig();
      const { mainKey, alias, mainSessionKey, effectiveRequesterKey, restrictToSpawned } =
        resolveSandboxedSessionToolContext({
          cfg,
          agentSessionKey: opts?.agentSessionKey,
          sandboxed: opts?.sandboxed,
        });
      const visibility = resolveEffectiveSessionToolsVisibility({
        cfg,
        sandboxed: opts?.sandboxed === true,
      });

      const kindsRaw = readStringArrayParam(params, "kinds")?.map((value) => value.trim().toLowerCase());
      const allowedKindsList = (kindsRaw ?? []).filter((value) =>
        ["main", "group", "cron", "hook", "node", "other"].includes(value),
      );
      const allowedKinds = allowedKindsList.length ? new Set(allowedKindsList) : undefined;

      const limit =
        typeof params.limit === "number" && Number.isFinite(params.limit)
          ? Math.min(SESSIONS_LIST_TOOL_MAX_LIMIT, Math.max(1, Math.floor(params.limit)))
          : SESSIONS_LIST_TOOL_DEFAULT_LIMIT;
      const cursor = typeof params.cursor === "string" && params.cursor.trim() ? params.cursor.trim() : undefined;
      const skip =
        typeof params.skip === "number" && Number.isFinite(params.skip)
          ? Math.max(0, Math.floor(params.skip))
          : undefined;
      const activeMinutes =
        typeof params.activeMinutes === "number" && Number.isFinite(params.activeMinutes)
          ? Math.max(1, Math.floor(params.activeMinutes))
          : undefined;
      const messageLimitRaw =
        typeof params.messageLimit === "number" && Number.isFinite(params.messageLimit)
          ? Math.max(0, Math.floor(params.messageLimit))
          : 0;
      const messageLimit = Math.min(messageLimitRaw, 20);
      const filterAgentId =
        typeof params.agentId === "string" && params.agentId.trim() ? params.agentId.trim() : undefined;
      const search = typeof params.search === "string" && params.search.trim() ? params.search.trim() : undefined;
      const regex = params.regex === true ? true : undefined;
      const updatedAfter = toEpochMs(params.updatedAfter);
      const updatedBefore = toEpochMs(params.updatedBefore);
      const includeDerivedTitles = params.includeDerivedTitles === true ? true : undefined;
      const gatewayCall = opts?.callGateway ?? callGateway;

      const list = await gatewayCall<{
        sessions: Array<SessionListRow>;
        path: string;
        total?: number;
        nextCursor?: string;
      }>({
        method: "sessions.list",
        params: {
          limit,
          cursor,
          skip,
          activeMinutes,
          includeGlobal: !restrictToSpawned,
          includeUnknown: !restrictToSpawned,
          spawnedBy: restrictToSpawned ? effectiveRequesterKey : undefined,
          agentId: filterAgentId,
          search,
          regex,
          updatedAfter,
          updatedBefore,
          includeDerivedTitles,
        },
      });

      const sessions = Array.isArray(list?.sessions) ? list.sessions : [];
      const storePath = typeof list?.path === "string" ? list.path : undefined;
      const a2aPolicy = createAgentToAgentPolicy(cfg, {
        requesterSandboxed: opts?.sandboxed === true,
      });
      const visibilityGuard = await createSessionVisibilityGuard({
        action: "list",
        requesterSessionKey: effectiveRequesterKey,
        visibility,
        a2aPolicy,
        publicChats: params[PUBLIC_CHATS_PARAM] === true,
      });
      const rows: SessionListRow[] = [];
      const historyTargets: Array<{ row: SessionListRow; resolvedKey: string; publicChat: boolean }> = [];
      // Public sandboxed agents' chats left out because the reader did not opt
      // in: counted, so an empty page does not read as "no such chats".
      let publicChatsHidden = 0;

      for (const entry of sessions) {
        if (!entry || typeof entry !== "object") {
          continue;
        }
        const key = typeof entry.key === "string" ? entry.key : "";
        if (!key) {
          continue;
        }
        const access = visibilityGuard.check(key);
        if (!access.allowed) {
          if (access.reason === "public_chat") {
            publicChatsHidden += 1;
          }
          continue;
        }
        const publicChat = access.publicChat === true;
        // A public chat's title, label and sender name are a visitor's words.
        const visitorText = (value: unknown, field: string): string | undefined =>
          typeof value !== "string" ? undefined : publicChat ? fencePublicChatListField(value, field, key) : value;

        if (key === "unknown") {
          continue;
        }
        if (key === "global" && alias !== "global") {
          continue;
        }

        const gatewayKind = typeof entry.kind === "string" ? entry.kind : undefined;
        const kind = classifySessionKind({
          key,
          gatewayKind,
          alias,
          mainKey,
          mainTargetKey: mainSessionKey,
        });
        if (allowedKinds && !allowedKinds.has(kind)) {
          continue;
        }

        const displayKey = resolveDisplaySessionKey({
          key,
          alias,
          mainKey,
          mainTargetKey: mainSessionKey,
        });

        const entryChannel = typeof entry.channel === "string" ? entry.channel : undefined;
        const deliveryContext =
          entry.deliveryContext && typeof entry.deliveryContext === "object"
            ? (entry.deliveryContext as Record<string, unknown>)
            : undefined;
        const deliveryChannel = typeof deliveryContext?.channel === "string" ? deliveryContext.channel : undefined;
        const deliveryTo = typeof deliveryContext?.to === "string" ? deliveryContext.to : undefined;
        const deliveryAccountId =
          typeof deliveryContext?.accountId === "string" ? deliveryContext.accountId : undefined;
        const lastChannel = deliveryChannel ?? (typeof entry.lastChannel === "string" ? entry.lastChannel : undefined);
        const lastAccountId =
          deliveryAccountId ?? (typeof entry.lastAccountId === "string" ? entry.lastAccountId : undefined);
        const derivedChannel = deriveChannel({
          key,
          kind,
          channel: entryChannel,
          lastChannel,
        });

        const sessionId = typeof entry.sessionId === "string" ? entry.sessionId : undefined;
        const sessionFileRaw = (entry as { sessionFile?: unknown }).sessionFile;
        const sessionFile = typeof sessionFileRaw === "string" ? sessionFileRaw : undefined;
        let transcriptPath: string | undefined;
        if (sessionId) {
          try {
            const agentId = resolveAgentIdFromSessionKey(key);
            const trimmedStorePath = storePath?.trim();
            let effectiveStorePath: string | undefined;
            if (trimmedStorePath && trimmedStorePath !== "(multiple)") {
              if (trimmedStorePath.includes("{agentId}") || trimmedStorePath.startsWith("~")) {
                effectiveStorePath = resolveStorePath(trimmedStorePath, { agentId });
              } else if (path.isAbsolute(trimmedStorePath)) {
                effectiveStorePath = trimmedStorePath;
              }
            }
            const filePathOpts = resolveSessionFilePathOptions({
              agentId,
              storePath: effectiveStorePath,
            });
            transcriptPath = resolveSessionFilePath(sessionId, sessionFile ? { sessionFile } : undefined, filePathOpts);
          } catch {
            transcriptPath = undefined;
          }
        }

        const row: SessionListRow = {
          key: displayKey,
          kind,
          channel: derivedChannel,
          ...(publicChat ? { publicChat: { agentId: resolveAgentIdFromSessionKey(key) } } : {}),
          label: visitorText(entry.label, "label"),
          displayName: visitorText(entry.displayName, "display name"),
          title: includeDerivedTitles ? visitorText(entry.title, "title") : undefined,
          derivedTitle: includeDerivedTitles ? visitorText(entry.derivedTitle, "derived title") : undefined,
          deliveryContext:
            deliveryChannel || deliveryTo || deliveryAccountId
              ? {
                  channel: deliveryChannel,
                  to: deliveryTo,
                  accountId: deliveryAccountId,
                }
              : undefined,
          updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : undefined,
          sessionId,
          model: typeof entry.model === "string" ? entry.model : undefined,
          contextTokens: typeof entry.contextTokens === "number" ? entry.contextTokens : undefined,
          totalTokens: typeof entry.totalTokens === "number" ? entry.totalTokens : undefined,
          estimatedCostUsd: typeof entry.estimatedCostUsd === "number" ? entry.estimatedCostUsd : undefined,
          status: typeof entry.status === "string" ? entry.status : undefined,
          startedAt: typeof entry.startedAt === "number" ? entry.startedAt : undefined,
          endedAt: typeof entry.endedAt === "number" ? entry.endedAt : undefined,
          runtimeMs: typeof entry.runtimeMs === "number" ? entry.runtimeMs : undefined,
          childSessions: Array.isArray(entry.childSessions)
            ? entry.childSessions
                .filter((value): value is string => typeof value === "string")
                .map((value) =>
                  resolveDisplaySessionKey({
                    key: value,
                    alias,
                    mainKey,
                    mainTargetKey: mainSessionKey,
                  }),
                )
            : undefined,
          thinkingLevel: typeof entry.thinkingLevel === "string" ? entry.thinkingLevel : undefined,
          verboseLevel: typeof entry.verboseLevel === "string" ? entry.verboseLevel : undefined,
          systemSent: typeof entry.systemSent === "boolean" ? entry.systemSent : undefined,
          abortedLastRun: typeof entry.abortedLastRun === "boolean" ? entry.abortedLastRun : undefined,
          sendPolicy: typeof entry.sendPolicy === "string" ? entry.sendPolicy : undefined,
          lastChannel,
          lastTo: deliveryTo ?? (typeof entry.lastTo === "string" ? entry.lastTo : undefined),
          lastAccountId,
          transcriptPath,
        };
        if (messageLimit > 0) {
          const resolvedKey = resolveInternalSessionKey({
            key,
            alias,
            mainKey,
          });
          historyTargets.push({ row, resolvedKey, publicChat });
        }
        rows.push(row);
      }

      if (messageLimit > 0 && historyTargets.length > 0) {
        const maxConcurrent = Math.min(4, historyTargets.length);
        let index = 0;
        const worker = async () => {
          while (true) {
            const next = index;
            index += 1;
            if (next >= historyTargets.length) {
              return;
            }
            const target = historyTargets[next];
            const history = await gatewayCall<{ messages: Array<unknown> }>({
              method: "chat.history",
              params: { sessionKey: target.resolvedKey, limit: messageLimit },
            });
            const rawMessages = Array.isArray(history?.messages) ? history.messages : [];
            const filtered = stripToolMessages(rawMessages);
            const last = filtered.length > messageLimit ? filtered.slice(-messageLimit) : filtered;
            target.row.messages = target.publicChat
              ? last.map((message) => projectPublicChatMessage(message, target.resolvedKey))
              : last;
          }
        };
        await Promise.all(Array.from({ length: maxConcurrent }, () => worker()));
      }

      const serverTotal = typeof list?.total === "number" ? list.total : undefined;
      const nextCursor = typeof list?.nextCursor === "string" && list.nextCursor ? list.nextCursor : undefined;
      return jsonResult({
        total: serverTotal,
        count: rows.length,
        sessions: rows,
        ...(nextCursor ? { nextCursor } : {}),
        ...(publicChatsHidden > 0
          ? { publicChatsHidden, publicChatsHint: `Pass ${PUBLIC_CHATS_PARAM}: true to list them, fenced.` }
          : {}),
        ...(rows.some((row) => row.publicChat) ? { publicChatNotice: UNTRUSTED_CHAT_NOTICE } : {}),
      });
    },
  };
}
