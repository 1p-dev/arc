import { Type } from "@sinclair/typebox";
import { type PlayerOneConfig, loadConfig } from "../../config/config.js";
import { callGateway } from "../../gateway/call.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import {
  PUBLIC_CHATS_PARAM,
  PUBLIC_CHATS_PARAM_DESCRIPTION,
  UNTRUSTED_CHAT_NOTICE,
} from "../../sessions/public-chat.js";
import type { SessionSubtree, SessionTreeNode } from "../../sessions/session-subtree.js";
import { optionalStringEnum } from "../schema/typebox.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, textResult } from "./common.js";
import {
  createSessionVisibilityGuard,
  createAgentToAgentPolicy,
  classifySessionKind,
  isOutsideSessionToolTurn,
  resolveDisplaySessionKey,
  resolveEffectiveSessionToolsVisibility,
  resolveInternalSessionKey,
  resolveSandboxedSessionToolContext,
  type SessionListRow,
} from "./sessions-helpers.js";
import {
  compactSessionRow,
  countRunning,
  renderCompactListing,
  type CompactListing,
  type CompactSessionRow,
} from "./sessions-list-compact.js";
import { readSessionsListParams } from "./sessions-list-params.js";
import { attachRecentMessages, buildFullSessionRow } from "./sessions-list-row.js";
import {
  hasInstanceReach,
  instanceScopeRefusal,
  readOwnSessionTree,
  SESSIONS_LIST_SCOPES,
  type SessionTreeReader,
} from "./sessions-list-scope.js";
import { fencePublicChatListField } from "./sessions-public-chat.js";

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
  scope: optionalStringEnum(SESSIONS_LIST_SCOPES, {
    description:
      'Omit (or "tree") for the sessions below you, at every depth; "instance" for every session you may see.',
  }),
  full: Type.Optional(Type.Boolean({ description: "Every field of each row, as JSON. Omit for one line each." })),
  [PUBLIC_CHATS_PARAM]: Type.Optional(Type.Boolean({ description: PUBLIC_CHATS_PARAM_DESCRIPTION })),
});

type GatewayCaller = typeof callGateway;

const SESSIONS_LIST_DESCRIPTION =
  "Lists sessions. By default your own tree: the sessions below you (the ones you started, and theirs) at " +
  'every depth, one line each with its state, and how many are running. `scope: "instance"` lists every ' +
  "session you may see instead, for finding a chat elsewhere by its title or time; it is refused where your " +
  "visibility is your own tree. `full: true` returns every field of each row as JSON (model, token counts, " +
  "cost, `transcriptPath`, child sessions); `messageLimit` implies it. " +
  "Filters (all AND-combined, in either scope): `agentId` (restrict to one agent), `kinds`, `activeMinutes` " +
  "(updated within the last N minutes), `updatedAfter`/`updatedBefore` (absolute time range -- epoch ms or an " +
  "ISO date string), and `search`. `search` matches these STORED fields: the session key, the saved title, " +
  "label, subject, sessionId, displayName, groupChannel, space, the origin label, and the opening lines of the " +
  "chat's first message as the chat list stored them. It reads no transcript, so later messages are not " +
  "searched. `includeDerivedTitles` reads each row's transcript for the gateway `derivedTitle` (a file read per " +
  "row) and, with `full`, returns the saved `title` too; it does not widen what `search` matches. " +
  "`regex: true` to treat `search` as a case-insensitive regular expression. " +
  `Paginate with \`limit\` (default ${SESSIONS_LIST_TOOL_DEFAULT_LIMIT}, at most ${SESSIONS_LIST_TOOL_MAX_LIMIT}; ` +
  "a larger value is clamped) and `cursor`: when the result has `nextCursor`, more sessions match, and passing " +
  "it back as `cursor` returns the next page. `skip` is an offset that applies after the cursor. " +
  "`messageLimit` attaches the last N messages per session. A coding-harness chat (Claude Code, Codex) is " +
  'listed under the harness\'s own agent id, `agentId: "claude"` or `"codex"`, with a key like ' +
  "`agent:claude:acp:<uuid>`; `sessions_history` reads its transcript, steps included.";

const INSTANCE_HINT = 'Only your own tree. scope: "instance" lists every session you may see.';

type ListedPage = { sessions: Array<SessionListRow>; path?: string; total?: number; nextCursor?: string };

export function createSessionsListTool(opts?: {
  agentSessionKey?: string;
  sandboxed?: boolean;
  runId?: string;
  senderIsOwner?: boolean;
  config?: PlayerOneConfig;
  callGateway?: GatewayCaller;
  /** The sessions below a session: the store-backed subtree read unless a test stands in. */
  readTree?: SessionTreeReader;
}): AnyAgentTool {
  return {
    label: "Sessions",
    name: "sessions_list",
    description: SESSIONS_LIST_DESCRIPTION,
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
      const outsideTurn = isOutsideSessionToolTurn(opts?.runId);
      const visibility = resolveEffectiveSessionToolsVisibility({
        cfg,
        sandboxed: opts?.sandboxed === true,
        outsideTurn,
      });
      const {
        scope,
        allowedKinds,
        limit,
        cursor,
        skip,
        activeMinutes,
        messageLimit,
        full,
        filterAgentId,
        search,
        regex,
        updatedAfter,
        updatedBefore,
        includeDerivedTitles,
      } = readSessionsListParams(params, {
        defaultLimit: SESSIONS_LIST_TOOL_DEFAULT_LIMIT,
        maxLimit: SESSIONS_LIST_TOOL_MAX_LIMIT,
      });
      const instanceReach = hasInstanceReach(visibility);
      if (scope === "instance" && !instanceReach) {
        return jsonResult({ status: "forbidden", error: instanceScopeRefusal(visibility) });
      }
      const gatewayCall = opts?.callGateway ?? callGateway;
      const displayKeyOf = (key: string) =>
        resolveDisplaySessionKey({ key, alias, mainKey, mainTargetKey: mainSessionKey });

      const a2aPolicy = createAgentToAgentPolicy(cfg, {
        requesterSandboxed: opts?.sandboxed === true,
        outsideTurn,
      });
      const visibilityGuard = await createSessionVisibilityGuard({
        action: "list",
        requesterSessionKey: effectiveRequesterKey,
        visibility,
        a2aPolicy,
        publicChats: params[PUBLIC_CHATS_PARAM] === true,
      });
      // Public sandboxed agents' chats left out because the reader did not opt
      // in: counted, so an empty page does not read as "no such chats".
      let publicChatsHidden = 0;

      // The tree scope lists what the subtree read proves below the caller
      // and the guard lets it see; the gateway then filters, counts and pages
      // that set as it pages the instance, so both scopes take the same
      // filters and a total never counts a session the caller may not see.
      let tree: SessionSubtree | undefined;
      if (scope === "tree") {
        try {
          tree = (opts?.readTree ?? readOwnSessionTree)(effectiveRequesterKey);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          return jsonResult({
            status: "error",
            error: `Session list: could not read the sessions below this one (${reason}). Retry.`,
          });
        }
      }
      const treeNodes = new Map<string, SessionTreeNode>();
      for (const node of tree?.nodes ?? []) {
        const access = visibilityGuard.check(node.key);
        if (access.allowed) {
          treeNodes.set(node.key.toLowerCase(), node);
        } else if (access.reason === "public_chat") {
          publicChatsHidden += 1;
        }
      }
      // A parent is named only when the caller may see it: the caller itself,
      // or a session of its tree the guard let through.
      const visibleParent = (node: SessionTreeNode | undefined): string | null => {
        const parent = node?.parentKey;
        if (!parent || !tree) {
          return null;
        }
        return parent === tree.sessionKey || treeNodes.has(parent.toLowerCase()) ? displayKeyOf(parent) : null;
      };

      const list: ListedPage | undefined =
        tree && treeNodes.size === 0
          ? { sessions: [], total: 0 }
          : await gatewayCall<ListedPage>({
              method: "sessions.list",
              params: {
                limit,
                cursor,
                skip,
                activeMinutes,
                includeGlobal: !restrictToSpawned,
                includeUnknown: !restrictToSpawned,
                spawnedBy: restrictToSpawned ? effectiveRequesterKey : undefined,
                ...(tree ? { keys: [...treeNodes.values()].map((node) => node.key) } : {}),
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
      const rows: SessionListRow[] = [];
      const compactRows: CompactSessionRow[] = [];
      const historyTargets: Array<{ row: SessionListRow; resolvedKey: string; publicChat: boolean }> = [];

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
        const displayKey = displayKeyOf(key);

        if (!full) {
          const node = treeNodes.get(key.toLowerCase());
          compactRows.push(
            compactSessionRow({
              key: displayKey,
              parentKey: visibleParent(node),
              internalKey: key,
              label: visitorText(entry.label, "label"),
              title:
                visitorText(entry.title, "title") ??
                (includeDerivedTitles ? visitorText(entry.derivedTitle, "derived title") : undefined) ??
                visitorText(entry.displayName, "display name"),
              status: entry.status,
              sessionId: entry.sessionId,
              updatedAt: entry.updatedAt,
              ...(publicChat ? { publicChat: { agentId: resolveAgentIdFromSessionKey(key) } } : {}),
              node,
            }),
          );
          continue;
        }

        const row = buildFullSessionRow({
          entry,
          key,
          displayKey,
          kind,
          storePath,
          main: { alias, mainKey, mainSessionKey },
          publicChat,
          includeDerivedTitles: includeDerivedTitles === true,
          visitorText,
          ...(opts?.sandboxed === true ? { sandboxed: true } : {}),
        });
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

      const nonOwnerReader = opts?.sandboxed === true || outsideTurn || opts?.senderIsOwner === false;
      await attachRecentMessages({
        targets: historyTargets,
        messageLimit,
        callGateway: gatewayCall,
        ...(opts?.sandboxed === true ? { sandboxed: true } : {}),
        ...(nonOwnerReader ? { nonOwnerReader: true } : {}),
      });

      const serverTotal = typeof list?.total === "number" ? list.total : undefined;
      const nextCursor = typeof list?.nextCursor === "string" && list.nextCursor ? list.nextCursor : undefined;
      const notes = {
        ...(nextCursor ? { nextCursor } : {}),
        ...(publicChatsHidden > 0
          ? { publicChatsHidden, publicChatsHint: `Pass ${PUBLIC_CHATS_PARAM}: true to list them, fenced.` }
          : {}),
        ...([...rows, ...compactRows].some((row) => row.publicChat) ? { publicChatNotice: UNTRUSTED_CHAT_NOTICE } : {}),
        ...(scope === "tree" && instanceReach ? { instanceHint: INSTANCE_HINT } : {}),
      };
      if (full) {
        return jsonResult({
          scope,
          total: serverTotal,
          count: rows.length,
          sessions: rows,
          ...(tree?.truncated ? { treeTruncated: true } : {}),
          ...notes,
        });
      }
      const listing: CompactListing = {
        scope,
        total: serverTotal,
        count: compactRows.length,
        sessions: compactRows,
        ...(tree ? { tree: { ...countRunning([...treeNodes.values()]), truncated: tree.truncated } } : {}),
        ...notes,
      };
      const callerKey = displayKeyOf(tree?.sessionKey ?? effectiveRequesterKey);
      return textResult(renderCompactListing(listing, callerKey), listing);
    },
  };
}
