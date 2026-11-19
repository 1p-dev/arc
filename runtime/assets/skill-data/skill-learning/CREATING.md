# Creating and Testing Skills (mechanics)

> A sibling reference for `skill-learning`. Load `skill-first-principles` for the rules (what belongs in a skill); this is the *how*.

The mechanics of building a skill that triggers reliably and produces predictable results. Read `skill-first-principles` first for the *rules* (what belongs in a skill and what to leave out); this is the *how*.

## Gather the material first

A skill is distilled expertise, so get the expertise before you write. Offer to research, rather than writing from a blank page or the operator's memory alone:

- **The web** — articles and write-ups from people who genuinely do this thing well.
- **Transcripts** — recordings or write-ups of experts discussing how they work; the *reasoning* behind their choices is the gold, not the steps.
- **Expert profiles** — who is known for doing this well, and what their approach actually is.
- **The operator's own experience** — usually the richest source. Ask what they know, what they have been burned by, the quirks only they know.

Pull from several of these, then distil *our* way of doing it.

**Never copy an online skill.** Most published skills are thin and badly written: they re-teach the fundamentals, prescribe rigid steps, and break every rule in `skill-first-principles`. Read them only as a signal of what exists — never lift them. The point of researching is to build something *better* than what is out there, grounded in real expertise.

## Where a finished skill goes

- **This project:** the active project's skill library. Use this for initiative-specific process, terminology, business rules or knowledge that every agent in the project should share. A project skill overrides a same-named workspace, role, shared or bundled skill for that project.
- **This agent's workspace:** `<workspace>/skills/<name>/`. This is the normal home for the agent's generally reusable craft, preferences and working methods across projects.
- **Shared across this instance's agents:** the instance `custom-skills/` directory — every agent gets it, and it survives redeploys, unlike the bundled `~/.1p/skills/`.

Choose scope by asking who should carry the behaviour. If it is about *how this
agent generally works*, keep it with the agent. If it is about *how this project
works*, put it in the project even when one agent discovered it. Use shared
scope only for behaviour that genuinely belongs to every agent and project.
Do not duplicate one skill across scopes as a substitute for choosing. Use the
project skill tools rather than constructing its state-directory path.

Run the security scan (`scan_skill.py`, from `skill-marketplace`) before it lands, then call `skills_refresh`.

## Skill anatomy

A skill is a folder with one required file:

```
my-skill/
├── SKILL.md          # Required — frontmatter + methodology
├── REFERENCE.md      # Optional — detailed procedures, API docs
├── examples/         # Optional — example inputs/outputs to pattern-match against
│   └── good-output.md
└── scripts/          # Optional — helper scripts
```

## The description — the routing signal

The description decides whether your skill triggers or dies in silence. It is the skill's one text about itself: the keyword matcher scores it against the caller's words, `skills_search` shows it, the search's judge reads it whole to decide whether an agent needs the skill in hand, and a pointer row or a hinted row in the base prompt shows its first sentence. It is the single most important line you write.

Too vague (matches everything, so nothing):
```yaml
description: "Helps with competitive analysis"
```

Specific (trigger phrases + the artefact it produces):
```yaml
description: "Generate competitive landscape reports from market data. Activate when the user says: analyse competitors, who are the players in this market, market landscape, compare us to competitors. Produces a markdown report with a positioning matrix, competitor strengths and weaknesses, opportunity gaps, and recommended actions."
```

Rules:

1. **Single line.** If a YAML formatter breaks it across lines, the model only reads line one. Use an inline quoted string.
2. **Write it from the whole body.** List every case the body covers and the questions it answers, then say them in the words a request would use. A description written from an old description repeats its gaps.
3. **Lead with a first sentence that stands alone.** It is all a pointer or hinted row shows.
4. **Name what it produces.** "Produces a markdown report with X, Y, Z", not "helps with reports".
5. **Include the real trigger phrases.** The actual words a human or agent would use to invoke it.
6. **State the output format.** Markdown, JSON, a specific set of sections.
7. **Be pushy, never overclaim.** Skills under-trigger more than they over-trigger; make the model confident to use it, but never claim a case the body does not cover.
8. **At most 1,200 characters.** The search's judge reads that much and no more. Synonyms and other spellings go in `tags:`, not the description.
9. **No angle brackets** (`<` or `>`) in the description: they break frontmatter parsing.
10. **One field.** There is no separate summary: the description is the text everything reads.

## The body

After the frontmatter, the body tells the model what to do once the skill fires. Give it the *specifics* it cannot know:

- **Output format, explicitly.** Not "produce a summary" — name the sections and fields:
  ```markdown
  ## Output format
  1. **Executive summary** (3-5 sentences, no jargon)
  2. **Key findings** (bulleted, max 7)
  3. **Data table** (columns: Metric, Value, Trend, Source)
  4. **Recommendations** (numbered, priority-tagged)
  ```
- **Edge cases.** Everything a person handles by common sense, you write down — the model will not intuit them:
  ```markdown
  ## Edge cases
  - No data for a category → say "No data available", do not fabricate
  - Fewer than 3 competitors given → ask for more before proceeding
  - Financial data older than 12 months → flag it and note the staleness
  ```
- **Examples to pattern-match.** One or two realistic good examples in `examples/` beat ten mediocre ones. Link them from the body.
- **The contract.** What the skill delivers and what it does not, so the caller knows it gets them A → B, not A → C.
- **Other skills and resources by name, not by file path.** Name the skill (`the-name`) and let the runtime find it: paths differ across hosts (bare metal vs k8s), go stale on a move, and tempt the agent to read the file instead of loading the skill, which attaches its NOTES.

Keep the body to the surface, the contract where no tool schema already gives it, and the quirks. The rules live in `skill-first-principles` -- both what to *leave out* (don't re-teach the fundamentals, don't prescribe rigid steps) and how to shape what you do write.

**Keep bookkeeping out of reasoning, and check each step for it as you draft.** A model reasons well and keeps books badly: clerical work handed to it is done in natural language (identifiers compared one at a time, overlaps hunted by hand, a count re-derived because two attempts disagreed), and that one short line is the most expensive in the prompt. Push set logic into the data source: search syntax, SQL and filters deduplicate exactly and for free, so write queries whose results are already disjoint (`SAFE -RISK`, `SAFE RISK`, `-SAFE` instead of three overlapping ones) and there is nothing left to subtract. A prompt that asks an agent to compare, subtract or reconcile lists of identifiers is one to rewrite, not to word more firmly. A decision procedure is one ordered walk, first match wins, and says so: "do not revisit".

## Keep it lean

Target 100-150 lines for SKILL.md. Past that, split: the core decisions stay in SKILL.md, detailed procedures and API reference go to `REFERENCE.md`, examples to `examples/`. At or over ~200 lines, load `skill-refactor` and run an audit.

## Use scripts for determinism

Skills are probabilistic. For anything that must be byte-identical — data transforms, exact API calls, format conversions — write a script and have the skill call it. Reserve the skill itself for reasoning, judgement, and synthesis.

A script you ship is bound by the rules too: make it fail loudly when its credentials or its config are missing, and resolve a state-directory path through `PLAYER_ONE_STATE_DIR` (the current location first, then any legacy one) rather than hardcoding one. A helper that answers "nothing found" because it never connected is a false negative nobody goes looking for.

## Testing and validating skills

Skills are probabilistic, so you cannot reason your way to the right wording — you have to test.

```
Write → run test cases → review output → refine → re-test → version
```

### 1. Trigger testing

Does it fire when it should, and stay quiet when it should not? Build a 10-15 phrase set:

- **Should trigger** (5-8): the obvious invocations plus edge cases.
- **Should NOT trigger** (5-7): adjacent topics that are close but wrong.

Run each in a fresh conversation. **Target: 90%+ correct triggers, 0% false positives on the "should not" set.** When it is wrong, the fix is almost always the description.

### 2. Output quality testing

Build a basket of 3-5 realistic inputs with a checklist of what a good output must contain (e.g. "at least 5 competitors identified", "no fabricated data", "structured headings"). Score each run against its checklist. **Target: 80%+ pass rate.**

### 3. Edge-case testing

Throw the awkward stuff at it: empty or minimal input, contradictory instructions, an adjacent-but-wrong domain, very long input, a different language than expected.

### 4. Version and iterate

Treat a change like a release — track trigger accuracy and output quality across versions. A wording change can lift trigger accuracy while degrading output quality; only the numbers catch that.

### Quick validation checklist

Before shipping:

- [ ] **Description** is one line, at most 1,200 characters, no `<` or `>`, written from the whole body, with a first sentence that stands alone, real trigger phrases and the named artefact.
- [ ] **Name** is lowercase-kebab-case, matches the folder, under 64 chars.
- [ ] **Body** gives output format, edge cases, and the contract — not a re-teach of the fundamentals.
- [ ] **Lean**: SKILL.md under ~150 lines, reference material in siblings.
- [ ] **Frontmatter is well-formed**: single-line description, flat metadata, no `<` or `>`; a `parent:` names a loadable skill, never a nano skill (the nano layer is the base prompt every agent already carries, so a child behind it has no `parent:`).
- [ ] **Trigger set** passes at 90%+, output basket at 80%+.
