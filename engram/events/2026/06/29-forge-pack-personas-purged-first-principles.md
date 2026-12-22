# Forge pack persona "Core" skills purged — first-principles cleanup (2026-06-29)

Operator-driven overhaul of the agent-template packs ([plugin/templates/packs/](../../../../plugin/templates/packs/)).
Fold into: [skill-first-principles](../../../../plugin/skill-data/skill-first-principles/SKILL.md)
(the standard these violated) and the forge concept/plan docs
(an internal plan).

## What was wrong

All 67 bundled template packs **force-loaded exactly one "persona/Core" skill**
(via `skills.yaml` `forceLoaded:`), injected into the system prompt **every turn**.
These bodies were imported wholesale from an external agent collection and never
put through our first-principles filter: generic *"You are an expert data
analyst… 🧠 Your Identity & Memory… 🎯 Your Core Mission… 🚨 Critical Rules"*
role descriptions that re-teach what the model already knows, plus emoji section
headers (anti-AI-voice) and copy-pasted "Will not"/"Strengths" boilerplate. They
also **duplicated the pack's own ROLE.md** — which *was* rewritten in-house to a
good standard. Measured: 280/512 skill bodies contained "You are… an expert";
160/512 used emoji headers. The platform's own `create-agent` skill says
force-loading "costs tokens on every turn forever — default: don't add"; the
packs violated that 67 times.

## What changed

- **Emptied `forceLoaded` in all 67 packs** (`forceLoaded: []`). Pack skills are
  now **hinted-only** (loaded on demand via `skills_load`, which includes NOTES.md).
  The agent's identity is carried by ROLE.md alone.
- **Deleted 58** pure-re-teach persona bodies (`skills/<slug>/SKILL.md`).
- **Kept 9** that hid a genuinely non-obvious specific, **demoted to `hinted`**
  (body preserved for now; trimming to nugget-only is a deferred follow-up). The
  pattern was almost entirely **China-market factual contracts** + a few numeric/
  legal references the model won't reliably reproduce:
  `china-marketing-specialist` (XHS/WeChat/Douyin content-mix + sales calendar),
  `learning-development` (China enterprise-LMS vendors + PIPL),
  `motion-video-designer` (China platform export specs + free-commercial fonts),
  `podcast-producer` (China podcast-platform contract),
  `recruiter` (China Labour Contract Law thresholds),
  `paralegal` (clause-library defaults + non-compete-unenforceable states),
  `quote-estimator` (agency margin-target bands),
  `seo-specialist` (mandatory GSC keyword-cannibalization audit gate),
  `chief-of-staff` (weak — two format strings; kept on operator's "keep the salvaged ones").
- Rebuilt the generated artefacts (`_gallery-index.json`, `forge/CATALOGUE.md`,
  `skills-index.json`) via `npm run build:index`.

## Decisions / follow-ups

- **Decide-per-skill, not blanket-delete.** Most personas added nothing; the 9
  keepers earned their place on a concrete non-obvious specific not already in ROLE.md.
- **Deferred:** trim the 9 kept hinted bodies down to just their nugget (they still
  carry the persona wrapper). Their descriptions in CATALOGUE are still the old
  generic lines until then.
- **Two ROLE.md bugs surfaced** for a later pass: `workflow-automation-specialist`
  and `podcast-producer` have a mis-pasted ROLE.md (a support-desk / backend
  persona on the wrong pack).
- Method note: a zsh quirk (no word-split on unquoted `$VAR` in a `for` loop)
  briefly deleted all 67 including the 9 keepers; recovered the 9 from git.
  In zsh use `${=VAR}` or a literal list, not `for x in $VAR`.
