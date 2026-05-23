// REFERENCE: cli.mjs — local command-line execution, isolated.
//
// Separation: all DIRECT external IO lives here, isolated from both the
// orchestration (artifact.mjs) and the pure rules (business-logic.mjs).
// This is the ONE place that runs a child process, so it is the ONE place
// that needs a test-mode guard. It is the CLI analogue of approval-request's
// accounting-api.mjs / batch-report's tickets-api.mjs — same shape, but the
// external IO is `execFile` instead of `fetch`.
//
// ============================ SAFETY ============================
// This module is why operator text can never become a shell command.
// The rules, in order of importance:
//
//   1. ALLOWLIST ONLY. We accept a tool *name* and look it up in the
//      caller-supplied allowlist (config). The {bin, args} we run come
//      ENTIRELY from that allowlist entry. Operator text is never the bin
//      and never the args. A name that is not in the allowlist is refused
//      here too (defence in depth — business-logic.resolveTool already
//      gated it, but this leaf refuses again so a caller bug can't slip
//      execution through).
//
//   2. NO SHELL. We use execFile, not exec. execFile takes (bin, argsArray)
//      and does NOT spawn a shell, so there is no string the OS would
//      re-parse for `;`, `|`, `$(...)`, backticks, `&&`, redirection, etc.
//      We NEVER build a command string and we NEVER pass shell:true.
//
//   3. FIXED ARGS. The args are the constant array from the allowlist
//      entry. We do not append, template, or interpolate anything derived
//      from the operator into them.
//
//   4. BOUNDED. Output is capped (maxBuffer) and the call has a timeout,
//      so a runaway or chatty tool can't hang or flood the flow.
//
// If you copy this flow, KEEP these four properties. They are the point.
// ===============================================================

import { execFile } from "node:child_process";

const isTestMode = () =>
  process.env.FLOWDOWN_TEST_MODE === "1"
  || process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1"
  || process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";

// Deterministic fixtures so smoke/test runs have realistic tool output to
// interpret without touching the host. Keyed by allowlist tool name. A tool
// with no fixture (or one explicitly empty) exercises the empty-output
// branch. Neutral, host-independent data only.
const SMOKE_OUTPUT = {
  disk_usage: {
    stdout: [
      "Filesystem      Size  Used Avail Use% Mounted on",
      "/dev/sda1       100G   62G   38G  62% /",
      "/dev/sdb1       500G  410G   90G  82% /build",
    ].join("\n") + "\n",
    stderr: "",
  },
  git_status: {
    // --porcelain output: two changed paths. Empty would mean a clean tree.
    stdout: " M src/index.mjs\n?? notes.txt\n",
    stderr: "",
  },
  // An allowlisted tool that deliberately returns nothing, so scenarios can
  // drive the graceful empty-output path deterministically.
  uptime_quiet: { stdout: "", stderr: "" },
};

/**
 * Run an allowlisted local tool and capture its output.
 *
 * @param toolName        the tool to run (a KEY of opts.allowedTools)
 * @param opts.allowedTools  the allowlist: { [name]: { bin, args, label } }.
 *                           This is the ONLY source of bin/args.
 * @param opts.timeoutMs  hard timeout for the child process
 * @param opts.maxBytes   cap on captured output (stdout+stderr buffer)
 * @param opts.cwd        working directory for the child (optional)
 * @returns { ok:true, toolName, stdout, stderr, code, dryRun? }
 *        | { ok:false, code:"NOT_ALLOWED" | "EXEC_FAILED", error }
 */
export async function runTool(toolName, opts = {}) {
  const allowedTools = opts.allowedTools ?? {};
  const entry = allowedTools[toolName];

  // SAFETY GATE (defence in depth): refuse anything not on the allowlist,
  // before any execution path — including the test path.
  if (!entry || typeof entry !== "object" || typeof entry.bin !== "string" || !entry.bin.trim()) {
    return { ok: false, code: "NOT_ALLOWED", error: `tool "${toolName}" is not on the allowlist` };
  }
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];

  // Test/smoke: never touch the host. Return a deterministic fixture so
  // scenarios assert on shape and acceptance smoke is a pure dry-run. The
  // fixture is keyed by tool name; an unknown-but-allowed tool yields empty
  // output (handled gracefully downstream).
  if (isTestMode()) {
    const fx = SMOKE_OUTPUT[toolName] ?? { stdout: "", stderr: "" };
    return {
      ok: true, toolName,
      stdout: fx.stdout ?? "", stderr: fx.stderr ?? "",
      code: 0, dryRun: true,
    };
  }

  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 15000;
  const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : 64 * 1024;

  return new Promise((resolve) => {
    // execFile: NO shell. bin + fixed args array from the allowlist only.
    execFile(
      entry.bin,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: maxBytes,
        cwd: opts.cwd,
        windowsHide: true,
        shell: false, // explicit: never spawn a shell
      },
      (err, stdout, stderr) => {
        const out = capture(stdout, maxBytes);
        const errOut = capture(stderr, maxBytes);
        if (err) {
          // A non-zero exit (or timeout / buffer overflow) still gives us
          // captured output we can surface. Treat a clean non-zero exit as
          // a captured result, but a spawn failure (ENOENT etc.) as an
          // error the artifact reports.
          if (typeof err.code === "number") {
            resolve({ ok: true, toolName, stdout: out, stderr: errOut, code: err.code });
            return;
          }
          resolve({ ok: false, code: "EXEC_FAILED", error: err.message, toolName });
          return;
        }
        resolve({ ok: true, toolName, stdout: out, stderr: errOut, code: 0 });
      },
    );
  });
}

// Hard cap on captured text. maxBuffer already bounds the child, but we
// trim again and add a visible marker so a long output is obviously
// truncated rather than silently cut.
function capture(buf, maxBytes) {
  const s = typeof buf === "string" ? buf : String(buf ?? "");
  if (s.length <= maxBytes) return s;
  return s.slice(0, maxBytes) + "\n…[truncated]";
}
