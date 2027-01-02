/**
 * The name a dated inbox note takes, and where that is in a Memory Space laid
 * out the standard way. `save_memory`'s list says the standard path once, for
 * the system, and a Space whose inbox is elsewhere (an older layout) gives its
 * own. No imports, so the provider and its save target can both read it.
 */

/** A dated note's file name, as the agent fills it in. */
export const NOTE_FILE_TEMPLATE = "YYYY-MM-DD-short-slug.md";

/** A note's path in a Space with the standard layout. */
export const STANDARD_NOTE_PATH = `memory/inbox/${NOTE_FILE_TEMPLATE}`;
