import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import {
  applyApprovalsEdit,
  getExecApprovals,
  readAgentPermissions,
  type AgentPermissionView,
  type ApprovalsEdit,
  type ExecApprovalsFile,
  type ExecApprovalsSnapshot,
} from "@/gateway/execPermissions";
import { setAgentTools, useAgentTools } from "@/monitors/hooks";
import type { PermissionMode, PermissionModeChoice } from "@/lib/permissionModes";

/**
 * One agent's permissions, as the Permissions tab and its sub-tab pill need
 * them: the stored mode and programs (exec-approvals.json) and the tool changes
 * made on Advanced > Tools, which together decide whether the agent reads as a
 * preset or as "Custom (from <preset>)".
 *
 * The approvals file is one file for the whole instance, so its last snapshot
 * is cached at module level: revisiting any agent's tab paints at once and the
 * read only refreshes it.
 */

let cachedSnapshot: ExecApprovalsSnapshot | null = null;

/** Test seam: forget the cached snapshot between cases. */
export function resetAgentPermissionsCache(): void {
  cachedSnapshot = null;
}

export type ToolChanges = { group: string; alsoAllow: string[]; deny: string[] };

export type AgentPermissionDisplay = { mode: PermissionModeChoice; customFrom: PermissionMode | null };

/** A save either landed or says why not, in words the tab can show. */
export type SaveResult = { ok: boolean; error?: string };

export type AgentPermissions = {
  loading: boolean;
  error: string | null;
  saving: boolean;
  view: AgentPermissionView | null;
  /** The whole approvals file as last read, for a change that reaches every agent (Chat settings' Default for all agents). */
  file: ExecApprovalsFile | null;
  /** Tools allowed or denied on Advanced > Tools, when there are any. */
  toolChanges: ToolChanges | null;
  /** Blocked programs plus tool changes: what makes the mode Custom. */
  changeCount: number;
  /** What the badge and the control show, or null before a mode is known. */
  display: AgentPermissionDisplay | null;
  /** Save one change to the approvals file. */
  apply: (edit: ApprovalsEdit) => Promise<SaveResult>;
  /** Take the agent's Tools-tab additions and removals away, keeping its group. */
  clearToolChanges: () => Promise<SaveResult>;
  refetch: () => Promise<void>;
};

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * `tools: false` leaves the agent's Tools-tab changes unread: Chat settings reads the approvals file for the default
 * for all agents even when the chat's agent is one the levels do not govern, whose tools are not this file's business.
 */
export function useAgentPermissions(agentId: string, enabled: boolean, options: { tools?: boolean } = {}): AgentPermissions {
  const gateway = useGateway();
  const [snapshot, setSnapshot] = useState<ExecApprovalsSnapshot | null>(() => (enabled ? cachedSnapshot : null));
  const [error, setError] = useState<string | null>(null);
  // Opening the tab later paints the cached snapshot in the same commit.
  const [seededEnabled, setSeededEnabled] = useState(enabled);
  if (seededEnabled !== enabled) {
    setSeededEnabled(enabled);
    if (enabled && snapshot === null && cachedSnapshot) setSnapshot(cachedSnapshot);
  }
  const [saving, setSaving] = useState(false);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  const readTools = enabled && options.tools !== false;
  const tools = useAgentTools(readTools ? agentId : "");

  const remember = useCallback((next: ExecApprovalsSnapshot) => {
    cachedSnapshot = next;
    snapshotRef.current = next;
    setSnapshot(next);
  }, []);

  const refetch = useCallback(async () => {
    if (!enabled || gateway.status !== "connected") return;
    try {
      remember(await getExecApprovals(gateway));
      setError(null);
    } catch (failure) {
      setError(errorMessage(failure, "Could not read the permission settings."));
    }
  }, [enabled, gateway, remember]);

  useEffect(() => {
    if (!enabled) return;
    void refetch();
    const offStatus = gateway.onStatus((status) => {
      if (status === "connected") void refetch();
    });
    // An Always answered on a card adds a program while the tab is open.
    const offResolved = gateway.on("exec.approval.resolved", () => void refetch());
    return () => {
      offStatus();
      offResolved();
    };
  }, [enabled, gateway, refetch]);

  const apply = useCallback(
    async (edit: ApprovalsEdit): Promise<SaveResult> => {
      setSaving(true);
      try {
        const current = snapshotRef.current ?? (await getExecApprovals(gateway));
        remember(await applyApprovalsEdit(gateway, current, edit));
        return { ok: true };
      } catch (failure) {
        // Show the file as it really is now, not as this save hoped it would be.
        void refetch();
        return { ok: false, error: errorMessage(failure, "Could not save the permission settings.") };
      } finally {
        setSaving(false);
      }
    },
    [gateway, refetch, remember],
  );

  const toolState = readTools ? tools.state : null;
  const toolChanges = useMemo<ToolChanges | null>(() => {
    if (!toolState || toolState.policySource !== "operator-override" || !toolState.group) return null;
    if (toolState.alsoAllow.length === 0 && toolState.deny.length === 0) return null;
    return { group: toolState.group, alsoAllow: toolState.alsoAllow, deny: toolState.deny };
  }, [toolState]);

  const refetchTools = tools.refetch;
  const clearToolChanges = useCallback(async (): Promise<SaveResult> => {
    if (!toolChanges) return { ok: true };
    try {
      await setAgentTools(gateway, agentId, { group: toolChanges.group, alsoAllow: [], deny: [] });
      await refetchTools();
      return { ok: true };
    } catch (failure) {
      return { ok: false, error: errorMessage(failure, "Could not clear the tool changes.") };
    }
  }, [agentId, gateway, refetchTools, toolChanges]);

  const view = useMemo(
    () => (enabled && snapshot ? readAgentPermissions(snapshot.file, agentId) : null),
    [agentId, enabled, snapshot],
  );
  const changeCount = (view?.blockedCount ?? 0) + (toolChanges ? toolChanges.alsoAllow.length + toolChanges.deny.length : 0);
  const display = useMemo<AgentPermissionDisplay | null>(() => {
    if (!view?.mode) return null;
    return changeCount > 0 ? { mode: "custom", customFrom: view.mode } : { mode: view.mode, customFrom: null };
  }, [changeCount, view?.mode]);

  return {
    loading: enabled && snapshot === null && error === null,
    error,
    saving,
    view,
    file: enabled ? (snapshot?.file ?? null) : null,
    toolChanges,
    changeCount,
    display,
    apply,
    clearToolChanges,
    refetch,
  };
}
