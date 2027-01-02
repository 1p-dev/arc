/** A name for a tab as it is, words with slashes included ("Before/after demo"), cut to the band's 24 characters. */
export function clipTabTitle(name: string): string {
  const chars = [...name.replace(/\s+/g, " ").trim()];
  return chars.length <= 24 ? chars.join("") : `${chars.slice(0, 23).join("")}…`;
}
