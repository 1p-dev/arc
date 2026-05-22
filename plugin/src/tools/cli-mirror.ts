import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as nodePath from "node:path";
import { CliMirrorInput } from "../tool-schemas.js";

/**
 * cli_mirror — run a CLI command and/or tail a file, mirroring its output into
 * the session live (streamed to the UI via the tool `onUpdate` callback) as it
 * is produced, instead of only returning a single block when the command
 * finishes.
 *
 * Primary use: long-running CLIs whose progress should be visible in the
 * conversation — e.g. clawcode through the claw-stream wrapper:
 *   cli_mirror({ command: "...claw-stream --model openai/proxy ... prompt '...'" })
 *
 * The child inherits the gateway process env (so `$OPENCLAW_GATEWAY_TOKEN` and
 * other vars referenced in `command` expand normally — no auth handling here).
 * The UI renders cli_mirror output in the carbon "clawcode" console panel.
 */

type ToolTextResult = {
  content: { type: "text"; text: string }[];
  details?: Record<string, unknown>;
};
type OnUpdate = (partial: ToolTextResult) => void;

const MAX_CHARS = 100_000; // keep the streamed buffer bounded
const EMIT_THROTTLE_MS = 250;

/** Resolve a path that may contain a single `*` segment to the newest match. */
function resolveTailTarget(pattern: string, cwd: string): string | undefined {
  const abs = nodePath.isAbsolute(pattern) ? pattern : nodePath.join(cwd, pattern);
  if (!abs.includes("*")) {
    return fs.existsSync(abs) ? abs : undefined;
  }
  // Expand globs by walking each literal segment and scanning `*` segments.
  let candidates = [nodePath.parse(abs).root || "."];
  for (const seg of abs.split(/[\\/]/).filter(Boolean)) {
    const next: string[] = [];
    for (const base of candidates) {
      if (seg.includes("*")) {
        const re = new RegExp("^" + seg.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
        let entries: string[] = [];
        try { entries = fs.readdirSync(base); } catch { entries = []; }
        for (const e of entries) if (re.test(e)) next.push(nodePath.join(base, e));
      } else {
        next.push(nodePath.join(base, seg));
      }
    }
    candidates = next;
  }
  const existing = candidates.filter((c) => { try { return fs.existsSync(c); } catch { return false; } });
  if (existing.length === 0) return undefined;
  // Newest by mtime.
  return existing
    .map((c) => ({ c, m: (() => { try { return fs.statSync(c).mtimeMs; } catch { return 0; } })() }))
    .sort((a, b) => b.m - a.m)[0].c;
}

/** Poll-tail a file (resolving the glob lazily until it appears). */
function startTail(pattern: string, cwd: string, append: (s: string) => void): () => void {
  let file: string | undefined;
  let pos = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const poll = () => {
    if (stopped) return;
    if (!file) {
      file = resolveTailTarget(pattern, cwd);
      if (file) pos = 0;
    }
    if (file) {
      try {
        const size = fs.statSync(file).size;
        if (size > pos) {
          const fd = fs.openSync(file, "r");
          const len = size - pos;
          const b = Buffer.alloc(len);
          fs.readSync(fd, b, 0, len, pos);
          fs.closeSync(fd);
          pos = size;
          append(b.toString("utf8"));
        } else if (size < pos) {
          pos = size; // file truncated/rotated
        }
      } catch { /* file vanished; re-resolve next tick */ file = undefined; }
    }
    timer = setTimeout(poll, 300);
  };
  poll();
  return () => { stopped = true; clearTimeout(timer); };
}

export function createCliMirrorTool() {
  return {
    name: "cli_mirror",
    label: "CLI Mirror",
    description:
      "Run a CLI command and/or tail a file, mirroring its output into this session live as it is produced (streamed to the UI console). Use for long-running CLIs whose progress should be visible inline — notably clawcode via claw-stream: cli_mirror({ command: \"OPENAI_BASE_URL=http://127.0.0.1:18789/v1 OPENAI_API_KEY=$OPENCLAW_GATEWAY_TOKEN claw-stream --model openai/proxy --permission-mode workspace-write --output-format json prompt '<task>'\" }). Returns the full captured output and exit code when done. `tailFile` (optional) tails a file (supports one '*' glob segment, picks newest) and streams it live.",
    parameters: CliMirrorInput,
    async execute(
      _id: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
      onUpdate?: OnUpdate,
    ): Promise<ToolTextResult> {
      const command = typeof params.command === "string" ? params.command.trim() : "";
      const tailFile = typeof params.tailFile === "string" ? params.tailFile.trim() : "";
      const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : process.cwd();
      const timeoutMs = typeof params.timeoutMs === "number" && params.timeoutMs > 0
        ? Math.min(params.timeoutMs, 1_800_000)
        : 600_000;

      if (!command && !tailFile) {
        return { content: [{ type: "text", text: "cli_mirror: provide `command` and/or `tailFile`." }] };
      }

      let buf = "";
      let lastEmit = 0;
      const tail = () => (buf.length > MAX_CHARS ? buf.slice(buf.length - MAX_CHARS) : buf);
      const emit = (force = false) => {
        if (!onUpdate) return;
        const now = Date.now();
        if (!force && now - lastEmit < EMIT_THROTTLE_MS) return;
        lastEmit = now;
        onUpdate({ content: [{ type: "text", text: tail() }], details: { status: "running" } });
      };
      const append = (s: string) => { buf += s; emit(); };

      const stopTail = tailFile ? startTail(tailFile, cwd, append) : undefined;

      let exitCode = 0;
      if (command) {
        exitCode = await new Promise<number>((resolve) => {
          const child = spawn("bash", ["-lc", command], { cwd, env: process.env });
          const onData = (d: Buffer) => append(d.toString("utf8"));
          child.stdout?.on("data", onData);
          child.stderr?.on("data", onData);
          const killTimer = setTimeout(() => { try { child.kill("SIGTERM"); } catch { /* ignore */ } }, timeoutMs);
          const onAbort = () => { try { child.kill("SIGTERM"); } catch { /* ignore */ } };
          signal?.addEventListener("abort", onAbort);
          child.on("error", (err) => {
            append(`\n[cli_mirror spawn error] ${String(err)}\n`);
            clearTimeout(killTimer);
            signal?.removeEventListener("abort", onAbort);
            resolve(1);
          });
          child.on("close", (code) => {
            clearTimeout(killTimer);
            signal?.removeEventListener("abort", onAbort);
            resolve(code ?? 0);
          });
        });
      } else {
        // tail-only: stream until aborted or timeout.
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, timeoutMs);
          signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); });
        });
      }

      stopTail?.();
      // Give the tail one last poll-cycle to flush, then final emit.
      await new Promise((r) => setTimeout(r, 320));
      emit(true);

      return {
        content: [{ type: "text", text: tail() || "(no output)" }],
        details: { status: exitCode === 0 ? "completed" : "failed", exitCode },
      };
    },
  };
}
