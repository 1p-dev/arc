import { Type } from "@sinclair/typebox";
import { holdHarnessSessionSecret } from "../../acp/harness-client/session-secrets.js";
import { getPublicBaseUrl } from "../../flowdown/runtime/capabilities.js";
import { createEndpoint } from "../../infra/webhook-endpoints.js";
import { readHarnessSessionMcpAccess } from "../../mcp-server/harness-session/credential.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { mintRunNoticeUrl, RUN_NOTICE_LIMITS, type RunNoticeMintDeps } from "../../run-notice/mint.js";
import { RUN_RESULT_STATUSES } from "../../run-notice/payload.js";
import { buildRedactedRunNoticeMetadata } from "../../run-notice/redact.js";
import { type TurnOrigin, turnProvenanceStamp } from "../../sessions/message-origin.js";
import { isAcpSessionKey } from "../../sessions/session-key-utils.js";
import { createSensitiveToolResultDetails } from "../sensitive-tool-result.js";
import { readRunTurnOrigin } from "../turn-origin.js";
import { toolErrorResult } from "./registry/tool-result.js";

/**
 * `run_notice`: a one-use URL that a run on another machine (a test runner, a
 * build, any long command) posts its result to when it ends, which arrives in
 * this session as a notice and wakes it, whether its turn was cut short, is
 * still going, or ended long ago (`run-notice/`). The session is always the
 * run's own; no parameter names another. Loadable by every active agent and
 * served to a coding harness on its MCP, never force-loaded; refused to a
 * sandboxed session, as `lock` is.
 */

export const RUN_NOTICE_TOOL_NAME = "run_notice";

const DESCRIPTION =
  "Get a one-use URL that a long run on another machine (a test runner, a build) posts its result to when it ends; the result then arrives in this chat as a notice and wakes it, even if your turn was cut short or ended. " +
  "Hand it to the run in its environment, never in a command line or a committed file: the URL is the credential. For the arc's runners: RUN_ON_NOTIFY_URL=<url> before run-on.sh, or LOCK_NOTIFY_URL=<url> before lock.sh run, or bash scripts/runners/notify-result.sh <url> <status> for anything else. " +
  `The run POSTs JSON: status (${RUN_RESULT_STATUSES.join(", ")}), and optionally rc, sha, runner, seconds, log (a path), task and check (a short label of what ran). It takes one post and expires (expires_minutes, default ${RUN_NOTICE_LIMITS.defaultMinutes}); if no result came by then, this chat is told.`;

export const RunNoticeInput = Type.Object(
  {
    expires_minutes: Type.Optional(
      Type.Number({
        exclusiveMinimum: 0,
        maximum: RUN_NOTICE_LIMITS.maxMinutes,
        description: `How long the URL stays usable if nothing posts to it (default ${RUN_NOTICE_LIMITS.defaultMinutes}).`,
      }),
    ),
  },
  { additionalProperties: false },
);

const DEFAULT_DEPS: RunNoticeMintDeps = { now: Date.now, publicBaseUrl: getPublicBaseUrl, create: createEndpoint };

export function createRunNoticeTool(
  ctx: { sessionKey?: string; sandboxed?: boolean; runId?: string; origin?: TurnOrigin },
  deps: RunNoticeMintDeps = DEFAULT_DEPS,
) {
  return {
    name: RUN_NOTICE_TOOL_NAME,
    label: "Run notice",
    description: DESCRIPTION,
    parameters: RunNoticeInput,
    async execute(_toolCallId: string, params: Record<string, unknown>) {
      const sessionKey = ctx.sessionKey?.trim();
      if (!sessionKey) {
        return toolErrorResult("no_session", "This run has no session for a notice to reach.");
      }
      if (ctx.sandboxed) {
        return toolErrorResult("sandbox_forbidden", "A sandboxed session cannot take notices from other machines.");
      }
      const minutes = typeof params.expires_minutes === "number" ? params.expires_minutes : undefined;
      const hasTurn = Boolean(ctx.origin || ctx.runId?.trim());
      const creatorStamp = hasTurn ? turnProvenanceStamp(ctx.origin ?? readRunTurnOrigin(ctx.runId)) : undefined;
      const minted = mintRunNoticeUrl(
        {
          sessionKey,
          agentId: resolveAgentIdFromSessionKey(sessionKey),
          ...(minutes !== undefined ? { minutes } : {}),
          ...(hasTurn ? { originRecorded: true, ...creatorStamp } : {}),
        },
        deps,
      );
      if (!minted.ok) {
        // Each code by name, so the refusal census reads them where they are made.
        return minted.error === "no_public_address"
          ? toolErrorResult("no_public_address", minted.message)
          : toolErrorResult("invalid_params", minted.message);
      }
      const expiresAtIso = new Date(minted.expiresAt).toISOString();
      const ttlMs = Math.max(0, minted.expiresAt - deps.now());
      const secretExpiresAt = ttlMs > 0 ? Date.now() + ttlMs : undefined;
      // Only ACP/harness sessions read `harnessSessionSecrets` (embedded sessions
      // redact at persist time via `session-tool-result-guard.ts`), so skip holding
      // unread entries for embedded session keys.
      if (secretExpiresAt !== undefined && (isAcpSessionKey(sessionKey) || readHarnessSessionMcpAccess(sessionKey))) {
        holdHarnessSessionSecret(sessionKey, minted.url, { expiresAt: secretExpiresAt });
        try {
          const pathSegment = decodeURIComponent(new URL(minted.url).pathname.split("/").filter(Boolean).at(-1) ?? "");
          if (pathSegment.length >= 8) {
            holdHarnessSessionSecret(sessionKey, pathSegment, { expiresAt: secretExpiresAt });
          }
        } catch {
          // Malformed URL fallback: the full URL above is already held.
        }
      }
      const livePayload = {
        status: "ok",
        // Not secret: the URL's last segment is the credential, not this id. A journal wait names the run by it.
        id: minted.id,
        url: minted.url,
        expiresAt: expiresAtIso,
        message:
          "Give the URL to the run in its environment only (or write it straight into the run's env file). " +
          "The URL is shown live once in this turn only and appears redacted in saved history. " +
          "When it posts, its result reaches this chat as a notice: you need not wait for the run inside your turn.",
      };
      const redactedMetadata = buildRedactedRunNoticeMetadata({
        id: minted.id,
        expiresAt: expiresAtIso,
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(livePayload, null, 2) }],
        details: createSensitiveToolResultDetails(livePayload, {
          text: JSON.stringify(redactedMetadata, null, 2),
          details: redactedMetadata,
        }),
      };
    },
  };
}
