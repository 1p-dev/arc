import * as fs from "fs/promises";
import * as path from "path";
/**
 * Sandbox KB proxy tools: `sandbox_memory_search` + `sandbox_search_get_file`.
 *
 * Knowledge transport for JAILED (sandboxed) agents. The old transport --
 * read-only bind mounts of shared workspaces into the jail -- needed
 * CAP_SYS_ADMIN the k8s pods don't have, and the fs-bridge never whitelisted
 * the mounts anyway, so jailed agents could not reach their knowledge base at
 * all (live incident: player-one-support-2, 2026-07-03; full analysis in
 * private-repo/1p/plans/sandbox-fixes/). Operator decision (2026-07-03):
 * serve knowledge through HOST-SIDE tools instead of OS-level sharing. No
 * mounts, no ACL copies, no staleness (every read hits the live file), instant
 * revocation (drop the grant row / access flag).
 *
 * - `sandbox_memory_search` runs Fold search SERVER-SIDE against the memory
 *   systems the calling agent is granted. Fold endpoints/tokens never enter
 *   the jail; the jail only ever sees snippets + relative paths.
 * - `sandbox_search_get_file` fetches a granted file (memory system or shared
 *   workspace) with byte-window paging. Its path resolution IS the jail
 *   boundary for KB reads -- see `resolveFileUnderRoot`.
 *
 * Access model (fail-closed):
 * - Memory systems: owner or NAMED `r: true` entry always grants; the `*`
 *   fallback row is honoured ONLY for `audience: "public"` systems. Internal
 *   systems default `*: { r: true, w: true }` for intra-instance convenience
 *   (see ./memory-system-create.ts) -- honouring that from a customer-facing
 *   jail would leak every internal engram to the public. An explicit named
 *   entry with `r: false` beats the fallback either way.
 * - Workspaces: a `sandbox_workspace_shares` row IS the grant (the share
 *   tools stopped mounting anything -- see sandbox-workspaces.ts).
 *
 * Both tools are jail floor built-ins (SANDBOX_BUILTINS) and work identically
 * on bare metal and k8s. Non-sandboxed agents never get them in their allow
 * lists; even if invoked, every check keys on the caller's own agent id, so
 * nothing widens.
 */
import { agentHasLocalResourcePrincipal } from "../agents/policy/local-resource-principal.js";
import { isAgentWriteOnlyWorkspaceFile } from "../canon/agent-write-only-workspace-files.js";
import { truncateForModel } from "../infra/truncate-for-model.js";
import { listInstanceMemorySpaces } from "../memory-space-registry/registry.js";
import { workspaceGet } from "../workspaces/manager.js";
import { listSharesForAgent, getShare } from "../workspaces/sandbox.js";
import { FoldClient, getFoldClient, type FoldSearchResult } from "./fold-client.js";
import { FOLD_EMBEDDING_UNAVAILABLE_MESSAGE, isFoldEmbeddingUnavailableError } from "./fold-embedding-outage.js";
import { resolveFoldEndpointCredentialForUrl } from "./fold-endpoint-credentials.js";
import { getMemorySystem, inboxPath, type MemorySystemRow } from "./memory-systems.js";

// ── Limits ───────────────────────────────────────────────────────────

/** Operator-specified default read window: 10KB. A single larger read needs
 *  the explicit `allow_large` override -- the default stays 10k so a small
 *  jailed model can't blow its own context by accident. */
export const DEFAULT_WINDOW_BYTES = 10 * 1024;
/** Hard ceiling even with `allow_large` -- one read can never exceed this. */
export const MAX_OVERRIDE_WINDOW_BYTES = 256 * 1024;
/** Listing mode (get_file without `path`) returns at most this many entries. */
const MAX_LIST_ENTRIES = 500;
/** Fan-out ceiling per sandbox search call (kept at 8; context_search's MAX_SEARCH_SOURCES is 10 for repos). */
const MAX_SYSTEMS_PER_SEARCH = 8;
const DEFAULT_HITS_PER_SYSTEM = 5;
const MAX_HITS_PER_SYSTEM = 20;
const SNIPPET_MAX = 300;
/** Post-admission Fold deadline + admission budget -- same shape as
 *  context_search's gated fan-out (fold-client routes every search through
 *  the shared per-endpoint gate, so a burst queues instead of flooring Fold). */
const FOLD_TIMEOUT_MS = 3500;
const FOLD_ADMIT_WITHIN_MS = 12_000;

function ok(payload: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function err(code: string, message: string, extra: Record<string, unknown> = {}) {
  // `status: "error"` is not decoration: it is what makes this envelope
  // READABLE. The refusal detector parses a hand-built text block and then
  // requires `status === "error"` or `ok === false` before it will look for a
  // code (`agents/tools/tool-refusal.ts`, `readPlatformRefusalCode`). Without
  // it every refusal this tool issues -- a jailed agent denied a Memory Space,
  // a name it may not read -- reached the boundary unclassified and was
  // recorded as a turn failure, whatever the vocabulary said. Same shape as the
  // Vault envelope a live probe caught, found here by the 2026-09-10 census.
  return { content: [{ type: "text", text: JSON.stringify({ status: "error", error: code, message, ...extra }) }] };
}

// ── Access checks ────────────────────────────────────────────────────

export type JailGrant = "owner" | "named" | "public_fallback";

/**
 * May a JAILED agent read this memory system's content? Named entry (or
 * ownership) always decides; the `*` fallback only counts for public-audience
 * systems (see the module header for why internal `*` must not leak).
 */
export function jailReadAccess(row: MemorySystemRow, agentId: string | undefined): JailGrant | null {
  if (!agentId) {
    return null;
  }
  // The second memory ACL in the runtime, and it has to agree with the first.
  // `resolveMemorySystemAccess` denies an imported agent everything including
  // its own primary; a jail reader that still honoured an owners entry would be
  // the one path back in.
  if (!agentHasLocalResourcePrincipal(agentId)) {
    return null;
  }
  if (row.access_json.owners.includes(agentId)) {
    return "owner";
  }
  const named = row.access_json.agents[agentId];
  if (named) {
    return named.r === true ? "named" : null;
  }
  if (row.audience === "public" && row.access_json.agents["*"]?.r === true) {
    return "public_fallback";
  }
  return null;
}

/** Every memory system the calling agent may read through the jail. */
export function grantedMemorySystems(agentId: string | undefined): Array<{ row: MemorySystemRow; via: JailGrant }> {
  let systems: MemorySystemRow[];
  try {
    // The instance's own spaces, as the one registry of memory spaces lists them.
    systems = listInstanceMemorySpaces().map((space) => space.system);
  } catch {
    return [];
  }
  const out: Array<{ row: MemorySystemRow; via: JailGrant }> = [];
  for (const row of systems) {
    const via = jailReadAccess(row, agentId);
    if (via) {
      out.push({ row, via });
    }
  }
  return out;
}

/**
 * The on-disk root the system's Fold project indexes -- `<system_root>/memory`
 * for modern two-zone systems, the legacy engram shapes via inboxPath's
 * fallbacks. MUST stay the same computation attachFoldToMemorySystem uses for
 * the project's root_path, so search-hit `file_path`s (project-root-relative)
 * resolve 1:1 through sandbox_search_get_file.
 */
export function indexedRootForSystem(row: MemorySystemRow): string {
  return path.dirname(inboxPath(row.system_root));
}

// ── Fold client resolution (host-side; creds never enter the jail) ──

/** Client for a system's fold binding: dedicated endpoint when the row names
 *  one (mirrors context-sources getClientForSource), else the global client.
 *  A token goes only to an endpoint this instance registers, with the token
 *  registered for it: an agent's `memory_system_register` sets the row's
 *  address and token variable, and reading that variable for any address
 *  would send any process secret to a host the agent named. */
export async function clientForSystem(row: MemorySystemRow): Promise<FoldClient | null> {
  if (row.fold_endpoint_url && row.fold_token_var) {
    const url = row.fold_endpoint_url.replace(/\/+$/, "");
    const credential = await resolveFoldEndpointCredentialForUrl(url);
    return credential ? new FoldClient(url, credential.token) : null;
  }
  return await getFoldClient();
}

// ── Path resolution: THE jail boundary for KB reads ──────────────────

export type ResolvedFile = { ok: true; absPath: string; size: number } | { ok: false; error: string; message: string };

/**
 * Resolve a caller-supplied relative path under a granted root. This is the
 * security boundary between a jailed agent and the host filesystem -- every
 * check here is deliberate:
 *
 * 1. Lexical rejections BEFORE any filesystem access: absolute paths (POSIX,
 *    Windows drive, `~`), backslashes (never legitimate in these roots; on
 *    POSIX they'd be literal filename bytes an operator never writes), NUL
 *    bytes, `..` segments, oversized input.
 * 2. The ROOT is canonicalised (realpath) first; a missing root fails closed.
 * 3. Lexical containment of the joined path against the real root (belt and
 *    braces -- unreachable after the `..` rejection, kept as a second wall).
 * 4. The TARGET is canonicalised (realpath) -- this resolves symlinks INSIDE
 *    the granted root, and the containment re-check after it blocks any
 *    symlink that points outside (file or directory component). Case tricks
 *    on case-insensitive filesystems normalise here too.
 * 5. Only regular files pass. Encoded separators (`%2e%2e%2f`, …) are never
 *    decoded -- they stay literal filename bytes that simply won't exist.
 * 6. The agent-write-only workspace files are refused as `not_found` even
 *    inside a granted root (canon/agent-write-only-workspace-files.ts).
 *
 * A path that fails containment reports plain `not_found`-grade errors and
 * never confirms whether anything exists outside the grant.
 */
export async function resolveFileUnderRoot(root: string, relPath: string): Promise<ResolvedFile> {
  if (typeof relPath !== "string" || relPath.trim().length === 0) {
    return { ok: false, error: "bad_path", message: "path must be a non-empty relative path" };
  }
  if (relPath.length > 1024) {
    return { ok: false, error: "bad_path", message: "path too long (max 1024 chars)" };
  }
  if (relPath.includes("\0")) {
    return { ok: false, error: "bad_path", message: "path contains a NUL byte" };
  }
  if (relPath.includes("\\")) {
    return { ok: false, error: "bad_path", message: "backslashes are not allowed in paths -- use forward slashes" };
  }
  if (path.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath) || relPath.startsWith("~")) {
    return {
      ok: false,
      error: "bad_path",
      message: "absolute paths are not allowed -- pass a path relative to the granted root",
    };
  }
  if (relPath.split("/").some((seg) => seg === "..")) {
    return { ok: false, error: "bad_path", message: "'..' segments are not allowed" };
  }

  let realRoot: string;
  try {
    realRoot = await fs.realpath(root);
  } catch {
    return { ok: false, error: "root_missing", message: "the granted root does not exist on disk (tell the operator)" };
  }

  const joined = path.resolve(realRoot, relPath);
  if (joined !== realRoot && !joined.startsWith(realRoot + path.sep)) {
    return { ok: false, error: "bad_path", message: "path escapes the granted root" };
  }

  let realTarget: string;
  try {
    realTarget = await fs.realpath(joined);
  } catch {
    return { ok: false, error: "not_found", message: `no such file under the granted root: ${relPath}` };
  }
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    // A symlink inside the root points outside it. Same message shape as
    // not_found -- do not confirm anything about the link target.
    return { ok: false, error: "not_found", message: `no such file under the granted root: ${relPath}` };
  }

  // A jailed agent's write-only notebook stays write-only whichever route asks
  // for it. This one matters when the granted source is a SHARED WORKSPACE:
  // without it, sharing agent A's workspace to agent B hands B everything A's
  // customers talked it into writing down. Decided on the canonicalised target,
  // so a symlink under another name is caught here as well.
  if (isAgentWriteOnlyWorkspaceFile(realTarget)) {
    return { ok: false, error: "not_found", message: `no such file under the granted root: ${relPath}` };
  }

  let st;
  try {
    st = await fs.stat(realTarget);
  } catch {
    return { ok: false, error: "not_found", message: `no such file under the granted root: ${relPath}` };
  }
  if (!st.isFile()) {
    return { ok: false, error: "not_a_file", message: `not a regular file: ${relPath} (omit \`path\` to list files)` };
  }
  return { ok: true, absPath: realTarget, size: st.size };
}

// ── Windowed read (operator-specified contract) ──────────────────────

export type FileWindow = {
  offset: number;
  bytes_returned: number;
  end_offset: number;
  total_size: number;
  /** True whenever the file continues past end_offset -- the read did NOT
   *  return the rest of the file. Continue from next_offset. Never silent. */
  trimmed: boolean;
  next_offset: number | null;
  /** Set when the caller asked for more than the returned window allowed:
   *  the 10KB default cap (pass allow_large to exceed) or the hard ceiling. */
  window_capped?: string;
  encoding: "utf8" | "base64";
  content: string;
  note?: string;
};

/**
 * Read `length` bytes at byte `offset`. Contract (operator-specified,
 * 2026-07-03): any byte offset, any length; DEFAULT window 10KB; a single
 * read beyond 10KB requires the explicit `allowLarge` override (hard ceiling
 * 256KB either way); every response says whether it was trimmed and exactly
 * where it stopped (bytes returned, end offset, total size) so the caller can
 * continue from that point. Binary windows (NUL sniff) come back base64.
 * A window cut mid-multibyte-UTF-8 shows replacement chars at the edges --
 * re-read across the boundary if that matters.
 */
export async function readFileWindow(
  absPath: string,
  totalSize: number,
  opts: { offset?: number; length?: number; allowLarge?: boolean },
): Promise<FileWindow | { error: string; message: string }> {
  const offset = opts.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    return { error: "bad_offset", message: "offset must be a non-negative integer (bytes)" };
  }
  const requested = opts.length ?? DEFAULT_WINDOW_BYTES;
  if (!Number.isInteger(requested) || requested <= 0) {
    return { error: "bad_length", message: "length must be a positive integer (bytes)" };
  }

  let effective = requested;
  let windowCapped: string | undefined;
  if (!opts.allowLarge && effective > DEFAULT_WINDOW_BYTES) {
    effective = DEFAULT_WINDOW_BYTES;
    windowCapped = `requested ${requested} bytes > the ${DEFAULT_WINDOW_BYTES}-byte default window; returned ${DEFAULT_WINDOW_BYTES}. Pass allow_large: true if you really need a bigger single read, or continue from next_offset.`;
  }
  if (effective > MAX_OVERRIDE_WINDOW_BYTES) {
    effective = MAX_OVERRIDE_WINDOW_BYTES;
    windowCapped = `requested ${requested} bytes > the ${MAX_OVERRIDE_WINDOW_BYTES}-byte hard ceiling; returned ${MAX_OVERRIDE_WINDOW_BYTES}. Continue from next_offset.`;
  }

  if (offset >= totalSize) {
    return {
      offset,
      bytes_returned: 0,
      end_offset: offset,
      total_size: totalSize,
      trimmed: false,
      next_offset: null,
      encoding: "utf8",
      content: "",
      note: totalSize === 0 ? "file is empty" : `offset ${offset} is at/beyond end of file (total_size ${totalSize})`,
    };
  }

  const buf = Buffer.alloc(Math.min(effective, totalSize - offset));
  let handle: fs.FileHandle | null = null;
  let bytesRead = 0;
  try {
    handle = await fs.open(absPath, "r");
    const res = await handle.read(buf, 0, buf.length, offset);
    bytesRead = res.bytesRead;
  } finally {
    await handle?.close();
  }

  const window = buf.subarray(0, bytesRead);
  const isBinary = window.includes(0);
  const endOffset = offset + bytesRead;
  const trimmed = endOffset < totalSize;
  return {
    offset,
    bytes_returned: bytesRead,
    end_offset: endOffset,
    total_size: totalSize,
    trimmed,
    next_offset: trimmed ? endOffset : null,
    ...(windowCapped ? { window_capped: windowCapped } : {}),
    encoding: isBinary ? "base64" : "utf8",
    content: isBinary ? window.toString("base64") : window.toString("utf8"),
  };
}

// ── Line-range resolution (get_file `lines` support) ─────────────────

export type LineByteSpan = {
  /** Byte offset where line `lineStart` begins (== file size when the line is beyond EOF). */
  offset: number;
  /** Byte length through the end of `lineEnd` (terminator included), or null
   *  when `lineEnd` was not given / lies beyond EOF -- caller reads to EOF or
   *  falls back to the default window. */
  length: number | null;
  /** Lines confirmed while scanning (>= the real count only at full EOF scan). */
  linesSeen: number;
  /** True when `lineStart` is beyond the end of the file. */
  startBeyondEof: boolean;
};

/**
 * Byte span of an inclusive 1-indexed line range. Streams the file in chunks
 * (never loads it whole) and stops as soon as the end line's terminator is
 * found, so search hits like `lines: "120-160"` from sandbox_memory_search
 * can be fetched directly without paging byte windows from 0.
 */
export async function byteRangeForLines(absPath: string, lineStart: number, lineEnd?: number): Promise<LineByteSpan> {
  const CHUNK = 64 * 1024;
  const buf = Buffer.alloc(CHUNK);
  let handle: fs.FileHandle | null = null;
  let pos = 0;
  let line = 1; // number of the line currently being scanned
  let startOffset = lineStart <= 1 ? 0 : -1;
  let endOffset = -1; // byte AFTER lineEnd's terminator
  try {
    handle = await fs.open(absPath, "r");
    scan: while (true) {
      const { bytesRead } = await handle.read(buf, 0, CHUNK, pos);
      if (bytesRead === 0) {
        break;
      }
      for (let i = 0; i < bytesRead; i++) {
        if (buf[i] === 0x0a) {
          line++;
          if (startOffset < 0 && line === lineStart) {
            startOffset = pos + i + 1;
          }
          if (lineEnd != null && line === lineEnd + 1) {
            endOffset = pos + i + 1;
            break scan;
          }
        }
      }
      pos += bytesRead;
    }
  } finally {
    await handle?.close();
  }

  if (startOffset < 0) {
    return { offset: pos, length: 0, linesSeen: line, startBeyondEof: true };
  }
  return {
    offset: startOffset,
    length: endOffset >= 0 ? endOffset - startOffset : lineEnd != null ? Math.max(0, pos - startOffset) : null,
    linesSeen: line,
    startBeyondEof: false,
  };
}

// ── One read under a granted root (get_file and memory_systems.read_file) ──

/**
 * What a read asks for: a line range (`lines: "120-160"`, a search hit's value,
 * or `line_start`/`line_end`) or a byte window (`offset`/`length`), never both.
 * Loose on purpose: callers pass their own params through and this validates.
 */
export type FileUnderRootRequest = {
  lines?: unknown;
  line_start?: unknown;
  line_end?: unknown;
  offset?: unknown;
  length?: unknown;
  allow_large?: unknown;
};

type LineFacts = { path: string; line_start?: number; line_end?: number };

export type FileUnderRootRead =
  | {
      ok: true;
      file: (LineFacts & FileWindow) | (LineFacts & { total_size: number; content: ""; note: string });
      /** A line range was asked for and the byte window cut it short. Each
       *  caller words this for its own parameters. */
      spanCut: boolean;
    }
  | { ok: false; error: string; message: string };

/**
 * Read one file under a root through the jail boundary (`resolveFileUnderRoot`),
 * by line range or byte window, under the `readFileWindow` contract.
 *
 * The one read path for a file under a Memory Space's indexed root: the jailed
 * `sandbox_search_get_file` calls it after its own grant check, and
 * `memory_systems.read_file` calls it for the operator and a harness key
 * (private-repo/1p/plans/easy-mcp/PLAN.md, "Reuse map"). Access is the caller's job; this
 * only decides which bytes of which file under `root` come back.
 */
export async function readFileUnderRoot(
  root: string,
  relPath: string,
  request: FileUnderRootRequest,
): Promise<FileUnderRootRead> {
  const resolved = await resolveFileUnderRoot(root, relPath);
  if (!resolved.ok) {
    return resolved;
  }

  // Line-range mode: `lines: "120-160"` (a search hit's value) or
  // line_start/line_end. Resolved to a byte span, then served through
  // the same windowed read so the caps/trimming contract is identical.
  let lineStart: number | undefined;
  let lineEnd: number | undefined;
  const linesParam = typeof request.lines === "string" ? request.lines.trim() : "";
  if (linesParam) {
    const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(linesParam);
    if (!m) {
      return { ok: false, error: "bad_lines", message: `lines must look like "120-160" or "120" (got: ${linesParam})` };
    }
    lineStart = Number(m[1]);
    lineEnd = m[2] != null ? Number(m[2]) : undefined;
  } else if (typeof request.line_start === "number") {
    lineStart = Math.floor(request.line_start);
    lineEnd = typeof request.line_end === "number" ? Math.floor(request.line_end) : undefined;
  } else if (typeof request.line_end === "number") {
    return { ok: false, error: "bad_lines", message: 'line_end requires line_start (or pass lines: "start-end")' };
  }

  let byteOpts: { offset?: number; length?: number };
  let lineFacts: { line_start?: number; line_end?: number } = {};
  let requestedSpanBytes: number | null = null;
  if (lineStart != null) {
    if (lineStart < 1 || (lineEnd != null && lineEnd < lineStart)) {
      return { ok: false, error: "bad_lines", message: "line range must be 1-indexed with line_end >= line_start" };
    }
    if (typeof request.offset === "number" || typeof request.length === "number") {
      return {
        ok: false,
        error: "bad_params",
        message: "pass either a line range (lines / line_start) or a byte window (offset / length), not both",
      };
    }
    const span = await byteRangeForLines(resolved.absPath, lineStart, lineEnd);
    if (span.startBeyondEof) {
      return {
        ok: true,
        file: {
          path: relPath,
          line_start: lineStart,
          ...(lineEnd != null ? { line_end: lineEnd } : {}),
          total_size: resolved.size,
          content: "",
          note: `line_start ${lineStart} is beyond the end of the file (~${span.linesSeen} lines)`,
        },
        spanCut: false,
      };
    }
    byteOpts = { offset: span.offset, length: span.length ?? undefined };
    requestedSpanBytes = span.length;
    lineFacts = {
      line_start: lineStart,
      ...(lineEnd != null ? { line_end: lineEnd } : {}),
    };
  } else {
    byteOpts = {
      offset: typeof request.offset === "number" ? request.offset : undefined,
      length: typeof request.length === "number" ? request.length : undefined,
    };
  }

  const window = await readFileWindow(resolved.absPath, resolved.size, {
    ...byteOpts,
    allowLarge: request.allow_large === true,
  });
  if ("error" in window) {
    return { ok: false, error: window.error, message: window.message };
  }
  // Line mode: whether the requested span itself was cut by the byte caps
  // (trimmed alone only says the FILE continues past the window).
  const spanCut = requestedSpanBytes != null && window.bytes_returned < requestedSpanBytes;
  return { ok: true, file: { path: relPath, ...lineFacts, ...window }, spanCut };
}

// ── Bounded listing (get_file without `path`) ────────────────────────

/** Walk a granted root: regular files only, dot-entries and symlinks skipped
 *  (symlinked dirs could cycle or escape; reads still go through realpath
 *  containment regardless). Capped at MAX_LIST_ENTRIES. */
export async function listFilesUnderRoot(
  root: string,
): Promise<{ files: Array<{ path: string; size: number }>; truncated: boolean } | { error: string; message: string }> {
  let realRoot: string;
  try {
    realRoot = await fs.realpath(root);
  } catch {
    return { error: "root_missing", message: "the granted root does not exist on disk (tell the operator)" };
  }
  const files: Array<{ path: string; size: number }> = [];
  let truncated = false;
  const walk = async (dir: string, rel: string): Promise<void> => {
    if (truncated) {
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (truncated) {
        return;
      }
      if (e.name.startsWith(".")) {
        continue;
      }
      if (e.isSymbolicLink()) {
        continue;
      }
      // Not listed, for the same reason it is not readable: the listing is the
      // other half of the answer, and a name in it is an invitation to ask.
      if (isAgentWriteOnlyWorkspaceFile(e.name)) {
        continue;
      }
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        await walk(path.join(dir, e.name), childRel);
      } else if (e.isFile()) {
        if (files.length >= MAX_LIST_ENTRIES) {
          truncated = true;
          return;
        }
        let size = 0;
        try {
          size = (await fs.stat(path.join(dir, e.name))).size;
        } catch {
          continue;
        }
        files.push({ path: childRel, size });
      }
    }
  };
  await walk(realRoot, "");
  return { files, truncated };
}

// ── sandbox_memory_search ────────────────────────────────────────────

type SystemSearchOutcome = {
  system: string;
  title: string | null;
  audience: string;
  hits: Array<{
    path: string;
    lines?: string;
    score?: number;
    snippet: string;
    /** Same-file sibling sections Fold grouped under this hit. `lines` stays a
     *  machine-usable range ("120-160") that can be passed straight to
     *  sandbox_search_get_file; rangeless sections keep their title instead.
     *  The short snippet lets the agent pick the right span before reading. */
    sections?: Array<{ lines?: string; title?: string; score?: number; snippet?: string }>;
  }>;
  indexed_memories?: number;
  note?: string;
};

function lineRange(r: { line_start?: number; line_end?: number }): string | undefined {
  if (r.line_start != null && r.line_end != null) {
    return `${r.line_start}-${r.line_end}`;
  }
  if (r.line_start != null) {
    return `${r.line_start}`;
  }
  return undefined;
}

function truncateSnippet(s: string): string {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length > SNIPPET_MAX ? `${clean.slice(0, SNIPPET_MAX - 1)}…` : clean;
}

/** Shorter cap for per-section snippets -- up to 5 ride along on every hit. */
const SECTION_SNIPPET_MAX = 120;

function truncateSectionSnippet(s: string): string {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length > SECTION_SNIPPET_MAX ? `${clean.slice(0, SECTION_SNIPPET_MAX - 1)}…` : clean;
}

/**
 * Why one granted system produced no hits, in the sandbox tool's own voice.
 *
 * Classified by error NAME, not `instanceof`: gate errors may cross bundle
 * copies. Fold's embedding outage is its own class because "search failed:
 * Fold API POST /projects/.../search failed (503)" tells an agent its
 * knowledge base is broken, when in fact the index is intact and a provider
 * quota will clear (1p-dev/fold#41, fold's issue #39).
 */
export function describeSandboxSearchFailure(reason: unknown): string {
  const name = (reason as { name?: unknown } | null | undefined)?.name;
  if (name === "GateSkippedError") {
    return "search backend at capacity -- retry shortly";
  }
  if (name === "GateTimeoutError" || name === "TimeoutError") {
    return "search timed out -- retry shortly";
  }
  if (isFoldEmbeddingUnavailableError(reason)) {
    return `${FOLD_EMBEDDING_UNAVAILABLE_MESSAGE} -- the index is fine, semantic search is not answering right now.`;
  }
  return `search failed: ${reason instanceof Error ? reason.message : String(reason)}`;
}

async function searchOneSystem(row: MemorySystemRow, query: string, limit: number): Promise<SystemSearchOutcome> {
  const base: SystemSearchOutcome = {
    system: row.slug,
    title: row.title,
    audience: row.audience,
    hits: [],
  };
  const projectRef = row.fold_project_id || row.fold_project;
  if (!projectRef) {
    return {
      ...base,
      note: `system '${row.slug}' is granted to you but has NO search index attached -- searching it is not possible right now. Ask the operator to attach its index (Memories UI), or fetch files directly with sandbox_search_get_file({ memory_system: "${row.slug}" }).`,
    };
  }
  const client = await clientForSystem(row);
  if (!client) {
    return {
      ...base,
      note: `system '${row.slug}' is granted to you but its search backend is not reachable from this host -- tell the operator.`,
    };
  }

  const { results } = await client.search(
    projectRef,
    { query, limit },
    { timeoutMs: FOLD_TIMEOUT_MS, admitWithinMs: FOLD_ADMIT_WITHIN_MS },
  );

  if (results.length === 0) {
    // Never a bare empty list: distinguish "indexed but no match" from
    // "granted but the index is EMPTY" (the k8s memory-system indexing gap).
    let total: number | null = null;
    try {
      total = (await client.getProjectStats(projectRef)).total_memories;
    } catch {
      /* stats are best-effort colour on an empty result */
    }
    if (total === 0) {
      return {
        ...base,
        indexed_memories: 0,
        note: `system '${row.slug}' is granted to you but has 0 indexed memories -- the search index is EMPTY, so no query will match until it is (re)indexed. Its files may still exist: try sandbox_search_get_file({ memory_system: "${row.slug}" }) to list and read them directly, and report the empty index to the operator.`,
      };
    }
    return {
      ...base,
      ...(total != null ? { indexed_memories: total } : {}),
      note: `no matches in '${row.slug}' for this query${total != null ? ` (${total} memories indexed)` : ""} -- try different wording.`,
    };
  }

  return {
    ...base,
    hits: results.map((r: FoldSearchResult) => {
      const filePath = typeof r.metadata?.file_path === "string" ? r.metadata.file_path : "";
      const lines = lineRange(r);
      const sections = (r.related_sections ?? [])
        .map((s) => {
          const sectionLines = lineRange(s);
          const sectionSnippet = truncateSectionSnippet(s.snippet || s.content || "");
          return {
            ...(sectionLines ? { lines: sectionLines } : {}),
            // Rangeless sections (non-file memories) keep their title rather
            // than being dropped; `lines` stays parseable for get_file.
            ...(!sectionLines && s.title ? { title: truncateForModel(s.title, 60, { what: "title" }) } : {}),
            score: s.combined_score ?? s.score,
            ...(sectionSnippet ? { snippet: sectionSnippet } : {}),
          };
        })
        .filter((s) => s.lines || s.title);
      return {
        path: filePath || (r.title ?? ""),
        ...(lines ? { lines } : {}),
        score: r.combined_score ?? r.score,
        snippet: truncateSnippet(r.snippet || r.content || r.title || ""),
        ...(sections.length > 0 ? { sections } : {}),
      };
    }),
  };
}

export function createSandboxMemorySearchTool(callerAgentId: string) {
  return {
    name: "sandbox_memory_search",
    label: "Search granted memory systems",
    description:
      "Semantic search across the memory systems / knowledge bases you have been granted read access to. " +
      "Runs on the host -- you get snippets with file paths and line ranges; fetch any hit's full content with " +
      "sandbox_search_get_file. Call WITHOUT a query to list your granted sources (memory systems + shared workspaces).",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Natural-language search query (semantic, not keyword). Omit to list the sources you can search/read instead.",
        },
        system: {
          type: "string",
          description: "Optional memory-system slug to search only that system (must be granted to you).",
        },
        limit: {
          type: "number",
          description: `Max hits per system (default ${DEFAULT_HITS_PER_SYSTEM}, max ${MAX_HITS_PER_SYSTEM}).`,
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const query = typeof params.query === "string" ? params.query.trim() : "";
        const systemFilter = typeof params.system === "string" ? params.system.trim() : "";
        const limitRaw = Number(params.limit);
        const limit = Math.min(
          MAX_HITS_PER_SYSTEM,
          Math.max(1, Number.isFinite(limitRaw) ? Math.floor(limitRaw) : DEFAULT_HITS_PER_SYSTEM),
        );

        const granted = grantedMemorySystems(callerAgentId);

        // No query -> discovery: list every source this agent can reach.
        if (!query) {
          const shares = listSharesForAgent(callerAgentId);
          const workspaces: Array<Record<string, unknown>> = [];
          for (const share of shares) {
            const ws = await workspaceGet(share.workspaceId);
            workspaces.push({
              workspace: share.workspaceId,
              ...(ws?.slug ? { slug: ws.slug } : {}),
              ...(ws?.name ? { name: ws.name } : {}),
              readable: !!ws?.localPath,
            });
          }
          return ok({
            memory_systems: granted.map(({ row, via }) => ({
              system: row.slug,
              title: row.title,
              audience: row.audience,
              searchable: !!(row.fold_project_id || row.fold_project),
              granted_via: via,
            })),
            shared_workspaces: workspaces,
            hint:
              granted.length === 0 && workspaces.length === 0
                ? "No memory systems or workspaces are granted to you. Ask the operator to grant access (Memories UI / sandbox_workspace_share). Your own workspace KNOWLEDGE/ files are still loaded into your prompt."
                : "Search memory systems with sandbox_memory_search({ query }). Read/list files from any source with sandbox_search_get_file({ memory_system | workspace, path? }).",
          });
        }

        let targets = granted;
        if (systemFilter) {
          targets = granted.filter(({ row }) => row.slug === systemFilter);
          if (targets.length === 0) {
            return err(
              "not_granted",
              `memory system '${systemFilter}' is not granted to you (or does not exist). Call sandbox_memory_search({}) to list your granted sources.`,
            );
          }
        }
        if (targets.length === 0) {
          return err(
            "no_sources",
            "No memory systems are granted to you, so there is nothing to search. Ask the operator to grant read access via the Memories UI. Your own workspace KNOWLEDGE/ files are still loaded into your prompt.",
          );
        }

        let skippedSystems: string[] = [];
        if (targets.length > MAX_SYSTEMS_PER_SEARCH) {
          skippedSystems = targets.slice(MAX_SYSTEMS_PER_SEARCH).map(({ row }) => row.slug);
          targets = targets.slice(0, MAX_SYSTEMS_PER_SEARCH);
        }

        const settled = await Promise.allSettled(targets.map(({ row }) => searchOneSystem(row, query, limit)));
        const systems: SystemSearchOutcome[] = [];
        for (let i = 0; i < settled.length; i++) {
          const outcome = settled[i];
          const row = targets[i].row;
          if (outcome.status === "fulfilled") {
            systems.push(outcome.value);
            continue;
          }
          systems.push({
            system: row.slug,
            title: row.title,
            audience: row.audience,
            hits: [],
            note: describeSandboxSearchFailure(outcome.reason),
          });
        }

        const totalHits = systems.reduce((n, s) => n + s.hits.length, 0);
        return ok({
          query,
          systems,
          total_hits: totalHits,
          ...(skippedSystems.length > 0
            ? {
                skipped_systems: skippedSystems,
                skipped_note: `more than ${MAX_SYSTEMS_PER_SEARCH} granted systems; pass system: "<slug>" to search a skipped one`,
              }
            : {}),
          hint: 'Fetch a hit\'s content with sandbox_search_get_file({ memory_system: "<system>", path: "<path>", lines: "<lines>" }) -- pass the hit\'s `lines` (or a `sections[].lines`) value to jump straight to that span of a big file; use offset/length (bytes) to page instead.',
        });
      } catch (e) {
        return err("search_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ── sandbox_search_get_file ──────────────────────────────────────────

export function createSandboxSearchGetFileTool(callerAgentId: string) {
  return {
    name: "sandbox_search_get_file",
    label: "Read a granted knowledge file",
    description:
      "Read a file from a memory system or shared workspace you have been granted access to. " +
      "Pass the path exactly as returned by sandbox_memory_search. To jump straight to the section a search hit " +
      'pointed at, pass its `lines` value (e.g. lines: "120-160") -- exactly those lines come back. Otherwise reads ' +
      "a byte window: default 10KB from `offset`; the response always tells you the total size and where the window " +
      "ended (`next_offset`) so you can continue. Omit `path` to list the readable files of a source.",
    parameters: {
      type: "object",
      properties: {
        memory_system: {
          type: "string",
          description:
            "Memory-system slug to read from (as listed by sandbox_memory_search). Pass this OR `workspace`.",
        },
        workspace: {
          type: "string",
          description: "Shared-workspace id or slug to read from. Pass this OR `memory_system`.",
        },
        path: {
          type: "string",
          description:
            "Relative path within the source (as returned by sandbox_memory_search or the listing). Omit to list files.",
        },
        lines: {
          type: "string",
          description:
            '1-indexed inclusive line range to read, e.g. "120-160" or "120" -- pass a search hit\'s `lines` (or a `sections[].lines`) value verbatim. Not combinable with offset/length.',
        },
        line_start: {
          type: "number",
          description: "1-indexed first line to read (alternative to `lines`).",
        },
        line_end: {
          type: "number",
          description:
            "1-indexed last line to read, inclusive (requires line_start; defaults to reading a window from line_start).",
        },
        offset: {
          type: "number",
          description: "Byte offset to start reading from (default 0). Not combinable with lines/line_start.",
        },
        length: {
          type: "number",
          description: `Bytes to read (default ${DEFAULT_WINDOW_BYTES}). Reads above ${DEFAULT_WINDOW_BYTES} bytes need allow_large: true.`,
        },
        allow_large: {
          type: "boolean",
          description: `Explicitly allow a single read larger than the ${DEFAULT_WINDOW_BYTES}-byte default window (hard ceiling ${MAX_OVERRIDE_WINDOW_BYTES}). Prefer paging with offset unless you truly need one big read.`,
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const systemSlug = typeof params.memory_system === "string" ? params.memory_system.trim() : "";
        const workspaceRef = typeof params.workspace === "string" ? params.workspace.trim() : "";
        const relPath = typeof params.path === "string" ? params.path.trim() : "";

        if (!!systemSlug === !!workspaceRef) {
          return err(
            "bad_source",
            "Pass exactly one of `memory_system` (slug) or `workspace` (id/slug). Call sandbox_memory_search({}) to list your granted sources.",
          );
        }

        // Resolve the granted root. Fail-closed: no grant, no root.
        let root: string;
        let sourceLabel: Record<string, unknown>;
        if (systemSlug) {
          const row = getMemorySystem(systemSlug);
          if (!row || !jailReadAccess(row, callerAgentId)) {
            return err(
              "not_granted",
              `memory system '${systemSlug}' is not granted to you (or does not exist). Call sandbox_memory_search({}) to list your granted sources.`,
            );
          }
          root = indexedRootForSystem(row);
          sourceLabel = { memory_system: row.slug };
        } else {
          const ws = await workspaceGet(workspaceRef);
          // Grants are keyed by the workspace UUID (normalised on write), but
          // tolerate a legacy row keyed by the raw ref (slug or id) too.
          const share = ws ? (getShare(callerAgentId, ws.id) ?? getShare(callerAgentId, workspaceRef)) : null;
          if (!ws || !share) {
            return err(
              "not_granted",
              `workspace '${workspaceRef}' is not shared with you (or does not exist). Call sandbox_memory_search({}) to list your granted sources.`,
            );
          }
          if (!ws.localPath) {
            return err("root_missing", `workspace '${workspaceRef}' has no files on disk (tell the operator)`);
          }
          root = ws.localPath;
          sourceLabel = { workspace: ws.id, ...(ws.slug ? { slug: ws.slug } : {}) };
        }

        // Listing mode.
        if (!relPath) {
          const listing = await listFilesUnderRoot(root);
          if ("error" in listing) {
            return err(listing.error, listing.message);
          }
          return ok({
            ...sourceLabel,
            files: listing.files,
            count: listing.files.length,
            ...(listing.truncated
              ? { truncated: true, note: `more than ${MAX_LIST_ENTRIES} files; listing truncated` }
              : {}),
            ...(listing.files.length === 0
              ? { note: "this source currently has no readable files -- it exists but is empty" }
              : {}),
            hint: 'Read one with sandbox_search_get_file({ ..., path: "<path>" }).',
          });
        }

        const read = await readFileUnderRoot(root, relPath, params);
        if (!read.ok) {
          return err(read.error, read.message);
        }
        if (read.spanCut) {
          const cut =
            "line range larger than the returned window; continue from next_offset (bytes) or pass allow_large";
          read.file.note = read.file.note ? `${read.file.note} -- ${cut}` : cut;
        }
        return ok({ ...sourceLabel, ...read.file });
      } catch (e) {
        return err("get_file_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}
