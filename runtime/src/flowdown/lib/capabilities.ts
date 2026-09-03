import type { ParsedFlow, CapabilityCheckResult, CapabilityReport, FlowRequirement } from "./types.js";

/**
 * Check whether a parsed flow's declared and implicit capabilities are
 * available in the current environment.
 *
 * `availableIds` is a set of capability identifiers like "skill:send-email".
 * Identifiers without a kind prefix (e.g. "send-email") are matched against
 * the requirement's name across all kinds -- this lets callers pass a simple
 * list of skill names without worrying about the kind prefix.
 */
export function checkCapabilities(flow: ParsedFlow, availableIds: string[]): CapabilityReport {
  const available = new Set(availableIds.map((s) => s.trim()).filter(Boolean));
  // Index unprefixed names for loose matching
  const availableNames = new Set([...available].filter((id) => !id.includes(":")).map((id) => id.toLowerCase()));

  const isAvailable = (req: { id: string; kind: string; name: string }) => {
    if (available.has(req.id)) {
      return true;
    }
    if (availableNames.has(req.name.toLowerCase())) {
      return true;
    }
    // A caller may also pass "skill:send-email" directly
    return false;
  };

  // --- Declared requirements ---
  const declared: CapabilityCheckResult[] = flow.requires.map((req) => {
    const ok = isAvailable(req);
    return {
      id: req.id,
      kind: req.kind,
      name: req.name,
      description: req.description,
      available: ok,
      note: ok ? "registered" : `not available in this environment`,
    };
  });

  // --- Implicit requirements (derived from keywords) ---
  const implicitMap = new Map<string, CapabilityCheckResult>();
  const addImplicit = (kind: string, name: string, description: string) => {
    const id = `${kind}:${name}`;
    // Skip anything already declared explicitly
    if (declared.some((d) => d.id === id)) {
      return;
    }
    if (implicitMap.has(id)) {
      return;
    }
    const req = { id, kind, name };
    implicitMap.set(id, {
      id,
      kind,
      name,
      description,
      available: isAvailable(req),
      note: isAvailable(req) ? "registered" : "not available in this environment",
    });
  };

  for (const step of flow.steps) {
    for (const rs of step.keywords.RUN_SKILL) {
      const target = (rs.target as string) || "";
      if (target) {
        addImplicit("skill", target, `Used by step "${step.name}"`);
      }
    }
    if (step.keywords.ASK_OPERATOR.length > 0) {
      addImplicit("channel", "operator", "Human escalation path");
    }
    if (step.keywords.RUN_JOB.length > 0) {
      addImplicit("service", "job-runner", "Job spawning infrastructure");
    }
  }

  const implicit = [...implicitMap.values()];
  const missing = [...declared, ...implicit].filter((c) => !c.available).length;

  return {
    file: flow.filename,
    flow: flow.name,
    declared,
    implicit,
    missing,
    ready: missing === 0,
  };
}

/**
 * Format a CapabilityReport as human-readable text.
 */
export function formatCapabilityReport(report: CapabilityReport): string {
  const lines: string[] = [];
  lines.push(`FLOWDOWN CAPABILITIES: ${report.file}`);
  lines.push("=".repeat(Math.max(44, report.file.length + 25)));
  lines.push("");

  if (report.declared.length > 0) {
    lines.push("DECLARED (## Requires):");
    for (const c of report.declared) {
      const icon = c.available ? "\u2713" : "\u2717";
      lines.push(`  ${icon} ${c.id}${c.description ? " -- " + c.description : ""}`);
      if (!c.available) {
        lines.push(`      ${c.note}`);
      }
    }
    lines.push("");
  }

  if (report.implicit.length > 0) {
    lines.push("IMPLICIT (from keywords):");
    for (const c of report.implicit) {
      const icon = c.available ? "\u2713" : "\u2717";
      lines.push(`  ${icon} ${c.id} -- ${c.description}`);
      if (!c.available) {
        lines.push(`      ${c.note}`);
      }
    }
    lines.push("");
  }

  lines.push(`MISSING: ${report.missing}`);
  lines.push(`RESULT: ${report.ready ? "READY" : "NOT READY"}`);

  return lines.join("\n");
}
