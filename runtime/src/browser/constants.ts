export const DEFAULT_PLAYER_ONE_BROWSER_ENABLED = true;
export const DEFAULT_BROWSER_EVALUATE_ENABLED = true;
export const DEFAULT_PLAYER_ONE_BROWSER_COLOR = "#FF4500";
export const DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME = "easy";
export const LEGACY_PLAYER_ONE_BROWSER_PROFILE_NAME = "openclaw";
export const DEFAULT_BROWSER_DEFAULT_PROFILE_NAME = DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME;
export const DEFAULT_AI_SNAPSHOT_MAX_CHARS = 80_000;
export const DEFAULT_AI_SNAPSHOT_EFFICIENT_MAX_CHARS = 10_000;
export const DEFAULT_AI_SNAPSHOT_EFFICIENT_DEPTH = 6;

/**
 * Window geometry the managed browser launches with when nothing overrides it.
 *
 * Chromium defaults to an 800x600 window, which gives a page a 780x493 viewport
 * once browser chrome is subtracted -- narrow enough that sites serve their
 * tablet layout and every screenshot comes back cramped (#672). A full-HD window
 * is the sensible default for an agent reading desktop pages; callers that want
 * something else pass `--window-size` through `browser.extraArgs`, or resize the
 * page afterwards, and the later argument wins.
 */
export const DEFAULT_BROWSER_WINDOW_WIDTH = 1920;
export const DEFAULT_BROWSER_WINDOW_HEIGHT = 1080;
