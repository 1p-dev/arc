---
date: 2026-09-16
topic: Skill descriptions are search keywords plus a load decision, nothing else (operator ruling). Why the matcher makes length a misrouting risk rather than a ranking one, why tags are free for retrieval but invisible to the agent, and the first pass over the 26 descriptions above 600 characters.
---

# Skill description trim

## The ruling and the mechanics behind it

The operator ruled on 2026-09-16 that a skill `description:` exists for two things: the text the matcher searches, and what the agent reads to decide whether to load. Procedure, body summaries and router boilerplate fail both tests and go.

Facts from the code that shape the rule:

- `scoreSkill` in `runtime/src/agents/skills/sync.ts` is set membership over snowball stems: a stem present in name, description or tags scores 1, a name hit adds 2, a tag hit adds 1, and the total is divided by query length only. Repeating a keyword buys nothing; a long description is not penalised, but it matches more queries, and the skills provider returns three rows (`DEFAULT_SKILLS_LIMIT` in `context-search-shared.ts`). Bloat therefore costs the right skill its slot, which matters more than the tokens.
- `tokenise` lowercases, turns every non-alphanumeric (including `_` and `-`) into a space, and drops one-character tokens. `avatar_browse` indexes as `avatar` and `browse`; `6-panel` as `panel`.
- Search snippets render the description in full on purpose (`context-search-providers.ts`, the comment says truncation drops the trigger criteria). Tags are indexed and scored but never rendered, so they hold retrieval synonyms only; anything the agent must read to decide stays in the description.
- Hinted skills render name plus description as a base-prompt row every turn (`skills-sections.ts`).

Corpus measurements before the pass (418 bundled skills): median 288 characters, 26 over 600, 86 between 400 and 600; 18% of words in the 20 longest were non-discriminating (present in more than 15% of all descriptions); 46 carried a "Covers..." body summary, 49 an explicit Triggers list, 7 the "Load this first; it names the skill to load next" boilerplate; 147 had tags.

## First pass: the 26 over 600 characters

20,434 characters became about 9,700 (each rewrite verified against a stem diff, then nine user words restored: docs, latest, picker, outage, browse, assign, save, coordinate, topic). Six skills that had no tags got them: bug-report, main-update, avatar-pool, audio-respond, flow-build-chat, claw-code. bug-report and main-update were the clearest cases of procedure in the description; both bodies already held every rule, so nothing moved, and the one unit test that pinned a description sentence (`bug-report-approved-body.test.ts`) now pins the body and a length ceiling instead.

Verified: the runtime front matter parser reads all 26; skills index rebuilds; `bug-report-approved-body`, `skills-hint-redundancy`, `agent-skill-family`, `document-file-skills`, `skills-visibility-tiers` and the runtime `bundled-skills-parent` and `frontmatter` tests pass.

## Second pass: the 400 to 600 band, and the scope ruling

The operator ruled mid-pass that only `runtime/assets/skills`, the searchable main directory, needs the treatment; `skill-data` and `skills-agent` hold child and role skills that are named or force-loaded rather than searched, so the 49 already rewritten there stay and the rest are left alone.

In `skills/` every description over 400 characters is now rewritten: 1 above 600 in pass one, then 40 in the 400 to 600 band, plus 11 in the 300 to 400 band that were still carrying procedure or an aphorism. The corpus mean for the directory is 292 characters over 163 skills. What is left above 400 is content that survived the two-question test, not padding.

Twenty-two skills that had no tags got them, for retrieval synonyms the rewrite dropped or that the description never carried: spellings the matcher stems apart (colours and colors), page and route words, product names, and the plain words a user reaches for (daemon, zip, reminder, address-book). Tags cost the agent nothing because search never renders them.

The rule itself lives in the `skill-descriptions` dev-skill (written on a lane the same day).
