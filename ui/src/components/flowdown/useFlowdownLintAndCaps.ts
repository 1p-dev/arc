import { useCallback, useEffect, useRef, useState } from "react";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { useJobsApi } from "@/gateway/jobsApi";

// ---------------------------------------------------------------------------
// useFlowdownLintAndCaps
// ---------------------------------------------------------------------------
//
// Calls the two gateway methods added in Flowdown v1.3:
//   - flowdown.lint             returns lint results with C1-C5 + Q1 rule codes
//   - flowdown.checkCapabilities returns declared + implicit requirement report
//
// Both handlers on the server expect an ABSOLUTE filesystem path. The UI
// only knows { workspaceId, path }, so we resolve workspaceId -> local root
// via the existing workspace.get RPC and splice the relative path onto it.
//
// Runs on mount and whenever the revision counter bumps (caller forces a
// refresh after file edits). Both calls are fire-and-forget - failures
// surface via the `error` field but do not throw.

export interface LintResultEntry {
  rule: string;
  status: "pass" | "error" | "warning" | "skip";
  message: string;
  step?: string | null;
  line?: number | null;
  fix?: string | null;
}

export interface LintReport {
  file: string;
  flow: string | null;
  pass1: { results: LintResultEntry[] };
  pass2: { results: LintResultEntry[]; skipped: boolean };
  errors: number;
  warnings: number;
  result: "PASS" | "FAIL";
}

export interface CapabilityEntry {
  id: string;
  kind: string;
  name: string;
  description: string;
  available: boolean;
  note?: string;
}

export interface CapabilityReport {
  file: string;
  flow: string;
  declared: CapabilityEntry[];
  implicit: CapabilityEntry[];
  missing: number;
  ready: boolean;
}

interface State {
  lint: LintReport | null;
  capabilities: CapabilityReport | null;
  loading: boolean;
  error: string | null;
}

const INITIAL: State = { lint: null, capabilities: null, loading: false, error: null };

/**
 * Fetch lint + capability report for a flow file. Re-runs when the
 * revision counter changes.
 *
 * @param workspaceId The workspace containing the flow file
 * @param path        Workspace-relative path to the .flow.md
 * @param revision    Bump to force a refetch (caller correlates with the
 *                    file-change revision from useFlowdownFile so lint
 *                    re-runs when the LLM edits the flow)
 * @param available   Optional list of available capability IDs to pass
 *                    to the capability check. Empty array = everything
 *                    reported missing.
 */
export function useFlowdownLintAndCaps(
  workspaceId: string,
  path: string,
  revision: number,
  available: string[] = [],
): State & { refresh: () => void } {
  const gateway = useGateway();
  const api = useJobsApi();
  const { enabled: projectsEnabled, selectedProjectId } = useProject();
  const projectId = projectsEnabled ? selectedProjectId : undefined;
  const [state, setState] = useState<State>(INITIAL);
  const [manualRev, setManualRev] = useState(0);
  const loadIdRef = useRef(0);

  const refresh = useCallback(() => setManualRev((r) => r + 1), []);

  useEffect(() => {
    if (!workspaceId || !path) return;
    let cancelled = false;
    const id = ++loadIdRef.current;

    (async () => {
      setState((s) => ({ ...s, loading: true, error: null }));
      try {
        // Resolve workspace -> absolute path. getNamedWorkspace returns
        // NamedWorkspaceDetail whose inner `workspace` field carries
        // localPath. Bail out cleanly if we cannot resolve.
        const detail = await api.getNamedWorkspace(workspaceId);
        if (cancelled || loadIdRef.current !== id) return;
        const localPath = detail?.workspace?.localPath;
        if (!localPath) {
          setState({
            lint: null,
            capabilities: null,
            loading: false,
            error: "workspace has no local path",
          });
          return;
        }

        // Normalise the incoming path and build the absolute path carefully:
        //   - if `path` is already an absolute filesystem path, use it as-is
        //   - if `path` already contains the localPath prefix, use it as-is
        //   - otherwise join localPath + path
        //
        // This matters because openFlowdown can be called with either an
        // absolute or a workspace-relative path depending on who opened it
        // (tool completion, operator click, etc.) and the lint/caps gateway
        // handlers require an absolute path.
        const normLocal = localPath.replace(/\\/g, "/").replace(/\/+$/, "");
        const normPath = path.replace(/\\/g, "/");
        let abs: string;
        if (normPath.startsWith("/") || /^[a-zA-Z]:\//.test(normPath)) {
          // Already absolute (unix or windows)
          abs = normPath;
        } else if (normPath.startsWith(normLocal + "/") || normPath === normLocal) {
          // Already rooted at localPath
          abs = normPath;
        } else {
          abs = `${normLocal}/${normPath.replace(/^\/+/, "")}`;
        }

        // Call both gateway methods in parallel. Pass workspaceId alongside
        // the path so the server can resolve double-joined paths or use
        // the relative path directly if the UI's join was wrong.
        const [lintRes, capsRes] = await Promise.allSettled([
          gateway.request("flowdown.lint", {
            path: abs,
            workspaceId,
            projectId,
            structuralOnly: false,
          }),
          gateway.request("flowdown.checkCapabilities", { path: abs, workspaceId, available }),
        ]);

        if (cancelled || loadIdRef.current !== id) return;

        let lint: LintReport | null = null;
        let capabilities: CapabilityReport | null = null;
        let firstError: string | null = null;

        if (lintRes.status === "fulfilled") {
          if (lintRes.value.ok) {
            lint = lintRes.value.payload as LintReport;
          } else {
            firstError = (lintRes.value.payload as { message?: string })?.message || "lint failed";
          }
        } else {
          firstError = lintRes.reason?.message || "lint rejected";
        }

        if (capsRes.status === "fulfilled") {
          if (capsRes.value.ok) {
            capabilities = capsRes.value.payload as CapabilityReport;
          } else if (!firstError) {
            firstError = (capsRes.value.payload as { message?: string })?.message || "capability check failed";
          }
        } else if (!firstError) {
          firstError = capsRes.reason?.message || "capability check rejected";
        }

        setState({ lint, capabilities, loading: false, error: firstError });
      } catch (err) {
        if (cancelled || loadIdRef.current !== id) return;
        setState({
          lint: null,
          capabilities: null,
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, path, revision, manualRev, projectId]);

  return { ...state, refresh };
}
