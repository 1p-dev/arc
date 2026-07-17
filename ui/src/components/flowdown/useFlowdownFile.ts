import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useJobsApi } from "@/gateway/jobsApi";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { shouldReloadFilePreview } from "@/components/right-panel/preview-utils";
import { parseFlow } from "@flowdown/parser.js";
import { buildVisualGraph, type FlowGraph } from "@flowdown/visualGraph.js";
import { diffFlow, type FlowDiff } from "@flowdown/diffFlow.js";
import type { ParsedFlow } from "@flowdown/types.js";

// ---------------------------------------------------------------------------
// useFlowdownFile
// ---------------------------------------------------------------------------
//
// Loads a .flow.md file from a workspace and keeps it in sync with edits.
// Subscribes to `workspace.files.updated` events, debounces re-fetches,
// re-parses, and exposes the FlowGraph (card + line graph) for rendering.

const EVENT_DEBOUNCE_MS = 250;

function decodeBase64ToBytes(base64: string): Uint8Array {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  return bytes;
}

function decodeText(base64: string): string {
  const bytes = decodeBase64ToBytes(base64);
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
  flowGraph: FlowGraph | null;
  rawContent: string | null;
  loading: boolean;
  error: string | null;
  diff: FlowDiff | null;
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

  useEffect(() => {
    hasLoadedOnce.current = false;
    prevFlowRef.current = null;
    setParsedFlow(null);
    setDiff(null);
    setError(null);
  }, [workspaceId, path]);

  useEffect(() => {
    if (!workspaceId || !path) return;
    const id = ++loadIdRef.current;
    if (!hasLoadedOnce.current) setLoading(true);
    setError(null);

    // `flow.path` is stored absolute on disk; older gateways join it
    // against the workspace root, producing a doubled prefix. Strip
    // any absolute prefix down to the workspace-relative tail (the
    // first `flows/...` segment for FLOW.md files) before sending.
    const normalizedPath = path.startsWith("/")
      ? (path.match(/\/(flows\/.*)$/)?.[1] ?? path.replace(/^.*?\//, ""))
      : path;

    api
      .downloadNamedWorkspaceFile(workspaceId, normalizedPath)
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

  const handleEvent = useCallback(
    (event: { type: string; workspaceId?: string; payload?: Record<string, unknown> }) => {
      if (event.type !== "workspace.files.updated") return;
      if (event.workspaceId !== workspaceId) return;
      if (!shouldReloadFilePreview(event.payload, path)) return;
      bumpRevision();
    },
    [workspaceId, path, bumpRevision],
  );

  useOrchestrationEvents(handleEvent);

  const refresh = useCallback(() => setRevision((r) => r + 1), []);

  const flowGraph = useMemo(
    () => (parsedFlow ? buildVisualGraph(parsedFlow) : null),
    [parsedFlow],
  );

  return { parsedFlow, flowGraph, rawContent, loading, error, diff, refresh };
}
