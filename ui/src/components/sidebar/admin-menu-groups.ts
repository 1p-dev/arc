/**
 * Which of the Admin menu's groups are open.
 *
 * Installation and AI Providers start open and the rest start closed
 * (operator, 2026-11-15): they hold the pages an operator reaches for most, and
 * a short menu is quicker to scan. A group the operator opened or closed keeps
 * that choice in this browser, and the choice wins over the default. The group
 * holding the current page opens whenever the page changes, without storing
 * anything, so the menu always shows where the operator is.
 */

/** The browser key for the operator's choices: a JSON object of group key to open (true) or closed (false). */
export const ADMIN_MENU_GROUPS_KEY = "aa:openMenu:admin";

/** Installation and AI Providers (`ADMIN_NAV` in nav/nav-tree.ts). */
export const ADMIN_GROUPS_OPEN_BY_DEFAULT: ReadonlySet<string> = new Set(["admin-instance", "admin-models"]);

/** The operator's own choices, by group key. A group with no entry takes its default. */
export type AdminGroupChoices = Readonly<Record<string, boolean>>;

/**
 * Reads what the browser holds, tolerating anything. Earlier builds stored an
 * array of the groups the operator had closed (every group was open by
 * default then), and before that a bare group name, so an array reads as those
 * closes and anything else unreadable as no choices. A throw here would happen
 * during render and take the whole app down, not just the menu.
 */
export function parseAdminGroupChoices(stored: string | null): AdminGroupChoices {
  if (!stored) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return {};
  }
  if (Array.isArray(parsed)) {
    return Object.fromEntries(parsed.filter((key): key is string => typeof key === "string").map((key) => [key, false]));
  }
  if (!parsed || typeof parsed !== "object") return {};
  return Object.fromEntries(
    Object.entries(parsed).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"),
  );
}

export function readAdminGroupChoices(): AdminGroupChoices {
  try {
    return parseAdminGroupChoices(localStorage.getItem(ADMIN_MENU_GROUPS_KEY));
  } catch {
    return {};
  }
}

export function writeAdminGroupChoices(choices: AdminGroupChoices): void {
  try {
    localStorage.setItem(ADMIN_MENU_GROUPS_KEY, JSON.stringify(choices));
  } catch {
    /* a blocked store: the choice lasts until the menu unmounts */
  }
}

/** Open when the page has revealed it, else as the operator chose, else as the default says. */
export function isAdminGroupOpen(
  key: string,
  choices: AdminGroupChoices,
  revealed: ReadonlySet<string>,
): boolean {
  return revealed.has(key) || (choices[key] ?? ADMIN_GROUPS_OPEN_BY_DEFAULT.has(key));
}
