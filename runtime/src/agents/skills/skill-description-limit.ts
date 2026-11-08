/**
 * The longest a skill's `description:` may be, in characters: what the hydrated
 * `context_search` judge reads of it (`CANDIDATE_TEXT_LIMITS.skillDescription`).
 * The description is a skill's one text about itself (`skill-search-facts.ts`),
 * so this is the limit everywhere: the bundled-skills check, the judge's clip and
 * the tests. Its own module, with no imports, so the search's candidate builder
 * can take it without loading the skills front-matter reader.
 */
export const SKILL_DESCRIPTION_MAX_CHARS = 1200;
