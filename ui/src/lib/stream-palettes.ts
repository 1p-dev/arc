/**
 * The four colour groups of the working animations (private-repo/1p/plans/animations/): the
 * cube swarm's four schools and the LED-lane meter's three bands draw from
 * these, so the two read as one family. Four shades per group, light-page and
 * dark-page versions: saturated mid-tones for the light page, brighter ones
 * that glow for the dark.
 */
export type StreamGroup = "ember" | "meadow" | "ocean" | "orchid";

export const STREAM_GROUPS: readonly StreamGroup[] = ["ember", "meadow", "ocean", "orchid"];

export const STREAM_PALETTES: Record<"light" | "dark", Record<StreamGroup, readonly [string, string, string, string]>> = {
  light: {
    ember: ["#e2343c", "#f2604f", "#f4801f", "#f2a70c"], // red, coral, orange, amber
    meadow: ["#0f9f74", "#1bbd7c", "#2aa84a", "#7cc322"], // emerald, spring, green, lime
    ocean: ["#0db3d6", "#1d8ff0", "#2f63f0", "#4b3fd6"], // cyan, azure, blue, indigo
    orchid: ["#8a52f0", "#a63ad8", "#d63ac4", "#f0529a"], // violet, purple, magenta, pink
  },
  dark: {
    ember: ["#ff4650", "#ff7a63", "#ff9a2e", "#ffc22a"],
    meadow: ["#19d39a", "#38f0a0", "#40d866", "#aef040"],
    ocean: ["#2fdcf8", "#3aa8ff", "#5482ff", "#7466ff"],
    orchid: ["#a77dff", "#c562ff", "#f35ee2", "#ff76b8"],
  },
};

/** A palette colour as 0 to 255 channels. */
export function hexChannels(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
