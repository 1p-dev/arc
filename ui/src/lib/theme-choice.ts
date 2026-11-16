/**
 * The theme for this browser as the operator chooses it (next-themes, stored in the browser): Light, Dark or the
 * device's own. One list, so Admin > User and the account panel offer the same three words in the same order.
 */
export type ThemeChoice = "light" | "dark" | "system";

export const THEME_OPTIONS: ReadonlyArray<{ value: ThemeChoice; label: string }> = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

/** next-themes' `theme` as a choice: anything it does not name is Light, the app's default. */
export function themeChoice(theme: string | undefined): ThemeChoice {
  return theme === "dark" || theme === "system" ? theme : "light";
}
