import fs from "node:fs";
import path from "node:path";
import { buildFlowGraph, findReachable, detectFlowCycles } from "./graph.js";
import { toKebabCase } from "./parser.js";
import { RULES, RULE_MAP } from "./rules.js";
import { analyseTriggerText } from "./triggerInference.js";
import type { ParsedFlow, LintResult, LintOptions } from "./types.js";

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function runPass1(flow: ParsedFlow, options: LintOptions = {}): LintResult[] {
  const results: LintResult[] = [];

  for (const rule of RULES.filter((r) => r.pass === 1)) {
    const checker = CHECKERS[rule.code];
    if (!checker) {
      results.push(ok(rule.code));
      continue;
    }

    const items = checker(flow, options);
    if (items.length === 0) {
      results.push(ok(rule.code));
    } else {
      results.push(...items);
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ok(code: string): LintResult {
  return { rule: code, status: "pass", message: RULE_MAP[code].description };
}

function fail(code: string, message: string, step?: string | null, line?: number, fix?: string): LintResult {
  return {
    rule: code,
    status: "error",
    message,
    step: step ?? null,
    line: line ?? null,
    fix: fix ?? null,
  };
}

function warn(code: string, message: string, step?: string | null, line?: number, fix?: string): LintResult {
  return {
    rule: code,
    status: "warning",
    message,
    step: step ?? null,
    line: line ?? null,
    fix: fix ?? null,
  };
}

function error(code: string, message: string, step?: string | null, line?: number, fix?: string): LintResult {
  return {
    rule: code,
    status: "error",
    message,
    step: step ?? null,
    line: line ?? null,
    fix: fix ?? null,
  };
}

// ---------------------------------------------------------------------------
// Checker registry
// ---------------------------------------------------------------------------

type Checker = (flow: ParsedFlow, options: LintOptions) => LintResult[];
const CHECKERS: Record<string, Checker> = {};

// ---- Structure ----

CHECKERS.S1 = (flow) =>
  flow.name
    ? []
    : [fail("S1", "Missing # Flow: name header", undefined, undefined, 'Add "# Flow: flow-name" as the first line')];
CHECKERS.S2 = (flow) =>
  flow.description
    ? []
    : [
        fail(
          "S2",
          "Missing > description line after header",
          undefined,
          undefined,
          'Add "> One-line description" immediately after the # Flow: header',
        ),
      ];
CHECKERS.D1 = (flow) => {
  // `## Description` is the multi-paragraph plain-English explanation
  // that the plan agent pastes verbatim at the top of plan.md. The body
  // must exist and not be a placeholder. Sub-headings (###) are fine
  // and counted as content.
  const body = (flow.descriptionLong || "").trim();
  if (!body) {
    return [
      fail(
        "D1",
        "Missing ## Description section — flow must include a multi-paragraph plain-English explanation of what it does",
        undefined,
        undefined,
        'Add "## Description" between the > tagline and the next section. Use plain English, no jargon. Multi-paragraph; sub-headings allowed.',
      ),
    ];
  }
  // Reject placeholders that pass the empty check but say nothing.
  const looksPlaceholder = /^(tbd|todo|coming soon|fill (this )?in|description here|placeholder)$/i.test(body);
  if (looksPlaceholder) {
    return [
      fail(
        "D1",
        `## Description body is a placeholder ("${body}")`,
        undefined,
        undefined,
        "Replace the placeholder with a real plain-English explanation of what this flow does, who it serves, and what the main outcomes are.",
      ),
    ];
  }
  return [];
};
CHECKERS.S3 = (flow) => {
  // A flow needs at least one invocation source: ## Trigger (external
  // providers fire it) OR ## Entry Point (an agent / operator calls it
  // with arguments) OR both. Flows with neither can't be invoked at all.
  if (flow.trigger || flow.entryPoint) {
    return [];
  }
  return [
    fail(
      "S3",
      "Missing ## Trigger and ## Entry Point sections — a flow needs at least one invocation source",
      undefined,
      undefined,
      'Add "## Trigger" (for provider-driven flows) or "## Entry Point" (for direct-callable flows), or both',
    ),
  ];
};
CHECKERS.S4 = (flow) =>
  flow.steps.length > 0
    ? []
    : [
        fail(
          "S4",
          "Missing ## Steps section or no steps defined",
          undefined,
          undefined,
          'Add "## Steps" with at least one "### Step 1: Name"',
        ),
      ];
CHECKERS.S5 = (flow) =>
  flow.onFlowError
    ? []
    : [
        fail(
          "S5",
          "Missing ## On Flow Error section",
          undefined,
          undefined,
          'Add "## On Flow Error" with a catch-all error handler at the end',
        ),
      ];

CHECKERS.S6 = (flow) => {
  // Every step must have a unique heading within the flow. The match is
  // CASE-INSENSITIVE: step headings are the addressing key the llm-stepped
  // conductor uses to re-inject a step ("do step <heading>"), and GOTO already
  // resolves targets case-insensitively — so "Send email" and "send email" would
  // be an ambiguous address, not two distinct steps. Reject the collision.
  const errs: LintResult[] = [];
  const seen = new Map<string, string>();
  for (const s of flow.steps) {
    const key = s.name.trim().toLowerCase();
    const prior = seen.get(key);
    if (prior !== undefined) {
      const detail = prior === s.name ? `"${s.name}"` : `"${s.name}" (collides with "${prior}", case-insensitive)`;
      errs.push(
        fail(
          "S6",
          `Duplicate step heading ${detail}`,
          s.name,
          s.lineStart,
          "Give every step a unique heading — it is how the flow addresses the step",
        ),
      );
    } else {
      seen.set(key, s.name);
    }
  }
  return errs;
};

CHECKERS.S7 = (flow) => {
  // Step headers must be `### Step Name` (not empty, not "Step N: Name")
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    if (!s.name) {
      errs.push(fail("S7", `Step at line ${s.lineStart} has no name`, null, s.lineStart));
      continue;
    }
    // Warn if the name still uses the legacy "Step N: Name" format
    if (/^[Ss]tep\s+\d+:\s*/.test(s.name)) {
      errs.push(
        fail(
          "S7",
          `Step header uses legacy "Step N: Name" format`,
          s.name,
          s.lineStart,
          'Use "### Step Name" instead of "### Step N: Name"',
        ),
      );
    }
  }
  return errs;
};

CHECKERS.S8 = () => []; // Superseded by S9 + S10 in the directory layout.

CHECKERS.S9 = (_flow, options) => {
  if (!options.filePath) {
    return [];
  }
  const actual = path.basename(options.filePath);
  if (actual === "FLOW.md") {
    return [];
  }
  return [
    fail(
      "S9",
      `Flow body must be named FLOW.md (got "${actual}"). Move the file into a directory and rename to FLOW.md.`,
      null,
      undefined,
      `mkdir <kebab-flow-name> && mv "${actual}" <kebab-flow-name>/FLOW.md`,
    ),
  ];
};

CHECKERS.S10 = (flow, options) => {
  if (!options.filePath || !flow.name) {
    return [];
  }
  const base = path.basename(options.filePath);
  if (base !== "FLOW.md") {
    return [];
  } // S9 will fire; suppress the derived check.
  const dir = path.basename(path.dirname(options.filePath));
  const expected = toKebabCase(flow.name);
  if (dir === expected) {
    return [];
  }
  return [
    fail(
      "S10",
      `Flow name "${flow.name}" (kebab: "${expected}") does not match enclosing directory "${dir}".`,
      null,
      undefined,
      `Rename the directory to "${expected}" or change the "# Flow: ..." header to match "${dir}".`,
    ),
  ];
};

// ---- Error coverage ----

CHECKERS.E1 = (flow) => {
  if (flow.onFlowError) {
    return [];
  }
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    if (s.keywords.ON_ERROR.length === 0) {
      errs.push(
        fail(
          "E1",
          `"${s.name}" has no ON ERROR and no flow-level On Flow Error`,
          s.name,
          undefined,
          'Add "ON ERROR: [action]" to the step, or add a "## On Flow Error" section',
        ),
      );
    }
  }
  return errs;
};

CHECKERS.E2 = (flow) => {
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    if (s.keywords.WAIT.length === 0) {
      continue;
    }
    if (s.keywords.ON_TIMEOUT.length === 0) {
      errs.push(
        fail(
          "E2",
          `"${s.name}": WAIT has no ON TIMEOUT`,
          s.name,
          s.keywords.WAIT[0].line,
          'Add "ON TIMEOUT: after [N hours/minutes], [action]" after the WAIT',
        ),
      );
    }
    for (const ot of s.keywords.ON_TIMEOUT) {
      if (!ot.time) {
        errs.push(
          fail(
            "E2",
            `"${s.name}": ON TIMEOUT has no specific time limit`,
            s.name,
            ot.line,
            'Add a time limit, e.g. "ON TIMEOUT: after 2 hours, [action]"',
          ),
        );
      }
    }
  }
  return errs;
};

CHECKERS.E3 = (flow) => {
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    for (const r of s.keywords.RETRY) {
      if (r.maxCount == null) {
        errs.push(
          fail("E3", `"${s.name}": RETRY has no max count`, s.name, r.line, 'Add a limit, e.g. "RETRY up to 3 times"'),
        );
      }
    }
  }
  return errs;
};

CHECKERS.E4 = (flow) => {
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    for (const r of s.keywords.RETRY) {
      const afterRetry = (arr: { line: number }[]) => arr.some((k) => k.line > r.line);
      if (!afterRetry(s.keywords.IF) && !afterRetry(s.keywords.ASK_OPERATOR) && !afterRetry(s.keywords.STOP)) {
        errs.push(
          fail(
            "E4",
            `"${s.name}": RETRY has no exhaustion fallback`,
            s.name,
            r.line,
            'Add "IF still failing after retries, ASK OPERATOR: ..." or STOP after the RETRY',
          ),
        );
      }
    }
  }
  return errs;
};

// ---- Logic ----

CHECKERS.L1 = (flow) => {
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    for (const kw of [...s.keywords.IF, ...s.keywords.ELSE_IF, ...s.keywords.ELSE]) {
      const idx = s.bodyLines.findIndex((l) => l.lineNum === kw.line);
      if (idx < 0) {
        continue;
      }

      let hasAction = false;
      for (let i = idx + 1; i < s.bodyLines.length; i++) {
        const text = s.bodyLines[i].text.trim();
        if (!text) {
          continue;
        }
        const indent = s.bodyLines[i].text.search(/\S/);
        // Content indented deeper = action. List items (- ) after a branch = action.
        if (indent > kw.indent || text.startsWith("- ")) {
          hasAction = true;
          break;
        }
        break;
      }

      if (!hasAction) {
        const label = kw.condition ? `IF "${kw.condition.slice(0, 40)}"` : "ELSE";
        errs.push(fail("L1", `"${s.name}": ${label} has no action after it`, s.name, kw.line));
      }
    }
  }
  return errs;
};

CHECKERS.L3 = (flow) => {
  const errs: LintResult[] = [];
  const stepNames = new Set(flow.steps.map((s) => s.name));
  for (const s of flow.steps) {
    for (const g of s.keywords.GOTO) {
      const target = g.target as string;
      if (!stepNames.has(target)) {
        errs.push(
          fail(
            "L3",
            `GOTO "${target}" - no step with that name exists`,
            s.name,
            g.line,
            `Check the target name matches a step header exactly`,
          ),
        );
      }
    }
  }
  return errs;
};

// L8: a suspension keyword inside iteration prose needs compiler care.
// In the compiler/runtime model this is valid business source: the
// generated artifact can implement per-item state, waits, and resumability
// in code. We warn so the compiler pays attention, but we do not pressure
// authors to leak queue/scratchpad mechanics into FLOW.md.
const ITERATION_PATTERNS: RegExp[] = [
  /\bfor\s+each\b/i,
  /\bfor\s+every\b/i,
  /\beach\s+(?:of\s+the\s+)?(?:email|item|row|record|entry|result|message|user|client|lead|ticket|issue|request|response|file|line|chunk)\b/i,
  /\bevery\s+(?:email|item|row|record|entry|result|message|user|client|lead|ticket|issue|request|response|file|line|chunk)\b/i,
  /\biterate\s+(?:over|through)\b/i,
  /\bprocess\s+(?:all|each|every)\b/i,
  /\bloop\s+(?:over|through)\b/i,
  /\bwalk\s+(?:the\s+)?(?:list|array|collection)\b/i,
];

function hasIterationProse(body: string): boolean {
  return ITERATION_PATTERNS.some((p) => p.test(body));
}

CHECKERS.L8 = (flow) => {
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    if (!hasIterationProse(s.body)) {
      continue;
    }

    const suspensions: { label: string; line: number }[] = [];
    for (const k of s.keywords.ASK_OPERATOR) {
      suspensions.push({ label: "ASK OPERATOR", line: k.line });
    }
    for (const k of s.keywords.WAIT) {
      suspensions.push({ label: "WAIT", line: k.line });
    }
    for (const k of s.keywords.RETRY) {
      if ((k as { delayMs?: number | null }).delayMs != null) {
        suspensions.push({ label: "RETRY with a gap", line: k.line });
      }
    }
    if (suspensions.length === 0) {
      continue;
    }

    for (const sus of suspensions) {
      errs.push(
        warn(
          "L8",
          `"${s.name}": ${sus.label} appears inside iteration prose. The compiler must make current-item, resume, and timeout behaviour explicit in generated code.`,
          s.name,
          sus.line,
          "Keep the source business-readable. Do not add queue, previousResults, or scratchpad mechanics to FLOW.md.",
        ),
      );
    }
  }
  return errs;
};

CHECKERS.L4 = (flow) => {
  if (flow.steps.length <= 1) {
    return [];
  }
  const { edges } = buildFlowGraph(flow.steps);
  const reachable = findReachable(edges, flow.steps[0].name);
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    if (!reachable.has(s.name)) {
      errs.push(
        warn(
          "L4",
          `"${s.name}" may be unreachable in the visual step order`,
          s.name,
          s.lineStart,
          "Check whether this is intentional compiler structure or a stale step",
        ),
      );
    }
  }
  return errs;
};

// ---- Reference ----

CHECKERS.R1 = (flow, options) => {
  const dir = options.flowsDir;
  if (!dir) {
    return [];
  }
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    for (const rf of s.keywords.RUN_FLOW) {
      // V2: RUN FLOW: <name> resolves to <flowsRoot>/<name>/FLOW.md
      // (recursive search, since flows can be sub-organised).
      if (!flowDirExistsRecursive(dir, rf.target as string)) {
        errs.push(
          fail(
            "R1",
            `RUN FLOW: ${rf.target} - no directory "${rf.target}/" containing FLOW.md found in flows directory`,
            s.name,
            rf.line,
          ),
        );
      }
    }
  }
  return errs;
};

// R2: every RUN SKILL: <name> AND every `skill:<name>` Requires entry
// must resolve to a real skill in the workspace + global catalog.
//
// Skipped when `options.availableSkillIds` is undefined -- that's CLI
// mode without a runtime catalog. The plugin's gateway lint tool
// populates it; the bare CLI doesn't.
//
// Catches typo'd skill names ("zendsek-reply-style"), references to
// skills that were renamed but the FLOW.md wasn't updated, and the
// "hidden dependency on a skill the deploy host doesn't have" class
// (e.g. yesterday's zendesk-draft-replies referencing a `zendesk`
// skill that wasn't installed on mai).
CHECKERS.R2 = (flow, options) => {
  if (!options.availableSkillIds) {
    return [];
  }
  const available = new Set(
    options.availableSkillIds.map((id) => {
      const colon = id.indexOf(":");
      return (colon >= 0 ? id.slice(colon + 1) : id).toLowerCase();
    }),
  );
  const errs: LintResult[] = [];

  // RUN SKILL keyword references
  for (const s of flow.steps) {
    for (const rs of s.keywords.RUN_SKILL) {
      const target = ((rs.target as string) || "").toLowerCase();
      if (target && !available.has(target)) {
        errs.push(
          warn(
            "R2",
            `"${s.name}": RUN SKILL "${rs.target}" -- no skill by that name installed in the workspace or global catalog`,
            s.name,
            rs.line,
            `Check the spelling, install the skill via skill-marketplace, or remove the reference if the step doesn't need it`,
          ),
        );
      }
    }
  }

  // ## Requires declarations
  for (const req of flow.requires) {
    if (req.kind !== "skill") {
      continue;
    }
    if (!available.has(req.name.toLowerCase())) {
      errs.push(
        warn(
          "R2",
          `Requires entry "skill:${req.name}" -- no skill by that name installed in the workspace or global catalog`,
          undefined,
          req.line,
          `Check the spelling, install the skill, or remove the Requires entry if it's no longer needed`,
        ),
      );
    }
  }

  return errs;
};

// R6: every RUN JOB: "<agent>: <brief>" reference must name a real
// agent in the registry. Skipped when `options.availableAgentIds` is
// undefined (CLI mode). The agent name is the prefix-before-colon in
// the keyword's text; if the text doesn't follow that shape, skip
// silently (it's free-form prose, not a structured target).
//
// In pure v4 flows, RUN JOB is meant to be rewritten as plain English
// ("Ask <agent> to <do thing>"), but migrated flows can still carry
// keyword-form references during the transition -- catching typos and
// references to retired agents during that window is the point.
CHECKERS.R6 = (flow, options) => {
  if (!options.availableAgentIds) {
    return [];
  }
  const available = new Set(options.availableAgentIds.map((id) => id.toLowerCase()));
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    for (const rj of s.keywords.RUN_JOB) {
      // text shape: "RUN JOB: <agent>: <brief>" or "RUN JOB: <agent>"
      // strip the leading RUN JOB: + bold markers, then take prefix
      // before the first colon (if any).
      const after = (rj.text || "").replace(/^\**\s*RUN\s+JOB:\s*\**\s*/i, "").replace(/^["']|["']$/g, "");
      const agentName = (after.split(":")[0] || "").trim().toLowerCase();
      if (!agentName) {
        continue;
      } // free-form prose, can't validate
      // Skip anything that looks like a sentence rather than an agent id
      // (contains spaces or runs to many chars before the colon).
      if (/\s/.test(agentName) || agentName.length > 80) {
        continue;
      }
      if (!available.has(agentName)) {
        errs.push(
          warn(
            "R6",
            `"${s.name}": RUN JOB "${agentName}" -- no agent by that name registered`,
            s.name,
            rj.line,
            `Check the spelling, or rewrite in v4 prose ("Ask <agent> to <do thing>") if RUN JOB is no longer needed`,
          ),
        );
      }
    }
  }
  return errs;
};

const SCRIPT_EXTS = [".sh", ".py", ".ts", ".js", ".mjs"];

CHECKERS.R5 = (flow, options) => {
  if (!options.filePath) {
    return [];
  }
  const flowDir = path.dirname(options.filePath);
  const scriptsDir = path.join(flowDir, "scripts");
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    for (const rs of s.keywords.RUN_HELPER) {
      const target = (rs.target as string) || "";
      if (!target) {
        errs.push(fail("R5", `"${s.name}": RUN HELPER is missing a helper name`, s.name, rs.line));
        continue;
      }
      const found = SCRIPT_EXTS.some((ext) => {
        try {
          return fs.existsSync(path.join(scriptsDir, `${target}${ext}`));
        } catch {
          return false;
        }
      });
      if (!found) {
        errs.push(
          warn(
            "R5",
            `"${s.name}": RUN HELPER "${target}" -- no matching file in ${path.relative(flowDir, scriptsDir)}/ (looked for ${SCRIPT_EXTS.map((e) => target + e).join(", ")})`,
            s.name,
            rs.line,
            `Prefer describing the business action in the flow and letting the compiler generate implementation code. If this is intentional legacy source, create ${path.relative(flowDir, scriptsDir)}/${target}.sh (or .py/.ts/.js/.mjs).`,
          ),
        );
      }
    }
  }
  return errs;
};

CHECKERS.R3 = (flow) => {
  if (flow.inputs.length === 0) {
    return [];
  }
  const errs: LintResult[] = [];
  const allText = flow.steps.map((s) => s.body.toLowerCase()).join("\n");
  for (const input of flow.inputs) {
    if (!allText.includes(input.name.toLowerCase())) {
      errs.push(warn("R3", `Input "${input.name}" declared but not used in any step`));
    }
  }
  return errs;
};

CHECKERS.R4 = (flow, options) => {
  if (!options.allFlows || options.allFlows.length <= 1) {
    return [];
  }
  const callGraph = new Map<string, string[]>();
  for (const f of options.allFlows) {
    const calls: string[] = [];
    for (const s of f.steps) {
      for (const rf of s.keywords.RUN_FLOW) {
        calls.push(rf.target as string);
      }
    }
    callGraph.set(f.name, calls);
  }
  const cycles = detectFlowCycles(callGraph);
  // Only report cycles that involve this specific flow
  return cycles
    .filter((c) => c.includes(flow.name))
    .map((c) => fail("R4", `Circular flow reference: ${c.join(" \u2192 ")}`));
};

// ---- Capability (requirements) ----

CHECKERS.C1 = (flow) => {
  // Every item in ## Requires must be used somewhere in the flow.
  if (flow.requires.length === 0) {
    return [];
  }
  const errs: LintResult[] = [];
  const allStepText = flow.steps.map((s) => s.body.toLowerCase()).join("\n");

  for (const req of flow.requires) {
    let used = false;
    const name = req.name.toLowerCase();

    // For kinds with dedicated keywords, require strict keyword usage:
    if (req.kind === "skill") {
      // Must be referenced via RUN SKILL: <name>. Prose mentions don't count.
      used = flow.steps.some((s) => s.keywords.RUN_SKILL.some((k) => (k.target as string)?.toLowerCase() === name));
    } else if (req.kind === "channel" && req.name === "operator") {
      used = flow.steps.some((s) => s.keywords.ASK_OPERATOR.length > 0);
    } else if (req.kind === "service" && req.name === "job-runner") {
      used = flow.steps.some((s) => s.keywords.RUN_JOB.length > 0);
    } else {
      // For tools, APIs, other services, etc.: prose-level match.
      // Try the whole name first, then significant kebab-cased tokens.
      used = allStepText.includes(name);
      if (!used && name.includes("-")) {
        const words = name.split("-").filter((w) => w.length >= 4);
        used = words.some((w) => allStepText.includes(w));
      }
    }

    if (!used) {
      errs.push(
        warn(
          "C1",
          `Requirement "${req.id}" is declared but never used`,
          undefined,
          req.line,
          `Remove it from ## Requires or reference it in a step`,
        ),
      );
    }
  }
  return errs;
};

CHECKERS.C2 = (flow) => {
  // Every RUN SKILL: X must have skill:X declared in ## Requires.
  const declared = new Set(flow.requires.filter((r) => r.kind === "skill").map((r) => r.name.toLowerCase()));
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    for (const rs of s.keywords.RUN_SKILL) {
      const target = ((rs.target as string) || "").toLowerCase();
      if (target && !declared.has(target)) {
        errs.push(
          warn(
            "C2",
            `RUN SKILL: ${rs.target} is not declared in ## Requires`,
            s.name,
            rs.line,
            `Add \`skill:${rs.target}\` to the ## Requires section`,
          ),
        );
      }
    }
  }
  return errs;
};

CHECKERS.C3 = (flow) => {
  // If any step uses ASK OPERATOR, the flow must declare channel:operator.
  const usesOperator = flow.steps.some((s) => s.keywords.ASK_OPERATOR.length > 0);
  if (!usesOperator) {
    return [];
  }

  const hasOperatorChannel = flow.requires.some((r) => r.kind === "channel" && r.name === "operator");
  if (hasOperatorChannel) {
    return [];
  }

  // Point at the first ASK OPERATOR we find
  for (const s of flow.steps) {
    if (s.keywords.ASK_OPERATOR.length > 0) {
      return [
        warn(
          "C3",
          `Flow uses ASK OPERATOR but does not declare channel:operator in ## Requires`,
          s.name,
          s.keywords.ASK_OPERATOR[0].line,
          "Add `channel:operator` to the ## Requires section",
        ),
      ];
    }
  }
  return [];
};

// C9: operator-notify prose without a declared channel.
//
// Counterpart to C3 (ASK OPERATOR) for the async notify path. Unlike
// ASK OPERATOR, "notify the operator" / "warn the operator" / "operator
// notification" are written as plain prose in step bodies — the parser
// doesn't extract them as structured keywords, so we have to regex-scan.
// If found AND no channel:operator declared, warn — the runtime tool
// (`operator_notify`) requires an explicit `channel` field when the
// runtime has more than one channel adapter configured, and otherwise
// fails dispatch with "Channel is required when multiple channels are
// configured". Real failure mode caught on ai.host.example.com 2026-05-31 —
// every hourly run of zendesk-draft-replies died on this for ~6 days.
const NOTIFY_OPERATOR_RE = /\b(?:notify|warn|ping|alert)\s+(?:the\s+)?operator\b|\boperator[\s_-]?notification\b/i;

CHECKERS.C9 = (flow) => {
  const hasOperatorChannel = flow.requires.some((r) => r.kind === "channel" && r.name === "operator");
  if (hasOperatorChannel) {
    return [];
  }

  // Look in step bodies AND On-Flow-Error prose (also issues operator notify).
  const candidates: Array<{ stepName: string | null; line: number; snippet: string }> = [];
  for (const s of flow.steps) {
    const bodyLines = (s.body ?? "").split(/\r?\n/);
    for (let i = 0; i < bodyLines.length; i++) {
      if (NOTIFY_OPERATOR_RE.test(bodyLines[i])) {
        candidates.push({
          stepName: s.name,
          line: (s.lineStart ?? 0) + i,
          snippet: bodyLines[i].trim().slice(0, 80),
        });
        break;
      }
    }
  }
  const onErr = flow.onFlowError ?? "";
  if (NOTIFY_OPERATOR_RE.test(onErr)) {
    candidates.push({
      stepName: "## On Flow Error",
      line: 0,
      snippet: (onErr.match(NOTIFY_OPERATOR_RE)?.[0] ?? "").slice(0, 80),
    });
  }
  if (candidates.length === 0) {
    return [];
  }

  const c = candidates[0];
  return [
    warn(
      "C9",
      `Flow notifies the operator ("${c.snippet}") but does not declare channel:operator in ## Requires. Runtime tool operator_notify needs an explicit channel; with >1 channel adapters configured it fails dispatch with "Channel is required when multiple channels are configured".`,
      c.stepName,
      c.line || undefined,
      "Add `channel:operator` to the ## Requires section and decide the channel binding (telegram / discord / in-app / etc) with the operator before building.",
    ),
  ];
};

// T1: structured `## Trigger` block parses cleanly. Absence of a block
// (prose-only triggers) is fine; an unclosed fence or invalid JSON is
// a warning because legacy prose triggers still lint-pass and the
// runtime just falls back to manual invocation.
CHECKERS.T1 = (flow) => {
  if (!flow.triggerParseError) {
    return [];
  }
  return [
    warn(
      "T1",
      `## Trigger block did not parse: ${flow.triggerParseError.message}`,
      null,
      flow.triggerParseError.line,
      'Wrap the trigger declarations in a fenced ```json block containing a JSON array of {type: "...", ...} objects',
    ),
  ];
};

// T5: event trigger cannot specify both filter.text and filter.textRegex.
// Picking one forces the author to commit to glob-or-exact matching or
// full regex.
CHECKERS.T5 = (flow) => {
  const errs: LintResult[] = [];
  for (const t of flow.triggers) {
    if (t.type !== "event") {
      continue;
    }
    const filter = t.raw.filter as Record<string, unknown> | undefined;
    if (filter && filter.text !== undefined && filter.textRegex !== undefined) {
      errs.push(
        error(
          "T5",
          'Event trigger filter has both "text" and "textRegex" -- pick one',
          null,
          t.line,
          "Remove one of filter.text / filter.textRegex",
        ),
      );
    }
  }
  return errs;
};

// T6: event trigger's `source` field (defaults to "channel") is the
// extensibility knob for future non-channel event sources. Today only
// "channel" is supported.
CHECKERS.T6 = (flow) => {
  const errs: LintResult[] = [];
  for (const t of flow.triggers) {
    if (t.type !== "event") {
      continue;
    }
    const source = (t.raw.source as string | undefined) ?? "channel";
    if (source !== "channel") {
      errs.push(
        error(
          "T6",
          `Event trigger source "${source}" is not supported; v1 only accepts "channel"`,
          null,
          t.line,
          'Set "source": "channel" (or omit the field -- "channel" is the default)',
        ),
      );
    }
  }
  return errs;
};

// T7: event trigger without a `filter` field is almost certainly a
// bug. Require the author to write `"filter": {}` to assert "match
// every message" intentionally.
CHECKERS.T7 = (flow) => {
  const errs: LintResult[] = [];
  for (const t of flow.triggers) {
    if (t.type !== "event") {
      continue;
    }
    if (!("filter" in t.raw)) {
      errs.push(
        error(
          "T7",
          'Event trigger has no "filter" field; add `"filter": {}` to match every message, or specify filter fields',
          null,
          t.line,
          'Add a "filter" object with at least one of: channel, messageType, chatId, from, text, textRegex',
        ),
      );
    }
  }
  return errs;
};

CHECKERS.T8 = (flow) => {
  if (!flow.trigger.trim() || flow.triggers.length > 0) {
    return [];
  }
  const inferred = analyseTriggerText(flow.trigger);
  if (inferred.matches.length === 1) {
    return [];
  }
  if (inferred.matches.length === 0) {
    return [
      fail(
        "T8",
        "Readable trigger prose does not clearly say whether this flow is manual, scheduled, event-driven, webhook-driven, or poller-driven.",
        null,
        undefined,
        'Rewrite the ## Trigger section with one clear activation mode, for example "Run when a support review batch signal arrives" or "Run every weekday morning".',
      ),
    ];
  }
  return [
    fail(
      "T8",
      `Readable trigger prose mixes trigger modes (${inferred.matches.join(", ")}). The compiler/runtime should not guess which one is primary.`,
      null,
      undefined,
      'Keep one activation mode in ## Trigger. Move secondary timing or environment notes into a Hint or "What This Process Needs" section.',
    ),
  ];
};

CHECKERS.C6 = (flow) => {
  // Every entry in ## Requires must have a non-empty description after the
  // dash. Entries without descriptions are parsed (so C2/C3 don't false-
  // positive) but flagged here as a hard error.
  const errs: LintResult[] = [];
  for (const r of flow.requires) {
    if (!r.description) {
      errs.push(
        error(
          "C6",
          `Requires entry \`${r.id}\` is missing a description -- format must be \`- \\\`${r.id}\\\` - what this capability is for\``,
          null,
          r.line,
          `Add a description after the dash: \`- \\\`${r.id}\\\` - <what this capability does>\``,
        ),
      );
    }
  }
  return errs;
};

type CompileNeedCheck = {
  trigger: RegExp;
  detail: RegExp;
  message: string;
  fix: string;
};

function findFirstLine(raw: string, pattern: RegExp): number | null {
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (pattern.test(lines[i])) {
      return i + 1;
    }
  }
  return null;
}

const COMPILE_NEED_CHECKS: CompileNeedCheck[] = [
  // Concrete inboxes, guidance sources, log destinations and operator routes
  // are bindings. FLOW.md names those needs in business language; bindings.json,
  // REVIEW.md amendments and the sealed pre-flight record resolve them before a
  // production build. C7 therefore checks only business safety decisions.
  {
    trigger: /\b(?:send|sent|sending)\s+(?:a\s+)?(?:reply|replies|email|emails)\b|\breplies\s+can\s+be\s+sent\b/i,
    detail:
      /\b(?:approved\s+(?:reply|email)|operator\s+approval|approval\s+(?:is\s+)?(?:required|needed|obtained)|approve\b[^.\n]{0,80}\bbefore\s+sending|automatically\s+(?:only\s+)?(?:when|if)|(?:send|sending|replies?\s+can\s+be\s+sent)\b[^.\n]{0,80}\bonly\s+(?:when|if|after|for)|draft(?:-|\s+)only|do\s+not\s+(?:send|reply)|never\s+(?:send|reply))\b/i,
    message:
      "The flow may send email but does not state an approval, automatic-send condition, or draft/no-send boundary.",
    fix: 'State the business safety rule, for example "send the approved reply", "send automatically only when ...", or "draft only; do not send".',
  },
];

CHECKERS.C7 = (_flow, options) => {
  const raw = options.rawContent;
  if (!raw) {
    return [];
  }

  const errs: LintResult[] = [];
  for (const check of COMPILE_NEED_CHECKS) {
    if (!check.trigger.test(raw)) {
      continue;
    }
    if (check.detail.test(raw)) {
      continue;
    }
    errs.push(error("C7", check.message, null, findFirstLine(raw, check.trigger) ?? undefined, check.fix));
  }
  return errs;
};

// ---- Healing policy ----

CHECKERS.H1 = (flow) =>
  flow.healing.body.trim()
    ? []
    : [
        fail(
          "H1",
          "Missing ## Healing section",
          undefined,
          undefined,
          'Add "## Healing" with Safe to fix, Warn operator, and Notes guidance for runtime healing',
        ),
      ];

CHECKERS.H2 = (flow) =>
  flow.healing.safeToFix.trim()
    ? []
    : [
        fail(
          "H2",
          "Missing healing safe-to-fix guidance",
          undefined,
          undefined,
          'Add "### Safe to fix" under ## Healing describing what the healing agent may repair without operator approval',
        ),
      ];

CHECKERS.H3 = (flow) =>
  flow.healing.warnOperator.trim()
    ? []
    : [
        fail(
          "H3",
          "Missing healing operator warning guidance",
          undefined,
          undefined,
          'Add "### Warn operator" under ## Healing describing when healing must notify or wait for the operator',
        ),
      ];

CHECKERS.H4 = (flow) =>
  flow.healing.notes.trim()
    ? []
    : [
        fail(
          "H4",
          "Missing healing notes",
          undefined,
          undefined,
          'Add "### Notes" under ## Healing with context the healing agent needs to judge failures safely',
        ),
      ];

// ---- Style ----

CHECKERS.Y1 = (flow) => {
  const errs: LintResult[] = [];
  const KW_TYPES = [
    "IF",
    "ELSE",
    "ELSE_IF",
    "GOTO",
    "RETRY",
    "STOP",
    "RETURN",
    "WAIT",
    "RUN_FLOW",
    "RUN_SKILL",
    "RUN_JOB",
    "RUN_HELPER",
    "ASK_OPERATOR",
    "ON_ERROR",
    "ON_TIMEOUT",
  ] as const;
  for (const s of flow.steps) {
    for (const type of KW_TYPES) {
      for (const kw of s.keywords[type]) {
        const label = type.replace(/_/g, " ");
        if (!kw.uppercase) {
          errs.push(warn("Y1", `"${s.name}": "${label}" should be UPPERCASE`, s.name, kw.line, `Change to "${label}"`));
        }
        if (!kw.bold) {
          errs.push(
            warn(
              "Y1",
              `"${s.name}": "${label}" should be bold (**${label}**)`,
              s.name,
              kw.line,
              `Wrap in bold: **${label}**`,
            ),
          );
        }
      }
    }
  }
  // Check that top-level ON ERROR / ON TIMEOUT are in blockquotes
  // (handlers inside branches are list items, not blockquotes)
  for (const s of flow.steps) {
    for (const kw of [...s.keywords.ON_ERROR, ...s.keywords.ON_TIMEOUT]) {
      if (!kw.blockquote && !kw.listItem) {
        const label = kw.text.includes("TIMEOUT") ? "ON TIMEOUT" : "ON ERROR";
        errs.push(
          warn(
            "Y1",
            `"${s.name}": ${label} should be in a blockquote (> )`,
            s.name,
            kw.line,
            `Prefix the line with "> "`,
          ),
        );
      }
    }
  }
  return errs;
};

CHECKERS.Y3 = (flow) => {
  // Count non-blank lines that represent actual operational content.
  // Advisory blockquotes (> Hint:, > Skills:, > **Notes:**) don't count --
  // they're metadata, not process steps. ON ERROR / ON TIMEOUT DO count
  // because they're part of the step's behaviour.
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    let count = 0;
    let inAdvisory = false;
    for (const l of s.bodyLines) {
      const t = l.text.trim();
      if (!t) {
        inAdvisory = false;
        continue;
      }
      // Start of an advisory block?
      if (/^>\s*(?:\*\*)?(?:Hint|Skills|Notes):?(?:\*\*)?/i.test(t)) {
        inAdvisory = true;
        continue;
      }
      // Continuation of an advisory block (any > line while inside one)
      if (inAdvisory && t.startsWith(">")) {
        // BUT: `> **ON ERROR:**` and `> **ON TIMEOUT:**` end the advisory
        if (/^>\s*\*\*ON\s+(ERROR|TIMEOUT):/i.test(t)) {
          inAdvisory = false;
          count++;
          continue;
        }
        continue;
      }
      inAdvisory = false;
      count++;
    }
    if (count > 30) {
      errs.push(
        warn(
          "Y3",
          `"${s.name}": ${count} lines - consider breaking into a sub-flow`,
          s.name,
          undefined,
          "Extract part of this step into a separate flow and call it with RUN FLOW:",
        ),
      );
    }
  }
  return errs;
};

// ---- Y4: FLOW.md is business source, not runtime pseudo-code ----
//
// The compiler/runtime model moved queues, scratchpads, current-item state,
// dispatch payloads, and retry plumbing into generated artifacts. A readable
// FLOW.md may say "review every unread email" or "escalate risky replies",
// but it must not tell the executor to read previousResults, pop queues, or
// maintain stepScratchpad state. That language is implementation detail and
// makes the operator-facing source look like code.

const RUNTIME_MECHANIC_PATTERNS: Array<{ pattern: RegExp; label: string; fix: string }> = [
  {
    pattern: /\bpreviousResults\b/,
    label: "previousResults",
    fix: "Describe the business input or prior business result; let the compiler wire generated-code state.",
  },
  {
    pattern: /\bstepScratchpad\b|\bscratchpad\b/i,
    label: "scratchpad state",
    fix: "Remove scratchpad mechanics from FLOW.md. The compiled artifact owns local state.",
  },
  {
    pattern: /\bdispatchId\b|\bflow_state\b|\bdispatch\s+context\b/i,
    label: "dispatch/runtime context",
    fix: "Remove runtime protocol terms from FLOW.md. Use business language only.",
  },
  {
    pattern: /\bpop(?:s|ped|ping)?\s+(?:the\s+)?(?:next\s+)?(?:email|item|message|record|entry)\b/i,
    label: "pop-next-item loop mechanics",
    fix: "Say what set of business items must be handled; the compiler will implement iteration.",
  },
  {
    pattern: /\bon\s+(?:first|later|each later)\s+entr(?:y|ies)\b/i,
    label: "entry/re-entry mechanics",
    fix: "Describe the business phase, not how an executor re-enters generated state.",
  },
  {
    pattern: /\bcurrent[-\s]item\b/i,
    label: "current-item state",
    fix: "Describe the item being reviewed in business terms; the compiler owns current-item variables.",
  },
];

CHECKERS.Y4 = (flow) => {
  const errs: LintResult[] = [];

  for (const s of flow.steps) {
    for (const bl of s.bodyLines) {
      const text = bl.text;
      for (const mechanic of RUNTIME_MECHANIC_PATTERNS) {
        if (!mechanic.pattern.test(text)) {
          continue;
        }
        errs.push(
          fail(
            "Y4",
            `"${s.name}": FLOW.md contains runtime implementation mechanics (${mechanic.label}). Flowdown source must stay business-readable; queues, scratchpads, dispatch context, and current-item plumbing belong in the compiled artifact.`,
            s.name,
            bl.lineNum,
            mechanic.fix,
          ),
        );
        break;
      }
    }
  }

  return errs;
};

// ---- Y5: FLOW.md is prose, not embedded machine config ----
//
// The compiler target may contain JSON, JSON Schema, generated trigger
// declarations, helper scripts, manifests, and payload examples. The
// operator-facing source should not. If the source needs to declare a
// schedule, it says so in prose; the compiler/build registration produces
// the machine-readable trigger metadata.

CHECKERS.Y5 = (_flow, options) => {
  const raw = options.rawContent;
  if (!raw) {
    return [];
  }

  const errs: LintResult[] = [];
  const lines = raw.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const lineNum = i + 1;

    if (trimmed.startsWith("```")) {
      errs.push(
        fail(
          "Y5",
          `FLOW.md contains a fenced code block. Flowdown source must stay readable prose; code, JSON, schemas, and trigger config belong in the compiled artifact or runtime metadata.`,
          null,
          lineNum,
          "Remove the code fence and express the business rule in prose.",
        ),
      );
      continue;
    }

    if (/[{[]\s*["'][A-Za-z0-9_-]+["']\s*:/.test(line)) {
      errs.push(
        fail(
          "Y5",
          `FLOW.md contains a JSON-like literal. Flowdown source should describe the required business result, not the machine payload shape.`,
          null,
          lineNum,
          'Replace the JSON literal with plain English, e.g. "return a summary with handled, sent, escalated, and needs-attention counts".',
        ),
      );
    }
  }

  return errs;
};

// ---- Y6: keep the source language non-technical ----
//
// FLOW.md is for flow creators and operators. The compiler can infer or ask
// for tool bindings later. Source text should say "the support inbox", not
// `support_inbox`; "approved support guidance", not `standard_support_guidance`;
// and "the process can read and send support email", not `service:support-inbox`.

const TECHNICAL_SOURCE_PATTERNS: Array<{ pattern: RegExp; label: string; fix: string }> = [
  {
    pattern: /`(?:service|tool|skill|channel|api):[^`]+`/i,
    label: "capability id",
    fix: "Replace capability ids with a plain-English statement of what the process needs.",
  },
  {
    pattern: /\b(?:identifier|identifiers|id|ids|payload|schema|metadata|api|endpoint|credential|token)\b/i,
    label: "technical integration term",
    fix: "Move integration detail into a Hint or the compiled artifact; keep the step body in business language.",
  },
];

const SNAKE_CASE_TOKEN_PATTERN = /`[a-z]+(?:_[a-z0-9]+)+`/g;
const SNAKE_CASE_TOKEN_REPLACEMENT_PATTERN = /`[a-z]+(?:_[a-z0-9]+)+`/g;
const RESULT_CONTRACT_LIST_PATTERN =
  /\b(?:exact|fixed|named)\s+(?:business\s+)?(?:(?:outcome|result|status)(?:\s+(?:code|name|value|field)s?)?|(?:code|field|name)s?)\b/i;
const RESULT_CONTRACT_CLAUSE_PATTERN =
  /\b(?:outcome|result|status)(?:\s+(?:code|name|value|field))?\s+(?:is|are|be|to|as|equals?|called|named)\b/i;

function isDeclaredResultContractIdentifier(line: string, index: number, section: string): boolean {
  if (section === "entry point") {
    return true;
  }

  const before = line.slice(0, index);
  const listMatch = before.match(RESULT_CONTRACT_LIST_PATTERN);
  if (listMatch?.index !== undefined) {
    const listTail = before
      .slice(listMatch.index + listMatch[0].length)
      .replace(SNAKE_CASE_TOKEN_REPLACEMENT_PATTERN, " ")
      .replace(/[,:;()[\]-]/g, " ")
      .trim();
    if (/^(?:(?:is|are|be|include|includes|use|uses|one|of|and|or|the|values?)\s*)*$/i.test(listTail)) {
      return true;
    }
  }

  const clauseStart = Math.max(
    before.lastIndexOf(","),
    before.lastIndexOf(";"),
    before.toLowerCase().lastIndexOf(" and "),
  );
  return RESULT_CONTRACT_CLAUSE_PATTERN.test(before.slice(clauseStart + 1));
}

CHECKERS.Y6 = (_flow, options) => {
  const raw = options.rawContent;
  if (!raw) {
    return [];
  }

  const errs: LintResult[] = [];
  const lines = raw.split(/\r?\n/);

  // The `## Requires` section legitimately holds backticked capability ids
  // (`skill:foo`, `tool:bar`, …) AND C2's own fix-text tells the operator to
  // write them there. Y6 must skip everything inside that section or it
  // dead-locks the operator against C2. (Same class as the Y1/R7 RUN HELPER
  // bug fixed 2026-05-26: a rule firing in a context where it shouldn't.)
  // Same exemption for `## What This Process Needs`, the alternate operator-
  // facing name for the same section.
  let section = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Track section: any `## Heading` line updates inRequires.
    const headingMatch = trimmed.match(/^##\s+(.+?)\s*$/);
    if (headingMatch) {
      const heading = headingMatch[1].trim().toLowerCase();
      section = heading;
      continue;
    }

    if (!trimmed) {
      continue;
    }
    if (section === "requires" || section === "what this process needs") {
      continue;
    }
    if (/^>\s*(?:Hint|Skills|\*\*Notes)/i.test(trimmed)) {
      continue;
    }

    // Exact result fields and business outcome values are part of the public
    // contract, not unresolved implementation placeholders. FLOW-SPEC v2.8
    // permits them in Entry Point declarations and explicit result language.
    // Keep checking other snake_case tokens on the same line so a valid
    // outcome does not mask an unrelated binding placeholder.
    SNAKE_CASE_TOKEN_PATTERN.lastIndex = 0;
    let snakeCaseMatch: RegExpExecArray | null;
    while ((snakeCaseMatch = SNAKE_CASE_TOKEN_PATTERN.exec(line)) !== null) {
      if (isDeclaredResultContractIdentifier(line, snakeCaseMatch.index, section)) {
        continue;
      }
      errs.push(
        fail(
          "Y6",
          `FLOW.md contains technical source language (snake_case placeholder). Flowdown source should read like a non-technical business process; tool bindings and data plumbing belong in hints, compiler output, or runtime metadata.`,
          null,
          i + 1,
          'Replace technical placeholders with ordinary business words, e.g. "the support inbox" or "approved support guidance".',
        ),
      );
      break;
    }

    for (const item of TECHNICAL_SOURCE_PATTERNS) {
      if (!item.pattern.test(line)) {
        continue;
      }
      errs.push(
        fail(
          "Y6",
          `FLOW.md contains technical source language (${item.label}). Flowdown source should read like a non-technical business process; tool bindings and data plumbing belong in hints, compiler output, or runtime metadata.`,
          null,
          i + 1,
          item.fix,
        ),
      );
      break;
    }
  }

  return errs;
};

// ---- Y7: structured-reference backtick convention (v4 mandatory) ----
//
// Every structured reference in v4 source MUST be wrapped in backticks.
// This includes:
//   - **RUN SKILL:** `<name>`
//   - **RUN FLOW:**  `<name>`
//   - **RUN HELPER:** `<name>`
//   - **RUN JOB:**   `<agent>: <brief>`   (the whole quoted value, OR
//                                          backtick-wrap the agent id)
//
// Why: backticks are the unambiguous signal that a token is a structured
// reference. Without them, "send the request to stripe" and "use the
// `stripe-payment` skill" are visually identical, parser tolerance
// breeds drift, and R7 (prose-reference resolution) can't tell what to
// validate. v4 makes the convention mandatory from day one -- no
// migration window, no soft-warn-then-error.

CHECKERS.Y7 = (flow) => {
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    const checkTargeted = (entries: typeof s.keywords.RUN_SKILL, label: string) => {
      for (const kw of entries) {
        const target = (kw.target as string) || "";
        if (!target) {
          continue;
        }
        const expected = "`" + target + "`";
        if (!kw.text.includes(expected)) {
          errs.push(
            fail(
              "Y7",
              `"${s.name}": ${label} target "${target}" must be wrapped in backticks (\`${target}\`)`,
              s.name,
              kw.line,
              `Change to: **${label}:** \`${target}\``,
            ),
          );
        }
      }
    };
    checkTargeted(s.keywords.RUN_SKILL, "RUN SKILL");
    checkTargeted(s.keywords.RUN_FLOW, "RUN FLOW");
    checkTargeted(s.keywords.RUN_HELPER, "RUN HELPER");

    // RUN_JOB has no extracted target; parse the agent name from text.
    for (const kw of s.keywords.RUN_JOB) {
      const after = (kw.text || "").replace(/^\**\s*RUN\s+JOB:\s*\**\s*/i, "");
      // Two acceptable forms:
      //   1. **RUN JOB:** `<agent>: <brief>`           (whole thing backticked)
      //   2. **RUN JOB:** `<agent>` <brief...>          (agent backticked alone)
      // If neither, the agent id isn't visually marked as structured.
      const agentName = (after.replace(/^["'`]|["'`]$/g, "").split(":")[0] || "").trim();
      if (!agentName || /\s/.test(agentName) || agentName.length > 80) {
        continue;
      }
      const wrapped = "`" + agentName + "`";
      if (!kw.text.includes(wrapped)) {
        errs.push(
          fail(
            "Y7",
            `"${s.name}": RUN JOB agent "${agentName}" must be wrapped in backticks`,
            s.name,
            kw.line,
            `Change to: **RUN JOB:** \`${agentName}\` <brief>  (or wrap the whole "agent: brief" value in backticks)`,
          ),
        );
      }
    }
  }
  return errs;
};

// ---- R7: backticked prose references resolve ----
//
// Y7 ensures structured-keyword targets are backticked. R7 is the
// inverse: every backticked identifier in step body is treated as a
// structured reference and must resolve in one of the catalogs (skill /
// flow / agent), OR carry an explicit kind prefix that the linter can
// route (`skill:foo`, `flow:foo`, `agent:foo`, `tool:foo`,
// `channel:foo`).
//
// Conservative shape filter to avoid false-positives on inline-code:
//   - kind-prefixed tokens (`skill:foo`) are ALWAYS checked
//   - bare tokens are only checked when they contain a hyphen
//     (kebab-case is the strong-signal shape for identifiers); single
//     lowercase words like `error`, `webhook`, `payload` are skipped
//     unless they happen to match a known catalog entry
//
// Skipped contexts:
//   - lines inside fenced code blocks (```...```)
//   - the RUN SKILL/FLOW/JOB/SCRIPT lines themselves (Y7/R2/R6/R1/R5
//     own those)
//   - `> Hint:` / `> Skills:` / `> Notes:` advisory blockquotes
//   - Markdown links (we don't want to flag `[label](url)`)
//   - Common control-keyword tokens that operators backtick when
//     explaining flow shape in prose

const R7_KEYWORD_TOKENS = new Set([
  "if",
  "else",
  "else if",
  "goto",
  "return",
  "stop",
  "wait",
  "ask operator",
  "run flow",
  "run skill",
  "run job",
  "run script",
  "retry",
  "on error",
  "on timeout",
  "business rules",
  "healing",
  "on flow error",
  "trigger",
  "requires",
  "inputs",
  "steps",
]);

CHECKERS.R7 = (flow, options) => {
  // Need at least one catalog to do anything useful. Without any,
  // skip -- the CLI without runtime context shouldn't fire false errors.
  if (
    !options.availableSkillIds &&
    !options.availableAgentIds &&
    !options.allFlows &&
    !options.availableToolIds &&
    !options.availableChannelIds &&
    !options.availableServiceIds
  ) {
    return [];
  }
  const skills = new Set(
    (options.availableSkillIds ?? []).map((id) => {
      const colon = id.indexOf(":");
      return (colon >= 0 ? id.slice(colon + 1) : id).toLowerCase();
    }),
  );
  const agents = new Set((options.availableAgentIds ?? []).map((id) => id.toLowerCase()));
  const flows = new Set((options.allFlows ?? []).map((f) => f.name.toLowerCase()));
  const tools = options.availableToolIds ? new Set(options.availableToolIds.map((id) => id.toLowerCase())) : null;
  const channels = options.availableChannelIds
    ? new Set(options.availableChannelIds.map((id) => id.toLowerCase()))
    : null;
  const services = options.availableServiceIds
    ? new Set(options.availableServiceIds.map((id) => id.toLowerCase()))
    : null;

  const errs: LintResult[] = [];
  const RUN_LINE =
    /^\s*[->*\s]*\**\s*(?:RUN\s+SKILL|RUN\s+FLOW|RUN\s+HELPER|RUN\s+SCRIPT|RUN\s+JOB|ASK\s+OPERATOR)\s*:/i;
  const ADVISORY = /^\s*>\s*(?:\*\*)?(?:Hint|Skills|Notes|ON\s+ERROR|ON\s+TIMEOUT|Smoke)/i;
  // Match every backticked token. Capture the content; we filter shape
  // and resolution inside the loop.
  const TOK_RE = /`([^`\n]+)`/g;
  // Match a Markdown link to skip backticked link text inside [].
  const LINK_RE = /\[[^\]]*`[^`]+`[^\]]*\]\([^)]*\)/g;

  for (const s of flow.steps) {
    let inFence = false;
    for (const bl of s.bodyLines) {
      const t = bl.text;
      const trimmed = t.trim();
      if (trimmed.startsWith("```")) {
        inFence = !inFence;
        continue;
      }
      if (inFence) {
        continue;
      }
      if (!trimmed) {
        continue;
      }
      if (RUN_LINE.test(t)) {
        continue;
      }
      if (ADVISORY.test(t)) {
        continue;
      }
      // Strip markdown links so backticked label text inside them doesn't trigger.
      const cleaned = t.replace(LINK_RE, "");

      TOK_RE.lastIndex = 0;
      let m;
      while ((m = TOK_RE.exec(cleaned)) !== null) {
        const raw = m[1].trim();
        if (!raw) {
          continue;
        }
        // Kind-prefixed: `skill:foo`, `flow:foo`, `agent:foo`,
        // `tool:foo`, `channel:foo`, `service:foo`, `job:foo`
        const kindM = raw.match(/^(skill|flow|agent|tool|channel|service|job):([a-z0-9_-]+)$/i);
        if (kindM) {
          const kind = kindM[1].toLowerCase();
          const name = kindM[2].toLowerCase();
          let catalog: Set<string> | null = null;
          if (kind === "skill") {
            catalog = skills;
          } else if (kind === "agent" || kind === "job") {
            catalog = agents;
          } else if (kind === "flow") {
            catalog = flows;
          } else if (kind === "tool") {
            catalog = tools;
          } else if (kind === "channel") {
            catalog = channels;
          } else if (kind === "service") {
            catalog = services;
          }
          // If a kind's catalog isn't plumbed for this lint call (catalog
          // is null, not undefined), skip rather than false-flag -- the
          // CLI-only path doesn't have all the runtime registries.
          if (catalog && !catalog.has(name)) {
            errs.push(
              fail(
                "R7",
                `"${s.name}": \`${raw}\` -- no ${kind} by name "${name}" registered`,
                s.name,
                bl.lineNum,
                `Check the spelling, install the ${kind}, or remove the reference.`,
              ),
            );
          }
          continue;
        }
        // Bare token: only validate if it's clearly an identifier
        // (kebab-case, lowercase, has at least one hyphen). Skip the
        // R7 keyword tokens that operators commonly backtick when
        // explaining flow syntax in prose.
        const lc = raw.toLowerCase();
        if (R7_KEYWORD_TOKENS.has(lc)) {
          continue;
        }
        if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/.test(raw)) {
          continue;
        } // require kebab
        if (skills.has(lc) || agents.has(lc) || flows.has(lc)) {
          continue;
        }
        errs.push(
          fail(
            "R7",
            `"${s.name}": backticked token \`${raw}\` doesn't resolve to a known skill, flow, or agent`,
            s.name,
            bl.lineNum,
            `Add a kind prefix to disambiguate (\`skill:${raw}\`, \`flow:${raw}\`, \`agent:${raw}\`), install the missing dependency, or rephrase if the token isn't actually a structured reference.`,
          ),
        );
      }
    }
  }
  return errs;
};

// ---- L10: ELSE ambiguity ----
//
// A bare `**ELSE**` must attach to exactly one IF chain. If multiple
// standalone `**IF**` blocks precede the ELSE without being linked via
// `**ELSE IF**` (and without unrelated content breaking them into
// independent chains), the ELSE's target is ambiguous. Flowdown's whole
// point is zero ambiguity -- error, not warning.

CHECKERS.L10 = (flow) => {
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    let openIfs = 0;
    let firstIfLine = 0;
    for (const bl of s.bodyLines) {
      const t = bl.text.trim();
      if (/^\*\*ELSE\s+IF\*\*/i.test(t)) {
        // Chain continues; don't touch openIfs.
        continue;
      }
      if (/^\*\*ELSE\*\*/i.test(t)) {
        if (openIfs === 0) {
          errs.push(
            fail(
              "L10",
              `"${s.name}": ELSE has no preceding IF`,
              s.name,
              bl.lineNum,
              "Remove the ELSE or add an IF above it",
            ),
          );
        } else if (openIfs > 1) {
          errs.push(
            fail(
              "L10",
              `"${s.name}": ELSE is ambiguous - ${openIfs} standalone IF blocks precede it (first at line ${firstIfLine}). The ELSE could attach to any of them.`,
              s.name,
              bl.lineNum,
              "Change all but the first **IF** in the chain to **ELSE IF**, or split the decisions into separate chains each with their own ELSE",
            ),
          );
        }
        openIfs = 0;
        continue;
      }
      if (/^\*\*IF\*\*/i.test(t)) {
        if (openIfs === 0) {
          firstIfLine = bl.lineNum;
        }
        openIfs++;
        continue;
      }
      // Any other non-blank, non-branch-item line that isn't part of the
      // IF header itself closes the chain -- the next IF will be independent.
      if (t && !t.startsWith("- ") && !t.startsWith(">")) {
        openIfs = 0;
      }
    }
  }
  return errs;
};

// ---- L11: RETURN / STOP must be terminators, not prose ----
//
// Flowdown's `**RETURN**` and `**STOP**` terminate the flow unconditionally.
// Authors sometimes write them as English ("in this step's result **RETURN**
// X") or contradict their effect ("**RETURN** X -- do not terminate here").
// Either is a bug: the engine will end the flow at that keyword regardless
// of the surrounding prose.
//
// Two patterns flagged:
//   (a) The keyword appears mid-line after other prose. A valid terminator
//       must start the line (optionally after `- ` / `> `) or follow an
//       `**IF** ...` / `**ELSE IF** ...` / `**ELSE**` preamble on the same
//       line (compact branch form).
//   (b) The keyword is on a line that also contains language explicitly
//       negating termination ("do not terminate", "must complete
//       normally", "continue to", "next step must/can/will").

CHECKERS.L11 = (flow) => {
  const errs: LintResult[] = [];
  const CONTRADICTIONS =
    /\b(do\s+not\s+terminate|don['’]?t\s+terminate|must\s+complete|completes?\s+normally|continue\s+to\s+(the\s+)?next|next\s+step\s+(can|will|must|should))\b/i;
  const KW = /\*\*(RETURN|STOP)\*\*/i;
  const PREAMBLE = /^\*\*(IF|ELSE\s+IF|ELSE)\*\*/i;

  for (const s of flow.steps) {
    for (const bl of s.bodyLines) {
      const raw = bl.text;
      const stripped = raw.replace(/^\s*(?:[->]\s+)?/, "");
      const m = stripped.match(KW);
      if (!m) {
        continue;
      }

      // (a) Mid-prose keyword -- anything before it that isn't an IF/ELSE preamble.
      if (m.index! > 0) {
        const before = stripped.slice(0, m.index).trim();
        if (before && !PREAMBLE.test(before)) {
          const snippet = before.length > 40 ? "..." + before.slice(-40) : before;
          errs.push(
            fail(
              "L11",
              `"${s.name}": **${m[1].toUpperCase()}** appears mid-prose ("${snippet} **${m[1].toUpperCase()}**..."). Flowdown terminators must start the line or bullet; anything else ends the flow unexpectedly.`,
              s.name,
              bl.lineNum,
              `Move **${m[1].toUpperCase()}** to the start of its own line, or drop the bold/keyword formatting if you meant the word as English prose`,
            ),
          );
          continue;
        }
      }

      // (b) Contradicting language on the same line.
      if (CONTRADICTIONS.test(raw)) {
        errs.push(
          fail(
            "L11",
            `"${s.name}": **${m[1].toUpperCase()}** is paired with language that negates termination ("do not terminate" / "must complete" / "continue to next"). **${m[1].toUpperCase()}** ends the flow unconditionally -- the contradicting text will not prevent that.`,
            s.name,
            bl.lineNum,
            `Remove **${m[1].toUpperCase()}** if you want the step to fall through to the next step; or remove the contradicting language if you really do want to terminate here`,
          ),
        );
      }
    }
  }
  return errs;
};

// ---- L12: Branch body indented under IF / ELSE IF / ELSE ----
//
// `**IF** condition` / `**ELSE IF** condition` / `**ELSE**` open a branch
// body that runs to the next peer keyword in the chain (`**ELSE IF**` /
// `**ELSE**`) or to the next column-0 line that is not a bullet. The
// body itself MUST be indented at least 2 spaces -- like `{ … }` in
// curly-brace languages, the indent is the visible scope.
//
// What this rule fails:
//   **IF** condition
//   - action 1                ← column-0 bullet, ambiguous scope
//   - action 2
//
// What it expects:
//   **IF** condition
//     - action 1              ← indented 2+, clearly inside the IF body
//     - action 2
//
// Blank lines inside the body are tolerated. The body ends at the first
// non-blank, column-0 line that isn't a peer keyword (ELSE / ELSE IF).
// Peer keywords stay at column 0 (they're the next limb of the chain,
// not children of the previous one).
CHECKERS.L12 = (flow) => {
  const errs: LintResult[] = [];
  const PEER_KEYWORD = /^\*\*(IF|ELSE\s+IF|ELSE)\b/i;
  // Lines that authors would typically write as branch body content.
  // Anything starting with these at column 0 inside an IF body is a
  // misplaced action, not step-level prose.
  const BRANCH_BODY_OPENER =
    /^(?:-\s|\*\*(STOP|RETURN|GOTO|RUN\s+(FLOW|SKILL|JOB|SCRIPT)|RETRY|WAIT|ASK\s+OPERATOR)\b)/i;

  for (const step of flow.steps) {
    let inBody = false;
    let parentLineNum = -1;
    let parentLabel = "";
    const reported = new Set<number>(); // per-line dedupe within this step

    for (const bl of step.bodyLines) {
      const raw = bl.text;
      const trimmed = raw.trim();
      const indent = raw.length - raw.trimStart().length;

      // Branch keyword at column 0 -- enters / continues the body scope.
      if (indent === 0 && PEER_KEYWORD.test(trimmed)) {
        inBody = true;
        parentLineNum = bl.lineNum;
        const m = trimmed.match(/^\*\*(IF|ELSE\s+IF|ELSE)\*\*/i);
        parentLabel = m ? `**${m[1].toUpperCase()}**` : "**IF**";
        continue;
      }

      if (!inBody) {
        continue;
      }
      if (!trimmed) {
        continue;
      } // blank lines are fine inside the body

      if (indent < 2) {
        // Column-0, not a peer keyword. If it looks like branch-body
        // content (bullet or action keyword) flag it -- the author
        // meant it to be part of the IF body but wrote it un-indented.
        if (BRANCH_BODY_OPENER.test(trimmed)) {
          if (!reported.has(bl.lineNum)) {
            reported.add(bl.lineNum);
            errs.push(
              fail(
                "L12",
                `"${step.name}": branch body for ${parentLabel} (line ${parentLineNum}) is at column 0 -- indent at least 2 spaces so the IF/ELSE scope is visually closed.`,
                step.name,
                bl.lineNum,
                `Re-indent every action of this branch by 2 spaces. The block ends at the next un-indented line that isn't another **ELSE** / **ELSE IF**.`,
              ),
            );
          }
          // Stay inBody=true: more bullets may follow on the same line
          // grouping; we want each to flag.
          continue;
        }
        // Column-0 prose / something else: the body has ended, this
        // line is back at step level.
        inBody = false;
      }
    }
  }
  return errs;
};

// ---- K1: Knowledge extraction ----
//
// Flow steps should contain flow LOGIC: decisions, invocations, transitions.
// Voice/tone/style guides, domain reference tables, brand rules, provider
// URLs -- anything that would read the same across many flows -- belongs
// in a skill, not baked into a step body.
//
// Signal: a top-level bulleted list (bullets that are NOT branch-items
// hanging off an IF/ELSE IF/ELSE) that's large -- lots of items and/or
// many characters. Branch-items are fine; those encode real decision
// outcomes. Top-level guidance bullets are the smell.

CHECKERS.K1 = (flow) => {
  const errs: LintResult[] = [];
  const MAX_GUIDANCE_BULLETS = 8;
  const MAX_GUIDANCE_CHARS = 500;

  for (const s of flow.steps) {
    let guidanceBullets = 0;
    let guidanceChars = 0;
    let firstGuidanceLine = -1;
    let inBranch = false; // true after **IF**/**ELSE**/**ELSE IF** until a non-bullet, non-blank line breaks it

    for (const bl of s.bodyLines) {
      const t = bl.text.trim();
      if (!t) {
        continue;
      }
      if (t.startsWith(">")) {
        continue;
      } // blockquotes are advisory, not guidance bullets
      if (/^\*\*(IF|ELSE\s+IF|ELSE)\*\*/i.test(t)) {
        inBranch = true;
        continue;
      }
      if (t.startsWith("- ")) {
        if (inBranch) {
          continue;
        } // branch-item under a decision -- legitimate
        if (firstGuidanceLine < 0) {
          firstGuidanceLine = bl.lineNum;
        }
        guidanceBullets++;
        guidanceChars += t.length;
        continue;
      }
      // Any other non-blank line (prose, RUN HELPER, RETURN, etc.) breaks the branch context.
      inBranch = false;
    }

    if (guidanceBullets > MAX_GUIDANCE_BULLETS || guidanceChars > MAX_GUIDANCE_CHARS) {
      errs.push(
        warn(
          "K1",
          `"${s.name}": step contains ${guidanceBullets} top-level guidance bullet(s) (${guidanceChars} chars starting at line ${firstGuidanceLine}). Large guidance lists usually describe voice/tone/style/domain reference that belongs in a skill, not a flow step. A step body should describe WHAT to do (flow logic); a skill describes HOW (voice, style, rules).`,
          s.name,
          firstGuidanceLine,
          `Extract the guidance to a skill (e.g. \`skills/<name>/SKILL.md\`) and replace these bullets with "**RUN SKILL:** \`<name>\`" or prose like "following the \`<name>\` skill"`,
        ),
      );
    }
  }
  return errs;
};

// ---- Markdown sanity ----

CHECKERS.M1 = (_flow, options) => {
  const raw = options.rawContent;
  if (!raw) {
    return [];
  }
  const errs: LintResult[] = [];
  let inFence = false;
  let fenceOpenLine = -1;
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().startsWith("```")) {
      if (inFence) {
        inFence = false;
        fenceOpenLine = -1;
      } else {
        inFence = true;
        fenceOpenLine = i + 1;
      }
    }
  }
  if (inFence) {
    errs.push(
      fail(
        "M1",
        `Unclosed code fence opened at line ${fenceOpenLine}`,
        null,
        fenceOpenLine,
        "Add a closing ``` on its own line after the fenced content",
      ),
    );
  }
  return errs;
};

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function fileExistsRecursive(dir: string, filename: string): boolean {
  try {
    const entries = fs.readdirSync(dir, { recursive: true }) as string[];
    return entries.some((e) => path.basename(e) === filename);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// EP1 / EP2 / EP3 — Entry Point checkers
// ---------------------------------------------------------------------------

// Bullet syntax for ## Entry Point:
//   - `argName` (type, modifier) -- description
// where:
//   type ∈ string | number | integer | boolean | array | object
//   modifier ∈ required | optional | default <value>
// Order of (type, modifier) parts doesn't matter; both are optional and
// default to (string, optional). At least the argName backtick is needed.
const EP_BULLET = /^-\s+`([^`]+)`\s*(?:\(([^)]*)\))?\s*(?:[-–—]\s*(.*))?$/;
const EP_IDENT = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;
// Native JSON-Schema scalar/container types plus `contactId` — a flow-
// specific semantic type that the runtime resolves through the
// contacts directory. Emitted as `{ type: "string", format: "contactId" }`
// in the input schema. The contacts-aware system layer validates contact
// existence before the flow runs.
const EP_TYPES = new Set(["string", "number", "integer", "boolean", "array", "object", "contactid"]);
const EP_ARRAY_OF = /^array\s+of\s+([a-z][a-z0-9]*)$/i;

interface ParsedEpArg {
  name: string;
  type: string;
  required: boolean;
  defaultValue?: unknown;
  description: string;
  line: number;
}

function parseEpBullets(
  rawBullets: string[],
  startLine: number,
): { args: ParsedEpArg[]; errors: { message: string; line: number }[] } {
  const args: ParsedEpArg[] = [];
  const errors: { message: string; line: number }[] = [];
  for (let i = 0; i < rawBullets.length; i++) {
    const raw = rawBullets[i];
    const m = raw.match(EP_BULLET);
    const line = startLine + i;
    if (!m) {
      errors.push({
        message: `bullet "${raw.slice(0, 60)}" does not parse — format: \`- \\\`argName\\\` (type, required|optional|default <v>) -- description\``,
        line,
      });
      continue;
    }
    const name = m[1].trim();
    const modsRaw = (m[2] || "").trim();
    const description = (m[3] || "").trim();

    let type = "string";
    let required = false;
    let defaultValue: unknown = undefined;

    const parts = modsRaw
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    for (const p of parts) {
      if (EP_TYPES.has(p.toLowerCase())) {
        type = p.toLowerCase();
        continue;
      }
      // `array of <subtype>` — typed array (currently only contactId is a
      // semantically-recognised non-native subtype; others are accepted as
      // generic JSON Schema items but the linter doesn't enforce them).
      const am = p.match(EP_ARRAY_OF);
      if (am && EP_TYPES.has(am[1].toLowerCase())) {
        type = `array<${am[1].toLowerCase()}>`;
        continue;
      }
      if (/^required$/i.test(p)) {
        required = true;
        continue;
      }
      if (/^optional$/i.test(p)) {
        required = false;
        continue;
      }
      const dm = p.match(/^default\s+(.+)$/i);
      if (dm) {
        const v = dm[1].trim();
        // Try to coerce: number, boolean, JSON, else string
        if (/^-?\d+(\.\d+)?$/.test(v)) {
          defaultValue = Number(v);
        } else if (v === "true" || v === "false") {
          defaultValue = v === "true";
        } else if (v === "null") {
          defaultValue = null;
        } else {
          try {
            defaultValue = JSON.parse(v);
          } catch {
            defaultValue = v.replace(/^"(.*)"$/, "$1");
          }
        }
        continue;
      }
      errors.push({
        message: `unknown modifier "${p}" on argument "${name}" — use one of: string, number, integer, boolean, array, object, required, optional, default <value>`,
        line,
      });
    }

    args.push({ name, type, required, defaultValue, description, line });
  }
  return { args, errors };
}

// Map a parsed arg type to the JSON-Schema property shape.
// Native types pass through unchanged; `contactid` becomes a tagged
// string; `array<subtype>` becomes an array with the subtype mapped
// the same way for `items`.
function typeToJsonSchema(type: string): Record<string, unknown> {
  if (type === "contactid") {
    return { type: "string", format: "contactId" };
  }
  const arrayMatch = type.match(/^array<(\w+)>$/);
  if (arrayMatch) {
    return { type: "array", items: typeToJsonSchema(arrayMatch[1]) };
  }
  if (type === "array") {
    return { type: "array", items: {} };
  }
  return { type };
}

function epArgsToSchema(args: ParsedEpArg[]): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const a of args) {
    const prop: Record<string, unknown> = { ...typeToJsonSchema(a.type) };
    if (a.description) {
      prop.description = a.description;
    }
    if (a.defaultValue !== undefined) {
      prop.default = a.defaultValue;
    }
    properties[a.name] = prop;
    if (a.required) {
      required.push(a.name);
    }
  }
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}

CHECKERS.EP1 = (flow) => {
  if (!flow.entryPoint) {
    return [];
  }
  const { args, errors } = parseEpBullets(flow.entryPoint.rawBullets, flow.entryPoint.line + 1);
  if (errors.length > 0) {
    return errors.map((e) => fail("EP1", e.message, undefined, e.line, "Fix the bullet format and re-lint"));
  }
  if (args.length === 0) {
    return [
      fail(
        "EP1",
        "## Entry Point section is empty — add at least one argument bullet, or remove the section if the flow takes no inputs",
        undefined,
        flow.entryPoint.line,
      ),
    ];
  }
  // Build the schema and stash it back on the parsed entry point so
  // downstream consumers (compiler, flow_describe) don't need to re-parse.
  flow.entryPoint.inputSchema = epArgsToSchema(args);
  return [];
};

CHECKERS.EP2 = (flow) => {
  if (!flow.entryPoint) {
    return [];
  }
  const { args } = parseEpBullets(flow.entryPoint.rawBullets, flow.entryPoint.line + 1);
  const errs: LintResult[] = [];
  const seen = new Set<string>();
  for (const a of args) {
    if (!EP_IDENT.test(a.name)) {
      errs.push(
        fail(
          "EP2",
          `argument name "${a.name}" is not a valid identifier — use camelCase letters, digits, $, _ (no spaces or special chars)`,
          undefined,
          a.line,
        ),
      );
    }
    if (seen.has(a.name)) {
      errs.push(fail("EP2", `duplicate argument name "${a.name}"`, undefined, a.line));
    }
    seen.add(a.name);
  }
  return errs;
};

CHECKERS.EP3 = (flow) => {
  // Both ## Trigger and ## Entry Point present: artifact must branch
  // on EASY_INVOCATION_REASON to handle "trigger" / "resume" / "direct".
  // Warning, not error — the compiler will surface this; we just nudge.
  if (flow.entryPoint && flow.trigger) {
    return [
      warn(
        "EP3",
        "Flow has both ## Trigger and ## Entry Point — the compiled artifact must handle BOTH invocation reasons (trigger AND direct)",
        undefined,
        flow.entryPoint.line,
        "Confirm with the operator that the flow should accept BOTH, or remove one. The compiler will wire main() to branch on EASY_INVOCATION_REASON",
      ),
    ];
  }
  return [];
};

/**
 * True iff `flowsRoot` (or any sub-folder inside it) contains a directory
 * named `flowName` with a `FLOW.md` inside.
 */
function flowDirExistsRecursive(flowsRoot: string, flowName: string): boolean {
  let found = false;
  function visit(current: string) {
    if (found) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (found) {
        return;
      }
      if (e.isDirectory()) {
        const full = path.join(current, e.name);
        if (e.name === flowName && fs.existsSync(path.join(full, "FLOW.md"))) {
          found = true;
          return;
        }
        if (!e.name.startsWith(".") && e.name !== "scripts") {
          visit(full);
        }
      }
    }
  }
  visit(flowsRoot);
  return found;
}
