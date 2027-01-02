import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import { isOwnerOperatorCaller } from "../gateway/server-methods/agent-config-writer.js";
import type { GatewayClient, GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { isWellFormedSessionKey, normalizeSessionKey } from "../sessions/session-key-utils.js";
import { withHostedFolders, type HostedSiteFolder, type ProjectAppWorkspace } from "./hosted-folders.js";
import type { PanelsService, PanelsServiceResult } from "./service.js";

/**
 * The browser's half of panels (private-repo/1p/plans/panels/, "The state"):
 *
 * - `panels.get { sessionKey }`, READ: the chat's tabs, `{ state }`. The owner's own page also gets a hosted site's
 *   folder (`hosted-folders.ts`).
 * - `panels.open { sessionKey, kind, title, source }`, `panels.focus`,
 *   `panels.close { sessionKey, tabId }` and `panels.saveView { sessionKey,
 *   tabId, view }`, WRITE: the person's own changes, made through the same
 *   service the agent's tool uses, and told to the agent silently.
 * - `panels.fileSaved { sessionKey, tabId, path }`, WRITE: the person edited
 *   and saved a file in a tab; the agent is told silently, so it reads it again.
 *
 * A refusal is an answer, not an error frame: `{ ok: false, code, message }`,
 * so the page can say what went wrong. Only a missing or malformed session key
 * is a request error.
 */

export const PANELS_GET_METHOD = "panels.get";
export const PANELS_OPEN_METHOD = "panels.open";
export const PANELS_FOCUS_METHOD = "panels.focus";
export const PANELS_CLOSE_METHOD = "panels.close";
export const PANELS_SAVE_VIEW_METHOD = "panels.saveView";
export const PANELS_FILE_SAVED_METHOD = "panels.fileSaved";

function readSessionKey(raw: unknown): string {
  const value = (raw as { sessionKey?: unknown } | null)?.sessionKey;
  if (typeof value !== "string") {
    return "";
  }
  const folded = normalizeSessionKey(value);
  return isWellFormedSessionKey(folded) ? folded : "";
}

function answer(
  result: PanelsServiceResult,
): { ok: true; state: unknown; tabId: string } | { ok: false; code: string; message: string } {
  return result.ok
    ? { ok: true, state: result.state, tabId: result.change.tab.id }
    : { ok: false, code: result.code, message: result.message };
}

export function createPanelsHandlers(params: {
  service: () => PanelsService;
  siteFolder: HostedSiteFolder;
  appWorkspace?: ProjectAppWorkspace;
}): GatewayRequestHandlers {
  const withSession =
    (
      handle: (sessionKey: string, p: Record<string, unknown>, client: GatewayClient | null) => unknown,
      opts?: { ownerOnly?: boolean },
    ): GatewayRequestHandlers[string] =>
    async ({ params: raw, respond, client }) => {
      if (opts?.ownerOnly && client && !isOwnerOperatorCaller(client)) {
        respond(true, {
          ok: false,
          code: "owner_only",
          message: "Only an owner connection may change chat panels.",
        });
        return;
      }
      const sessionKey = readSessionKey(raw);
      if (!sessionKey) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "sessionKey is required"));
        return;
      }
      try {
        respond(true, await handle(sessionKey, raw ?? {}, client));
      } catch (error) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)),
        );
      }
    };
  const operator = { actor: "operator" as const };

  return {
    [PANELS_GET_METHOD]: withSession(async (sessionKey, _p, client) => {
      const stored = params.service().get(sessionKey);
      const state = await withHostedFolders(stored.state, client, params.siteFolder, params.appWorkspace);
      return { exists: stored.exists, state };
    }),
    [PANELS_OPEN_METHOD]: withSession(
      async (sessionKey, p) =>
        answer(
          await params.service().open({
            sessionKey,
            kind: p.kind,
            title: p.title,
            source: p.source && typeof p.source === "object" ? (p.source as Record<string, unknown>) : {},
            opener: operator,
            fresh: p.fresh === true,
          }),
        ),
      { ownerOnly: true },
    ),
    [PANELS_FOCUS_METHOD]: withSession(
      (sessionKey, p) => answer(params.service().focus({ sessionKey, tabId: p.tabId, opener: operator })),
      { ownerOnly: true },
    ),
    [PANELS_CLOSE_METHOD]: withSession(
      (sessionKey, p) => answer(params.service().close({ sessionKey, tabId: p.tabId, opener: operator })),
      { ownerOnly: true },
    ),
    [PANELS_SAVE_VIEW_METHOD]: withSession(
      (sessionKey, p) => answer(params.service().saveView({ sessionKey, tabId: p.tabId, view: p.view })),
      { ownerOnly: true },
    ),
    [PANELS_FILE_SAVED_METHOD]: withSession(
      (sessionKey, p) => answer(params.service().fileSaved({ sessionKey, tabId: p.tabId, path: p.path })),
      { ownerOnly: true },
    ),
  };
}
