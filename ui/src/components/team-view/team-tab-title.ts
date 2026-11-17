/** How long a tab's title may be (runtime `PANEL_TITLE_MAX`). */
const TAB_TITLE_MAX = 24;

/**
 * A team's name made to fit a tab, as the runtime makes it when an agent opens the tab (`fitPanelTitle`): one line, cut
 * at the limit with an ellipsis, or "Team" when nothing is left. The same title either way, so a tab the person
 * opens and one the agent opens for the same team are told apart by what they show, not by their names.
 */
export function teamTabTitle(name: string): string {
  const chars = Array.from(name.replace(/\s+/g, " ").trim());
  if (chars.length === 0) return "Team";
  return chars.length > TAB_TITLE_MAX ? `${chars.slice(0, TAB_TITLE_MAX - 1).join("").trimEnd()}…` : chars.join("");
}
