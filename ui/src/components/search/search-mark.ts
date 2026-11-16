/**
 * How the words a search matched are marked in a result's title and text (the indexer wraps them in <mark>): one
 * soft yellow in light, and in dark an amber mixed into the page's own tone, so the fill is opaque and the text on it
 * keeps its sharpness. Spread it on the element that holds the highlighted markup.
 */
export const SEARCH_MATCH_MARK =
  "[&_mark]:rounded-md [&_mark]:bg-yellow-200 [&_mark]:px-0.5 [&_mark]:text-foreground dark:[&_mark]:bg-[color-mix(in_srgb,hsl(var(--status-warn))_38%,hsl(var(--background)))]";
