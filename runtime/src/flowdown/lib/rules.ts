import type { Rule } from "./types.js";

export const RULES: Rule[] = [
  // Structure
  { code: "S1", severity: "error", pass: 1, description: "Flow header" },
  { code: "S2", severity: "error", pass: 1, description: "Description" },
  { code: "S3", severity: "error", pass: 1, description: "Trigger or Entry Point section" },
  { code: "S4", severity: "error", pass: 1, description: "Steps section" },
  { code: "S5", severity: "error", pass: 1, description: "On Flow Error section" },
  { code: "S6", severity: "error", pass: 1, description: "Unique step names" },
  { code: "S7", severity: "error", pass: 1, description: "Step names" },
  { code: "S8", severity: "warning", pass: 1, description: "Filename matches" },
  { code: "S9", severity: "error", pass: 1, description: "Flow body is FLOW.md" },
  { code: "S10", severity: "error", pass: 1, description: "Flow name matches directory" },

  // Description (multi-paragraph plain-English explanation of what the
  // flow does). Sits between the `>` tagline and `## Trigger`. The
  // plan agent pastes the body verbatim at the top of plan.md so the
  // compile worker (and later reviewers) read the operator's stated
  // intent first.
  {
    code: "D1",
    severity: "error",
    pass: 1,
    description: "Description section present and non-empty",
  },
  {
    code: "D2",
    severity: "warning",
    pass: 2,
    description: "Description matches the flow body (no hallucinated behaviour, plain English)",
  },

  // Error coverage
  { code: "E1", severity: "error", pass: 1, description: "Error coverage" },
  { code: "E2", severity: "error", pass: 1, description: "WAIT/TIMEOUT pairing" },
  { code: "E3", severity: "error", pass: 1, description: "RETRY max count" },
  { code: "E4", severity: "error", pass: 1, description: "RETRY exhaustion fallback" },
  { code: "E5", severity: "error", pass: 2, description: "No silent failures" },

  // Logic
  { code: "L1", severity: "error", pass: 1, description: "IF has actions" },
  { code: "L2", severity: "warning", pass: 2, description: "Decision completeness" },
  { code: "L3", severity: "error", pass: 1, description: "GOTO targets exist" },
  { code: "L4", severity: "warning", pass: 1, description: "Possible unreachable visual step" },
  { code: "L5", severity: "warning", pass: 2, description: "Possible endless process" },
  { code: "L6", severity: "warning", pass: 2, description: "Branch outcome clarity" },
  { code: "L7", severity: "warning", pass: 2, description: "Final outcome clarity" },
  {
    code: "L8",
    severity: "warning",
    pass: 1,
    description: "Suspension keyword inside iteration prose",
  },
  {
    code: "L9",
    severity: "warning",
    pass: 2,
    description: "Suspension keyword placement may need compiler care",
  },
  {
    code: "L10",
    severity: "error",
    pass: 1,
    description: "ELSE unambiguous (no parallel IF blocks)",
  },
  {
    code: "L11",
    severity: "error",
    pass: 1,
    description: "RETURN/STOP used as terminators, not prose",
  },
  {
    code: "L12",
    severity: "error",
    pass: 1,
    description: "Branch body indented under IF / ELSE IF / ELSE",
  },
  {
    code: "L13",
    severity: "error",
    pass: 2,
    description: "Business rules are internally consistent",
  },

  // Reference
  { code: "R1", severity: "error", pass: 1, description: "Flow references valid" },
  { code: "R2", severity: "warning", pass: 1, description: "Skill references valid" },
  { code: "R3", severity: "warning", pass: 1, description: "All inputs used" },
  { code: "R4", severity: "error", pass: 1, description: "No circular flow references" },
  { code: "R5", severity: "warning", pass: 1, description: "RUN HELPER targets exist" },
  { code: "R6", severity: "warning", pass: 1, description: "RUN JOB agent references valid" },
  { code: "R7", severity: "error", pass: 1, description: "Backticked prose references resolve" },

  // Entry Point (direct-invocation contract)
  {
    code: "EP1",
    severity: "error",
    pass: 1,
    description: "Entry Point bullets parse into a valid JSON Schema",
  },
  {
    code: "EP2",
    severity: "error",
    pass: 1,
    description: "Entry Point argument names are valid identifiers",
  },
  {
    code: "EP3",
    severity: "warning",
    pass: 1,
    description: "Trigger and Entry Point coexist safely",
  },

  // Triggers (v2 -- structured ## Trigger blocks)
  { code: "T1", severity: "warning", pass: 1, description: "Structured trigger block parses" },
  {
    code: "T5",
    severity: "error",
    pass: 1,
    description: "Event trigger: text and textRegex are mutually exclusive",
  },
  {
    code: "T6",
    severity: "error",
    pass: 1,
    description: 'Event trigger: only source="channel" is supported',
  },
  {
    code: "T7",
    severity: "error",
    pass: 1,
    description: "Event trigger: filter is required (use {} to match all)",
  },
  {
    code: "T8",
    severity: "error",
    pass: 1,
    description: "Readable trigger prose names one unambiguous trigger mode",
  },

  // Capability (requirements)
  { code: "C1", severity: "warning", pass: 1, description: "Declared requirements are used" },
  { code: "C2", severity: "warning", pass: 1, description: "RUN SKILL declared in Requires" },
  { code: "C3", severity: "warning", pass: 1, description: "ASK OPERATOR needs operator channel" },
  { code: "C4", severity: "warning", pass: 2, description: "Implicit capability needs" },
  {
    code: "C5",
    severity: "warning",
    pass: 2,
    description: "Executable with declared capabilities",
  },
  { code: "C6", severity: "error", pass: 1, description: "Requires entries have descriptions" },
  {
    code: "C7",
    severity: "error",
    pass: 1,
    description: "Compile-blocking business safety boundaries are explicit",
  },
  {
    code: "C8",
    severity: "warning",
    pass: 2,
    description:
      "People are addressed through contacts (no ad-hoc {name, channel, address} triples or raw emails/phones)",
  },
  {
    code: "C9",
    severity: "warning",
    pass: 1,
    description:
      "Operator notification needs channel:operator declared (the async counterpart of C3)",
  },

  // Healing policy for runtime self-repair decisions
  { code: "H1", severity: "error", pass: 1, description: "Healing section" },
  { code: "H2", severity: "error", pass: 1, description: "Healing safe-to-fix guidance" },
  { code: "H3", severity: "error", pass: 1, description: "Healing operator warning guidance" },
  { code: "H4", severity: "error", pass: 1, description: "Healing notes" },

  // Questions (ambiguity)
  { code: "Q1", severity: "warning", pass: 2, description: "Ambiguous references" },

  // Style
  { code: "Y1", severity: "warning", pass: 1, description: "Keywords UPPERCASE" },
  { code: "Y2", severity: "warning", pass: 2, description: "Normal sentence case" },
  { code: "Y3", severity: "warning", pass: 1, description: "Step length advisory (over 30 lines)" },
  {
    code: "Y4",
    severity: "error",
    pass: 1,
    description: "No runtime implementation mechanics in source",
  },
  {
    code: "Y5",
    severity: "error",
    pass: 1,
    description: "No code fences or JSON literals in source",
  },
  {
    code: "Y6",
    severity: "error",
    pass: 1,
    description: "No technical placeholders or capability ids in source",
  },
  {
    code: "Y7",
    severity: "error",
    pass: 1,
    description: "Structured references wrapped in backticks",
  },

  // Markdown sanity
  { code: "M1", severity: "error", pass: 1, description: "Code fences balanced" },

  // Linter self-diagnostic -- the linter is misconfigured (e.g. the
  // flowdown-lint skill providing pass-2's system prompt isn't on disk).
  // Emitted by pass 2 when its config check fails; surfaces in lint
  // output as an error so the operator sees "the linter itself is
  // broken" instead of a quiet skip.
  { code: "Z1", severity: "error", pass: 2, description: "Linter configuration" },

  // Knowledge extraction -- flow steps should contain flow logic, not voice/tone/style/domain reference
  {
    code: "K1",
    severity: "warning",
    pass: 1,
    description: "Large guidance bullets -- extract to skill",
  },
  {
    code: "K2",
    severity: "warning",
    pass: 2,
    description: "Instructional content in step body -- extract to skill",
  },
];

export const RULE_MAP: Record<string, Rule> = Object.fromEntries(RULES.map((r) => [r.code, r]));
