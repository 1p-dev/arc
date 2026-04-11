import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useJobsApi } from "@/gateway/jobsApi";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { parseFlow } from "@flowdown/parser.js";
import { buildFlowView, type FlowView } from "@flowdown/parseBlocks.js";
import { diffFlow, type FlowDiff } from "@flowdown/diffFlow.js";
import type { ParsedFlow } from "@flowdown/types.js";

// ---------------------------------------------------------------------------
// useFlowdownFile
// ---------------------------------------------------------------------------
//
// Load a .flow.md file from a workspace and keep it in sync with LLM edits.
//
// Subscribes to `workspace.files.updated` events on the orchestration stream,
// filters for the specific file, and debounces re-fetches. On reload, compares
// the old and new parsed flow and reports a FlowDiff so the visualiser can
// animate added/changed/removed steps.

// Short debounce: flow edits should feel snappy. The upstream poll interval
// is 2.5s, so saving 750ms here is meaningful.
const EVENT_DEBOUNCE_MS = 250;

function decodeBase64ToBytes(base64: string): Uint8Array {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  return bytes;
}

function decodeText(base64: string): string {
  const bytes = decodeBase64ToBytes(base64);
  // Strip BOM if present
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.slice(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes);
  }
  return new TextDecoder().decode(bytes);
}

interface UseFlowdownFileResult {
  parsedFlow: ParsedFlow | null;
  flowView: FlowView | null;
  /** Raw file content as last loaded. Used for in-place line splicing
   *  when the operator edits a step body in the detail panel. */
  rawContent: string | null;
  loading: boolean;
  error: string | null;
  /** Diff between the previous parsedFlow and the current one. Null on first load. */
  diff: FlowDiff | null;
  /** Bump to force a manual refetch. */
  refresh: () => void;
}

export function useFlowdownFile(
  workspaceId: string,
  path: string,
): UseFlowdownFileResult {
  const api = useJobsApi();

  const [parsedFlow, setParsedFlow] = useState<ParsedFlow | null>(null);
  const [rawContent, setRawContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [diff, setDiff] = useState<FlowDiff | null>(null);

  // Revision counter bumped by file-change events to force reload
  const [revision, setRevision] = useState(0);
  const revisionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const bumpRevision = useCallback(() => {
    if (revisionTimerRef.current) clearTimeout(revisionTimerRef.current);
    revisionTimerRef.current = setTimeout(() => {
      revisionTimerRef.current = null;
      setRevision((r) => r + 1);
    }, EVENT_DEBOUNCE_MS);
  }, []);

  const loadIdRef = useRef(0);
  const hasLoadedOnce = useRef(false);
  const prevFlowRef = useRef<ParsedFlow | null>(null);

  // Reset when the target changes
  useEffect(() => {
    hasLoadedOnce.current = false;
    prevFlowRef.current = null;
    setParsedFlow(null);
    setDiff(null);
    setError(null);
  }, [workspaceId, path]);

  // Fetch + parse effect
  useEffect(() => {
    if (!workspaceId || !path) return;
    const id = ++loadIdRef.current;
    if (!hasLoadedOnce.current) setLoading(true);
    setError(null);

    api
      .downloadNamedWorkspaceFile(workspaceId, path)
      .then((result) => {
        if (loadIdRef.current !== id) return;
        const text = decodeText(result.contentBase64);
        const fileName = path.split(/[\\/]/).pop() || path;
        const nextFlow = parseFlow(text, fileName);
        const prev = prevFlowRef.current;
        const nextDiff = diffFlow(prev, nextFlow);
        prevFlowRef.current = nextFlow;
        setParsedFlow(nextFlow);
        setRawContent(text);
        setDiff(nextDiff.hasChanges ? nextDiff : null);
        hasLoadedOnce.current = true;
        setLoading(false);
      })
      .catch((err) => {
        if (loadIdRef.current !== id) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
  }, [workspaceId, path, api, revision]);

  // Live reload: listen for workspace file change events for THIS file only
  const handleEvent = useCallback(
    (event: { type: string; workspaceId?: string; payload?: { path?: string; action?: string } }) => {
      if (event.type !== "workspace.files.updated") return;
      if (event.workspaceId !== workspaceId) return;
      // Path filter: only bump if the payload path matches ours (or is absent, meaning broad update)
      const payloadPath = event.payload?.path;
      if (payloadPath && payloadPath !== path) return;
      bumpRevision();
    },
    [workspaceId, path, bumpRevision],
  );

  useOrchestrationEvents(handleEvent);

  const refresh = useCallback(() => setRevision((r) => r + 1), []);

  const flowView = useMemo(
    () => (parsedFlow ? buildFlowView(parsedFlow) : null),
    [parsedFlow],
  );

  return { parsedFlow, flowView, rawContent, loading, error, diff, refresh };
}
