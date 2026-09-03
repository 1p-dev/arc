import { RULE_MAP } from "./rules.js";
import type { ParsedFlow, LintResult } from "./types.js";

const TICK = "\u2713"; // ✓
const CROSS = "\u2717"; // ✗
const WARN = "\u26A0"; // ⚠

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

export function formatText(
  filename: string,
  flow: ParsedFlow | null,
  pass1Results: LintResult[],
  pass2Results: LintResult[] | null,
  options: { quiet?: boolean; fix?: boolean } = {},
): string {
  const lines: string[] = [];
  lines.push(`FLOWDOWN LINT: ${filename}`);
  lines.push("=".repeat(Math.max(44, filename.length + 12)));
  lines.push("");

  lines.push("Pass 1 (structural):");
  for (const r of pass1Results) {
    if (options.quiet && r.status === "pass") {
      continue;
    }
    lines.push(formatResultLine(r, options.fix));
  }

  if (pass2Results) {
    lines.push("");
    lines.push("Pass 2 (semantic):");
    for (const r of pass2Results) {
      if (options.quiet && r.status === "pass") {
        continue;
      }
      lines.push(formatResultLine(r, options.fix));
    }
  } else if (!options.quiet) {
    lines.push("");
    lines.push("Pass 2 (semantic): skipped");
  }

  const all = pass2Results ? [...pass1Results, ...pass2Results] : pass1Results;
  const errors = all.filter((r) => r.status === "error").length;
  const warnings = all.filter((r) => r.status === "warning").length;

  lines.push("");
  lines.push(`ERRORS: ${errors}`);
  lines.push(`WARNINGS: ${warnings}`);
  lines.push(`RESULT: ${errors > 0 ? "FAIL" : "PASS"}`);

  return lines.join("\n");
}

function formatResultLine(r: LintResult, showFix?: boolean): string {
  const icon = r.status === "pass" ? TICK : r.status === "warning" ? WARN : r.status === "skip" ? "-" : CROSS;
  const desc = RULE_MAP[r.rule]?.description ?? r.rule;
  let detail = "";
  if (r.status !== "pass" && r.message && r.message !== desc) {
    detail = " - " + r.message;
  }
  // Don't duplicate step name in location if it's already in the message
  const stepSuffix =
    r.step && !r.message?.includes(`"${r.step}"`)
      ? ` (step "${r.step}"${r.line ? `, line ${r.line}` : ""})`
      : r.line
        ? ` (line ${r.line})`
        : "";
  let line = `  ${icon} ${r.rule} ${desc}${detail}${stepSuffix}`;
  if (showFix && r.fix) {
    line += `\n      \u21B3 Fix: ${r.fix}`;
  }
  return line;
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

interface JSONOutput {
  file: string;
  flow: string | null;
  pass1: { results: SerializedResult[] };
  pass2: { results: SerializedResult[]; skipped: boolean };
  errors: number;
  warnings: number;
  result: "PASS" | "FAIL";
}

interface SerializedResult {
  rule: string;
  description?: string; // From RULE_MAP, lets callers understand the rule without loading flowdown-lint.
  status: string;
  fix?: string;
  message: string;
  step?: string; // step name (not number)
  line?: number;
}

export function formatJSON(
  filename: string,
  flow: ParsedFlow | null,
  pass1Results: LintResult[],
  pass2Results: LintResult[] | null,
): JSONOutput {
  const all = pass2Results ? [...pass1Results, ...pass2Results] : pass1Results;
  return {
    file: filename,
    flow: flow?.name ?? null,
    pass1: { results: pass1Results.map(serialise) },
    pass2: { results: pass2Results ? pass2Results.map(serialise) : [], skipped: !pass2Results },
    errors: all.filter((r) => r.status === "error").length,
    warnings: all.filter((r) => r.status === "warning").length,
    result: all.some((r) => r.status === "error") ? "FAIL" : "PASS",
  };
}

function serialise(r: LintResult): SerializedResult {
  const out: SerializedResult = { rule: r.rule, status: r.status, message: r.message };
  const description = RULE_MAP[r.rule]?.description;
  if (description) {
    out.description = description;
  }
  if (r.step != null) {
    out.step = r.step;
  }
  if (r.line != null) {
    out.line = r.line;
  }
  if (r.fix) {
    out.fix = r.fix;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Summary (directory mode)
// ---------------------------------------------------------------------------

export function formatSummary(fileResults: { file: string; errors: number; warnings: number }[]): string {
  const lines: string[] = [];
  lines.push(`SUMMARY: ${fileResults.length} flow${fileResults.length === 1 ? "" : "s"} checked`);
  for (const fr of fileResults) {
    const icon = fr.errors > 0 ? CROSS : TICK;
    const status = fr.errors > 0 ? "FAIL" : "PASS";
    lines.push(
      `  ${icon} ${fr.file} - ${status} (${fr.errors} error${fr.errors === 1 ? "" : "s"}, ${fr.warnings} warning${fr.warnings === 1 ? "" : "s"})`,
    );
  }
  return lines.join("\n");
}
