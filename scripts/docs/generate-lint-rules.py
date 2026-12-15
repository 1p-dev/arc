#!/usr/bin/env python3
"""Generate the Flowdown lint rules reference page from the linter's own sources.

Usage: generate-lint-rules.py <worktree-root>

Reads the rule table (runtime/src/flowdown/lib/rules.ts) and the shipped pass-2
guidance (runtime/assets/skill-data/flowdown-lint/SKILL.md) from the worktree
given as the single argument, and writes one page. It writes nowhere else.
"""

import re
import subprocess
import sys
from pathlib import Path

# The only file this script writes.
OUT = (
    Path(__file__).resolve().parent.parent.parent
    / "docs/technical/reference/flowdown-lint-rules.md"
)

RULES_TS = "runtime/src/flowdown/lib/rules.ts"
SKILL_MD = "runtime/assets/skill-data/flowdown-lint/SKILL.md"

# Each object literal in RULES is `{ code, severity, pass, description }` in that
# key order, with the description in double or single quotes (T6 uses single
# quotes because its text contains a double-quoted value).
RULE_RE = re.compile(
    r"\{\s*code:\s*\"([A-Z]+[0-9]+)\"\s*,"
    r"\s*severity:\s*\"(error|warning)\"\s*,"
    r"\s*pass:\s*([12])\s*,"
    r"\s*description:\s*(?:\"((?:[^\"\\]|\\.)*)\"|'((?:[^'\\]|\\.)*)')\s*,?\s*\}"
)

# A pass-2 rule block in the skill body starts at column 0 with `CODE: ` and runs
# to the next such line, or to the output-format section that closes the rules.
SKILL_RULE_RE = re.compile(r"(?m)^([A-Z]+[0-9]+):[ \t]")
SKILL_END_RE = re.compile(r"(?m)^For each rule, respond with")
FRONTMATTER_RE = re.compile(r"^---\r?\n.*?\r?\n---\r?\n", re.S)

# Split on whitespace after sentence-ending punctuation, only where the next
# sentence opens with a capital or a digit. This keeps `FLOW.md`, `example.com`
# and `WARN C8`: intact.
SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+(?=[\"'`*(\[]?[A-Z0-9])")

# Where a rule's guidance turns into a numbered list of anti-patterns or
# examples, the prose above it is the guidance and the list is detail for the
# skill file. Cut there before condensing.
LIST_CUT_RE = re.compile(r"\s\d+\.\s+\*\*")

# Characters of skill guidance to carry into a table cell, taken as whole
# sentences. The skill file carries the rest.
FIX_BUDGET = 460

# The contradictions between the rule table and the shipped guidance that the
# programme has already recorded. One line each, in the fix column of the rule
# it applies to.
NOTES = {
    "C2": (
        "Recorded contradiction: only `## Requires` is parsed into declarations, "
        "so C2 warns against a flow that states its needs under "
        "`## What This Process Needs`, the heading the pass-2 rules use."
    ),
    "Y5": (
        "Recorded contradiction: the structured `## Trigger` block that T1, T5, T6 "
        "and T7 validate is a fenced JSON block, and Y5 rejects every fenced block "
        "in the file."
    ),
    "Y6": (
        "Recorded contradiction: the shipped guidance writes a contact reference as "
        "`contact:<id>`, and Y6 reads the word id as a technical term, so that "
        "example form fails outside the two needs sections."
    ),
}

INTRO = """# Flowdown lint rules

This page lists every rule the Flowdown linter applies, for the feature described in [Flows](../../parts/flows.md).

Flows are early access. A flow is a `FLOW.md` file and the linter is the gate in front of a build: [Linter and compiler](../flowdown/compiler.md) describes the pipeline, and [Language reference](../flowdown/language.md) defines the sections, headings and keywords the rules below refer to. This page is the lookup table for the codes.

## The two passes

Pass 1 is deterministic. It parses the file, runs every rule marked `pass: 1` in the rule table, needs no network and returns at once. Every pass-1 rule has a checker in `runtime/src/flowdown/lib/pass1.ts`; a rule with no checker would pass by default, and none does.

Pass 2 is semantic. The rules a parser cannot decide are put to a model, and the system prompt is the body of the shipped `flowdown-lint` skill, read from disk at call time. One pass-1 error stops the lint before pass 2 runs: the runtime tool answers `pass2: { skipped: true, status: "blocked" }` with reason `structural_errors`.

Severity is a property of the rule, not of the finding.

{COUNTS}

A pass-2 rule can also come back as `skip`, meaning it was not evaluated, either because the model returned no line for it, because the line named no location, or because the request failed. A skipped rule is not a pass and authorises nothing.

Inside a running installation the pass-2 verdict is stored against the hashes of the source and of its `REVIEW.md`, so a later edit reports `stale` rather than the old verdict. A stored `pass` is downgraded to `incomplete` when it carries no results at all, or carries any rule that came back as an error or a skip. Only a clean `pass` authorises a build.

## Running the linter

From the repository root:

```text
npx tsx runtime/assets/flowdown/lint.ts <path> [options]
```

`<path>` is a `FLOW.md` file, a flow directory, or a directory to walk. Only files named `FLOW.md` are linted; every other file is ignored.

| Flag | Effect |
|---|---|
| `--structural-only` | Skip pass 2 and report pass 1 only |
| `--json` | Emit results as JSON rather than text |
| `--quiet` | Print only errors and warnings, not passing rules |
| `--fix` | Print the suggested fix a finding carries, under its message |
| `--flows-dir <path>` | Directory that `RUN FLOW` references resolve against, defaulting to the parent of the flow's own directory |
| `--gateway-url <url>` | Where pass 2 posts its request, defaulting to `http://localhost:3000` |
| `--help`, `-h` | Print usage and exit `0` |

The command exits `0` when nothing failed with `error`, `1` when something did, and `2` when the path is missing or matched no `FLOW.md`. Command-line pass 2 posts one request to `/v1/chat/completions` at `temperature: 0`, taking its model and bearer token from the environment, and degrades every pass-2 rule to `skip` when that call fails.

Inside a running installation the same rules run through the `flowdown_lint` tool, which takes `path`, an optional `workspaceId` and an optional `flowsDir`, and runs a stricter pass 2 than the command line does. The assistant calls that tool, and Automations > Flows (`/manage/flows`) is where the result is checked.

## Reading the tables

The rules are listed by code, pass 1 first. The what-it-checks column is the rule's own description from the rule table, which is what the linter prints for a passing rule; a failing rule prints its checker's message instead, naming the step and the line.

This page is generated from `{RULES_TS}` and `{SKILL_MD}` at commit `{COMMIT}` by `generate-lint-rules.py`. Change a rule or the skill and regenerate; do not edit the page.
"""

PASS1_HEAD = """## Pass 1, structural

The fix column is empty for most of pass 1: the shipped guidance file documents pass 2 only. Pass-1 findings carry their own suggested fix in the result, which `--fix` prints and `--json` includes as a `fix` field.
"""

PASS2_HEAD = """## Pass 2, semantic

Pass-2 rules are defined by the body of the `flowdown-lint` skill, which is both the linter's system prompt and the reference an authoring agent can load. The fix column condenses the opening of each rule's text there; that file carries the whole of it.

`Z1` is the exception. It is the linter's diagnostic for itself, emitted when the skill body is not on disk at any candidate path, and `FLOWDOWN_LINT_PROMPT_PATH` overrides where the loader looks.
"""

RELATED = """## Related

- [Flowdown overview](../flowdown/README.md)
- [Language reference](../flowdown/language.md)
- [Linter and compiler](../flowdown/compiler.md)
- [Triggers and providers](../flowdown/triggers.md)
- [Flow tools and runtime methods](../flowdown/tools.md)
- [Tools and toolsets](tools.md)
- [Flows](../../parts/flows.md), the customer page this explains
"""


def tidy(text: str) -> str:
    """Flatten to one line and remove punctuation the docs tree does not use."""
    out = " ".join(text.split())
    out = re.sub(r"\s*—\s*", ", ", out)
    out = re.sub(r"\s+--\s+", ", ", out)
    out = re.sub(r"\s+-\s+", ", ", out)
    return out.replace("|", "\\|")


def read_rules(root: Path):
    src = (root / RULES_TS).read_text(encoding="utf-8")
    rules = []
    for code, severity, pass_no, double, single in RULE_RE.findall(src):
        rules.append(
            {
                "code": code,
                "severity": severity,
                "pass": int(pass_no),
                "description": double or single,
            }
        )
    if not rules:
        sys.exit(f"no rules parsed from {RULES_TS}")
    return rules


def read_skill(root: Path):
    raw = (root / SKILL_MD).read_text(encoding="utf-8")
    body = FRONTMATTER_RE.sub("", raw)
    end = SKILL_END_RE.search(body)
    if end:
        body = body[: end.start()]
    starts = list(SKILL_RULE_RE.finditer(body))
    blocks = {}
    for i, m in enumerate(starts):
        stop = starts[i + 1].start() if i + 1 < len(starts) else len(body)
        blocks[m.group(1)] = " ".join(body[m.end() : stop].split())
    return blocks


def condense(text: str) -> str:
    """Whole sentences from the start of a rule's guidance, up to the budget."""
    cut = LIST_CUT_RE.search(text)
    if cut:
        text = text[: cut.start()]
    parts = [p.strip() for p in SENTENCE_SPLIT_RE.split(text) if p.strip()]
    kept = []
    for part in parts:
        candidate = " ".join(kept + [part])
        if kept and len(candidate) > FIX_BUDGET:
            break
        kept.append(part)
    # A trailing fragment that only introduces what was cut says nothing.
    while len(kept) > 1 and kept[-1].endswith(":"):
        kept.pop()
    return tidy(" ".join(kept))


def sort_key(code: str):
    m = re.match(r"^([A-Z]+)([0-9]+)$", code)
    return (m.group(1), int(m.group(2)))


def table(rules, blocks):
    lines = ["| Code | Severity | What it checks | How to fix |", "|---|---|---|---|"]
    for rule in sorted(rules, key=lambda r: sort_key(r["code"])):
        code = rule["code"]
        parts = []
        guidance = blocks.get(code)
        if guidance:
            parts.append(condense(guidance))
        if code in NOTES:
            parts.append(NOTES[code])
        fix = " ".join(parts)
        lines.append(
            f"| `{code}` | {rule['severity']} | {tidy(rule['description'])} | {fix} |"
        )
    return "\n".join(lines)


def counts_table(rules):
    rows = []
    for pass_no, label in ((1, "1, structural"), (2, "2, semantic")):
        subset = [r for r in rules if r["pass"] == pass_no]
        errs = sum(1 for r in subset if r["severity"] == "error")
        warns = len(subset) - errs
        rows.append(f"| {label} | {errs} | {warns} | {len(subset)} |")
    errs = sum(1 for r in rules if r["severity"] == "error")
    rows.append(f"| Both | {errs} | {len(rules) - errs} | {len(rules)} |")
    head = ["| Pass | Errors | Warnings | Rules |", "|---|---|---|---|"]
    return "\n".join(head + rows)


def commit_of(root: Path) -> str:
    try:
        out = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "--short", "HEAD"],
            capture_output=True,
            text=True,
            check=True,
        )
        return out.stdout.strip() or "unknown"
    except Exception:
        return "unknown"


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit("usage: generate-lint-rules.py <worktree-root>")
    root = Path(sys.argv[1]).resolve()
    if not (root / RULES_TS).is_file():
        sys.exit(f"{RULES_TS} not found under {root}")

    rules = read_rules(root)
    blocks = read_skill(root)

    page = (
        INTRO.replace("{COUNTS}", counts_table(rules))
        .replace("{RULES_TS}", RULES_TS)
        .replace("{SKILL_MD}", SKILL_MD)
        .replace("{COMMIT}", commit_of(root))
        + "\n"
        + PASS1_HEAD
        + "\n"
        + table([r for r in rules if r["pass"] == 1], blocks)
        + "\n\n"
        + PASS2_HEAD
        + "\n"
        + table([r for r in rules if r["pass"] == 2], blocks)
        + "\n\n"
        + RELATED
    )

    OUT.parent.mkdir(parents=True, exist_ok=True)
    with open(OUT, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(page)
    print(f"wrote {OUT} ({len(page.split())} words)")


if __name__ == "__main__":
    main()
