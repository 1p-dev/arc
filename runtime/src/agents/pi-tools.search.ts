import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import type { AnyAgentTool } from "./pi-tools.types.js";
import { assertSandboxPath } from "./sandbox-paths.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.js";
import { jsonResult } from "./tools/common.js";

/**
 * `sandbox_search` -- workspace-scoped filename + content search for JAILED agents.
 *
 * Jailed agents have no search today (files_search / context_search are denied by
 * the jail floor). This gives them one: it enumerates regular files under their
 * workspace via the fs-bridge's optional listFiles op (find/-type f, symlinks
 * excluded), then reads + matches each through bridge.readFile -- which re-anchors
 * the sandbox boundary per file, so search can only ever surface files the agent
 * could already `read`. The agent's query is matched in JS; it never reaches a
 * shell, so there is no command-injection surface.
 *
 * Bounds (jailed agents run on small workspaces; these keep a hostile query cheap):
 *   - scans at most FILE_SCAN_CAP files, skips files larger than MAX_FILE_BYTES,
 *   - skips binary files (NUL sniff), caps hits at the request `limit`,
 *   - truncates each snippet to SNIPPET_MAX chars.
 */

const FILE_SCAN_CAP = 2000;
const MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const SNIPPET_MAX = 240;
const BINARY_SNIFF_BYTES = 8000;

const SandboxSearchSchema = Type.Object({
  query: Type.String({
    description: "Text to search for in file names and file contents.",
    minLength: 1,
  }),
  path: Type.Optional(
    Type.String({
      description:
        "Optional workspace-relative sub-directory to scope the search to (default: the whole workspace). Cannot escape the workspace.",
    }),
  ),
  regex: Type.Optional(
    Type.Boolean({
      description:
        "Treat `query` as a regular expression instead of a literal substring (default false). Always case-insensitive.",
    }),
  ),
  limit: Type.Optional(
    Type.Number({
      description: `Maximum number of hits to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`,
    }),
  ),
});

type SandboxSearchHit = { path: string; line: number; text: string; match: "name" | "content" };

type SandboxSearchToolParams = { root: string; bridge: SandboxFsBridge };

function buildMatcher(query: string, regex: boolean): (text: string) => boolean {
  if (regex) {
    const re = new RegExp(query, "i"); // throws on invalid pattern -> caught by execute
    return (text: string) => re.test(text);
  }
  const needle = query.toLowerCase();
  return (text: string) => text.toLowerCase().includes(needle);
}

function isBinary(buffer: Buffer): boolean {
  const end = Math.min(buffer.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < end; i += 1) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

export function createSandboxedSearchTool(params: SandboxSearchToolParams): AnyAgentTool {
  const tool: AnyAgentTool = {
    name: "sandbox_search",
    label: "Search Workspace",
    description:
      "Search YOUR OWN workspace for text in file names and file contents. Returns matching files with line numbers and snippets. " +
      "This never sees knowledge bases or shared workspaces granted to you -- search those with sandbox_memory_search and read them with sandbox_search_get_file.",
    parameters: SandboxSearchSchema,
    execute: async (_toolCallId, rawArgs, signal): Promise<AgentToolResult<unknown>> => {
      const args = (rawArgs ?? {}) as {
        query?: unknown;
        path?: unknown;
        regex?: unknown;
        limit?: unknown;
      };
      const query = typeof args.query === "string" ? args.query : "";
      if (!query.trim()) {
        return jsonResult({ ok: false, error: "missing_query", message: "query is required" });
      }
      const subPath = typeof args.path === "string" && args.path.trim() ? args.path.trim() : undefined;
      const useRegex = args.regex === true;
      const limit = Math.min(
        MAX_LIMIT,
        Math.max(1, Number.isFinite(Number(args.limit)) ? Math.floor(Number(args.limit)) : DEFAULT_LIMIT),
      );

      // Defence in depth: the bridge jails path resolution, but reject an escaping
      // sub-path up front rather than listing from outside the workspace.
      if (subPath) {
        try {
          await assertSandboxPath({ filePath: subPath, cwd: params.root, root: params.root });
        } catch {
          return jsonResult({
            ok: false,
            error: "path_escapes_workspace",
            message: `path is outside the workspace: ${subPath}`,
          });
        }
      }

      if (typeof params.bridge.listFiles !== "function") {
        return jsonResult({
          ok: false,
          error: "search_unavailable",
          message: "search is not supported on this sandbox backend",
        });
      }

      let matches: (text: string) => boolean;
      try {
        matches = buildMatcher(query, useRegex);
      } catch {
        return jsonResult({
          ok: false,
          error: "invalid_regex",
          message: `not a valid regular expression: ${query}`,
        });
      }

      let files: string[];
      try {
        files = await params.bridge.listFiles({
          dir: subPath ?? ".",
          cwd: params.root,
          maxFiles: FILE_SCAN_CAP,
          signal,
        });
      } catch (err) {
        return jsonResult({
          ok: false,
          error: "list_failed",
          message: (err as Error)?.message ?? "failed to enumerate workspace files",
        });
      }

      const hits: SandboxSearchHit[] = [];
      let filesScanned = 0;
      let truncated = files.length >= FILE_SCAN_CAP;

      for (const rel of files) {
        if (hits.length >= limit) {
          truncated = true;
          break;
        }
        if (signal?.aborted) {
          break;
        }
        filesScanned += 1;

        // Filename match (cheap, always checked).
        if (matches(rel)) {
          hits.push({ path: rel, line: 0, text: rel, match: "name" });
          if (hits.length >= limit) {
            truncated = true;
            break;
          }
        }

        let stat;
        try {
          stat = await params.bridge.stat({ filePath: rel, cwd: params.root, signal });
        } catch {
          continue;
        }
        if (!stat || stat.type !== "file" || stat.size > MAX_FILE_BYTES) {
          continue;
        }

        let buffer: Buffer;
        try {
          buffer = await params.bridge.readFile({ filePath: rel, cwd: params.root, signal });
        } catch {
          continue;
        }
        if (isBinary(buffer)) {
          continue;
        }

        const lines = buffer.toString("utf8").split("\n");
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i] ?? "";
          if (matches(line)) {
            const text = line.trim().slice(0, SNIPPET_MAX);
            hits.push({ path: rel, line: i + 1, text, match: "content" });
            if (hits.length >= limit) {
              truncated = true;
              break;
            }
          }
        }
      }

      // Empty results must say what was (and was NOT) searched: this tool is
      // hard-scoped to the agent's own workspace, and jailed agents' knowledge
      // bases live elsewhere (served by the host-side proxy tools). A bare
      // `hits: []` reads as "that knowledge does not exist" and sent live
      // support agents chasing nothing (incident 2026-07-03).
      if (hits.length === 0) {
        return jsonResult({
          ok: true,
          query,
          hits,
          filesScanned,
          truncated,
          note: "No matches -- but this searched ONLY your own workspace files. Knowledge bases and shared workspaces are NOT searched by this tool: use sandbox_memory_search({ query }) for granted memory systems, and sandbox_search_get_file to list/read granted files.",
        });
      }
      return jsonResult({ ok: true, query, hits, filesScanned, truncated });
    },
  };
  return tool;
}
