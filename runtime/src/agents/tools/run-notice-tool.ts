import { Type } from "@sinclair/typebox";
import { holdHarnessSessionSecret } from "../../acp/harness-client/session-secrets.js";
import { getPublicBaseUrl } from "../../flowdown/runtime/capabilities.js";
import { createEndpoint, revokeEndpoint } from "../../infra/webhook-endpoints.js";
import { readHarnessSessionMcpAccess } from "../../mcp-server/harness-session/credential.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { mintRunNoticeUrl, RUN_NOTICE_LIMITS, type RunNoticeMintDeps } from "../../run-notice/mint.js";
import { RUN_RESULT_STATUSES } from "../../run-notice/payload.js";
import {
  formatRunNoticeRef,
  hasRemoteRunNoticeSink,
  writeRemoteRunNoticeUrlFile,
} from "../../run-notice/remote-url-file.js";
import { writeRunNoticeUrlFile } from "../../run-notice/url-file.js";
import { type TurnOrigin, turnProvenanceStamp } from "../../sessions/message-origin.js";
import { isAcpSessionKey } from "../../sessions/session-key-utils.js";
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
 *
 * The URL itself never reaches the model: the tool writes it to a file of its
 * own (`run-notice/url-file.ts`, mode 0600) and answers with the file's path,
 * so the answer is the same live and in saved history, and the run is handed
 * the path, never the URL.
 */

export const RUN_NOTICE_TOOL_NAME = "run_notice";

const DESCRIPTION =
  "Get a one-use URL that a long run on another machine (a test runner, a build) posts its result to when it ends; the result then arrives in this chat as a notice and wakes it, even if your turn was cut short or ended. " +
  "You never see the URL: it is written to a private file (mode 0600) on this session's machine (your paired computer for a paired coding harness, otherwise this installation's own machine), and you get the file's path plus a non-secret ref (run_notice:{<id>}). " +
  'Hand local runs the path (for example as an environment variable whose name ends in _FILE), or pipe < path into ssh for another host. For exec on a macOS or Linux paired computer (host: "node", POSIX shell), pass ref in env (for example env: { RUN_NOTICE_URL: "run_notice:{<id>}" }), never in command, and post without putting the URL on a command line (e.g. curl -K -). ' +
  "Never read, print or copy the file's contents: the URL is the credential. " +
  `The run POSTs JSON (Content-Type: application/json): status (${RUN_RESULT_STATUSES.join(", ")}), and optionally rc, sha, runner, seconds, log (a path), task and check (a short label of what ran). It takes one post and expires (expires_minutes, default ${RUN_NOTICE_LIMITS.defaultMinutes}); the file is removed once it is spent or expires, and if no result came by then, this chat is told.`;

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

export type RunNoticeToolDeps = RunNoticeMintDeps & {
  /** Writes the URL to its endpoint's own 0600 file on the gateway and returns the path (`run-notice/url-file.ts`). */
  writeUrlFile: (id: string, url: string) => string;
  /** Whether this session runs on a paired computer that accepts notice files directly (`run-notice/remote-url-file.ts`). */
  hasRemoteSink?: (sessionKey: string) => boolean;
  /** Writes the URL to an owner-only file on the session's paired computer and returns its path there. */
  writeRemoteUrlFile?: (sessionKey: string, id: string, url: string) => Promise<string>;
  /** Revokes an endpoint whose file could not be written, so no URL is left that nothing can hand on. */
  revoke: (id: string) => void;
};

const DEFAULT_DEPS: RunNoticeToolDeps = {
  now: Date.now,
  publicBaseUrl: getPublicBaseUrl,
  create: createEndpoint,
  writeUrlFile: (id, url) => writeRunNoticeUrlFile(id, url),
  hasRemoteSink: hasRemoteRunNoticeSink,
  writeRemoteUrlFile: writeRemoteRunNoticeUrlFile,
  revoke: (id) => {
    revokeEndpoint(id, "explicit");
  },
};

export const RUN_NOTICE_RESULT_MESSAGE =
  "The notice URL is in the file at path, on this installation's own machine, readable by its user only. " +
  "Give local runs the path (or pipe < path into ssh for another host), never the file's contents, and do not read or print the file: the URL is the credential. " +
  'For exec on a macOS or Linux paired computer (host: "node", POSIX shell), pass ref in env (never in command) so Sidekick injects it into the command\'s environment without putting it on a command line. ' +
  "When the run posts, its result reaches this chat as a notice: you need not wait for the run inside your turn.";

export const RUN_NOTICE_REMOTE_RESULT_MESSAGE =
  "The notice URL is in the file at path, on this session's paired computer, readable by its user only and removed when spent, expired, or when the stream ends. " +
  "Give local runs the path (or pipe < path into ssh for another host), never the file's contents, and do not read or print the file: the URL is the credential. " +
  "When the run posts, its result reaches this chat as a notice: you need not wait for the run inside your turn.";

export function createRunNoticeTool(
  ctx: { sessionKey?: string; sandboxed?: boolean; runId?: string; origin?: TurnOrigin },
  deps: RunNoticeToolDeps = DEFAULT_DEPS,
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
      const remote = Boolean(deps.hasRemoteSink?.(sessionKey));
      let urlFile: string;
      try {
        urlFile = remote
          ? await (deps.writeRemoteUrlFile ?? writeRemoteRunNoticeUrlFile)(sessionKey, minted.id, minted.url)
          : deps.writeUrlFile(minted.id, minted.url);
      } catch {
        try {
          deps.revoke(minted.id);
        } catch {
          // The expiry sweep ends it at the latest.
        }
        return toolErrorResult(
          "url_file_failed",
          remote
            ? "The notice could not be written to its private file on this session's paired computer, so no notice was made. Check the computer's connection or tell the operator."
            : "The notice could not be written to its private file on this installation, so no notice was made. Tell the operator.",
        );
      }
      const expiresAtIso = new Date(minted.expiresAt).toISOString();
      const ttlMs = Math.max(0, minted.expiresAt - deps.now());
      const secretExpiresAt = ttlMs > 0 ? Date.now() + ttlMs : undefined;
      // Should a harness read the file anyway, its output is scrubbed of the URL. Only
      // ACP/harness sessions read `harnessSessionSecrets` (embedded sessions redact the
      // URL's shape at persist time via `session-tool-result-guard.ts`), so skip holding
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
      // Nothing here is secret: the endpoint's id names the run for a journal wait,
      // and the path is only where the URL lies. So the answer is the same live and
      // in saved history.
      const payload = {
        status: "ok",
        id: minted.id,
        ref: formatRunNoticeRef(minted.id),
        path: urlFile,
        expiresAt: expiresAtIso,
        message: remote ? RUN_NOTICE_REMOTE_RESULT_MESSAGE : RUN_NOTICE_RESULT_MESSAGE,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
        details: payload,
      };
    },
  };
}
