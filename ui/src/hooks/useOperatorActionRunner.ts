import { useCallback, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { useGateway } from "@/gateway/hooks";
import { useJobsApi, type OperatorActionClaim, type OperatorRequest, type OperatorRequestAction } from "@/gateway/jobsApi";
import { assignInitialSessionProject } from "@/monitors/projects";
import { createChatKickoffSessionKey, navigateToChatKickoff } from "@/lib/chatKickoff";
import { useSelectProjectForNavigation } from "@/hooks/useProjectAwareNavigate";
import { useSiteAssist } from "@/site-assist/SiteAssistContext";

/** The server's one-winner lease on an action prompt: claim it, then finalise it once done, or release it on failure. */
export type OperatorActionLease = {
  claimAction: (requestId: string) => Promise<OperatorActionClaim>;
  finaliseAction: (requestId: string, claimToken: string) => Promise<void>;
  releaseAction: (requestId: string, claimToken: string) => Promise<void>;
};

/**
 * A page path an action prompt may open: one of this app's own paths, read as the browser will read it. A leading
 * "//", a backslash (browsers read "/\\x" as "//x"), or a control or space character could carry the router to another
 * site, so the path must have no backslash, control or space, and must resolve to this origin. Returns the path to
 * navigate to (path, query and hash as resolved), or null.
 */
export function safeAppPath(path: unknown): string | null {
  if (typeof path !== "string" || !path.startsWith("/") || path[1] === "/" || path[1] === "\\") return null;
  for (let i = 0; i < path.length; i += 1) {
    const code = path.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || path[i] === "\\") return null;
  }
  const origin = typeof window !== "undefined" && window.location?.origin ? window.location.origin : "http://app.invalid";
  try {
    const url = new URL(path, origin);
    if (url.origin !== origin) return null;
    const resolved = `${url.pathname}${url.search}${url.hash}`;
    // Resolving dot segments can itself make "//host" ("/x/..//evil" → "//evil"), which the router would read as
    // another site: the path handed on must pass the same start rule as the one given.
    return resolved.startsWith("/") && resolved[1] !== "/" && resolved[1] !== "\\" ? resolved : null;
  } catch {
    return null;
  }
}

/** What an action prompt does, if this request carries one the app can run. */
export function runnableAction(req: Pick<OperatorRequest, "action"> | null | undefined): OperatorRequestAction | null {
  const action = req?.action;
  if (!action) return null;
  if (action.kind === "open_path") return safeAppPath(action.path) !== null ? action : null;
  return action.kind === "open_chat" || action.kind === "site_assist" || action.kind === "restore_settings" ? action : null;
}

/**
 * Runs an inbox entry's action prompt (open a chat with a prompt, Help, open a page, restore settings), as the bell
 * ran them: the server's claim, the action, then finalise, or release on failure, so of every open window exactly
 * one runs it. Restoring settings is claimed and finished by the runtime itself. `onOpened` runs once the action
 * has taken the person somewhere (the Inbox closes).
 */
export function useOperatorActionRunner({ onOpened, lease }: { onOpened?: () => void; lease?: OperatorActionLease } = {}) {
  const api = useJobsApi();
  const gateway = useGateway();
  const navigate = useNavigate();
  const selectProjectForNavigation = useSelectProjectForNavigation();
  const { openWithPrompt } = useSiteAssist();
  const [openingRequestId, setOpeningRequestId] = useState<string | null>(null);
  // One action at a time, also between two presses in the same tick (state would only show the first next render).
  const busy = useRef(false);

  const claimAction = lease?.claimAction ?? api.claimOperatorRequestAction;
  const finaliseAction = lease?.finaliseAction ?? api.finaliseOperatorRequestAction;
  const releaseAction = lease?.releaseAction ?? api.releaseOperatorRequestAction;

  const canRun = useCallback((req: Pick<OperatorRequest, "action"> | null | undefined) => runnableAction(req) !== null, []);

  const runAction = useCallback(
    async (req: OperatorRequest) => {
      const action = runnableAction(req);
      if (!action || busy.current) return;
      busy.current = true;
      setOpeningRequestId(req.id);
      // The caller's "it opened" (the Inbox closes) never undoes or blocks the action, whatever it does.
      const opened = () => {
        try {
          onOpened?.();
        } catch {
          /* the action has run; a failing caller hook must not lose the navigation */
        }
      };
      if (action.kind === "restore_settings") {
        try {
          // The runtime claims and finishes the action itself; only it knows whether the restore was written.
          const result = await api.restoreSwappedSettings(req.id);
          if (result.ok) toast.success(result.message);
          else toast.error(result.message);
        } catch (error) {
          toast.error(error instanceof Error ? error.message : "Could not restore your settings.");
        } finally {
          busy.current = false;
          setOpeningRequestId(null);
        }
        return;
      }
      let claimToken: string | undefined;
      let finalised = false;
      try {
        const claim = await claimAction(req.id);
        claimToken = claim.claimToken; // secret-scan-ok -- short-lived action lease
        if (action.kind === "open_chat") {
          const projectId = action.projectId ?? req.projectId;
          const sessionKey = createChatKickoffSessionKey(action.agentId);
          if (projectId) await assignInitialSessionProject(gateway, sessionKey, projectId);
          // Consumed only once the target session is ready, before this browser moves on: the lease makes this the
          // single winning client across every open window.
          await finaliseAction(req.id, claimToken);
          finalised = true;
          opened();
          selectProjectForNavigation(projectId);
          navigateToChatKickoff(navigate, action.prompt, action.agentId, { sessionKey, hidden: action.hidden });
        } else if (action.kind === "site_assist") {
          await finaliseAction(req.id, claimToken);
          finalised = true;
          opened();
          openWithPrompt(action.prompt, { forceSend: true });
        } else if (action.kind === "open_path") {
          await finaliseAction(req.id, claimToken);
          finalised = true;
          opened();
          navigate(safeAppPath(action.path) as string);
        }
      } catch (error) {
        if (claimToken && !finalised) {
          await releaseAction(req.id, claimToken).catch(() => {});
        }
        const fallback =
          action.kind === "open_chat"
            ? "Could not start the Project review."
            : action.kind === "site_assist"
              ? "Could not open Help."
              : "Could not open this page.";
        toast.error(error instanceof Error ? error.message : fallback);
      } finally {
        busy.current = false;
        setOpeningRequestId(null);
      }
    },
    [api, claimAction, finaliseAction, gateway, navigate, onOpened, openWithPrompt, releaseAction, selectProjectForNavigation],
  );

  return { runAction, openingRequestId, canRun };
}
