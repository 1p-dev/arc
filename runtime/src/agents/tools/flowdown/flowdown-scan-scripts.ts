import nodeFs from "node:fs";
import * as nodeOs from "node:os";
import nodePath from "node:path";

/**
 * flowdown_scan_scripts -- deterministic static scan of helper scripts
 * a flow shells out to. Catches the class of bug that bit the
 * zendesk-draft-replies migration on mai (2026-05-16): the helper
 * scripts referenced /home/node/.openclaw/skills/zendesk/scripts/zd,
 * a path baked in from the original tenant container, which the
 * compiler accepted (smoke used fixture short-circuits, never the
 * real scripts) and the first live run crashed on.
 *
 * The flowdown-compiler-node SKILL.md tells the worker to do this
 * scan manually as pre-flight Check 1; this tool is the deterministic
 * version so the worker doesn't have to (a) read every helper, (b)
 * apply regexes correctly, or (c) skip the check by accident. The
 * worker calls this once and gets a structured findings list.
 *
 * Returns { findings: [...], passed: bool } where each finding has
 * { script, line, kind, match, severity, suggestion } describing one
 * suspect pattern in one helper script.
 */

export const FlowdownScanScriptsInput = {
  type: "object",
  required: ["flowPath"],
  properties: {
    flowPath: {
      type: "string",
      description:
        "Path to a flow directory or its FLOW.md. The tool walks the " +
        "sibling `scripts/` directory and any other shell/script files " +
        "the flow may shell out to.",
    },
    extraScriptDirs: {
      type: "array",
      items: { type: "string" },
      description:
        "Optional additional directories to scan (e.g. a workspace " +
        "`scripts/` shared across flows). Each path is scanned " +
        "recursively for .sh / .py / .js / .mjs / .ts files.",
    },
  },
};

interface Finding {
  script: string; // absolute path
  line: number; // 1-indexed
  kind:
    | "hardcoded_user_home"
    | "external_skill_ref"
    | "external_skill_path"
    | "hardcoded_abs_binary"
    | "bare_binary_call";
  match: string; // the matched substring
  severity: "error" | "warning";
  suggestion: string;
}

const SCRIPT_EXTS = new Set([".sh", ".bash", ".py", ".mjs", ".js", ".ts"]);

// Patterns we look for. Each returns the list of findings for one line.
//
// Notes:
// - Bare-binary detection is intentionally narrow. Most lines in a
//   shell script reference *some* binary; we'd produce noise listing
//   them all. We only flag a specific allow-list of binaries known to
//   require workspace-side setup (e.g. `zd` from the zendesk skill).
//   For the general case, the worker should use FLOWDOWN_DRY_RUN=1
//   (Check 4 from the pre-flight contract).

const BARE_BINARY_BLOCKLIST = new Set([
  "zd", // zendesk skill's CLI
  // Add more as we encounter them. Each entry is a binary that's
  // NOT on the default PATH and is provided by a workspace-installed
  // skill or external setup step.
]);

function scanLine(line: string, lineNum: number, scriptPath: string): Finding[] {
  const findings: Finding[] = [];
  // Skip comments and empty lines
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) {
    return findings;
  }

  // 1. Hardcoded user-home paths
  const userHomeMatch = line.match(/(\/(?:home|Users|root|var\/lib)\/[^/\s'"`)]+)/);
  if (userHomeMatch) {
    findings.push({
      script: scriptPath,
      line: lineNum,
      kind: "hardcoded_user_home",
      match: userHomeMatch[1],
      severity: "error",
      suggestion:
        "Hardcoded paths break on other hosts (different user, different layout). " +
        "Use $HOME or resolve at runtime, e.g. \"$HOME/.openclaw/...\" or `os.path.expanduser('~/...')`.",
    });
  }

  // 2. External skill references: ~/.openclaw/skills/<name>/...
  //    or $HOME/.openclaw/skills/<name>/... or absolute /<...>/.openclaw/skills/<name>/...
  const skillRefMatch = line.match(/(?:[~$]HOME|~|\/[^\s'"`)]*?)\/\.openclaw\/skills\/([a-zA-Z0-9_-]+)\/([^\s'"`)]+)/);
  if (skillRefMatch) {
    findings.push({
      script: scriptPath,
      line: lineNum,
      kind: "external_skill_ref",
      match: skillRefMatch[0],
      severity: "error",
      suggestion:
        `Script depends on the "${skillRefMatch[1]}" skill being installed at ${skillRefMatch[2]}. ` +
        `Add an explicit \`skill:${skillRefMatch[1]}\` Requires entry to FLOW.md, OR rewrite the ` +
        `script to call the underlying API directly (no skill dependency).`,
    });
  }

  // 3. Bare binary calls (allow-listed blockset only -- see comment above)
  // Match shell-style `binary arg ...` at start of line (with optional
  // leading whitespace), after a pipe `|`, `&`, `;`, or inside a
  // string / subshell. Negative lookahead avoids `${bin}=foo` (env
  // assignment) and `${bin}.something` (member access in JS/Python).
  for (const bin of BARE_BINARY_BLOCKLIST) {
    const re = new RegExp(`(?:^\\s*|[|&;]\\s*|["'(\`])${bin}\\b(?!=|\\.\\w)`);
    if (re.test(line)) {
      findings.push({
        script: scriptPath,
        line: lineNum,
        kind: "bare_binary_call",
        match: bin,
        severity: "error",
        suggestion:
          `Bare call to \`${bin}\` -- this binary is not on the default PATH; it ships with ` +
          `a workspace-installed skill. Either install the providing skill on the deploy host ` +
          `OR rewrite the script to call the underlying API directly.`,
      });
    }
  }

  // 4. Hardcoded absolute non-system binary paths.
  //    /usr/bin and /bin we trust; flag /usr/local, /opt, /home, etc.
  const absBinMatch = line.match(/(?:^|[|&;]\s*|["'(`])(\/(?:opt|usr\/local)\/[^\s'"`)]+)/);
  if (absBinMatch) {
    findings.push({
      script: scriptPath,
      line: lineNum,
      kind: "hardcoded_abs_binary",
      match: absBinMatch[1],
      severity: "warning",
      suggestion:
        "Hardcoded absolute path may not exist on every deploy host. Use `command -v` " +
        "to probe, or rely on PATH. If the binary genuinely lives at this absolute path " +
        "everywhere we deploy, add a comment explaining why.",
    });
  }

  return findings;
}

function walkScriptsDir(dir: string): string[] {
  const out: string[] = [];
  let entries: nodeFs.Dirent[];
  try {
    entries = nodeFs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = nodePath.join(dir, e.name);
    if (e.isFile()) {
      const ext = nodePath.extname(e.name).toLowerCase();
      if (SCRIPT_EXTS.has(ext)) {
        out.push(full);
      }
    } else if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") {
      out.push(...walkScriptsDir(full));
    }
  }
  return out;
}

function scanScripts(scriptPaths: string[]): { findings: Finding[]; scanned: number } {
  const findings: Finding[] = [];
  let scanned = 0;
  for (const p of scriptPaths) {
    let content: string;
    try {
      content = nodeFs.readFileSync(p, "utf8");
    } catch {
      continue;
    }
    scanned++;
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      findings.push(...scanLine(lines[i], i + 1, p));
    }
  }
  return { findings, scanned };
}

export function createFlowdownScanScriptsTool(workspaceDir: string) {
  return {
    name: "flowdown_scan_scripts",
    label: "Flowdown Scan Scripts",
    description:
      "Static scan of helper scripts a flow shells out to (Check 1 + " +
      "Check 3 from the pre-flight contract). Catches hardcoded user-home " +
      "paths (`/home/node/...`), references to external skills not in the " +
      "workspace (`~/.openclaw/skills/<name>/...`), bare calls to known " +
      "external binaries, and hardcoded absolute binary paths. Compile " +
      "workers MUST run this before `flow_build` and refuse the build " +
      "if any error-severity finding lands.",
    parameters: FlowdownScanScriptsInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const rawPath = params.flowPath as string;
      if (!rawPath) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "missing_flowPath" }) }] };
      }
      // Resolve relative to workspace if not absolute; allow either
      // the flow dir or the FLOW.md file path.
      const resolved = nodePath.isAbsolute(rawPath) ? rawPath : nodePath.join(workspaceDir, rawPath);
      let flowDir = resolved;
      try {
        const stat = nodeFs.statSync(resolved);
        if (stat.isFile()) {
          flowDir = nodePath.dirname(resolved);
        }
      } catch {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", path: resolved }) }],
        };
      }

      const scriptDirs = [nodePath.join(flowDir, "scripts")];
      const extra = Array.isArray(params.extraScriptDirs) ? (params.extraScriptDirs as string[]) : [];
      for (const d of extra) {
        scriptDirs.push(nodePath.isAbsolute(d) ? d : nodePath.join(workspaceDir, d));
      }

      const scripts: string[] = [];
      for (const d of scriptDirs) {
        scripts.push(...walkScriptsDir(d));
      }

      const { findings, scanned } = scanScripts(scripts);
      const errorCount = findings.filter((f) => f.severity === "error").length;
      const warningCount = findings.filter((f) => f.severity === "warning").length;
      const passed = errorCount === 0;

      // Suppress unused-binding warning -- nodeOs is reserved for future
      // env-aware checks (e.g. detect "$HOME" matching the build host's
      // user vs the eventual deploy host's user).
      void nodeOs;

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                flowDir,
                scriptsScanned: scanned,
                errorCount,
                warningCount,
                passed,
                findings,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  };
}
