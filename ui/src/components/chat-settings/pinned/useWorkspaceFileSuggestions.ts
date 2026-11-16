import { useEffect, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import type { PinnedPlace } from "./pins-answer";

/** How many files the field offers at once. */
export const SUGGESTIONS_SHOWN = 8;
const DEBOUNCE_MS = 250;
/** The fewest characters of a name searched for: one letter matches nearly every file, and costs a walk of the tree. */
const MIN_PART = 2;

type FilesRoot = NonNullable<PinnedPlace["filesRoot"]>;

/**
 * What to ask the workspace for, from what the person typed: the folder part of the path narrows the search, and
 * the last part is matched against file names. A glob (`*part*`) keeps the runtime's search to names: a plain query
 * also reads every file's contents, which a field that searches on each key must not ask for
 * (runtime/src/workspaces/files.ts `searchWorkspace`).
 */
export function suggestionQuery(root: FilesRoot, typed: string): { path: string; query: string } | null {
  const cleaned = typed.trim().replace(/^\.\/+/, "").replace(/\/{2,}/g, "/");
  const slash = cleaned.lastIndexOf("/");
  const folder = slash >= 0 ? cleaned.slice(0, slash) : "";
  const part = cleaned.slice(slash + 1);
  if (part.length < MIN_PART) return null;
  // Only folders below the chat's own: a "." or ".." segment, or an absolute path, is searched for nowhere (the add
  // refuses such a path anyway, runtime/src/sessions/pinned-files.ts).
  if (cleaned.startsWith("/") || folder.split("/").some((segment) => segment === "." || segment === "..")) return null;
  return { path: [root.path, folder].filter(Boolean).join("/"), query: `*${part}*` };
}

/** A hit's path, relative to the workspace's root, as a path relative to the chat's folder in it; null when outside it. */
export function pathFromRoot(root: FilesRoot, hit: string): string | null {
  if (!root.path) return hit;
  const prefix = `${root.path}/`;
  return hit.startsWith(prefix) ? hit.slice(prefix.length) : null;
}

/**
 * The chat's workspace files whose names hold what the person typed, through `workspace.files.search` (the Files
 * page's search, scope operator.read), shortest paths first. Nothing is asked while there is no folder to search
 * (the runtime gave none) or too little typed, and an answer that comes back after the person typed on is dropped.
 * While the answer for what is typed now is on its way, the last answer is offered only where it still holds what
 * is typed, so a file found for earlier words is never taken for these.
 */
export function useWorkspaceFileSuggestions(root: FilesRoot | null, typed: string): string[] {
  const gateway = useGateway();
  const [answer, setAnswer] = useState<{ typed: string; paths: string[] }>({ typed: "", paths: [] });
  const workspaceId = root?.workspaceId ?? null;
  const rootPath = root?.path ?? "";

  useEffect(() => {
    const ask = workspaceId ? suggestionQuery({ workspaceId, path: rootPath }, typed) : null;
    if (!workspaceId || !ask) {
      setAnswer({ typed, paths: [] });
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const response = await gateway.request("workspace.files.search", {
            workspaceId,
            query: ask.query,
            path: ask.path,
            limit: 50,
          });
          if (!current) return;
          const hits = response.ok ? (response.payload as { hits?: unknown } | undefined)?.hits : undefined;
          const paths = (Array.isArray(hits) ? (hits as unknown[]) : [])
            .map((hit) => {
              const path = (hit as { path?: unknown } | null)?.path;
              return typeof path === "string" ? pathFromRoot({ workspaceId, path: rootPath }, path) : null;
            })
            .filter((path): path is string => path !== null)
            .sort((a, b) => a.length - b.length || a.localeCompare(b));
          setAnswer({ typed, paths: paths.slice(0, SUGGESTIONS_SHOWN) });
        } catch {
          if (current) setAnswer({ typed, paths: [] });
        }
      })();
    }, DEBOUNCE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [gateway, workspaceId, rootPath, typed]);

  if (answer.typed === typed) return answer.paths;
  const words = typed.trim().toLowerCase();
  return words ? answer.paths.filter((path) => path.toLowerCase().includes(words)) : [];
}
