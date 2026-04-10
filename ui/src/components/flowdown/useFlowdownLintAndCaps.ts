import { useCallback, useEffect, useRef, useState } from "react";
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
        const abs = `${localPath}/${path}`.replace(/\\/g, "/");

        // Call both gateway methods in parallel
        const [lintRes, capsRes] = await Promise.allSettled([
          gateway.request("flowdown.lint", { path: abs, structuralOnly: false }),
          gateway.request("flowdown.checkCapabilities", { path: abs, available }),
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
  }, [workspaceId, path, revision, manualRev]);

  return { ...state, refresh };
}
