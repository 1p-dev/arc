/**
 * How large a file a search reads whole, from this host or through Fold: a
 * hydrated search's span read (hydrate/span.ts) stops here, and so does the
 * Fold client's file read (knowledge/fold-client.ts), which the read action
 * shares. A read shows a few hundred lines at most, so a file past this is
 * not a note. A leaf with no imports, so the Fold client can take it without
 * pulling the search in.
 */
export const SEARCH_FILE_MAX_BYTES = 2 * 1024 * 1024;
