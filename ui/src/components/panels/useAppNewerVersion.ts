import { useCallback, useEffect, useRef, useState } from "react";
import { getApp } from "@/components/apps/apps-registry-api";
import type { AppSessionState } from "@/components/apps/useAppSession";
import { useGateway } from "@/gateway/hooks";
import { getOrchestrationEventStream } from "@/gateway/orchestrationEvents";
import { appAddress } from "@/lib/app-routes";

function appFolderChanged(payload: Record<string, unknown> | undefined, appName: string): boolean {
  if (!payload || payload.pathsTruncated === true || !appName) return false;
  return [payload.path, ...(Array.isArray(payload.paths) ? payload.paths : [])].some((raw) => {
    const p = typeof raw === "string" ? raw.trim().replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "").split("/").filter(Boolean) : [];
    return p.length >= 3 && p[0] === "apps" && p[1] === appName && !p.some((part) => part.startsWith("."));
  });
}

export function useAppNewerVersion(appName: string, appProjectId: string | null | undefined, sessionKey?: string, workspaceId?: string, reloadAt = 0) {
  const gateway = useGateway();
  const [newerVersion, setNewerVersion] = useState(false);
  const rev = useRef({ seen: "", pending: "", syncing: false, recheck: false, seq: 0, reloadAt });
  useEffect(() => {
    if (sessionKey && appProjectId && reloadAt > rev.current.reloadAt) setNewerVersion(true);
    rev.current.reloadAt = reloadAt;
  }, [appProjectId, reloadAt, sessionKey]);
  const checkRev = useCallback((sync = false) => {
    if (!appProjectId || !appName) return;
    if (!sync && rev.current.syncing) return void (rev.current.recheck = true);
    const seq = ++rev.current.seq;
    if (sync) rev.current = { ...rev.current, syncing: true, recheck: false, seq };
    void getApp((m, p) => gateway.request(m, p), appAddress(appName, appProjectId)).then((a) => {
      if (seq !== rev.current.seq) return;
      if (sync) {
        const again = rev.current.recheck;
        rev.current = { ...rev.current, syncing: false, recheck: false, seen: a.revision || rev.current.seen };
        if (again) checkRev();
      } else if (a.revision && rev.current.seen && a.revision !== rev.current.seen) {
        rev.current.pending = a.revision;
        setNewerVersion(true);
      }
    }, () => seq === rev.current.seq && sync && (rev.current.syncing = false));
  }, [appName, appProjectId, gateway]);
  const onAppState = useCallback((state: AppSessionState) => {
    if (state.status !== "ready") return;
    const pending = state.app.revision && rev.current.pending && rev.current.pending !== state.app.revision ? rev.current.pending : "";
    rev.current = { ...rev.current, seen: state.app.revision ?? "", pending, syncing: false, recheck: false, seq: rev.current.seq + 1 };
    if (!pending) setNewerVersion(false);
  }, []);
  const clearNewer = useCallback(() => {
    setNewerVersion(false);
    if (rev.current.pending) rev.current = { ...rev.current, seen: rev.current.pending, pending: "", syncing: false, recheck: false, seq: rev.current.seq + 1 };
    else checkRev(true);
  }, [checkRev]);
  useEffect(() => {
    if (!sessionKey || !appProjectId || !workspaceId || !appName) return;
    return getOrchestrationEventStream(gateway).subscribe((e) => {
      if (e.type === "workspace.files.updated" && e.workspaceId === workspaceId && appFolderChanged(e.payload, appName)) checkRev();
    });
  }, [appName, appProjectId, checkRev, gateway, sessionKey, workspaceId]);
  return { newerVersion, onAppState, clearNewer };
}
