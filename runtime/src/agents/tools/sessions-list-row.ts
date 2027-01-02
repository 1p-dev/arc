import path from "node:path";
import { resolveSessionFilePath, resolveSessionFilePathOptions, resolveStorePath } from "../../config/sessions.js";
import type { callGateway } from "../../gateway/call.js";
import { getTurnHoldForSession } from "../../process/turn-budget.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { filterTranscriptMessagesForNonOwner } from "../../sessions/owner-failure-redaction.js";
import { type SessionAccount, readSessionAccount } from "../../sessions/session-account.js";
import { isPostRestartGrace, isSessionLiveQueued, isSessionLiveRunning } from "../../sessions/session-subtree.js";
import { isCardOnlyFailureEntry } from "../../sessions/system-entry-reader.js";
import { sandboxedAccountRef, standInsInText } from "./sandboxed-profile-ids.js";
import {
  deriveChannel,
  resolveDisplaySessionKey,
  type SessionKind,
  type SessionListRow,
  stripToolMessages,
} from "./sessions-helpers.js";
import { historyForSandboxedReader } from "./sessions-history-format.js";
import { isHarnessSession } from "./sessions-list-compact.js";
import { projectPublicChatMessage } from "./sessions-public-chat.js";

/**
 * The full form of one `sessions_list` row (`full: true`): every field the
 * gateway's row carries that an agent can use, with the transcript's path
 * resolved for its own agent's store, and the messages `messageLimit` attaches.
 */

type MainAlias = { alias: string; mainKey: string; mainSessionKey: string };

function resolveTranscriptPath(params: {
  key: string;
  sessionId: string;
  sessionFile?: string;
  storePath?: string;
}): string | undefined {
  try {
    const agentId = resolveAgentIdFromSessionKey(params.key);
    const trimmedStorePath = params.storePath?.trim();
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
    return resolveSessionFilePath(
      params.sessionId,
      params.sessionFile ? { sessionFile: params.sessionFile } : undefined,
      filePathOpts,
    );
  } catch {
    return undefined;
  }
}

export function buildFullSessionRow(params: {
  entry: SessionListRow;
  key: string;
  displayKey: string;
  kind: SessionKind;
  storePath?: string;
  main: MainAlias;
  publicChat: boolean;
  includeDerivedTitles: boolean;
  /** A public chat's title, label and sender name are a visitor's words. */
  visitorText: (value: unknown, field: string) => string | undefined;
  /** The reader's exec runs in a sandbox: the session's account is named by its stand-in. */
  sandboxed?: boolean;
}): SessionListRow {
  const { entry, key, kind, main, visitorText, includeDerivedTitles } = params;
  const entryChannel = typeof entry.channel === "string" ? entry.channel : undefined;
  const deliveryContext =
    entry.deliveryContext && typeof entry.deliveryContext === "object"
      ? (entry.deliveryContext as Record<string, unknown>)
      : undefined;
  const deliveryChannel = typeof deliveryContext?.channel === "string" ? deliveryContext.channel : undefined;
  const deliveryTo = typeof deliveryContext?.to === "string" ? deliveryContext.to : undefined;
  const deliveryAccountId = typeof deliveryContext?.accountId === "string" ? deliveryContext.accountId : undefined;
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
  const transcriptPath = sessionId
    ? resolveTranscriptPath({ key, sessionId, sessionFile, storePath: params.storePath })
    : undefined;

  const requestedModel =
    typeof entry.requestedModel === "string" && entry.requestedModel.trim() ? entry.requestedModel.trim() : undefined;

  const rawStatus = typeof entry.status === "string" ? entry.status : undefined;
  const runActive = isSessionLiveRunning({ sessionKey: key, sessionId });
  const status =
    rawStatus === "running" && !runActive && !isPostRestartGrace() && !isHarnessSession(key, entry)
      ? getTurnHoldForSession(key)
        ? "paused"
        : isSessionLiveQueued({ sessionKey: key, sessionId })
          ? "queued"
          : "idle"
      : rawStatus;

  return {
    key: params.displayKey,
    kind,
    channel: derivedChannel,
    ...(params.publicChat ? { publicChat: { agentId: resolveAgentIdFromSessionKey(key) } } : {}),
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
    ...(requestedModel ? { requestedModel } : {}),
    contextTokens: typeof entry.contextTokens === "number" ? entry.contextTokens : undefined,
    totalTokens: typeof entry.totalTokens === "number" ? entry.totalTokens : undefined,
    estimatedCostUsd: typeof entry.estimatedCostUsd === "number" ? entry.estimatedCostUsd : undefined,
    status,
    startedAt: typeof entry.startedAt === "number" ? entry.startedAt : undefined,
    endedAt: typeof entry.endedAt === "number" ? entry.endedAt : undefined,
    runtimeMs: typeof entry.runtimeMs === "number" ? entry.runtimeMs : undefined,
    childSessions: Array.isArray(entry.childSessions)
      ? entry.childSessions
          .filter((value): value is string => typeof value === "string")
          .map((value) =>
            resolveDisplaySessionKey({
              key: value,
              alias: main.alias,
              mainKey: main.mainKey,
              mainTargetKey: main.mainSessionKey,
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
    providerAccount: sessionAccountFor(readSessionAccount(entry.providerAccount), params.sandboxed === true),
    transcriptPath,
  };
}

/** A session's account as a reader may see it: a sandboxed reader gets the stand-ins of both ids. */
function sessionAccountFor(account: SessionAccount | undefined, sandboxed: boolean): SessionAccount | undefined {
  if (!account || !sandboxed) {
    return account;
  }
  return {
    ...account,
    profileId: sandboxedAccountRef(account.profileId),
    ...(account.override
      ? { override: { ...account.override, profileId: sandboxedAccountRef(account.override.profileId) } }
      : {}),
  };
}

/**
 * The last `messageLimit` messages of each row, tool messages left out, read
 * four at a time; a public chat's messages are projected fenced.
 */
export async function attachRecentMessages(params: {
  targets: Array<{ row: SessionListRow; resolvedKey: string; publicChat: boolean }>;
  messageLimit: number;
  callGateway: typeof callGateway;
  /** The reader's exec runs in a sandbox. */
  sandboxed?: boolean;
  /** The reader is not owner-authorized (sandboxed, outside turn, or non-owner caller). */
  nonOwnerReader?: boolean;
}): Promise<void> {
  const { targets, messageLimit } = params;
  if (messageLimit <= 0 || targets.length === 0) {
    return;
  }
  let index = 0;
  const worker = async () => {
    while (true) {
      const next = index;
      index += 1;
      if (next >= targets.length) {
        return;
      }
      const target = targets[next];
      const history = await params.callGateway<{ messages: Array<unknown> }>({
        method: "chat.history",
        params: { sessionKey: target.resolvedKey, limit: messageLimit },
      });
      // As `sessions_history` does: why a contact's message failed is the owner's to read.
      const historyMessages = Array.isArray(history?.messages) ? history.messages : [];
      const transcriptMessages = params.nonOwnerReader
        ? filterTranscriptMessagesForNonOwner(historyMessages, { omitOutsideTurnNotices: true })
        : historyMessages.filter((message) => !isCardOnlyFailureEntry(message));
      // A sandboxed reader gets what `sessions_history` gives it: no card-only entry, no names from an entry's data.
      const rawMessages = params.sandboxed
        ? historyForSandboxedReader(transcriptMessages, standInsInText)
        : transcriptMessages;
      const filtered = stripToolMessages(rawMessages);
      const last = filtered.length > messageLimit ? filtered.slice(-messageLimit) : filtered;
      target.row.messages = target.publicChat
        ? last.map((message) => projectPublicChatMessage(message, target.resolvedKey))
        : last;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, targets.length) }, () => worker()));
}
